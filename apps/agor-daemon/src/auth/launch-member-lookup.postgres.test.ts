// PostgreSQL/HA coverage for gateway member provisioning: one user per identity, tenant isolation under RLS.

import { type AgorConfig, resolveExternalLaunchSettings } from '@agor/core/config';
import {
  acquireTenantWriteGate,
  createDatabase,
  createTenantScopedDatabaseProxy,
  type Database,
  eq,
  generateId,
  initializeDatabase,
  runWithTenantDatabaseScope,
  select,
  type TenantScopeAwareDatabase,
  userExternalIdentities,
  users,
} from '@agor/core/db';
import type { Params, User, UserID } from '@agor/core/types';
import jwt from 'jsonwebtoken';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { UsersService } from '../services/users.js';
import {
  createLaunchAuthService,
  createLaunchMemberProvisioner,
  createLaunchProjectionSerializer,
  type LaunchMemberProvisioner,
} from './launch-auth.js';

const postgresUrl = process.env.AGOR_TEST_POSTGRES_URL;
const usesPostgresSchema = process.env.AGOR_DB_DIALECT === 'postgresql';
const ASSERTION_SECRET = 'postgres-member-lookup-secret';
const RUNTIME_SECRET = 'postgres-member-lookup-runtime-secret';
const ISSUER = 'https://issuer.example.test';
const LOOKUP_URL = `${ISSUER}/members/lookup`;

function config(): AgorConfig {
  return {
    database: { dialect: 'postgresql' },
    multi_tenancy: { mode: 'required_from_auth', auth_claim: 'tenant_id' },
    identity: {
      user_lifecycle: 'external',
      role_authority: 'claims',
      local_auth: 'disabled',
      external: { provider: 'external_launch', provisioning: 'jit' },
    },
    external_launch: {
      enabled: true,
      exchange_url: `${ISSUER}/exchange`,
      member_lookup_url: LOOKUP_URL,
      issuer: ISSUER,
      audience: 'runtime:test',
      instance_id: 'instance-1',
      dev_shared_secret: ASSERTION_SECRET,
      service_credential: 'exchange-credential',
      trust_verified_email_for_linking: true,
    },
  };
}

function sign(input: { email: string; tenantId: string; purpose?: string }): string {
  return jwt.sign(
    {
      ...(input.purpose ? { purpose: input.purpose } : {}),
      sub: 'user:cloud-bri',
      email: input.email,
      email_verified: true,
      role: 'member',
      tenant_id: input.tenantId,
      instance_id: 'instance-1',
    },
    ASSERTION_SECRET,
    { algorithm: 'HS256', expiresIn: '60s', issuer: ISSUER, audience: 'runtime:test' }
  );
}

