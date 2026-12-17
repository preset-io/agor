// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { COMPACT_CTA_LABELS, TEAM_SIGNUP_STATUS_URL, TIER_CTA_LABELS } from '../lib/cloudCta';

const TOKEN = '0123456789abcdef0123456789abcdef';
const fetchMock = vi.fn<typeof fetch>();

/** CloudCtaLink caches the status request per page load, so each test gets a fresh module. */
async function loadCloudCtaLink() {
  vi.resetModules();
  return (await import('./CloudCtaLink')).CloudCtaLink;
}

function respondWith(body: unknown, init: ResponseInit = { status: 200 }) {
  fetchMock.mockResolvedValue(new Response(JSON.stringify(body), init));
}

/** Lets the status request and the state update after it settle. */
async function settle() {
  await act(async () => {
    for (let i = 0; i < 5; i++) await Promise.resolve();
  });
}

function link(name?: string | RegExp) {
  return screen.getByRole('link', name ? { name } : undefined) as HTMLAnchorElement;
}

function dataLayerEvents(name: string) {
  return (window.dataLayer ?? []).filter(
    (entry): entry is Record<string, string> =>
      typeof entry === 'object' && entry !== null && (entry as { event?: string }).event === name
  );
}

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
  window.dataLayer = [];
  window.history.replaceState(null, '', '/');
  // biome-ignore lint/suspicious/noDocumentCookie: resetting jsdom's cookie jar between tests.
  document.cookie = 'hubspotutk=; expires=Thu, 01 Jan 1970 00:00:00 GMT';
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('CloudCtaLink by gate status', () => {
  it.each([
    ['available', 'Get Agor Cloud', '/', 'console'],
    ['invite_required', 'Join the Agor Cloud waitlist', '/request-invite', 'waitlist'],
    ['capacity_unavailable', 'Sign up for Agor Cloud', '/', 'capacity'],
  ])('%s links to %s', async (status, label, path, variant) => {
    respondWith({ status });
    const CloudCtaLink = await loadCloudCtaLink();
    render(<CloudCtaLink placement="landing-hero" />);
    await settle();

    const url = new URL(link(label).href);
    expect(url.origin + url.pathname).toBe(`https://console.agor.cloud${path}`);
    expect(url.searchParams.get('utm_content')).toBe('landing-hero');
    expect(dataLayerEvents('agor_cloud_cta_status')).toEqual([
      { event: 'agor_cloud_cta_status', cloud_signup_status: status, cloud_cta_variant: variant },
    ]);
  });

  it('asks the console status API once, with a timeout signal', async () => {
    respondWith({ status: 'available' });
    const CloudCtaLink = await loadCloudCtaLink();
    render(<CloudCtaLink placement="landing-hero" />);
    await settle();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(TEAM_SIGNUP_STATUS_URL);
    expect(init?.signal).toBeInstanceOf(AbortSignal);
  });

  it('shares one request and one status report across every CTA on the page', async () => {
    respondWith({ status: 'invite_required' });
    const CloudCtaLink = await loadCloudCtaLink();
    render(
      <>
        <CloudCtaLink placement="navbar" compact />
        <CloudCtaLink placement="landing-hero" labels={TIER_CTA_LABELS} />
        <CloudCtaLink placement="footer" />
      </>
    );
    await settle();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(dataLayerEvents('agor_cloud_cta_status')).toHaveLength(1);
    const contents = screen.getAllByRole('link').map((a) => new URL((a as HTMLAnchorElement).href));
    expect(contents.map((url) => url.searchParams.get('utm_content'))).toEqual([
      'navbar',
      'landing-hero',
      'footer',
    ]);
    expect(contents.every((url) => url.pathname === '/request-invite')).toBe(true);
  });
});

