/**
 * Cross-daemon PostgreSQL proof for durable MCP OAuth pending flows.
 *
 * Run with:
 *   AGOR_DB_DIALECT=postgresql \
 *   AGOR_TEST_POSTGRES_URL=postgresql://user:pw@host:5432/db \
 *   pnpm --filter @agor/daemon exec vitest run \
 *     src/services/mcp-oauth-pending-flow-authority.postgres.test.ts
 */

import {
  createDatabase,
  createTenantScopedDatabaseProxy,
  executeRaw,
  initializeDatabase,
  isMCPOAuthSecretEnvelope,
  isPostgresDatabase,
  MCPOAuthPendingFlowRepository,
  MCPServerRepository,
  mcpOauthPendingFlows,
  openBoundSecret,
  type RawDatabase,
  runWithSystemDatabaseScope,
  runWithTenantDatabaseScope,
  runWithTenantDatabaseTransaction,
  sealBoundSecret,
  shortId,
  sql,
  type TenantScopeAwareDatabase,
  UserMCPOAuthTokenRepository,
  UsersRepository,
} from '@agor/core/db';
import type {
  MCPOAuthAttemptID,
  MCPOAuthClientRegistrationID,
  MCPOAuthPendingFlowSealedMaterial,
  MCPServerID,
  SessionID,
  TaskID,
  UserID,
} from '@agor/core/types';
import { isMCPOAuthGrantBindingVersion } from '@agor/core/types';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { lockMCPOAuthGrantConfiguration } from './mcp-oauth-grant-binding.js';
import {
  type DurableMCPOAuthFlowContext,
  type DurableMCPOAuthFlowCreate,
  fingerprintMCPOAuthState,
  MCPOAuthPendingFlowAuthority,
} from './mcp-oauth-pending-flow-authority.js';

const postgresUrl = process.env.AGOR_TEST_POSTGRES_URL;
const usesPostgresSchema = process.env.AGOR_DB_DIALECT === 'postgresql';
const masterSecret = 'mcp-oauth-ha-postgres-test-master-secret';

interface TenantSeed {
  tenantId: string;
  userId: UserID;
  serverId: MCPServerID;
}

function rowsOf(result: unknown): Array<Record<string, unknown>> {
  if (Array.isArray(result)) return result as Array<Record<string, unknown>>;
  const rows = (result as { rows?: unknown[] } | undefined)?.rows;
  return Array.isArray(rows) ? (rows as Array<Record<string, unknown>>) : [];
}

function flowContext(label: string): DurableMCPOAuthFlowContext {
  return {
    metadataUrl: `https://metadata.example.test/${label}`,
    resourceUri: `https://mcp.example.test/${label}`,
    issuer: `https://provider.example.test/${label}`,
    authorizationEndpoint: `https://provider.example.test/${label}/authorize`,
    tokenEndpoint: `https://provider.example.test/${label}/token`,
    redirectUri: 'https://agor.example.test/mcp-servers/oauth-callback',
    pkceVerifier: `pkce-verifier-${label}`,
    clientId: `client-id-${label}`,
    clientSecret: `client-secret-${label}`,
    clientRegistrationId: '01991ea2-58f0-7000-8000-000000000001' as MCPOAuthClientRegistrationID,
    state: `state-capability-${label}`,
    authorizationUrl: `https://provider.example.test/${label}/authorize?state=state-capability-${label}`,
    compatibilityMode: 'strict',
    authorizationResponseIssuerParameterSupported: true,
    allowLocalhostHttp: false,
  };
}

