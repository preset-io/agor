import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  adClickIds,
  type CloudCtaVariant,
  COMPACT_CTA_LABELS,
  cloudCtaFor,
  hubspotVisitorToken,
  isTeamSignupStatus,
  TEAM_SIGNUP_STATUS_URL,
  type TeamSignupStatus,
  TIER_CTA_LABELS,
} from './cloudCta';

const TOKEN = '0123456789abcdef0123456789abcdef';
const VARIANTS: CloudCtaVariant[] = ['console', 'waitlist', 'capacity', 'request_invite'];

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('TEAM_SIGNUP_STATUS_URL', () => {
  it('points at the console status API', () => {
    expect(TEAM_SIGNUP_STATUS_URL).toBe('https://console.agor.cloud/api/team-signup/status');
  });
});

describe('isTeamSignupStatus', () => {
  it.each(['available', 'invite_required', 'capacity_unavailable'])('accepts %s', (value) => {
    expect(isTeamSignupStatus(value)).toBe(true);
  });

  it.each([
    'unknown',
    'AVAILABLE',
    '',
    'toString',
    'hasOwnProperty',
    '__proto__',
    null,
    undefined,
    1,
    {},
  ])('rejects %s', (value) => {
    expect(isTeamSignupStatus(value)).toBe(false);
  });
});

describe('cloudCtaFor', () => {
  const cases: Array<{
    status: TeamSignupStatus | null;
    path: string;
    variant: CloudCtaVariant;
    label: string;
  }> = [
    { status: 'available', path: '/', variant: 'console', label: 'Get Agor Cloud' },
    {
      status: 'invite_required',
      path: '/request-invite',
      variant: 'waitlist',
      label: 'Join the Agor Cloud waitlist',
    },
    {
      status: 'capacity_unavailable',
      path: '/',
      variant: 'capacity',
      label: 'Sign up for Agor Cloud',
    },
    // Unknown status (loading, failed, unexpected body) goes to the
    // registration page; it never opens a form on this site.
    {
      status: null,
      path: '/request-invite',
      variant: 'request_invite',
      label: 'Sign up for Agor Cloud',
    },
  ];

  it.each(cases)('$status → $variant at $path', ({ status, path, variant, label }) => {
    const cta = cloudCtaFor(status, 'landing-hero');
    const url = new URL(cta.href);
    expect(url.origin).toBe('https://console.agor.cloud');
    expect(url.pathname).toBe(path);
    expect(cta.variant).toBe(variant);
    expect(cta.label).toBe(label);
  });

  it.each(cases)('tags the $variant link with UTM parameters', ({ status }) => {
    const url = new URL(cloudCtaFor(status, 'landing-hero').href);
    expect(Object.fromEntries(url.searchParams)).toEqual({
      utm_source: 'agor.live',
      utm_medium: 'referral',
      utm_campaign: 'agor-cloud-cta',
      utm_content: 'landing-hero',
    });
  });

  it('encodes the placement so it cannot add or override parameters', () => {
    const url = new URL(cloudCtaFor(null, 'a b&utm_source=evil#x').href);
    expect(url.searchParams.get('utm_content')).toBe('a b&utm_source=evil#x');
    expect(url.searchParams.getAll('utm_source')).toEqual(['agor.live']);
    expect(url.hash).toBe('');
  });

  it('returns a fresh object each call, leaving the shared table untouched', () => {
    const first = cloudCtaFor('available', 'one');
    first.href = 'mutated';
    expect(cloudCtaFor('available', 'two').href).toContain('utm_content=two');
  });
});

describe('label maps', () => {
  it.each([
    ['COMPACT_CTA_LABELS', COMPACT_CTA_LABELS],
    ['TIER_CTA_LABELS', TIER_CTA_LABELS],
  ])('%s has a non-empty label for every variant and nothing else', (_name, labels) => {
    expect(Object.keys(labels).sort()).toEqual([...VARIANTS].sort());
    for (const variant of VARIANTS) expect(labels[variant].trim()).not.toBe('');
  });
});

describe('hubspotVisitorToken', () => {
  function withCookie(cookie: string) {
    vi.stubGlobal('document', { cookie });
  }

  it('reads a well-formed token from anywhere in the cookie string', () => {
    withCookie(`a=1; hubspotutk=${TOKEN}; b=2`);
    expect(hubspotVisitorToken()).toBe(TOKEN);
    withCookie(`hubspotutk=${TOKEN}`);
    expect(hubspotVisitorToken()).toBe(TOKEN);
  });

  it.each([
    ['no cookie', ''],
    ['other cookies only', 'a=1; b=2'],
    ['a cookie whose name only ends in hubspotutk', `xhubspotutk=${TOKEN}`],
    ['too short', 'hubspotutk=abc123'],
    ['uppercase hex', `hubspotutk=${TOKEN.toUpperCase()}`],
    ['injected characters', `hubspotutk=${TOKEN}%26x%3D1`],
  ])('returns null for %s', (_name, cookie) => {
    withCookie(cookie);
    expect(hubspotVisitorToken()).toBeNull();
  });
});

describe('adClickIds', () => {
  function withSearch(search: string) {
    vi.stubGlobal('window', { location: { search } });
  }

  it('picks up every Google Ads click id present', () => {
    withSearch('?gclid=g1&gbraid=b1&wbraid=w1&utm_source=x');
    expect(adClickIds()).toEqual({ gclid: 'g1', gbraid: 'b1', wbraid: 'w1' });
  });

  it('skips missing and empty ids', () => {
    withSearch('?gclid=&wbraid=w1');
    expect(adClickIds()).toEqual({ wbraid: 'w1' });
    withSearch('');
    expect(adClickIds()).toEqual({});
  });
});