describe('CloudCtaLink when the status is unknown', () => {
  it('links to the registration page while the request is still in flight', async () => {
    fetchMock.mockReturnValue(new Promise(() => {}));
    const CloudCtaLink = await loadCloudCtaLink();
    render(<CloudCtaLink placement="landing-hero" />);

    const url = new URL(link('Sign up for Agor Cloud').href);
    expect(url.origin + url.pathname).toBe('https://console.agor.cloud/request-invite');
    expect(dataLayerEvents('agor_cloud_cta_status')).toEqual([]);
  });

  it.each([
    ['the request fails', () => fetchMock.mockRejectedValue(new TypeError('Failed to fetch'))],
    [
      'the request times out',
      () => fetchMock.mockRejectedValue(new DOMException('timed out', 'TimeoutError')),
    ],
    ['the API returns an error', () => respondWith({ error: 'nope' }, { status: 500 })],
    [
      'the body is not JSON',
      () => fetchMock.mockResolvedValue(new Response('<html>', { status: 200 })),
    ],
    ['the body has no status', () => respondWith({})],
    ['the body is null', () => respondWith(null)],
    ['the status is unrecognised', () => respondWith({ status: 'closed' })],
    ['the status is an inherited property name', () => respondWith({ status: 'toString' })],
  ])('links to the registration page when %s', async (_name, arrange) => {
    arrange();
    const CloudCtaLink = await loadCloudCtaLink();
    render(<CloudCtaLink placement="landing-hero" />);
    await settle();

    const url = new URL(link('Sign up for Agor Cloud').href);
    expect(url.origin + url.pathname).toBe('https://console.agor.cloud/request-invite');
    expect(dataLayerEvents('agor_cloud_cta_status')).toEqual([
      {
        event: 'agor_cloud_cta_status',
        cloud_signup_status: 'unknown',
        cloud_cta_variant: 'request_invite',
      },
    ]);
  });

  it('follows the link on click instead of opening a form', async () => {
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'));
    const CloudCtaLink = await loadCloudCtaLink();
    render(<CloudCtaLink placement="landing-hero" />);
    await settle();

    const notCancelled = fireEvent.click(link());
    expect(notCancelled).toBe(true);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(dataLayerEvents('agor_cloud_cta_click')).toEqual([
      {
        event: 'agor_cloud_cta_click',
        source_page: 'landing-hero',
        cloud_signup_status: 'unknown',
        cloud_cta_variant: 'request_invite',
      },
    ]);
  });
});

describe('CloudCtaLink labels', () => {
  it.each([
    ['available', 'console'],
    ['invite_required', 'waitlist'],
    ['capacity_unavailable', 'capacity'],
    [null, 'request_invite'],
  ] as const)('uses the compact and tier labels for %s', async (status, variant) => {
    if (status) respondWith({ status });
    else fetchMock.mockRejectedValue(new TypeError('Failed to fetch'));
    const CloudCtaLink = await loadCloudCtaLink();
    render(
      <>
        <CloudCtaLink placement="navbar" compact />
        <CloudCtaLink placement="hero" labels={TIER_CTA_LABELS} />
        <CloudCtaLink placement="both" compact labels={TIER_CTA_LABELS} />
      </>
    );
    await settle();

    expect(screen.getAllByRole('link').map((a) => a.textContent)).toEqual([
      COMPACT_CTA_LABELS[variant],
      TIER_CTA_LABELS[variant],
      // An explicit label map wins over `compact`.
      TIER_CTA_LABELS[variant],
    ]);
  });

  it('passes className through to the link', async () => {
    respondWith({ status: 'available' });
    const CloudCtaLink = await loadCloudCtaLink();
    render(<CloudCtaLink placement="hero" className="homePrimary" />);
    await settle();
    expect(link().className).toBe('homePrimary');
  });
});

