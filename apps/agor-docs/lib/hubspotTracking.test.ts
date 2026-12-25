import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import { hubspotMeetingTrackingScript } from './hubspotTracking';

const MEETING_ORIGIN = 'https://meetings-na2.hubspot.com';

/** Runs an inline script against a fake window; returns its message dispatcher. */
function run(script: string, { gtm = false }: { gtm?: boolean } = {}) {
  const listeners: Array<(event: { origin: string; data: unknown }) => void> = [];
  const gtag: unknown[][] = [];
  const window = {
    dataLayer: [] as unknown[],
    __agorGtmLoaded: gtm,
    gtag: (...args: unknown[]) => {
      gtag.push(args);
    },
    addEventListener: (_type: string, listener: (typeof listeners)[number]) => {
      listeners.push(listener);
    },
  };
  runInNewContext(script, { window });
  const post = (data: unknown, origin = 'https://agor.live') => {
    for (const listener of listeners) listener({ origin, data });
  };
  // gtag args come from another realm; normalize so toEqual compares plain data.
  const sent = () => JSON.parse(JSON.stringify(gtag)) as unknown[][];
  return { window, post, sent };
}

describe('hubspotMeetingTrackingScript', () => {
  it('sends demo_booked to GA4 only for a booking from the scheduler origin', () => {
    const { window, post, sent } = run(hubspotMeetingTrackingScript(MEETING_ORIGIN), {
      gtm: true,
    });
    post({ meetingBookSucceeded: true }, 'https://evil.example');
    expect(sent()).toEqual([]);
    post({ meetingBookSucceeded: true }, MEETING_ORIGIN);
    expect(sent()).toEqual([['event', 'demo_booked', { form_name: 'agor_cloud_demo' }]]);
    expect(window.dataLayer).toEqual([
      { event: 'hubspot_meeting_booked', form_name: 'agor_cloud_demo' },
    ]);
  });

  it('reports a failed booking to GTM only', () => {
    const { window, post, sent } = run(hubspotMeetingTrackingScript(MEETING_ORIGIN));
    post({ meetingBookFailed: true }, MEETING_ORIGIN);
    expect(sent()).toEqual([]);
    expect(window.dataLayer).toEqual([{ event: 'hubspot_meeting_book_failed' }]);
  });
});
