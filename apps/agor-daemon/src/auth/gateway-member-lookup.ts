import type {
  LaunchMemberProvisioner,
  LaunchMemberProvisionResult,
  MemberLookupChannelType,
} from './launch-auth.js';

export type { LaunchMemberProvisionResult, MemberLookupChannelType };

/** How long a refusal or an outage answer is remembered per workspace and email. */
export const GATEWAY_MEMBER_LOOKUP_RETRY_MS = 60_000;
/** Issuer calls one workspace may make per fixed minute on this replica. */
export const GATEWAY_MEMBER_LOOKUP_MAX_PER_TENANT_PER_MINUTE = 30;
/** Evicting a remembered answer only costs one extra issuer call. */
export const GATEWAY_MEMBER_LOOKUP_MAX_TRACKED = 10_000;

const WINDOW_MS = 60_000;
const EMAIL_SHAPE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export type GatewayMemberLookup = (input: {
  tenantId: string | undefined;
  email: string;
  channelType: MemberLookupChannelType;
}) => Promise<LaunchMemberProvisionResult>;

interface RememberedAnswer {
  result: LaunchMemberProvisionResult;
  nextCheckAtMs: number;
}

/** Per-replica throttle over the provisioner: remembers negative answers, shares in-flight calls, caps calls per workspace; no I/O, no logs. */
export function createGatewayMemberLookup(options: {
  provision: LaunchMemberProvisioner;
  now?: () => number;
}): GatewayMemberLookup {
  const now = options.now ?? Date.now;
  const remembered = new Map<string, RememberedAnswer>();
  const inFlight = new Map<string, Promise<LaunchMemberProvisionResult>>();
  const windows = new Map<string, { startedAtMs: number; calls: number }>();

  const remember = (key: string, result: LaunchMemberProvisionResult) => {
    // Re-inserting keeps the Map ordered by last answer, so eviction takes the stalest key.
    remembered.delete(key);
    remembered.set(key, { result, nextCheckAtMs: now() + GATEWAY_MEMBER_LOOKUP_RETRY_MS });
    if (remembered.size > GATEWAY_MEMBER_LOOKUP_MAX_TRACKED) {
      remembered.delete(remembered.keys().next().value as string);
    }
  };

  // Fixed one-minute windows per tenant; returns false when the ceiling is reached.
  const takeCall = (tenantId: string): boolean => {
    const nowMs = now();
    const startedAtMs = nowMs - (nowMs % WINDOW_MS);
    const window = windows.get(tenantId);
    if (!window || window.startedAtMs !== startedAtMs) {
      windows.delete(tenantId);
      windows.set(tenantId, { startedAtMs, calls: 1 });
      if (windows.size > GATEWAY_MEMBER_LOOKUP_MAX_TRACKED) {
        windows.delete(windows.keys().next().value as string);
      }
      return true;
    }
    if (window.calls >= GATEWAY_MEMBER_LOOKUP_MAX_PER_TENANT_PER_MINUTE) return false;
    window.calls += 1;
    return true;
  };

  return async ({ tenantId, email, channelType }) => {
    if (!EMAIL_SHAPE.test(email)) return { outcome: 'not_member' };
    if (!tenantId) return { outcome: 'unavailable', reason: 'tenant_unavailable' };

    const key = `${tenantId}\0${email}`;
    const answer = remembered.get(key);
    if (answer && now() < answer.nextCheckAtMs) return answer.result;

    const pending = inFlight.get(key);
    if (pending) return pending;

    // Over the ceiling is not remembered, so the next message is evaluated afresh.
    if (!takeCall(tenantId)) return { outcome: 'unavailable', reason: 'rate_limited' };

    const call = options
      .provision({ tenantId, email, channelType })
      .then((result) => {
        if (result.outcome === 'provisioned') remembered.delete(key);
        else remember(key, result);
        return result;
      })
      .finally(() => inFlight.delete(key));
    inFlight.set(key, call);
    return call;
  };
}
