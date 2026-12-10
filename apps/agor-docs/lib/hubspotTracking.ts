import { ADS_CONVERSIONS, adsConversionSnippet } from './consent';

/**
 * Inline listener for the "Book a demo" HubSpot scheduler (rendered by
 * app/layout.tsx). A booking goes to two places:
 *
 * - GA4, directly through gtag, so it works without Tag Manager (which loads
 *   only with marketing consent) and lands in the same property as
 *   console.agor.cloud's events.
 * - Tag Manager's dataLayer, unchanged, for its Google Ads conversion triggers.
 *   The container has no GA4 tags, so nothing is counted twice.
 *
 * Parameters never carry what the visitor typed: only the form name.
 */

/** GA4 event for a booked demo. */
export const DEMO_BOOKED_EVENT = 'demo_booked';

/**
 * The scheduler is a cross-origin iframe that posts only a consent handshake,
 * a resize notice and a final `{meetingBookSucceeded}` / `{meetingBookFailed}`
 * (confirmed in its shipped bundle), so only the booking outcome is reported
 * here; MeetingEmbed reports the open. Origin-checked: another site posts it.
 */
export function hubspotMeetingTrackingScript(meetingOrigin: string): string {
  return `(function () {
  window.addEventListener('message', function (event) {
    if (event.origin !== ${JSON.stringify(meetingOrigin)}) {
      return;
    }
    var payload = event.data;
    if (!payload || typeof payload !== 'object') {
      return;
    }
    window.dataLayer = window.dataLayer || [];
    if (payload.meetingBookSucceeded) {
      if (window.gtag)
        window.gtag('event', ${JSON.stringify(DEMO_BOOKED_EVENT)}, { form_name: 'agor_cloud_demo' });
      window.dataLayer.push({
        event: 'hubspot_meeting_booked',
        form_name: 'agor_cloud_demo',
      });
      ${adsConversionSnippet(ADS_CONVERSIONS.demo)}
    } else if (payload.meetingBookFailed) {
      window.dataLayer.push({ event: 'hubspot_meeting_book_failed' });
    }
  });
})();`;
}
