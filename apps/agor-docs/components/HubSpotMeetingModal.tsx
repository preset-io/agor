'use client';

import { useEffect, useRef, useState } from 'react';
import { AGOR_CLOUD_DEMO_URL } from '../lib/links';
import { trackMeetingOpen } from '../lib/meetingTracking';
import styles from './HubSpotMeetingModal.module.css';

interface HubSpotMeetingModalProps {
  isOpen: boolean;
  onClose: () => void;
  /** Where the scheduler was opened from, e.g. `navbar` or `landing-hero`. */
  placement: string;
  /** Defaults to "Get setup help"; /cloud passes "Talk to us". */
  title?: string;
}

/** Shown above the calendar in the modal. */
export const SETUP_HELP_INTRO =
  'Bring one workflow you want help with. You’ll leave with a teammate working on it and a plan for the next ones.';

/**
 * Setup-help scheduler in a glass modal, instead of bouncing to the (Preset-branded) meetings.hubspot.com page. HubSpot's
 * official MeetingsEmbedCode.js just injects an iframe pointed at the
 * scheduler URL with ?embed=true — rendering that iframe directly makes
 * repeat opens deterministic (no loader-script re-scan). The calendar's
 * internals are HubSpot-rendered; we own everything around it.
 */
declare global {
  interface Window {
    dataLayer?: unknown[];
  }
}

/** Spinner-gated scheduler iframe, shared by the meeting modal and the
 * /get-started-with-agor page. */
export function MeetingEmbed({
  placement,
  label = 'Get setup help',
}: {
  placement: string;
  /** Names the calendar for assistive tech: "<label>: scheduling calendar". */
  label?: string;
}) {
  const [frameReady, setFrameReady] = useState(false);

  // "Opened" isn't something HubSpot's meeting embed reports back to us: the
  // meetings scheduler bundle only ever posts a consent-readiness handshake,
  // an iframe-resize notice, and a final booking success/failure (confirmed
  // by reading its shipped JS — see app/layout.tsx's booking-tracking
  // script). There's no "in progress" signal to latch onto either. So the
  // "opened the scheduler" moment is something we already know ourselves —
  // this component mounting IS that moment, in every context it's used.
  // The placement is remembered so the booking events in app/layout.tsx can
  // carry it (lib/meetingTracking.ts).
  useEffect(() => {
    trackMeetingOpen(placement);
  }, [placement]);

  return (
    <>
      {!frameReady && (
        <output className={styles.meetingLoading} aria-label="Loading scheduler">
          <span className={styles.meetingSpinner} aria-hidden="true" />
        </output>
      )}
      <iframe
        src={`${AGOR_CLOUD_DEMO_URL}?embed=true`}
        className={
          frameReady ? `${styles.meetingFrame} ${styles.meetingFrameReady}` : styles.meetingFrame
        }
        title={`${label}: scheduling calendar`}
        onLoad={() => setFrameReady(true)}
      />
    </>
  );
}

export function HubSpotMeetingModal({
  isOpen,
  onClose,
  placement,
  title = 'Get setup help',
}: HubSpotMeetingModalProps) {
  const closeButtonRef = useRef<HTMLButtonElement>(null);

  // Focus moves into the dialog so keyboard and screen-reader users land in
  // it, and goes back to whatever opened it on close. Keyed on isOpen alone:
  // callers pass an inline onClose, and re-running on every parent render
  // would keep pulling focus back to the close button.
  useEffect(() => {
    if (!isOpen) return;
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    closeButtonRef.current?.focus();
    return () => opener?.focus();
  }, [isOpen]);

  // Esc-to-close + lock background scroll while open.
  useEffect(() => {
    if (!isOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    document.addEventListener('keydown', onKey);
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.removeEventListener('keydown', onKey);
      document.body.style.overflow = prevOverflow;
    };
  }, [isOpen, onClose]);

  // Unmount when closed so each open gets a fresh iframe + spinner.
  if (!isOpen) return null;

  return (
    // No aria-hidden here: it would hide the dialog inside from assistive tech.
    <div className={styles.backdrop} onClick={onClose} role="presentation">
      <div
        className={`${styles.content} ${styles.contentWide}`}
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-label={title}
      >
        <button
          ref={closeButtonRef}
          type="button"
          className={styles.closeButton}
          onClick={onClose}
          aria-label="Close"
        >
          ✕
        </button>
        <h2 className={styles.title}>{title}</h2>
        <p className={styles.intro}>{SETUP_HELP_INTRO}</p>
        <MeetingEmbed placement={placement} label={title} />
      </div>
    </div>
  );
}
