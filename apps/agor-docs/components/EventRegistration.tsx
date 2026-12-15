'use client';

import Link from 'next/link';
import { useEffect, useRef, useState } from 'react';
import { trackEvent, trackLinkedInConversion } from '../lib/analytics';
import {
  AGOR_EVENTS_FORM_ID,
  type AgorEvent,
  HUBSPOT_FORMS_EMBED_SRC,
  HUBSPOT_PORTAL_ID,
  HUBSPOT_REGION,
  isRegistrationOpen,
} from '../lib/events';
import styles from './Events.module.css';

/** The slice of HubSpot's forms embed API (embed/v2.js) used here. */
interface HubSpotFormOptions {
  region: string;
  portalId: string;
  formId: string;
  target: string;
  /** '' turns off HubSpot's stylesheet; Events.module.css styles the form instead. */
  css?: string;
  cssRequired?: string;
  onFormReady?: (form: unknown) => void;
  onFormSubmitted?: (form: unknown) => void;
}

declare global {
  interface Window {
    hbspt?: { forms: { create: (options: HubSpotFormOptions) => void } };
  }
}

const SCRIPT_ID = 'hs-forms-embed';

/**
 * The one hidden field the form can't work without: the HubSpot workflow reads
 * it to pick the Zoom webinar. `event_slug` and `source_page` are optional.
 */
export const REQUIRED_HIDDEN_FIELD = 'zoom_webinar_id';

/** GA4/GTM event for a completed registration. Never carries what was typed. */
export const EVENT_REGISTERED_EVENT = 'event_registration';

/**
 * How long to wait for the form before giving up. Ad blockers commonly block
 * HubSpot's script outright, and a spinner with no timeout would spin forever.
 */
export const FORM_LOAD_TIMEOUT_MS = 15_000;

/**
 * Per-event label for analytics, so registrations for different events can be
 * told apart in reports (the form GUID is the same for all of them). Sent as a
 * parameter: GA4 event names can't contain spaces or punctuation.
 */
export function registrationFormName(event: AgorEvent): string {
  return `Event registration - ${event.title}`;
}

/**
 * HubSpot hands onFormReady a jQuery-wrapped form when the page has jQuery and
 * a plain element otherwise; accept both.
 */
function formElement(form: unknown): HTMLFormElement | null {
  if (form instanceof HTMLFormElement) return form;
  const first = (form as { [index: number]: unknown } | null)?.[0];
  return first instanceof HTMLFormElement ? first : null;
}

/**
 * Fills a hidden field on the HubSpot form. A field missing from the form
 * (renamed or deleted in HubSpot) is skipped here; onFormReady checks the
 * required `zoom_webinar_id` separately before calling this.
 */
function setHiddenField(form: HTMLFormElement, name: string, value: string) {
  const input = form.querySelector<HTMLInputElement>(`input[name="${name}"]`);
  if (!input) return;
  input.value = value;
  input.dispatchEvent(new Event('input', { bubbles: true }));
  input.dispatchEvent(new Event('change', { bubbles: true }));
}

/** Loads embed/v2.js once per page; resolves when window.hbspt is ready. */
function loadFormsScript(): Promise<void> {
  if (window.hbspt) return Promise.resolve();
  return new Promise((resolve, reject) => {
    let script = document.getElementById(SCRIPT_ID) as HTMLScriptElement | null;
    if (!script) {
      script = document.createElement('script');
      script.id = SCRIPT_ID;
      script.src = HUBSPOT_FORMS_EMBED_SRC;
      script.async = true;
      document.head.appendChild(script);
    }
    script.addEventListener('load', () => (window.hbspt ? resolve() : reject()), { once: true });
    script.addEventListener('error', () => reject(), { once: true });
  });
}

/**
 * Registration for one event, through the shared HubSpot form (see
 * lib/events.ts). The form's hidden `zoom_webinar_id` and `event_slug` fields
 * are filled from the event entry, so a HubSpot workflow can register the
 * contact into the right Zoom webinar.
 *
 * `zoom_webinar_id` is required: if the rendered form doesn't have it (say it
 * was renamed in HubSpot), the form is removed and the contact fallback shows
 * instead, with a console.error naming the field. `event_slug` and
 * `source_page` are optional and skipped silently when missing.
 *
 * Lessons carried over from preset.io's production HubSpot embed:
 * - One form per mount: the target id is fixed for the component's lifetime
 *   and `created` guards hbspt.forms.create against effect re-runs. Preset
 *   once rebuilt the id on every render and got duplicate forms.
 * - Track on onFormSubmitted (after the POST), never onFormSubmit (before
 *   it): acting before the request is sent can cancel it.
 * - The spinner gives up after FORM_LOAD_TIMEOUT_MS (ad blockers).
 * - `source_page` is set explicitly; HubSpot's auto-detected page value is
 *   unreliable in embeds.
 * - This portal is in NA2: region 'na2' and the js-na2 embed script. Preset's
 *   embed uses the default region, so don't copy that part.
 *
 * Until both the shared form and the event's webinar exist, this renders a
 * "Registration opens soon" note instead of a form that would go nowhere.
 */