describe.skipIf(!postgresUrl || !usesPostgresSchema)(
  'MCP OAuth pending-flow authority (PostgreSQL)',
  () => {
    let rawA: RawDatabase;
    let rawB: RawDatabase;
    let dbA: TenantScopeAwareDatabase;
    let dbB: TenantScopeAwareDatabase;
    let authorityA: MCPOAuthPendingFlowAuthority;
    let authorityB: MCPOAuthPendingFlowAuthority;

    beforeAll(async () => {
      // Separate pools and authority instances model two live daemons. No
      // shared process Map participates in any assertion below.
      rawA = createDatabase({ dialect: 'postgresql', url: postgresUrl! });
      rawB = createDatabase({ dialect: 'postgresql', url: postgresUrl! });
      await initializeDatabase(rawA);
      if (!isPostgresDatabase(rawA) || !isPostgresDatabase(rawB)) {
        throw new Error('PostgreSQL test requires PostgreSQL');
      }
      dbA = createTenantScopedDatabaseProxy(rawA, {
        requireScope: true,
        label: 'MCP OAuth daemon A integration test',
      });
      dbB = createTenantScopedDatabaseProxy(rawB, {
        requireScope: true,
        label: 'MCP OAuth daemon B integration test',
      });
      authorityA = new MCPOAuthPendingFlowAuthority(dbA, masterSecret);
      authorityB = new MCPOAuthPendingFlowAuthority(dbB, masterSecret);
    });

    afterAll(async () => {
      await Promise.all([
        (rawA as RawDatabase & { $client: { end: () => Promise<void> } }).$client.end(),
        (rawB as RawDatabase & { $client: { end: () => Promise<void> } }).$client.end(),
      ]);
    });

    async function seed(label: string): Promise<TenantSeed> {
      const tenantId = `mcp-oauth-${label}-${crypto.randomUUID()}`;
      return runWithTenantDatabaseScope(dbA, tenantId, async (scoped) => {
        const user = await new UsersRepository(scoped).create({
          email: `${crypto.randomUUID()}@example.test`,
          name: `OAuth ${label}`,
        });
        const server = await new MCPServerRepository(scoped).create({
          name: `oauth-${label}-${crypto.randomUUID()}`,
          display_name: `OAuth ${label}`,
          transport: 'http',
          url: `https://mcp.example.test/${label}`,
          scope: 'global',
          enabled: true,
          source: 'user',
          owner_user_id: user.user_id,
          auth: { type: 'oauth', oauth_mode: 'per_user' },
        });
        return {
          tenantId,
          userId: user.user_id as UserID,
          serverId: server.mcp_server_id as MCPServerID,
        };
      });
    }

    it('starts on daemon A, claims on daemon B, and never stores raw capability material', async () => {
      const bound = await seed('peer-callback');
      const context = flowContext(crypto.randomUUID());
      const attemptId = await authorityA.create({
        context,
        tenantId: bound.tenantId,
        userId: bound.userId,
        mcpServerId: bound.serverId,
        oauthMode: 'per_user',
        configFingerprint: 'a'.repeat(64),
        slackRecovery: {
          notice_id: 'notice-peer-callback',
          task_id: 'task-peer-callback' as TaskID,
          session_id: 'session-peer-callback' as SessionID,
          mcp_server_id: bound.serverId,
          recovery_generation: 7,
          recovery_request_id: 'request-peer-callback',
        },
      } satisfies DurableMCPOAuthFlowCreate);

      const stored = await runWithTenantDatabaseScope(dbB, bound.tenantId, async (scoped) => {
        const result = await executeRaw(
          scoped,
          sql`SELECT state_hash, sealed_material, status
              FROM ${mcpOauthPendingFlows}
              WHERE attempt_id = ${attemptId}`
        );
        return rowsOf(result)[0];
      });
      expect(stored?.state_hash).toBe(fingerprintMCPOAuthState(context.state));
      expect(isMCPOAuthSecretEnvelope(String(stored?.sealed_material))).toBe(true);
      expect(JSON.stringify(stored)).not.toContain(context.state);
      expect(JSON.stringify(stored)).not.toContain(context.pkceVerifier);
      expect(JSON.stringify(stored)).not.toContain(context.clientSecret);

      const claimed = await authorityB.claimForUser(bound.tenantId, bound.userId, context.state);
      if (claimed.outcome !== 'claimed') throw new Error('Expected peer callback claim');
      if (!isMCPOAuthGrantBindingVersion(claimed.flow.configFingerprintVersion)) {
        throw new Error('Expected a supported grant binding version');
      }
      const configFingerprintVersion = claimed.flow.configFingerprintVersion;
      const opened = authorityB.openClaim(claimed.flow, context.state);
      expect(opened.slackRecovery).toEqual({
        notice_id: 'notice-peer-callback',
        task_id: 'task-peer-callback',
        session_id: 'session-peer-callback',
        mcp_server_id: bound.serverId,
        recovery_generation: 7,
        recovery_request_id: 'request-peer-callback',
      });
      await runWithTenantDatabaseScope(dbB, bound.tenantId, async (scoped) => {
        await new UserMCPOAuthTokenRepository(scoped, masterSecret).saveToken(
          bound.userId,
          bound.serverId,
          {
            accessToken: 'peer-callback-access-token',
            refreshToken: 'peer-callback-refresh-token',
            clientId: opened.context.clientId,
            clientSecret: opened.context.clientSecret,
            expiresAt: new Date(Date.now() + 3_600_000),
            grantBinding: {
              generation: claimed.flow.grantGeneration,
              version: configFingerprintVersion,
              fingerprint: claimed.flow.configFingerprint,
              metadataUri: opened.context.metadataUrl,
              resourceUri: opened.context.resourceUri,
              issuer: opened.context.issuer,
              authorizationEndpoint: opened.context.authorizationEndpoint,
              tokenEndpoint: opened.context.tokenEndpoint,
              redirectUri: opened.context.redirectUri,
            },
          }
        );
        expect(await authorityB.finish(claimed.flow, 'succeeded')).toBe(true);
      });
      const completed = {
        outcome: 'claimed' as const,
        pkceVerifier: opened.context.pkceVerifier,
        clientId: opened.context.clientId,
        clientRegistrationId: opened.context.clientRegistrationId,
        clientSecret: opened.context.clientSecret,
      };
      expect(completed).toMatchObject({
        outcome: 'claimed',
        pkceVerifier: context.pkceVerifier,
        clientId: context.clientId,
        clientRegistrationId: context.clientRegistrationId,
        clientSecret: context.clientSecret,
      });
      await expect(
        authorityA.getForUser(bound.tenantId, bound.userId, attemptId as never)
      ).resolves.toMatchObject({
        status: 'succeeded',
        sealedMaterial: null,
      });
      await expect(
        runWithTenantDatabaseScope(dbA, bound.tenantId, (scoped) =>
          new UserMCPOAuthTokenRepository(scoped, masterSecret).getToken(
            bound.userId,
            bound.serverId
          )
        )
      ).resolves.toMatchObject({
        oauth_access_token: 'peer-callback-access-token',
        oauth_refresh_token: 'peer-callback-refresh-token',
        grant_generation: claimed.flow.grantGeneration,
      });
    });

    /**
     * Rewrite a live attempt's sealed material, resealed under the SAME
     * envelope binding.
     *
     * This is what makes the version check meaningful: an attacker (or an
     * older daemon) who can produce a correctly-bound envelope must still be
     * refused when its contract version is not one this daemon accepts. A test
     * that only tampered with the ciphertext would prove the AEAD works, not
     * the version gate.
     */
    async function resealMaterial(
      bound: TenantSeed,
      attemptId: MCPOAuthAttemptID,
      mutate: (material: MCPOAuthPendingFlowSealedMaterial) => Record<string, unknown>
    ): Promise<void> {
      await runWithTenantDatabaseScope(dbA, bound.tenantId, async (scoped) => {
        const row = rowsOf(
          await executeRaw(
            scoped,
            sql`SELECT sealed_material, grant_generation, config_fingerprint
                FROM ${mcpOauthPendingFlows} WHERE attempt_id = ${attemptId}`
          )
        )[0];
        const binding = [
          bound.tenantId,
          bound.userId,
          bound.serverId,
          attemptId,
          String(row.grant_generation),
          String(row.config_fingerprint),
        ].join('\0');
        const material = JSON.parse(
          openBoundSecret(String(row.sealed_material), masterSecret, 'pending-exchange', binding)
        ) as MCPOAuthPendingFlowSealedMaterial;
        const resealed = sealBoundSecret(
          JSON.stringify(mutate(material)),
          masterSecret,
          'pending-exchange',
          binding
        );
        await executeRaw(
          scoped,
          sql`UPDATE ${mcpOauthPendingFlows} SET sealed_material = ${resealed}
              WHERE attempt_id = ${attemptId}`
        );
      });
    }

    async function startFlow(
      bound: TenantSeed,
      context: DurableMCPOAuthFlowContext,
      slackConnect?: DurableMCPOAuthFlowCreate['slackConnect']
    ): Promise<MCPOAuthAttemptID> {
      return authorityA.create({
        context,
        tenantId: bound.tenantId,
        userId: bound.userId,
        mcpServerId: bound.serverId,
        oauthMode: 'per_user',
        configFingerprint: 'c'.repeat(64),
        ...(slackConnect ? { slackConnect } : {}),
      } satisfies DurableMCPOAuthFlowCreate);
    }

    it.each([3, 4])(
      'opens a version %s Slack connect binding for the callback claimant',
      async (version) => {
        const bound = await seed('connect-binding');
        const context = flowContext(crypto.randomUUID());
        const slackConnect = {
          delivery_id: 'delivery-connect-binding',
          delivery_generation: 4,
          widget_id: 'widget-connect-binding' as never,
          session_id: 'session-connect-binding' as never,
          mcp_server_id: bound.serverId,
          gateway_channel_id: 'gateway-connect-binding',
          gateway_config_generation: 7,
          mcp_server_config_version: 3,
        };
        const attemptId = await startFlow(bound, context, slackConnect);
        await resealMaterial(bound, attemptId, (material) => {
          expect(material.version).toBe(3);
          return { ...material, version };
        });

        const stored = await runWithTenantDatabaseScope(
          dbB,
          bound.tenantId,
          async (scoped) =>
            rowsOf(
              await executeRaw(
                scoped,
                sql`SELECT sealed_material FROM ${mcpOauthPendingFlows}
                WHERE attempt_id = ${attemptId}`
              )
            )[0]
        );
        // The routing is sealed, not stored in the clear beside the row.
        expect(JSON.stringify(stored)).not.toContain('widget-connect-binding');

        const claimed = await authorityB.claimForUser(bound.tenantId, bound.userId, context.state);
        if (claimed.outcome !== 'claimed') throw new Error('Expected a callback claim');
        const opened = authorityB.openClaim(claimed.flow, context.state);
        expect(opened.slackConnect).toEqual(slackConnect);
        expect(opened.slackRecovery).toBeUndefined();
      }
    );

    it('seals the relay binding at v4 so pre-relay daemons cannot treat it as direct', async () => {
      const bound = await seed('relay-v4');
      const context = {
        ...flowContext(crypto.randomUUID()),
        relay: { cellId: 'cell-relay', cloudUserId: 'cloud-user-relay' },
      };
      const attemptId = await startFlow(bound, context);
      await resealMaterial(bound, attemptId, (material) => {
        expect(material.version).toBe(4);
        expect(material.relay).toEqual(context.relay);
        return { ...material };
      });
      const claimed = await authorityB.claimForUser(bound.tenantId, bound.userId, context.state);
      if (claimed.outcome !== 'claimed') throw new Error('Expected a callback claim');
      expect(authorityB.openClaim(claimed.flow, context.state).context.relay).toEqual(
        context.relay
      );
    });

    it('seals direct flows at v3 so pre-relay replicas can complete them mid-rollout', async () => {
      const bound = await seed('direct-v3');
      const context = flowContext(crypto.randomUUID());
      const attemptId = await startFlow(bound, context);
      await resealMaterial(bound, attemptId, (material) => {
        expect(material.version).toBe(3);
        expect(material).not.toHaveProperty('relay');
        return { ...material };
      });
      const claimed = await authorityB.claimForUser(bound.tenantId, bound.userId, context.state);
      if (claimed.outcome !== 'claimed') throw new Error('Expected a callback claim');
      expect(authorityB.openClaim(claimed.flow, context.state).context.relay).toBeUndefined();
    });

    it('carries the discovered client auth method across daemons without a version bump', async () => {
      const bound = await seed('client-auth');
      const context = {
        ...flowContext(crypto.randomUUID()),
        tokenEndpointAuthMethod: 'client_secret_post' as const,
      };
      const attemptId = await startFlow(bound, context);
      await resealMaterial(bound, attemptId, (material) => {
        expect(material.version).toBe(3);
        expect(material.tokenEndpointAuthMethod).toBe('client_secret_post');
        return { ...material };
      });
      const claimed = await authorityB.claimForUser(bound.tenantId, bound.userId, context.state);
      if (claimed.outcome !== 'claimed') throw new Error('Expected a callback claim');
      expect(
        authorityB.openClaim(claimed.flow, context.state).context.tokenEndpointAuthMethod
      ).toBe('client_secret_post');
    });

    it('still opens an in-flight version 2 envelope written by an older daemon', async () => {
      const bound = await seed('v2-inflight');
      const context = flowContext(crypto.randomUUID());
      const attemptId = await startFlow(bound, context);
      // Exactly what a pre-upgrade daemon would have sealed: v2, and by
      // construction no connect binding to lose.
      await resealMaterial(bound, attemptId, (material) => {
        const { slackConnect: _slackConnect, ...rest } = material;
        return { ...rest, version: 2 };
      });

      const claimed = await authorityB.claimForUser(bound.tenantId, bound.userId, context.state);
      if (claimed.outcome !== 'claimed') throw new Error('Expected a callback claim');
      const opened = authorityB.openClaim(claimed.flow, context.state);
      expect(opened.context.pkceVerifier).toBe(context.pkceVerifier);
      expect(opened.slackConnect).toBeUndefined();
    });

    it.each<
      readonly [string, (material: MCPOAuthPendingFlowSealedMaterial) => Record<string, unknown>]
    >([
      [
        'a version 2 envelope that claims a connect binding',
        (material: MCPOAuthPendingFlowSealedMaterial) => ({
          ...material,
          version: 2,
          slackConnect: {
            delivery_id: 'delivery-smuggled',
            delivery_generation: 1,
            widget_id: 'widget-smuggled',
            session_id: 'session-smuggled',
            mcp_server_id: material.mcpServerId,
            gateway_channel_id: 'gateway-smuggled',
            gateway_config_generation: 1,
            mcp_server_config_version: 1,
          },
        }),
      ],
      [
        'an unknown future envelope version',
        (material: MCPOAuthPendingFlowSealedMaterial) => ({ ...material, version: 5 }),
      ],
      ...[2, 3].map(
        (version) =>
          [
            `a version ${version} envelope that claims a relay binding`,
            (material: MCPOAuthPendingFlowSealedMaterial) => ({
              ...material,
              version,
              relay: { cellId: 'cell-smuggled', cloudUserId: 'user-smuggled' },
            }),
          ] as const
      ),
      [
        'a connect binding missing its delivery generation',
        (material: MCPOAuthPendingFlowSealedMaterial) => ({
          ...material,
          slackConnect: {
            delivery_id: 'delivery-partial',
            widget_id: 'widget-partial',
            session_id: 'session-partial',
            mcp_server_id: material.mcpServerId,
            gateway_channel_id: 'gateway-partial',
            gateway_config_generation: 1,
            mcp_server_config_version: 1,
          },
        }),
      ],
      [
        // Without these the callback has nothing to compare the workspace
        // against, and the authority re-read would fall back to comparing the
        // stored generation to itself — which is what shipped and could never
        // refuse a revoked flow.
        'a connect binding that cannot say what authorized it',
        (material: MCPOAuthPendingFlowSealedMaterial) => ({
          ...material,
          slackConnect: {
            delivery_id: 'delivery-unversioned',
            delivery_generation: 2,
            widget_id: 'widget-unversioned',
            session_id: 'session-unversioned',
            mcp_server_id: material.mcpServerId,
            gateway_channel_id: 'gateway-unversioned',
          },
        }),
      ],
    ])('refuses %s', async (name, mutate) => {
      const bound = await seed(`reject-${name.replace(/[^a-z]+/gi, '-').slice(0, 24)}`);
      const context = flowContext(crypto.randomUUID());
      const attemptId = await startFlow(bound, context);
      await resealMaterial(bound, attemptId, mutate);

      const claimed = await authorityB.claimForUser(bound.tenantId, bound.userId, context.state);
      if (claimed.outcome !== 'claimed') throw new Error('Expected a callback claim');
      // Fail closed: an envelope this daemon does not fully understand is never
      // opened, so no provider exchange can proceed on an unverified binding.
      expect(() => authorityB.openClaim(claimed.flow, context.state)).toThrow(
        /material is invalid/i
      );
    });

    it('finds the callback tenant read-only and claims only for the initiating user', async () => {
      const bound = await seed('callback-lookup');
      const other = await seed('callback-lookup-other');
      const context = flowContext(crypto.randomUUID());
      await startFlow(bound, context);

      await expect(authorityB.findForCallback(context.state)).resolves.toEqual({
        tenantId: bound.tenantId,
        status: 'pending',
      });
      await expect(authorityB.findForCallback('state-never-issued')).resolves.toBeNull();

      // Another workspace's user holding the state cannot claim it, and the
      // initiator's attempt is left untouched.
      await expect(
        authorityB.claimForUser(other.tenantId, other.userId, context.state)
      ).resolves.toEqual({ outcome: 'not_claimed', flow: null });
      await expect(authorityA.findForCallback(context.state)).resolves.toMatchObject({
        status: 'pending',
      });

      // Nor can a different user of the SAME workspace.
      const colleague = await runWithTenantDatabaseScope(dbA, bound.tenantId, (scoped) =>
        new UsersRepository(scoped).create({
          email: `${crypto.randomUUID()}@example.test`,
          name: 'OAuth colleague',
        })
      );
      await expect(
        authorityB.claimForUser(bound.tenantId, colleague.user_id as UserID, context.state)
      ).resolves.toEqual({ outcome: 'not_claimed', flow: null });
      await expect(authorityA.findForCallback(context.state)).resolves.toMatchObject({
        status: 'pending',
      });

      await expect(
        authorityB.claimForUser(bound.tenantId, bound.userId, context.state)
      ).resolves.toMatchObject({ outcome: 'claimed' });
      await expect(authorityA.findForCallback(context.state)).resolves.toMatchObject({
        status: 'exchanging',
      });
    });

    it('rejects cross-tenant/user reads and database-level cross-tenant bindings', async () => {
      const owner = await seed('owner');
      const attacker = await seed('attacker');
      const context = flowContext(crypto.randomUUID());
      const attemptId = await authorityA.create({
        context,
        ...owner,
        mcpServerId: owner.serverId,
        oauthMode: 'per_user',
        configFingerprint: 'a'.repeat(64),
      });

      await expect(
        authorityB.getForUser(attacker.tenantId, attacker.userId, attemptId)
      ).resolves.toBeNull();
      await expect(
        authorityB.claimForUser(attacker.tenantId, attacker.userId, context.state)
      ).resolves.toEqual({ outcome: 'not_claimed', flow: null });
      await expect(
        authorityA.getForUser(owner.tenantId, owner.userId, attemptId)
      ).resolves.toMatchObject({ status: 'pending' });

      await expect(
        runWithTenantDatabaseScope(dbA, owner.tenantId, (scoped) =>
          new MCPOAuthPendingFlowRepository(scoped).create({
            tenantId: owner.tenantId,
            attemptId: crypto.randomUUID() as never,
            stateHash: fingerprintMCPOAuthState(`cross-tenant-${crypto.randomUUID()}`),
            userId: attacker.userId,
            mcpServerId: attacker.serverId,
            oauthMode: 'per_user',
            subjectUserId: attacker.userId,
            grantGeneration: 1,
            configFingerprintVersion: 1,
            configFingerprint: 'b'.repeat(64),
            envelopeVersion: 1,
            sealedMaterial: 'agor-mcp-oauth:v1:pending-exchange:test',
            ttlMs: 60_000,
          })
        )
      ).rejects.toThrow(/creation failed/i);

      const crossTenantGrant = (userId: UserID, serverId: MCPServerID) =>
        runWithTenantDatabaseScope(dbA, owner.tenantId, (scoped) =>
          new UserMCPOAuthTokenRepository(scoped, masterSecret).saveToken(userId, serverId, {
            accessToken: 'must-not-cross-tenant',
            clientId: 'cross-tenant-client',
            grantBinding: {
              generation: 999_999,
              version: 1,
              fingerprint: 'c'.repeat(64),
              metadataUri: 'https://metadata.example.test/cross-tenant',
              resourceUri: 'https://mcp.example.test/cross-tenant',
              issuer: 'https://provider.example.test/cross-tenant',
              authorizationEndpoint: 'https://provider.example.test/cross-tenant/authorize',
              tokenEndpoint: 'https://provider.example.test/cross-tenant/token',
              redirectUri: 'https://agor.example.test/mcp-servers/oauth-callback',
            },
          })
        );
      await expect(crossTenantGrant(owner.userId, attacker.serverId)).rejects.toThrow(
        /Failed to save OAuth token/i
      );
      await expect(crossTenantGrant(attacker.userId, owner.serverId)).rejects.toThrow(
        /Failed to save OAuth token/i
      );

      // System capabilities must not inherit the ordinary tenant policy's
      // historical "default" fallback. Without the explicit system-scope
      // guard, a callback transaction could SELECT every default-tenant row
      // despite binding a different state fingerprint.
      const defaultTenant = await runWithTenantDatabaseScope(dbA, 'default', async (scoped) => {
        const user = await new UsersRepository(scoped).create({
          email: `${crypto.randomUUID()}@example.test`,
          name: 'Default tenant OAuth owner',
        });
        const server = await new MCPServerRepository(scoped).create({
          name: `oauth-default-${crypto.randomUUID()}`,
          display_name: 'Default tenant OAuth',
          transport: 'http',
          url: 'https://mcp.example.test/default-tenant',
          scope: 'global',
          enabled: true,
          source: 'user',
          owner_user_id: user.user_id,
          auth: { type: 'oauth', oauth_mode: 'per_user' },
        });
        return {
          tenantId: 'default',
          userId: user.user_id as UserID,
          serverId: server.mcp_server_id as MCPServerID,
        };
      });
      const defaultContext = flowContext(crypto.randomUUID());
      await authorityA.create({
        context: defaultContext,
        ...defaultTenant,
        mcpServerId: defaultTenant.serverId,
        oauthMode: 'per_user',
        configFingerprint: 'a'.repeat(64),
      });
      const rowsVisibleThroughWrongCallback = await runWithSystemDatabaseScope(
        dbA,
        'MCP OAuth callback RLS negative test',
        async (systemDb) => {
          await executeRaw(
            systemDb,
            sql`SELECT set_config(
              'agor.oauth_state_hash',
              ${fingerprintMCPOAuthState(`wrong-${crypto.randomUUID()}`)},
              true
            )`
          );
          const result = await executeRaw(
            systemDb,
            sql`SELECT attempt_id FROM ${mcpOauthPendingFlows}`
          );
          return rowsOf(result);
        },
        { capability: 'mcp_oauth_callback' }
      );
      expect(rowsVisibleThroughWrongCallback).toEqual([]);
    });

    it('allows exactly one cross-daemon callback claimant', async () => {
      const bound = await seed('concurrency');
      const context = flowContext(crypto.randomUUID());
      await authorityA.create({
        context,
        ...bound,
        mcpServerId: bound.serverId,
        oauthMode: 'per_user',
        configFingerprint: 'a'.repeat(64),
      });

      const results = await Promise.all([
        authorityA.claimForUser(bound.tenantId, bound.userId, context.state),
        authorityB.claimForUser(bound.tenantId, bound.userId, context.state),
      ]);
      expect(results.filter((result) => result.outcome === 'claimed')).toHaveLength(1);
      expect(results.filter((result) => result.outcome === 'not_claimed')).toHaveLength(1);
      expect(results.find((result) => result.outcome === 'not_claimed')).toMatchObject({
        flow: { status: 'exchanging' },
      });
    });

    it('serializes server configuration mutation against grant success across clients', async () => {
      const bound = await seed('config-lock');
      let signalLockA!: () => void;
      let releaseLockA!: () => void;
      let signalStartedB!: () => void;
      const lockAAcquired = new Promise<void>((resolve) => {
        signalLockA = resolve;
      });
      const holdLockA = new Promise<void>((resolve) => {
        releaseLockA = resolve;
      });
      const lockBStarted = new Promise<void>((resolve) => {
        signalStartedB = resolve;
      });
      let lockBAcquired = false;

      const daemonA = runWithTenantDatabaseScope(dbA, bound.tenantId, async (scoped) => {
        await lockMCPOAuthGrantConfiguration(scoped, bound.tenantId, bound.serverId);
        signalLockA();
        await holdLockA;
      });
      await lockAAcquired;

      const daemonB = runWithTenantDatabaseScope(dbB, bound.tenantId, async (scoped) => {
        signalStartedB();
        await lockMCPOAuthGrantConfiguration(scoped, bound.tenantId, bound.serverId);
        lockBAcquired = true;
      });
      await lockBStarted;
      try {
        await new Promise((resolve) => setTimeout(resolve, 100));
        expect(lockBAcquired).toBe(false);
      } finally {
        releaseLockA();
      }
      await Promise.all([daemonA, daemonB]);
      expect(lockBAcquired).toBe(true);
    });

    it('atomically rolls back the real token repository when pending authority loses its success fence', async () => {
      const bound = await seed('success-fence-rollback');
      const context = flowContext(crypto.randomUUID());
      await authorityA.create({
        context,
        ...bound,
        mcpServerId: bound.serverId,
        oauthMode: 'per_user',
        configFingerprint: 'c'.repeat(64),
      });
      const claimed = await authorityB.claimForUser(bound.tenantId, bound.userId, context.state);
      if (claimed.outcome !== 'claimed') throw new Error('Expected callback claim');

      await expect(
        runWithTenantDatabaseScope(dbB, bound.tenantId, async (scoped) => {
          await new UserMCPOAuthTokenRepository(scoped, masterSecret).saveToken(
            bound.userId,
            bound.serverId,
            {
              accessToken: 'must-roll-back',
              clientId: context.clientId,
              expiresAt: new Date(Date.now() + 60_000),
              grantBinding: {
                generation: claimed.flow.grantGeneration,
                version: 1,
                fingerprint: claimed.flow.configFingerprint,
                metadataUri: context.metadataUrl,
                resourceUri: context.resourceUri,
                issuer: context.issuer,
                authorizationEndpoint: context.authorizationEndpoint,
                tokenEndpoint: context.tokenEndpoint,
                redirectUri: context.redirectUri,
              },
            }
          );
          const transitioned = await authorityB.finish(
            { ...claimed.flow, exchangeClaimId: crypto.randomUUID() },
            'succeeded'
          );
          if (!transitioned) throw new Error('lost success fence');
        })
      ).rejects.toThrow('lost success fence');

      await expect(
        runWithTenantDatabaseScope(dbA, bound.tenantId, (scoped) =>
          new UserMCPOAuthTokenRepository(scoped, masterSecret).getToken(
            bound.userId,
            bound.serverId
          )
        )
      ).resolves.toBeNull();
      // Read from the second daemon/pool as well: this is the real PostgreSQL
      // repository + pending-flow authority transaction contract, not the
      // injected control-flow seam used by register-services SQLite tests.
      await expect(
        runWithTenantDatabaseScope(dbB, bound.tenantId, (scoped) =>
          new UserMCPOAuthTokenRepository(scoped, masterSecret).getToken(
            bound.userId,
            bound.serverId
          )
        )
      ).resolves.toBeNull();
      await expect(
        authorityA.claimForUser(bound.tenantId, bound.userId, context.state)
      ).resolves.toMatchObject({
        outcome: 'not_claimed',
        flow: { status: 'exchanging' },
      });
    });

    it('serializes simultaneous starts so the durable latest generation alone is current', async () => {
      const bound = await seed('latest-attempt');
      const contextA = flowContext(`a-${crypto.randomUUID()}`);
      const contextB = flowContext(`b-${crypto.randomUUID()}`);
      const [attemptA, attemptB] = await Promise.all([
        authorityA.create({
          context: contextA,
          ...bound,
          mcpServerId: bound.serverId,
          oauthMode: 'per_user',
          configFingerprint: 'a'.repeat(64),
        }),
        authorityB.create({
          context: contextB,
          ...bound,
          mcpServerId: bound.serverId,
          oauthMode: 'per_user',
          configFingerprint: 'b'.repeat(64),
        }),
      ]);

      const [flowA, flowB] = await Promise.all([
        authorityA.getForUser(bound.tenantId, bound.userId, attemptA),
        authorityB.getForUser(bound.tenantId, bound.userId, attemptB),
      ]);
      if (!flowA || !flowB) throw new Error('Expected both durable attempt tombstones');
      const newer = flowA.grantGeneration > flowB.grantGeneration ? flowA : flowB;
      const older = newer === flowA ? flowB : flowA;
      const newerContext = newer === flowA ? contextA : contextB;
      const olderContext = newer === flowA ? contextB : contextA;

      expect(newer).toMatchObject({ status: 'pending', isCurrent: true });
      expect(older).toMatchObject({
        status: 'failed',
        isCurrent: false,
        sealedMaterial: null,
        failureCode: 'superseded_by_newer_attempt',
      });
      await expect(
        authorityA.claimForUser(bound.tenantId, bound.userId, olderContext.state)
      ).resolves.toMatchObject({
        outcome: 'not_claimed',
        flow: { status: 'failed', isCurrent: false },
      });
      await expect(
        authorityB.claimForUser(bound.tenantId, bound.userId, newerContext.state)
      ).resolves.toMatchObject({
        outcome: 'claimed',
        flow: { attemptId: newer.attemptId, isCurrent: true },
      });
    });

    it('holds the subject lock from generation allocation through attempt insertion', async () => {
      const bound = await seed('generation-allocation-lock');
      const firstAttempt = crypto.randomUUID() as never;
      const firstState = `first-${crypto.randomUUID()}`;
      const secondContext = flowContext(`second-${crypto.randomUUID()}`);
      let releaseFirst!: () => void;
      const holdFirst = new Promise<void>((resolve) => {
        releaseFirst = resolve;
      });
      let reportFirstGeneration!: (generation: number) => void;
      const firstGenerationAllocated = new Promise<number>((resolve) => {
        reportFirstGeneration = resolve;
      });

      const firstCreation = runWithTenantDatabaseScope(dbA, bound.tenantId, async (scoped) => {
        const repository = new MCPOAuthPendingFlowRepository(scoped);
        const subject = {
          tenantId: bound.tenantId,
          mcpServerId: bound.serverId,
          oauthMode: 'per_user' as const,
          subjectUserId: bound.userId,
        };
        const generation = await repository.allocateGrantGeneration(subject);
        reportFirstGeneration(generation);
        await holdFirst;
        await repository.create({
          ...subject,
          attemptId: firstAttempt,
          stateHash: fingerprintMCPOAuthState(firstState),
          userId: bound.userId,
          grantGeneration: generation,
          configFingerprintVersion: 1,
          configFingerprint: 'a'.repeat(64),
          envelopeVersion: 1,
          sealedMaterial: 'agor-mcp-oauth:v1:pending-exchange:test',
          ttlMs: 60_000,
        });
        return generation;
      });
      const firstGeneration = await firstGenerationAllocated;

      let secondSettled = false;
      const secondCreation = authorityB
        .create({
          context: secondContext,
          ...bound,
          mcpServerId: bound.serverId,
          oauthMode: 'per_user',
          configFingerprint: 'b'.repeat(64),
        })
        .finally(() => {
          secondSettled = true;
        });

      try {
        // Daemon B must wait before nextval rather than allocate a higher
        // generation and insert it ahead of daemon A's paused lower one.
        await new Promise((resolve) => setTimeout(resolve, 75));
        expect(secondSettled).toBe(false);
      } finally {
        releaseFirst();
      }

      const [committedFirstGeneration, secondAttempt] = await Promise.all([
        firstCreation,
        secondCreation,
      ]);
      expect(committedFirstGeneration).toBe(firstGeneration);
      const [firstFlow, secondFlow] = await Promise.all([
        authorityA.getForUser(bound.tenantId, bound.userId, firstAttempt),
        authorityB.getForUser(bound.tenantId, bound.userId, secondAttempt),
      ]);
      expect(firstFlow).toMatchObject({
        grantGeneration: firstGeneration,
        status: 'failed',
        isCurrent: false,
        failureCode: 'superseded_by_newer_attempt',
      });
      expect(secondFlow).toMatchObject({ status: 'pending', isCurrent: true });
      expect(secondFlow!.grantGeneration).toBeGreaterThan(firstGeneration);
    });

    it('can start a newer flow after a terminal attempt without losing its tombstone', async () => {
      const bound = await seed('after-terminal');
      const firstContext = flowContext(`first-${crypto.randomUUID()}`);
      const firstAttempt = await authorityA.create({
        context: firstContext,
        ...bound,
        mcpServerId: bound.serverId,
        oauthMode: 'per_user',
        configFingerprint: 'a'.repeat(64),
      });
      const firstClaim = await authorityB.claimForUser(
        bound.tenantId,
        bound.userId,
        firstContext.state
      );
      if (firstClaim.outcome !== 'claimed') throw new Error('Expected first claim');
      expect(await authorityB.finish(firstClaim.flow, 'succeeded')).toBe(true);

      const secondContext = flowContext(`second-${crypto.randomUUID()}`);
      const secondAttempt = await authorityA.create({
        context: secondContext,
        ...bound,
        mcpServerId: bound.serverId,
        oauthMode: 'per_user',
        configFingerprint: 'b'.repeat(64),
      });

      await expect(
        authorityA.getForUser(bound.tenantId, bound.userId, firstAttempt)
      ).resolves.toMatchObject({ status: 'succeeded', isCurrent: false });
      await expect(
        authorityB.getForUser(bound.tenantId, bound.userId, secondAttempt)
      ).resolves.toMatchObject({ status: 'pending', isCurrent: true });
    });

    it('invalidates an in-flight server attempt without making its code replayable', async () => {
      const bound = await seed('config-invalidation');
      const context = flowContext(crypto.randomUUID());
      const attemptId = await authorityA.create({
        context,
        ...bound,
        mcpServerId: bound.serverId,
        oauthMode: 'per_user',
        configFingerprint: 'a'.repeat(64),
      });
      const claimed = await authorityB.claimForUser(bound.tenantId, bound.userId, context.state);
      expect(claimed.outcome).toBe('claimed');

      await expect(authorityA.invalidateForServer(bound.tenantId, bound.serverId)).resolves.toBe(1);
      await expect(
        authorityB.getForUser(bound.tenantId, bound.userId, attemptId)
      ).resolves.toMatchObject({
        status: 'ambiguous',
        isCurrent: false,
        sealedMaterial: null,
        failureCode: 'server_configuration_changed',
      });
      await expect(
        authorityA.claimForUser(bound.tenantId, bound.userId, context.state)
      ).resolves.toMatchObject({
        outcome: 'not_claimed',
        flow: { status: 'ambiguous' },
      });
    });

    it('rolls config, grant deletion, and pending invalidation back as one tenant transaction', async () => {
      const bound = await seed('atomic-config-grant-flow');
      const context = flowContext(crypto.randomUUID());
      const fingerprint = 'c'.repeat(64);
      const attemptId = await authorityA.create({
        context,
        ...bound,
        mcpServerId: bound.serverId,
        oauthMode: 'per_user',
        configFingerprint: fingerprint,
      });
      const pending = await authorityA.getForUser(bound.tenantId, bound.userId, attemptId);
      if (!pending) throw new Error('Expected pending-flow fixture');
      if (!isMCPOAuthGrantBindingVersion(pending.configFingerprintVersion)) {
        throw new Error('Expected a supported grant binding version');
      }
      const configFingerprintVersion = pending.configFingerprintVersion;
      await runWithTenantDatabaseScope(dbA, bound.tenantId, async (scoped) => {
        await new UserMCPOAuthTokenRepository(scoped, masterSecret).saveToken(
          bound.userId,
          bound.serverId,
          {
            accessToken: 'atomic-access-token',
            refreshToken: 'atomic-refresh-token',
            clientId: context.clientId,
            clientSecret: context.clientSecret,
            grantBinding: {
              generation: pending.grantGeneration,
              version: configFingerprintVersion,
              fingerprint,
              metadataUri: context.metadataUrl,
              resourceUri: context.resourceUri,
              issuer: context.issuer,
              authorizationEndpoint: context.authorizationEndpoint,
              tokenEndpoint: context.tokenEndpoint,
              redirectUri: context.redirectUri,
            },
          }
        );
      });

      await expect(
        runWithTenantDatabaseTransaction(dbA, bound.tenantId, async (scoped) => {
          await new MCPServerRepository(scoped).update(bound.serverId, {
            auth: { oauth_mode: 'shared' },
          });
          await new UserMCPOAuthTokenRepository(scoped, masterSecret).deleteAllForServer(
            bound.serverId
          );
          await authorityA.invalidateForServer(bound.tenantId, bound.serverId);
          throw new Error('injected transaction failure');
        })
      ).rejects.toThrow('injected transaction failure');

      await runWithTenantDatabaseScope(dbB, bound.tenantId, async (scoped) => {
        await expect(
          new MCPServerRepository(scoped).findById(bound.serverId)
        ).resolves.toMatchObject({ auth: { oauth_mode: 'per_user' } });
        await expect(
          new UserMCPOAuthTokenRepository(scoped, masterSecret).getToken(
            bound.userId,
            bound.serverId
          )
        ).resolves.toMatchObject({ oauth_access_token: 'atomic-access-token' });
      });
      await expect(
        authorityB.getForUser(bound.tenantId, bound.userId, attemptId)
      ).resolves.toMatchObject({ status: 'pending', isCurrent: true });
    });

    it('maps short and full MCP IDs to the same PostgreSQL grant-configuration lock key', async () => {
      const bound = await seed('canonical-lock-key');
      const locked = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const first = runWithTenantDatabaseTransaction(dbA, bound.tenantId, async (scoped) => {
        const canonical = await new MCPServerRepository(scoped).resolveCanonicalId(
          shortId(bound.serverId)
        );
        expect(canonical).toBe(bound.serverId);
        await lockMCPOAuthGrantConfiguration(scoped, bound.tenantId, canonical);
        locked.resolve();
        await release.promise;
      });
      await locked.promise;

      let secondAcquired = false;
      const second = runWithTenantDatabaseTransaction(dbB, bound.tenantId, async (scoped) => {
        await lockMCPOAuthGrantConfiguration(scoped, bound.tenantId, bound.serverId);
        secondAcquired = true;
      });
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(secondAcquired).toBe(false);
      release.resolve();
      await Promise.all([first, second]);
      expect(secondAcquired).toBe(true);
    });

    it('expires pending attempts and never makes an expired state replayable', async () => {
      const bound = await seed('expiry');
      const context = flowContext(crypto.randomUUID());
      const attemptId = await authorityA.create({
        context,
        ...bound,
        mcpServerId: bound.serverId,
        oauthMode: 'per_user',
        configFingerprint: 'a'.repeat(64),
      });
      await runWithTenantDatabaseScope(dbA, bound.tenantId, async (scoped) => {
        await executeRaw(
          scoped,
          sql`UPDATE ${mcpOauthPendingFlows}
              SET expires_at = CURRENT_TIMESTAMP - INTERVAL '1 minute'
              WHERE attempt_id = ${attemptId}`
        );
      });

      await expect(
        authorityB.claimForUser(bound.tenantId, bound.userId, context.state)
      ).resolves.toMatchObject({
        outcome: 'not_claimed',
        flow: { status: 'expired', sealedMaterial: null },
      });
      await expect(
        authorityA.getForUser(bound.tenantId, bound.userId, attemptId)
      ).resolves.toMatchObject({
        status: 'expired',
      });
    });

    it('marks an owner lost after code consumption as ambiguous instead of replaying it', async () => {
      const bound = await seed('crash-gap');
      const context = flowContext(crypto.randomUUID());
      const attemptId = await authorityA.create({
        context,
        ...bound,
        mcpServerId: bound.serverId,
        oauthMode: 'per_user',
        configFingerprint: 'a'.repeat(64),
      });
      const claimed = await authorityB.claimForUser(bound.tenantId, bound.userId, context.state);
      expect(claimed.outcome).toBe('claimed');

      // Simulate daemon B dying after the provider may have consumed the code
      // but before the token row + succeeded transition transaction committed.
      await runWithTenantDatabaseScope(dbA, bound.tenantId, async (scoped) => {
        await executeRaw(
          scoped,
          sql`UPDATE ${mcpOauthPendingFlows}
              SET exchange_started_at = CURRENT_TIMESTAMP - INTERVAL '3 minutes'
              WHERE attempt_id = ${attemptId}`
        );
      });
      expect((await authorityA.maintain()).ambiguous).toBeGreaterThanOrEqual(1);
      await expect(
        authorityA.getForUser(bound.tenantId, bound.userId, attemptId)
      ).resolves.toMatchObject({
        status: 'ambiguous',
        sealedMaterial: null,
        failureCode: 'exchange_owner_lost',
      });
      await expect(
        authorityB.claimForUser(bound.tenantId, bound.userId, context.state)
      ).resolves.toMatchObject({
        outcome: 'not_claimed',
        flow: { status: 'ambiguous' },
      });
    });

    it('retains terminal explanation briefly, then purges it fleet-safely', async () => {
      const bound = await seed('retention');
      const context = flowContext(crypto.randomUUID());
      const attemptId = await authorityA.create({
        context,
        ...bound,
        mcpServerId: bound.serverId,
        oauthMode: 'per_user',
        configFingerprint: 'a'.repeat(64),
      });
      const claimed = await authorityB.claimForUser(bound.tenantId, bound.userId, context.state);
      if (claimed.outcome !== 'claimed') throw new Error('Expected claim');
      await authorityB.finish(claimed.flow, 'failed', 'provider_rejected');
      await runWithTenantDatabaseScope(dbA, bound.tenantId, async (scoped) => {
        await executeRaw(
          scoped,
          sql`UPDATE ${mcpOauthPendingFlows}
              SET finished_at = CURRENT_TIMESTAMP - INTERVAL '25 hours'
              WHERE attempt_id = ${attemptId}`
        );
      });

      expect((await authorityA.maintain()).purged).toBeGreaterThanOrEqual(1);
      await expect(
        authorityB.getForUser(bound.tenantId, bound.userId, attemptId)
      ).resolves.toBeNull();
    });
  }
);
