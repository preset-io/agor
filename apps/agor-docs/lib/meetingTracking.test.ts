// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { bookingListenerScript, trackMeetingOpen } from './meetingTracking';

const ORIGIN = 'https://meetings-na2.hubspot.com';
const SEND_TO = 'AW-1/label';

let listeners: Array<(event: MessageEvent) => void> = [];
let gtag: ReturnType<typeof vi.fn<(...args: unknown[]) => void>>;

/** Runs the inline script with addEventListener captured, so tests can post to it directly. */
function installListener() {
  const add = vi.spyOn(window, 'addEventListener').mockImplementation((type, listener) => {
    if (type === 'message') listeners.push(listener as (event: MessageEvent) => void);
  });
  // Runs the exact inline script the layout ships, in global scope.
  new Function(bookingListenerScript(ORIGIN, SEND_TO))();
  add.mockRestore();
}

function post(data: unknown, origin = ORIGIN) {
  for (const listener of listeners) listener(new MessageEvent('message', { data, origin }));
}

beforeEach(() => {
  listeners = [];
  gtag = vi.fn<(...args: unknown[]) => void>();
  window.gtag = gtag;
  window.dataLayer = [];
  window.__agorMeetingPlacement = undefined;
  (window as { __agorGtmLoaded?: boolean }).__agorGtmLoaded = undefined;
  installListener();
});

afterEach(() => {
  window.gtag = undefined;
});

describe('trackMeetingOpen', () => {
  it('sends the open to GA4 and the dataLayer and remembers the placement', () => {
    trackMeetingOpen('landing-hero');
    expect(gtag).toHaveBeenCalledWith('event', 'hubspot_meeting_open', {
      placement: 'landing-hero',
    });
    expect(window.dataLayer).toEqual([
      { event: 'hubspot_meeting_open', placement: 'landing-hero' },
    ]);
    expect(window.__agorMeetingPlacement).toBe('landing-hero');
  });
});

describe('bookingListenerScript', () => {
  it('sends a booking to GA4, the dataLayer and Google Ads with the last placement', () => {
    trackMeetingOpen('navbar');
    gtag.mockClear();
    window.dataLayer = [];

    post({ meetingBookSucceeded: true });

    const params = { form_name: 'agor_cloud_demo', placement: 'navbar' };
    expect(gtag).toHaveBeenCalledWith('event', 'hubspot_meeting_booked', params);
    expect(gtag).toHaveBeenCalledWith('event', 'conversion', { send_to: SEND_TO });
    expect(window.dataLayer).toEqual([{ event: 'hubspot_meeting_booked', ...params }]);
  });

  it('reports the Ads conversion even when Tag Manager loaded', () => {
    (window as { __agorGtmLoaded?: boolean }).__agorGtmLoaded = true;
    post({ meetingBookSucceeded: true });
    expect(gtag).toHaveBeenCalledWith('event', 'conversion', { send_to: SEND_TO });
  });

  it('sends a failed booking with its placement and no conversion', () => {
    trackMeetingOpen('cloud-page-final');
    gtag.mockClear();
    window.dataLayer = [];

    post({ meetingBookFailed: true });

    expect(gtag).toHaveBeenCalledTimes(1);
    expect(gtag).toHaveBeenCalledWith('event', 'hubspot_meeting_book_failed', {
      placement: 'cloud-page-final',
    });
    expect(window.dataLayer).toEqual([
      { event: 'hubspot_meeting_book_failed', placement: 'cloud-page-final' },
    ]);
  });

  it('falls back to an unknown placement', () => {
    post({ meetingBookSucceeded: true });
    expect(window.dataLayer).toEqual([
      { event: 'hubspot_meeting_booked', form_name: 'agor_cloud_demo', placement: 'unknown' },
    ]);
  });

  it('still fills the dataLayer without a Google tag', () => {
    window.gtag = undefined;
    post({ meetingBookSucceeded: true });
    expect(window.dataLayer).toHaveLength(1);
  });

  it('ignores other origins and unrelated messages', () => {
    post({ meetingBookSucceeded: true }, 'https://example.com');
    post('meetingBookSucceeded');
    post({ height: 600 });
    expect(gtag).not.toHaveBeenCalled();
    expect(window.dataLayer).toEqual([]);
  });
});
