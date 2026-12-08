import { trackEvent } from './analytics';

/**
 * Tracking for the HubSpot meeting scheduler ("Get setup help" / "Talk to
 * us"). Every opener passes a `placement` slug, named like the Cloud CTA's
 * (navbar, landing-hero, board-page-hero, landing-final-cta, ...), so GA4 can
 * attribute opens and bookings to the button that started them.
 *
 * The scheduler is a cross-origin iframe that only reports the final booking
 * result (see bookingListenerScript), so the placement is remembered on
 * window when the scheduler opens and read back when the booking lands.
 */

declare global {
  interface Window {
    /** Placement of the most recently opened scheduler. */
    __agorMeetingPlacement?: string;
  }
}

/** Reports that a scheduler opened, and remembers where it was opened from. */
export function trackMeetingOpen(placement: string): void {
  window.__agorMeetingPlacement = placement;
  trackEvent('hubspot_meeting_open', { placement });
}

/**
 * Inline-script body (no tags) for app/layout.tsx: listens for HubSpot's
 * booking result and sends `hubspot_meeting_booked` / `hubspot_meeting_book_failed`
 * to GA4 (gtag) and the dataLayer, with the last placement. A successful
 * booking also reports the Google Ads demo conversion through the site's own
 * Google tag, whether or not Tag Manager loaded; Consent Mode decides what
 * it may store. The matching Tag Manager conversion tag must stay paused or
 * removed, or bookings count twice (README, "Google Ads conversions").
 */
export function bookingListenerScript(meetingOrigin: string, adsSendTo: string): string {
  return `(function () {
  function send(name, params) {
    if (window.gtag) window.gtag('event', name, params);
    window.dataLayer = window.dataLayer || [];
    var entry = { event: name };
    for (var key in params) entry[key] = params[key];
    window.dataLayer.push(entry);
  }
  window.addEventListener('message', function (event) {
    if (event.origin !== ${JSON.stringify(meetingOrigin)}) return;
    var payload = event.data;
    if (!payload || typeof payload !== 'object') return;
    var placement = window.__agorMeetingPlacement || 'unknown';
    if (payload.meetingBookSucceeded) {
      send('hubspot_meeting_booked', { form_name: 'agor_cloud_demo', placement: placement });
      if (window.gtag) window.gtag('event', 'conversion', { send_to: ${JSON.stringify(adsSendTo)} });
    } else if (payload.meetingBookFailed) {
      send('hubspot_meeting_book_failed', { placement: placement });
    }
  });
})();`;
}