describe('CloudCtaLink click attribution', () => {
  it('reports the click with the shown status and variant', async () => {
    respondWith({ status: 'available' });
    const CloudCtaLink = await loadCloudCtaLink();
    render(<CloudCtaLink placement="landing-hero" />);
    await settle();

    fireEvent.click(link());
    expect(dataLayerEvents('agor_cloud_cta_click')).toEqual([
      {
        event: 'agor_cloud_cta_click',
        source_page: 'landing-hero',
        cloud_signup_status: 'available',
        cloud_cta_variant: 'console',
      },
    ]);
  });

  it('adds the HubSpot visitor token and Google Ads click ids at click time', async () => {
    window.history.replaceState(null, '', '/?gclid=g1&wbraid=w1');
    respondWith({ status: 'available' });
    const CloudCtaLink = await loadCloudCtaLink();
    render(<CloudCtaLink placement="landing-hero" />);
    await settle();
    // HubSpot sets its cookie after hydration, so it only exists by click time.
    // biome-ignore lint/suspicious/noDocumentCookie: simulating HubSpot's tracking cookie.
    document.cookie = `hubspotutk=${TOKEN}`;

    fireEvent.click(link());
    const url = new URL(link().href);
    expect(url.searchParams.get('hutk')).toBe(TOKEN);
    expect(url.searchParams.get('gclid')).toBe('g1');
    expect(url.searchParams.get('wbraid')).toBe('w1');
    expect(url.searchParams.get('utm_content')).toBe('landing-hero');
  });

  it('adds them to the unknown-status registration link too', async () => {
    window.history.replaceState(null, '', '/?gbraid=b1');
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'));
    const CloudCtaLink = await loadCloudCtaLink();
    render(<CloudCtaLink placement="landing-hero" />);
    await settle();
    // biome-ignore lint/suspicious/noDocumentCookie: simulating HubSpot's tracking cookie.
    document.cookie = `hubspotutk=${TOKEN}`;

    fireEvent.click(link());
    const url = new URL(link().href);
    expect(url.pathname).toBe('/request-invite');
    expect(url.searchParams.get('hutk')).toBe(TOKEN);
    expect(url.searchParams.get('gbraid')).toBe('b1');
  });

  it('leaves the link alone when there is nothing to add', async () => {
    respondWith({ status: 'available' });
    const CloudCtaLink = await loadCloudCtaLink();
    render(<CloudCtaLink placement="landing-hero" />);
    await settle();
    const before = link().href;

    fireEvent.click(link());
    expect(link().href).toBe(before);
  });

  it('ignores a malformed HubSpot token', async () => {
    respondWith({ status: 'available' });
    const CloudCtaLink = await loadCloudCtaLink();
    render(<CloudCtaLink placement="landing-hero" />);
    await settle();
    // biome-ignore lint/suspicious/noDocumentCookie: simulating a tampered cookie.
    document.cookie = 'hubspotutk=not-a-token';

    fireEvent.click(link());
    expect(new URL(link().href).searchParams.has('hutk')).toBe(false);
  });
});

describe('CloudCtaLink ?cloud_status override', () => {
  it.each([
    ['available', 'Get Agor Cloud'],
    ['invite_required', 'Join the Agor Cloud waitlist'],
    ['capacity_unavailable', 'Sign up for Agor Cloud'],
    ['error', 'Sign up for Agor Cloud'],
  ])('forces %s outside production without calling the API', async (forced, label) => {
    window.history.replaceState(null, '', `/?cloud_status=${forced}`);
    const CloudCtaLink = await loadCloudCtaLink();
    render(<CloudCtaLink placement="hero" />);
    await settle();

    expect(fetchMock).not.toHaveBeenCalled();
    expect(link(label)).toBeTruthy();
  });

  it('ignores an unrecognised override and asks the API', async () => {
    window.history.replaceState(null, '', '/?cloud_status=bogus');
    respondWith({ status: 'available' });
    const CloudCtaLink = await loadCloudCtaLink();
    render(<CloudCtaLink placement="hero" />);
    await settle();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(link('Get Agor Cloud')).toBeTruthy();
  });

  it('is ignored in production', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    window.history.replaceState(null, '', '/?cloud_status=available');
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'));
    const CloudCtaLink = await loadCloudCtaLink();
    render(<CloudCtaLink placement="hero" />);
    await settle();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(link('Sign up for Agor Cloud')).toBeTruthy();
  });
});