export function EventRegistration({ event }: { event: AgorEvent }) {
  const open = isRegistrationOpen(event, AGOR_EVENTS_FORM_ID);
  const created = useRef(false);
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading');
  // Fixed for the component's lifetime so a re-render can't target a new node.
  const targetId = useRef(`event-registration-${event.slug}`).current;
  const formName = registrationFormName(event);
  const { slug, zoomWebinarId, linkedInConversionId } = event;

  useEffect(() => {
    // Strict mode runs effects twice in development; create the form once.
    if (!open || created.current) return;
    created.current = true;
    loadFormsScript()
      .then(() => {
        window.hbspt?.forms.create({
          region: HUBSPOT_REGION,
          portalId: HUBSPOT_PORTAL_ID,
          formId: AGOR_EVENTS_FORM_ID,
          target: `#${targetId}`,
          css: '',
          cssRequired: '',
          onFormReady: (form) => {
            const target = document.getElementById(targetId);
            const element = formElement(form) ?? target?.querySelector('form') ?? null;
            // The HubSpot workflow keys entirely off zoom_webinar_id. Without it
            // a submission would never reach the webinar, so take the form down
            // and show the contact fallback instead of a form that goes nowhere.
            if (!element?.querySelector(`input[name="${REQUIRED_HIDDEN_FIELD}"]`)) {
              console.error(
                `Event registration: the HubSpot form has no "${REQUIRED_HIDDEN_FIELD}" field; hiding the form.`
              );
              element?.remove();
              target?.replaceChildren();
              setStatus('error');
              return;
            }
            setHiddenField(element, REQUIRED_HIDDEN_FIELD, zoomWebinarId ?? '');
            // Optional: skipped silently if renamed or removed in HubSpot.
            setHiddenField(element, 'event_slug', slug);
            setHiddenField(element, 'source_page', window.location.pathname);
            setStatus('ready');
          },
          onFormSubmitted: () => {
            trackEvent(EVENT_REGISTERED_EVENT, {
              form_name: formName,
              event_slug: slug,
            });
            // Lets LinkedIn ads count registrants (there is no thank-you page).
            // Per event; an event without its own conversion reports nothing.
            if (linkedInConversionId) trackLinkedInConversion(linkedInConversionId);
          },
        });
      })
      .catch(() => setStatus('error'));
  }, [open, targetId, slug, zoomWebinarId, linkedInConversionId, formName]);

  // Give up on the spinner if the form never arrives. Kept apart from the
  // create effect so strict mode's re-run can't drop the timer. A form that
  // turns up late still replaces the error (onFormReady sets 'ready').
  useEffect(() => {
    if (!open || status !== 'loading') return;
    const timer = window.setTimeout(
      () => setStatus((current) => (current === 'loading' ? 'error' : current)),
      FORM_LOAD_TIMEOUT_MS
    );
    return () => window.clearTimeout(timer);
  }, [open, status]);

  if (!open) {
    return (
      <div className={styles.registrationNote}>
        <p className={styles.registrationNoteTitle}>Registration opens soon</p>
        <p>
          Check back here for the sign-up form. If you have a question you'd like us to cover,{' '}
          <Link href="/contact">get in touch</Link>.
        </p>
      </div>
    );
  }

  return (
    <div className={styles.registrationForm}>
      {status === 'loading' && (
        <output className={styles.formLoading} aria-label="Loading registration form">
          <span className={styles.formSpinner} aria-hidden="true" />
        </output>
      )}
      {status === 'error' && (
        <p className={styles.registrationNote} role="alert">
          The registration form didn't load. Try reloading the page, or{' '}
          <Link href="/contact">contact us</Link> and we'll sign you up.
        </p>
      )}
      {/* Hidden on error so a late or misconfigured form can't be submitted. */}
      <div id={targetId} hidden={status === 'error'} />
    </div>
  );
}
