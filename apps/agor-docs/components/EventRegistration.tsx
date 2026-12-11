'use client';

import Link from 'next/link';
import { useEffect, useRef, useState } from 'react';
import { trackEvent } from '../lib/analytics';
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
  onFormReady?: (form: unknown) => void;
  onFormSubmitted?: (form: unknown) => void;
}

declare global {
  interface Window {
    hbspt?: { forms: { create: (options: HubSpotFormOptions) => void } };
  }
}

const SCRIPT_ID = 'hs-forms-embed';

/** GA4/GTM event for a completed registration. Never carries what was typed. */
export const EVENT_REGISTERED_EVENT = 'event_registration';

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
 * (renamed or deleted in HubSpot) is skipped rather than breaking the embed.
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
 * Until both the shared form and the event's webinar exist, this renders a
 * "Registration opens soon" note instead of a form that would go nowhere.
 */
export function EventRegistration({ event }: { event: AgorEvent }) {
  const open = isRegistrationOpen(event, AGOR_EVENTS_FORM_ID);
  const created = useRef(false);
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading');
  const targetId = `event-registration-${event.slug}`;
  const { slug, zoomWebinarId } = event;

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
          onFormReady: (form) => {
            const element = formElement(form);
            if (element) {
              setHiddenField(element, 'zoom_webinar_id', zoomWebinarId ?? '');
              setHiddenField(element, 'event_slug', slug);
            }
            setStatus('ready');
          },
          onFormSubmitted: () => {
            trackEvent(EVENT_REGISTERED_EVENT, {
              form_name: 'agor_event_registration',
              event_slug: slug,
            });
          },
        });
      })
      .catch(() => setStatus('error'));
  }, [open, targetId, slug, zoomWebinarId]);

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
      <div id={targetId} />
    </div>
  );
}
