import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type AgorConfig, resolveExternalLaunchSettings } from '@agor/core/config';
import type { Database } from '@agor/core/db';
import {
  createDatabase,
  eq,
  initializeDatabase,
  select,
  userExternalIdentities,
  users,
} from '@agor/core/db';
import type { InternalUser, User, UserID } from '@agor/core/types';
import jwt from 'jsonwebtoken';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createLaunchAuthService,
  createLaunchMemberProvisioner,
  createLaunchProjectionSerializer,
  createLaunchSessionRevalidator,
  type LaunchMemberProvisionResult,
} from './launch-auth.js';
import { createRefreshTokenService } from './refresh-token-service.js';

const ASSERTION_SECRET = 'test-member-lookup-secret';
const RUNTIME_JWT_SECRET = 'test-member-lookup-runtime-secret';
const ISSUER = 'https://issuer.example.test';
const EXCHANGE_URL = `${ISSUER}/exchange`;
const REVALIDATION_URL = `${ISSUER}/sessions/revalidate`;
const LOOKUP_URL = `${ISSUER}/members/lookup`;
const JWKS_URL = `${ISSUER}/.well-known/jwks.json`;
const MAX_LIFETIME_SECONDS = 30 * 24 * 60 * 60;
const SUBJECT = 'user:cloud-bri';

function cloudConfig(overrides: Partial<NonNullable<AgorConfig['external_launch']>> = {}) {
  return {
    database: { dialect: 'postgresql' as const },
    multi_tenancy: { mode: 'required_from_auth' as const, auth_claim: 'tenant_id' },
    identity: {
      user_lifecycle: 'external',
      role_authority: 'claims',
      local_auth: 'disabled',
      external: { provider: 'external_launch', provisioning: 'jit' },
    },
    execution: { allow_superadmin: true },
    external_launch: {
      enabled: true,
      exchange_url: EXCHANGE_URL,
      session_revalidation_url: REVALIDATION_URL,
      member_lookup_url: LOOKUP_URL,
      issuer: ISSUER,
      audience: 'runtime:test',
      provider_id: 'agor-cloud',
      dev_shared_secret: ASSERTION_SECRET,
      service_credential: 'cell-credential',
      allow_admin_roles: true,
      trust_verified_email_for_linking: true,
      ...overrides,
    },
  } as AgorConfig;
}

function claims(overrides: Record<string, unknown> = {}) {
  return {
    sub: SUBJECT,
    email: 'bri@example.com',
    email_verified: true,
    name: 'Bri',
    role: 'member',
    tenant_id: 'tenant-a',
    ...overrides,
  };
}

function sign(
  payload: Record<string, unknown>,
  { secret = ASSERTION_SECRET, audience = 'runtime:test' } = {}
) {
  return jwt.sign(payload, secret, {
    algorithm: 'HS256',
    expiresIn: '60s',
    issuer: ISSUER,
    audience,
  });
}

const lookupAssertion = (overrides: Record<string, unknown> = {}) =>
  sign(claims({ purpose: 'member_lookup', ...overrides }));

type Handler = (init: RequestInit) => Response | Promise<Response>;