describe.skipIf(!postgresUrl || !usesPostgresSchema)(
  'gateway member provisioning (PostgreSQL/RLS)',
  () => {
    let rawA: Database;
    let rawB: Database;
    let dbA: TenantScopeAwareDatabase;
    let dbB: TenantScopeAwareDatabase;

    beforeAll(async () => {
      rawA = createDatabase({ dialect: 'postgresql', url: postgresUrl! });
      rawB = createDatabase({ dialect: 'postgresql', url: postgresUrl! });
      await initializeDatabase(rawA);
      dbA = createTenantScopedDatabaseProxy(rawA, {
        requireScope: true,
        label: 'member-lookup-replica-a',
      });
      dbB = createTenantScopedDatabaseProxy(rawB, {
        requireScope: true,
        label: 'member-lookup-replica-b',
      });
    }, 60_000);

    afterEach(() => {
      vi.unstubAllGlobals();
    });

    afterAll(async () => {
      await Promise.all([
        (rawA as Database & { $client: { end: () => Promise<void> } }).$client.end(),
        (rawB as Database & { $client: { end: () => Promise<void> } }).$client.end(),
      ]);
    });

    /** Each replica has its own projection serializer; only the database serializes them. */
    function provisioner(db: TenantScopeAwareDatabase): LaunchMemberProvisioner {
      const launchConfig = config();
      const { settings } = resolveExternalLaunchSettings(launchConfig);
      const provision = createLaunchMemberProvisioner({
        db,
        config: launchConfig,
        provider: settings,
        serializeProjection: createLaunchProjectionSerializer(),
      });
      if (!provision) throw new Error('provisioner not configured');
      return provision;
    }

    function launchService(db: TenantScopeAwareDatabase) {
      const launchConfig = config();
      const { settings } = resolveExternalLaunchSettings(launchConfig);
      return createLaunchAuthService({
        db,
        config: launchConfig,
        provider: settings,
        jwtSecret: RUNTIME_SECRET,
        accessTokenTtl: '15m',
        refreshTokenTtl: 2_592_000,
        sessionMaxLifetimeSeconds: 2_592_000,
        usersService: {
          async get(id: UserID, params?: Params): Promise<User> {
            const tenantId = params?.tenant?.tenant_id;
            if (!tenantId) throw new Error('missing test tenant');
            return runWithTenantDatabaseScope(db, tenantId, (scoped) =>
              new UsersService(scoped).get(id, params)
            );
          },
        },
        serializeProjection: createLaunchProjectionSerializer(),
      });
    }

    /** The issuer answers every request with an assertion for the asked email in `claimTenant`. */
    function stubIssuer(claimTenant: (requestTenant: string) => string) {
      vi.stubGlobal(
        'fetch',
        vi.fn(async (url: string, init?: RequestInit) => {
          const body = JSON.parse(String(init?.body)) as {
            email?: string;
            tenant_id?: string;
            launch_code?: string;
          };
          if (url === LOOKUP_URL) {
            return Response.json({
              assertion: sign({
                email: body.email ?? '',
                tenantId: claimTenant(body.tenant_id ?? ''),
                purpose: 'member_lookup',
              }),
            });
          }
          const [tenantId, email] = (body.launch_code ?? '').split('|');
          return Response.json({
            assertion: sign({ email: email ?? '', tenantId: tenantId ?? '' }),
          });
        })
      );
    }

    async function readTenant(db: TenantScopeAwareDatabase, tenantId: string, email: string) {
      return runWithTenantDatabaseScope(db, tenantId, async (scoped) => ({
        users: await select(scoped).from(users).where(eq(users.email, email)).all(),
        bindings: await select(scoped)
          .from(userExternalIdentities)
          .where(eq(userExternalIdentities.subject, 'user:cloud-bri'))
          .all(),
      }));
    }

    it('IT-060: two replicas provisioning the same member at once create one user', async () => {
      const tenantId = `member-lookup-a-${generateId()}`;
      stubIssuer((requestTenant) => requestTenant);
      const ask = (provision: LaunchMemberProvisioner) =>
        provision({ tenantId, email: 'bri@example.com', channelType: 'slack' });

      const [first, second] = await Promise.all([ask(provisioner(dbA)), ask(provisioner(dbB))]);

      expect(first).toEqual({ outcome: 'provisioned', userId: expect.any(String) });
      expect(second).toEqual(first);
      const stored = await readTenant(dbA, tenantId, 'bri@example.com');
      expect(stored.users).toHaveLength(1);
      expect(stored.bindings).toHaveLength(1);
      expect(stored.bindings[0]?.user_id).toBe(stored.users[0]?.user_id);
    });

    it('IT-061: a provisioning racing a console launch for the same subject yields one user', async () => {
      const tenantId = `member-lookup-launch-${generateId()}`;
      stubIssuer((requestTenant) => requestTenant);

      const [provisioned, launched] = await Promise.all([
        provisioner(dbA)({ tenantId, email: 'bri@example.com', channelType: 'slack' }),
        launchService(dbB).create({ launchCode: `${tenantId}|bri@example.com` }),
      ]);

      expect(provisioned).toEqual({ outcome: 'provisioned', userId: launched.user.user_id });
      const stored = await readTenant(dbB, tenantId, 'bri@example.com');
      expect(stored.users).toHaveLength(1);
      expect(stored.bindings).toHaveLength(1);
    });

    it('S-4: a write-gated workspace gains no account: projection_unavailable, nothing written', async () => {
      const tenantId = `member-lookup-gated-${generateId()}`;
      stubIssuer((requestTenant) => requestTenant);
      await acquireTenantWriteGate(rawB, tenantId);

      await expect(
        provisioner(dbA)({ tenantId, email: 'bri@example.com', channelType: 'slack' })
      ).resolves.toEqual({ outcome: 'unavailable', reason: 'projection_unavailable' });
      expect(await readTenant(dbA, tenantId, 'bri@example.com')).toEqual({
        users: [],
        bindings: [],
      });
    });

    it('IT-062: a provisioned user stays in its tenant and a cross-tenant assertion writes nothing', async () => {
      const tenantA = `member-lookup-iso-a-${generateId()}`;
      const tenantB = `member-lookup-iso-b-${generateId()}`;
      stubIssuer((requestTenant) => requestTenant);
      await expect(
        provisioner(dbA)({ tenantId: tenantA, email: 'bri@example.com', channelType: 'slack' })
      ).resolves.toMatchObject({ outcome: 'provisioned' });
      expect((await readTenant(dbA, tenantA, 'bri@example.com')).users).toHaveLength(1);
      expect(await readTenant(dbB, tenantB, 'bri@example.com')).toEqual({
        users: [],
        bindings: [],
      });

      stubIssuer(() => tenantB);
      await expect(
        provisioner(dbA)({ tenantId: tenantA, email: 'other@example.com', channelType: 'slack' })
      ).resolves.toEqual({ outcome: 'unavailable', reason: 'tenant_mismatch' });
      for (const tenantId of [tenantA, tenantB]) {
        expect((await readTenant(dbA, tenantId, 'other@example.com')).users).toEqual([]);
      }
      expect((await readTenant(dbB, tenantB, 'bri@example.com')).bindings).toEqual([]);
    });
  }
);
