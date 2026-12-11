import type { UserID } from '@agor/core/types';
import { describe, expect, it, vi } from 'vitest';
import {
  createGatewayMemberLookup,
  GATEWAY_MEMBER_LOOKUP_MAX_TRACKED,
  GATEWAY_MEMBER_LOOKUP_RETRY_MS,
} from './gateway-member-lookup.js';
import type { LaunchMemberProvisioner, LaunchMemberProvisionResult } from './launch-auth.js';

function harness(answer: (email: string) => LaunchMemberProvisionResult) {
  let nowMs = 0;
  const provision = vi.fn<LaunchMemberProvisioner>(async ({ email }) => answer(email));
  const lookup = createGatewayMemberLookup({ provision, now: () => nowMs });
  const ask = (tenantId: string | undefined, email: string) =>
    lookup({ tenantId, email, channelType: 'slack' });
  return {
    provision,
    ask,
    setNow: (value: number) => {
      nowMs = value;
    },
  };
}

const notMember = (): LaunchMemberProvisionResult => ({ outcome: 'not_member' });

describe('gateway member lookup throttle', () => {
  it('UT-012: remembers a refusal per workspace and email for 60 seconds', async () => {
    const { provision, ask, setNow } = harness(notMember);
    for (const at of [0, 10_000, 30_000, 50_000, 59_999]) {
      setNow(at);
      await expect(ask('t1', 'x@example.com')).resolves.toEqual({ outcome: 'not_member' });
    }
    expect(provision).toHaveBeenCalledOnce();

    setNow(GATEWAY_MEMBER_LOOKUP_RETRY_MS);
    await expect(ask('t1', 'x@example.com')).resolves.toEqual({ outcome: 'not_member' });
    expect(provision).toHaveBeenCalledTimes(2);
  });

  it('UT-013: remembers an outage for 60 seconds but never a provisioning', async () => {
    const unavailable = harness(() => ({ outcome: 'unavailable', reason: 'issuer_unavailable' }));
    await unavailable.ask('t1', 'x@example.com');
    unavailable.setNow(59_999);
    await expect(unavailable.ask('t1', 'x@example.com')).resolves.toEqual({
      outcome: 'unavailable',
      reason: 'issuer_unavailable',
    });
    expect(unavailable.provision).toHaveBeenCalledOnce();
    unavailable.setNow(60_000);
    await unavailable.ask('t1', 'x@example.com');
    expect(unavailable.provision).toHaveBeenCalledTimes(2);

    const userId = '019fd900-0000-7000-8000-000000000001' as UserID;
    const provisioned = harness(() => ({ outcome: 'provisioned', userId }));
    await expect(provisioned.ask('t1', 'x@example.com')).resolves.toEqual({
      outcome: 'provisioned',
      userId,
    });
    await provisioned.ask('t1', 'x@example.com');
    expect(provisioned.provision).toHaveBeenCalledTimes(2);
  });

  it('UT-014: shares one in-flight call for the same workspace and email', async () => {
    let release: (result: LaunchMemberProvisionResult) => void = () => undefined;
    const provision = vi.fn<LaunchMemberProvisioner>(
      () =>
        new Promise((resolve) => {
          release = resolve;
        })
    );
    const lookup = createGatewayMemberLookup({ provision, now: () => 0 });
    const first = lookup({ tenantId: 't1', email: 'x@example.com', channelType: 'slack' });
    const second = lookup({ tenantId: 't1', email: 'x@example.com', channelType: 'teams' });
    expect(provision).toHaveBeenCalledOnce();
    const userId = '019fd900-0000-7000-8000-000000000002' as UserID;
    release({ outcome: 'provisioned', userId });
    await expect(Promise.all([first, second])).resolves.toEqual([
      { outcome: 'provisioned', userId },
      { outcome: 'provisioned', userId },
    ]);
  });

  it('UT-015: caps issuer calls per workspace per minute without remembering the cap', async () => {
    const { provision, ask, setNow } = harness(notMember);
    setNow(1_000);
    const emails = Array.from({ length: 30 }, (_, index) => `member-${index}@example.com`);
    for (const email of emails) {
      await expect(ask('t1', email)).resolves.toEqual({ outcome: 'not_member' });
    }
    expect(provision).toHaveBeenCalledTimes(30);

    const rateLimited = { outcome: 'unavailable', reason: 'rate_limited' };
    await expect(ask('t1', 'late@example.com')).resolves.toEqual(rateLimited);
    setNow(20_000);
    await expect(ask('t1', 'late@example.com')).resolves.toEqual(rateLimited);
    expect(provision).toHaveBeenCalledTimes(30);

    // Remembered answers neither call nor count.
    for (const email of emails) {
      await expect(ask('t1', email)).resolves.toEqual({ outcome: 'not_member' });
    }
    expect(provision).toHaveBeenCalledTimes(30);

    // Another workspace has its own allowance and its own remembered answers.
    await expect(ask('t2', 'member-0@example.com')).resolves.toEqual({ outcome: 'not_member' });
    expect(provision).toHaveBeenCalledTimes(31);
    expect(provision).toHaveBeenLastCalledWith({
      tenantId: 't2',
      email: 'member-0@example.com',
      channelType: 'slack',
    });

    // The next minute reopens the allowance although 60 s have not passed since the cap.
    setNow(60_000);
    await expect(ask('t1', 'late@example.com')).resolves.toEqual({ outcome: 'not_member' });
    expect(provision).toHaveBeenCalledTimes(32);
    expect(provision).toHaveBeenLastCalledWith({
      tenantId: 't1',
      email: 'late@example.com',
      channelType: 'slack',
    });
  });

  it("S-6: other workspaces' traffic in the same minute never resets a workspace's ceiling", async () => {
    const { provision, ask, setNow } = harness(notMember);
    setNow(1_000);
    for (let index = 0; index < 30; index += 1) await ask('t1', `member-${index}@example.com`);
    const rateLimited = { outcome: 'unavailable', reason: 'rate_limited' };
    await expect(ask('t1', 'late@example.com')).resolves.toEqual(rateLimited);

    for (let index = 0; index < GATEWAY_MEMBER_LOOKUP_MAX_TRACKED; index += 1) {
      await ask(`other-${index}`, 'x@example.com');
    }
    expect(provision).toHaveBeenCalledTimes(30 + GATEWAY_MEMBER_LOOKUP_MAX_TRACKED);

    await expect(ask('t1', 'later@example.com')).resolves.toEqual(rateLimited);
    expect(provision).toHaveBeenCalledTimes(30 + GATEWAY_MEMBER_LOOKUP_MAX_TRACKED);
  });

  it('UT-016: screens non-email values and a missing workspace without a call', async () => {
    const { provision, ask } = harness(notMember);
    await expect(ask('t1', 'not-an-email')).resolves.toEqual({ outcome: 'not_member' });
    await expect(ask(undefined, 'x@example.com')).resolves.toEqual({
      outcome: 'unavailable',
      reason: 'tenant_unavailable',
    });
    expect(provision).not.toHaveBeenCalled();
  });

  it('UT-017: bounds remembered answers and asks the stalest key again', async () => {
    const { provision, ask, setNow } = harness(notMember);
    // One workspace per key so the per-workspace ceiling never applies.
    const tenantFor = (index: number) => `t${index}`;
    for (let index = 0; index <= GATEWAY_MEMBER_LOOKUP_MAX_TRACKED; index += 1) {
      setNow(index);
      await ask(tenantFor(index), `member-${index}@example.com`);
    }
    expect(provision).toHaveBeenCalledTimes(GATEWAY_MEMBER_LOOKUP_MAX_TRACKED + 1);

    setNow(GATEWAY_MEMBER_LOOKUP_MAX_TRACKED + 1);
    await ask(tenantFor(1), 'member-1@example.com');
    expect(provision).toHaveBeenCalledTimes(GATEWAY_MEMBER_LOOKUP_MAX_TRACKED + 1);
    await ask(tenantFor(0), 'member-0@example.com');
    expect(provision).toHaveBeenCalledTimes(GATEWAY_MEMBER_LOOKUP_MAX_TRACKED + 2);
  });
});