function stubIssuer(handlers: { lookup?: Handler; exchange?: Handler; revalidate?: Handler }) {
  const fetchMock = vi.fn(async (url: string, init: RequestInit = {}) => {
    const handler =
      url === LOOKUP_URL
        ? handlers.lookup
        : url === EXCHANGE_URL
          ? handlers.exchange
          : url === REVALIDATION_URL
            ? handlers.revalidate
            : undefined;
    if (!handler) throw new Error(`unexpected fetch ${url}`);
    return handler(init);
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

function makeUsersService(db: Database) {
  return {
    async get(id: UserID): Promise<InternalUser> {
      const row = await select(db).from(users).where(eq(users.user_id, id)).one();
      if (!row) throw new Error('missing user');
      return {
        user_id: row.user_id as UserID,
        email: row.email,
        name: row.name ?? undefined,
        role: row.role as User['role'],
        onboarding_completed: row.onboarding_completed,
        must_change_password: row.must_change_password,
        credential_generation: row.credential_generation,
        tokens_valid_after: row.tokens_valid_after ? new Date(row.tokens_valid_after) : undefined,
        created_at: row.created_at,
      };
    },
  };
}

/** The `last_login_at` of a user's first stored external identity. */
function storedIdentityLoginAt(data: unknown): string | undefined {
  return (data as { external_identities?: Array<{ last_login_at: string }> } | null | undefined)
    ?.external_identities?.[0]?.last_login_at;
}

/** A fetch that only settles when its request is aborted. */
function stalled(init: RequestInit): Promise<Response> {
  return new Promise((_resolve, reject) => {
    init.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
  });
}

describe('gateway member lookup provisioner', () => {
  let db: Database;
  let dir: string;
  const invalidated = vi.fn();

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'agor-member-lookup-test-'));
    db = createDatabase({ url: `file:${join(dir, 'test.db')}` });
    await initializeDatabase(db);
    invalidated.mockReset();
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    rmSync(dir, { recursive: true, force: true });
  });

  function services(config = cloudConfig()) {
    const { settings, error } = resolveExternalLaunchSettings(config);
    if (error) throw new Error(error);
    const serializeProjection = createLaunchProjectionSerializer();
    const usersService = makeUsersService(db);
    const provision = createLaunchMemberProvisioner({
      db,
      config,
      provider: settings,
      serializeProjection,
      onAuthorizationInvalidated: invalidated,
    });
    if (!provision) throw new Error('provisioner not configured');
    const launch = createLaunchAuthService({
      db,
      config,
      provider: settings,
      jwtSecret: RUNTIME_JWT_SECRET,
      accessTokenTtl: '15m',
      refreshTokenTtl: MAX_LIFETIME_SECONDS,
      sessionMaxLifetimeSeconds: MAX_LIFETIME_SECONDS,
      usersService,
      serializeProjection,
    });
    const refresh = createRefreshTokenService({
      jwtSecret: RUNTIME_JWT_SECRET,
      accessTokenTtl: '15m',
      refreshTokenTtl: MAX_LIFETIME_SECONDS,
      sessionMaxLifetimeSeconds: MAX_LIFETIME_SECONDS,
      usersService,
      revalidateLaunchSession: createLaunchSessionRevalidator({
        db,
        config,
        provider: settings,
        serializeProjection,
      }),
    });
    const ask = (email = 'bri@example.com') =>
      provision({ tenantId: 'tenant-a', email, channelType: 'slack' });
    return { provision, ask, launch, refresh };
  }

  const allUsers = () => select(db).from(users).all();
  const allBindings = () => select(db).from(userExternalIdentities).all();

  it('IT-020: is not built without a lookup URL or with external launch disabled', () => {
    const fetchMock = stubIssuer({});
    for (const config of [
      cloudConfig({ member_lookup_url: undefined }),
      cloudConfig({ enabled: false }),
    ]) {
      const { settings, error } = resolveExternalLaunchSettings(config);
      expect(error).toBeUndefined();
      expect(
        createLaunchMemberProvisioner({
          db,
          config,
          provider: settings,
          serializeProjection: createLaunchProjectionSerializer(),
        })
      ).toBeUndefined();
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('IT-021: provisions the member from a verified assertion with the pinned request', async () => {
    const fetchMock = stubIssuer({ lookup: () => Response.json({ assertion: lookupAssertion() }) });
    const { ask } = services();

    const result = await ask();

    expect(result).toEqual({ outcome: 'provisioned', userId: expect.any(String) });
    const rows = await allUsers();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      user_id: result.outcome === 'provisioned' ? result.userId : '',
      email: 'bri@example.com',
      role: 'member',
    });
    expect(await allBindings()).toEqual([
      expect.objectContaining({
        user_id: rows[0]?.user_id,
        provider: 'agor-cloud',
        issuer: ISSUER,
        subject: SUBJECT,
      }),
    ]);

    expect(fetchMock).toHaveBeenCalledOnce();
    const [url, init = {}] = fetchMock.mock.calls[0] ?? [];
    expect(url).toBe(LOOKUP_URL);
    expect(init.method).toBe('POST');
    expect(init.redirect).toBe('error');
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer cell-credential');
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    expect(body).toEqual({
      email: 'bri@example.com',
      tenant_id: 'tenant-a',
      channel_type: 'slack',
      audience: 'runtime:test',
    });
    const contract = JSON.parse(
      readFileSync(new URL('./__fixtures__/member-lookup-request.json', import.meta.url), 'utf8')
    ) as { required: string[]; properties: Record<string, unknown> };
    expect(Object.keys(body).every((key) => key in contract.properties)).toBe(true);
    for (const required of contract.required) expect(body).toHaveProperty(required);
  });

  it('IT-021: echoes instance_id only when it is configured', async () => {
    const fetchMock = stubIssuer({
      lookup: () => Response.json({ assertion: lookupAssertion({ instance_id: 'instance-1' }) }),
    });
    const { ask } = services(cloudConfig({ instance_id: 'instance-1' }));
    await expect(ask()).resolves.toMatchObject({ outcome: 'provisioned' });
    expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toEqual({
      email: 'bri@example.com',
      tenant_id: 'tenant-a',
      channel_type: 'slack',
      audience: 'runtime:test',
      instance_id: 'instance-1',
    });
  });

  it('IT-022: a later console launch signs in the same account with the role from its claims', async () => {
    stubIssuer({
      lookup: () => Response.json({ assertion: lookupAssertion() }),
      exchange: () => Response.json({ assertion: sign(claims({ role: 'admin' })) }),
    });
    const { ask, launch } = services();
    const provisioned = await ask();
    if (provisioned.outcome !== 'provisioned') throw new Error('not provisioned');

    const signedIn = await launch.create({ launchCode: 'code' });

    expect(signedIn.user.user_id).toBe(provisioned.userId);
    const rows = await select(db).from(users).where(eq(users.email, 'bri@example.com')).all();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.role).toBe('admin');
  });

  it('IT-023: a refusal is not_member and writes nothing', async () => {
    stubIssuer({
      lookup: () => Response.json({ error: 'member_not_found' }, { status: 403 }),
    });
    const { ask } = services();
    await expect(ask()).resolves.toEqual({ outcome: 'not_member' });
    expect(await allUsers()).toEqual([]);
    expect(await allBindings()).toEqual([]);
  });

  it.each<[string, Handler, string]>([
    [
      'fetch rejects',
      () => {
        throw new TypeError('fetch failed');
      },
      'issuer_unavailable',
    ],
    ['500', () => new Response('boom', { status: 500 }), 'issuer_unavailable'],
    ['404', () => Response.json({ error: 'not_found' }, { status: 404 }), 'issuer_unavailable'],
    [
      '403 membership_inactive',
      () => Response.json({ error: 'membership_inactive' }, { status: 403 }),
      'issuer_unavailable',
    ],
    [
      '403 cell_exchange_credential_invalid',
      () => Response.json({ error: 'cell_exchange_credential_invalid' }, { status: 403 }),
      'issuer_unavailable',
    ],
    [
      'a redirect',
      () => new Response(null, { status: 302, headers: { location: `${ISSUER}/elsewhere` } }),
      'issuer_unavailable',
    ],
    ['200 with a non-JSON body', () => new Response('<html>', { status: 200 }), 'response_invalid'],
    ['200 {}', () => Response.json({}), 'response_invalid'],
    [
      '201 with a valid assertion',
      () => Response.json({ assertion: lookupAssertion() }, { status: 201 }),
      'issuer_unavailable',
    ],
  ])('IT-024: %s is unavailable and writes nothing', async (_case, lookup, reason) => {
    stubIssuer({ lookup });
    const { ask } = services();
    await expect(ask()).resolves.toEqual({ outcome: 'unavailable', reason });
    expect(await allUsers()).toEqual([]);
    expect(await allBindings()).toEqual([]);
  });

  it.each<[string, () => string, string]>([
    ['has no purpose', () => sign(claims()), 'assertion_rejected'],
    [
      'has the revalidation purpose',
      () => sign(claims({ purpose: 'session_revalidation' })),
      'assertion_rejected',
    ],
    [
      'has an unverified email',
      () => lookupAssertion({ email_verified: false }),
      'email_unverified',
    ],
    [
      'names another email',
      () => lookupAssertion({ email: 'other@example.com' }),
      'email_mismatch',
    ],
    ['carries another tenant', () => lookupAssertion({ tenant_id: 'tenant-b' }), 'tenant_mismatch'],
    [
      'is signed with another key',
      () => sign(claims({ purpose: 'member_lookup' }), { secret: 'another-secret' }),
      'assertion_rejected',
    ],
    [
      'has another audience',
      () => sign(claims({ purpose: 'member_lookup' }), { audience: 'runtime:other' }),
      'assertion_rejected',
    ],
  ])('IT-025: an assertion that %s is refused', async (_case, assertion, reason) => {
    stubIssuer({ lookup: () => Response.json({ assertion: assertion() }) });
    const { ask } = services();
    await expect(ask()).resolves.toEqual({ outcome: 'unavailable', reason });
    expect(await allUsers()).toEqual([]);
    expect(await allBindings()).toEqual([]);
  });

  it('IT-026: login and revalidation refuse a member lookup assertion', async () => {
    const handlers: { exchange: Handler; revalidate: Handler } = {
      exchange: () => Response.json({ assertion: lookupAssertion() }),
      revalidate: () => Response.json({ assertion: lookupAssertion() }),
    };
    stubIssuer(handlers);
    const { launch, refresh } = services();
    await expect(launch.create({ launchCode: 'code' })).rejects.toThrow(
      'Invalid one-time launch assertion purpose'
    );
    expect(await allUsers()).toEqual([]);

    handlers.exchange = () => Response.json({ assertion: sign(claims()) });
    const signedIn = await launch.create({ launchCode: 'code' });
    await expect(refresh.create({ refreshToken: signedIn.refreshToken })).rejects.toThrow(
      /Invalid or expired refresh token/
    );
    expect(vi.mocked(console.warn).mock.calls.map(([line]) => String(line))).toContain(
      '[auth.refresh] session_revalidation_failed reason=assertion_rejected'
    );
  });

  it('IT-027: an identity whose email changed is updated in place without a sign-in', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.parse('2026-12-01T10:00:00Z'));
    const handlers: { exchange: Handler; lookup: Handler } = {
      exchange: () => Response.json({ assertion: sign(claims({ email: 'old@example.com' })) }),
      lookup: () =>
        Response.json({ assertion: lookupAssertion({ email: 'new@example.com', role: 'admin' }) }),
    };
    stubIssuer(handlers);
    const { launch, ask } = services();
    const signedIn = await launch.create({ launchCode: 'code' });
    const [bindingBefore] = await allBindings();
    const [rowBefore] = await allUsers();
    const storedLoginAt = storedIdentityLoginAt(rowBefore?.data);
    expect(storedLoginAt).toBe('2026-12-01T10:00:00.000Z');

    vi.setSystemTime(Date.parse('2026-12-05T10:00:00Z'));
    await expect(ask('new@example.com')).resolves.toEqual({
      outcome: 'provisioned',
      userId: signedIn.user.user_id,
    });

    const rows = await allUsers();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      user_id: signedIn.user.user_id,
      email: 'new@example.com',
      role: 'admin',
    });
    expect(storedIdentityLoginAt(rows[0]?.data)).toBe(storedLoginAt);
    const [bindingAfter] = await allBindings();
    expect(bindingAfter?.last_login_at).toEqual(bindingBefore?.last_login_at);
    expect(invalidated).toHaveBeenCalledOnce();
    expect(invalidated).toHaveBeenCalledWith('tenant-a', signedIn.user.user_id);
  });

  it('IT-028: a taken execution home is projection_rejected and writes nothing for the subject', async () => {
    stubIssuer({
      exchange: () =>
        Response.json({
          assertion: sign(
            claims({ sub: 'user:cloud-other', email: 'other@example.com', unix_username: 'bri' })
          ),
        }),
      lookup: () => Response.json({ assertion: lookupAssertion({ unix_username: 'bri' }) }),
    });
    const { launch, ask } = services();
    const other = await launch.create({ launchCode: 'code' });

    await expect(ask()).resolves.toEqual({
      outcome: 'unavailable',
      reason: 'projection_rejected',
    });
    expect((await allUsers()).map((row) => row.user_id)).toEqual([other.user.user_id]);
    expect((await allBindings()).map((binding) => binding.subject)).toEqual(['user:cloud-other']);
  });

  it.each<[string, Record<string, unknown>]>([
    ['names another tenant', { tenant_id: 'tenant-b' }],
    ['carries no tenant claim', { tenant_id: undefined }],
  ])(
    'S-1: in static tenancy an assertion that %s is tenant_mismatch and writes nothing',
    async (_case, overrides) => {
      const staticConfig = {
        ...cloudConfig(),
        multi_tenancy: { mode: 'static', static_tenant_id: 'tenant-a' },
      } as AgorConfig;
      stubIssuer({ lookup: () => Response.json({ assertion: lookupAssertion(overrides) }) });
      const { ask } = services(staticConfig);
      await expect(ask()).resolves.toEqual({ outcome: 'unavailable', reason: 'tenant_mismatch' });
      expect(await allUsers()).toEqual([]);
      expect(await allBindings()).toEqual([]);
    }
  );

  it('S-1: in static tenancy an assertion for the static tenant provisions', async () => {
    const staticConfig = {
      ...cloudConfig(),
      multi_tenancy: { mode: 'static', static_tenant_id: 'tenant-a' },
    } as AgorConfig;
    stubIssuer({ lookup: () => Response.json({ assertion: lookupAssertion() }) });
    const { ask } = services(staticConfig);
    await expect(ask()).resolves.toMatchObject({ outcome: 'provisioned' });
  });

  describe('IT-029: one deadline over the issuer request and the key fetch', () => {
    const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'k1', use: 'sig', alg: 'RS256' };
    const rsaSign = (payload: Record<string, unknown>) =>
      jwt.sign(payload, privateKey, {
        algorithm: 'RS256',
        keyid: 'k1',
        expiresIn: '60s',
        issuer: ISSUER,
        audience: 'runtime:test',
      });
    const jwksConfig = (requestTimeoutMs: number) =>
      cloudConfig({
        dev_shared_secret: undefined,
        jwks_url: JWKS_URL,
        request_timeout_ms: requestTimeoutMs,
      });

    function stubWithJwks(handlers: { lookup?: Handler; exchange?: Handler; jwks: Handler }) {
      vi.stubGlobal(
        'fetch',
        vi.fn(async (url: string, init: RequestInit = {}) => {
          if (url === JWKS_URL) return handlers.jwks(init);
          if (url === LOOKUP_URL && handlers.lookup) return handlers.lookup(init);
          if (url === EXCHANGE_URL && handlers.exchange) return handlers.exchange(init);
          throw new Error(`unexpected fetch ${url}`);
        })
      );
    }

    function track<T>(promise: Promise<T>) {
      const state: { settled: boolean; value?: T; error?: unknown } = { settled: false };
      promise.then(
        (value) => {
          state.settled = true;
          state.value = value;
        },
        (error: unknown) => {
          state.settled = true;
          state.error = error;
        }
      );
      return state;
    }

    async function expectSettlesAt<T>(
      state: { settled: boolean; value?: T },
      atMs: number
    ): Promise<T | undefined> {
      await vi.advanceTimersByTimeAsync(atMs - 1);
      expect(state.settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(state.settled).toBe(true);
      return state.value;
    }

    it.each([
      [10_000, 5_000],
      [1_000, 1_000],
    ])(
      '(a) a stalled request with request_timeout_ms %i ends at %i ms',
      async (requestTimeoutMs, deadlineMs) => {
        vi.useFakeTimers();
        stubWithJwks({ lookup: stalled, jwks: () => Response.json({ keys: [jwk] }) });
        const { ask } = services(jwksConfig(requestTimeoutMs));
        const state = track(ask());
        await expect(expectSettlesAt(state, deadlineMs)).resolves.toEqual({
          outcome: 'unavailable',
          reason: 'issuer_unavailable',
        });
      }
    );

    it.each([
      ['(b) the request answers at once', 0],
      ['(c) the request answers after 3 000 ms', 3_000],
    ])(
      '%s and the key fetch stalls: unavailable at 5 000 ms from the start',
      async (_case, answerAfterMs) => {
        vi.useFakeTimers();
        const assertion = rsaSign(claims({ purpose: 'member_lookup' }));
        stubWithJwks({
          lookup: async () => {
            if (answerAfterMs) await new Promise((resolve) => setTimeout(resolve, answerAfterMs));
            return Response.json({ assertion });
          },
          jwks: stalled,
        });
        const { ask } = services(jwksConfig(10_000));
        const state = track<LaunchMemberProvisionResult>(ask());
        await expect(expectSettlesAt(state, 5_000)).resolves.toEqual({
          outcome: 'unavailable',
          reason: 'verification_key_unavailable',
        });
        expect(await allUsers()).toEqual([]);
        expect(await allBindings()).toEqual([]);
      }
    );

    it('S-7: a wall-clock step back while the request answers does not extend the deadline', async () => {
      vi.useFakeTimers();
      const assertion = rsaSign(claims({ purpose: 'member_lookup' }));
      stubWithJwks({
        lookup: async () => {
          await new Promise((resolve) => setTimeout(resolve, 1_000));
          vi.setSystemTime(Date.now() - 3_000);
          return Response.json({ assertion });
        },
        jwks: stalled,
      });
      const { ask } = services(jwksConfig(10_000));
      const state = track<LaunchMemberProvisionResult>(ask());
      await expect(expectSettlesAt(state, 5_000)).resolves.toEqual({
        outcome: 'unavailable',
        reason: 'verification_key_unavailable',
      });
    });

    it('S-10: a 200 whose body stalls until the deadline is issuer_unavailable', async () => {
      vi.useFakeTimers();
      stubWithJwks({
        lookup: (init) =>
          new Response(
            new ReadableStream({
              start(controller) {
                init.signal?.addEventListener('abort', () =>
                  controller.error(new DOMException('aborted', 'AbortError'))
                );
              },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          ),
        jwks: () => Response.json({ keys: [jwk] }),
      });
      const { ask } = services(jwksConfig(10_000));
      const state = track<LaunchMemberProvisionResult>(ask());
      await expect(expectSettlesAt(state, 5_000)).resolves.toEqual({
        outcome: 'unavailable',
        reason: 'issuer_unavailable',
      });
    });

    it('(d) a login with the same stalled key fetch still waits the full request_timeout_ms', async () => {
      vi.useFakeTimers();
      stubWithJwks({
        exchange: () => Response.json({ assertion: rsaSign(claims()) }),
        jwks: stalled,
      });
      const { launch } = services(jwksConfig(10_000));
      const state = track(launch.create({ launchCode: 'code' }));
      await expectSettlesAt(state, 10_000);
      expect(state).toMatchObject({ settled: true, error: expect.any(Error) });
    });
  });
});
