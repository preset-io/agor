declare global {
  interface Window {
    /** LinkedIn Insight Tag, loaded by agor.live's Tag Manager container. */
    lintrk?: (action: 'track', data: { conversion_id: number }) => void;
  }
}

/**
 * Sends one event to GA4 (gtag) and GTM (dataLayer). Configure GTM not to
 * forward these same events to GA4, or they count twice.
 */
export function trackEvent(name: string, params: Record<string, string>): void {
  window.gtag?.('event', name, params);
  window.dataLayer = window.dataLayer || [];
  window.dataLayer.push({ event: name, ...params });
}

/**
 * Reports a conversion to LinkedIn through the Insight Tag. Skipped silently
 * when the tag isn't on the page (blocked, or not loaded yet).
 */
export function trackLinkedInConversion(conversionId: number): void {
  window.lintrk?.('track', { conversion_id: conversionId });
}
