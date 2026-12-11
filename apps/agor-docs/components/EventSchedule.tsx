'use client';

import Link from 'next/link';
import { useEffect, useState } from 'react';
import {
  type AgorEvent,
  formatEventDate,
  formatEventDuration,
  formatEventTime,
  pastEvents,
  upcomingEvents,
} from '../lib/events';
import { EventRegistration } from './EventRegistration';
import styles from './Events.module.css';

/**
 * The site is a static export, so "now" on the server is the build time. Pages
 * render with that (so hydration matches), then re-check the clock in the
 * browser: an event that started after the last deploy moves to "Past" and
 * stops offering a registration form without waiting for a rebuild.
 */
function useNow(renderedAt: number): number {
  const [now, setNow] = useState(renderedAt);
  useEffect(() => setNow(Date.now()), []);
  return now;
}

/** Date, time and duration, shared by the listing cards and the event page. */
export function EventWhen({ event }: { event: AgorEvent }) {
  return (
    <p className={styles.when}>
      <time dateTime={event.startsAt}>
        {formatEventDate(event)} at {formatEventTime(event)}
      </time>
      <span aria-hidden="true"> · </span>
      <span>{formatEventDuration(event)}</span>
      <span aria-hidden="true"> · </span>
      <span>{event.location}</span>
    </p>
  );
}

function UpcomingCard({ event }: { event: AgorEvent }) {
  const href = `/events/${event.slug}`;
  return (
    <li className={styles.card}>
      <h3 className={styles.cardTitle}>
        <Link href={href}>{event.title}</Link>
      </h3>
      <EventWhen event={event} />
      <p className={styles.cardDescription}>{event.shortDescription}</p>
      <Link href={href} className={styles.cta} aria-label={`Register for ${event.title}`}>
        Register
      </Link>
    </li>
  );
}

function PastRow({ event }: { event: AgorEvent }) {
  return (
    <li className={styles.pastRow}>
      <div>
        <h3 className={styles.pastTitle}>
          <Link href={`/events/${event.slug}`}>{event.title}</Link>
        </h3>
        <p className={styles.pastDate}>
          <time dateTime={event.startsAt}>{formatEventDate(event)}</time>
        </p>
      </div>
      {event.videoUrl ? (
        <a
          href={event.videoUrl}
          className={styles.secondaryCta}
          target="_blank"
          rel="noopener noreferrer"
          aria-label={`Watch the recording of ${event.title} (opens in a new tab)`}
        >
          Watch the recording
        </a>
      ) : null}
    </li>
  );
}

/** Upcoming and past events for /events. */
export function EventLists({ renderedAt }: { renderedAt: number }) {
  const now = useNow(renderedAt);
  const upcoming = upcomingEvents(now);
  const past = pastEvents(now);

  return (
    <>
      <section className={styles.section} aria-labelledby="upcoming-events">
        <h2 id="upcoming-events" className={styles.sectionTitle}>
          Upcoming events
        </h2>
        {upcoming.length > 0 ? (
          <ul className={styles.cardList}>
            {upcoming.map((event) => (
              <UpcomingCard key={event.slug} event={event} />
            ))}
          </ul>
        ) : (
          <p className={styles.empty}>
            Nothing is scheduled right now. Check back soon, or{' '}
            <Link href="/contact">book time with the team</Link> if you'd like a walkthrough.
          </p>
        )}
      </section>
      {past.length > 0 ? (
        <section className={styles.section} aria-labelledby="past-events">
          <h2 id="past-events" className={styles.sectionTitle}>
            Past events
          </h2>
          <ul className={styles.pastList}>
            {past.map((event) => (
              <PastRow key={event.slug} event={event} />
            ))}
          </ul>
        </section>
      ) : null}
    </>
  );
}

/**
 * The registration block on an event page. Once the event starts, registration
 * closes; the note says so rather than "ended", since the event may still be
 * running.
 */
export function EventSignup({ event, renderedAt }: { event: AgorEvent; renderedAt: number }) {
  const now = useNow(renderedAt);
  const started = Date.parse(event.startsAt) <= now;

  if (!started) {
    return (
      <>
        <h2 className={styles.signupTitle}>Register</h2>
        <EventRegistration event={event} />
      </>
    );
  }

  return (
    <div>
      <h2 className={styles.signupTitle}>Registration is closed</h2>
      {event.videoUrl ? (
        <p>
          <a href={event.videoUrl} target="_blank" rel="noopener noreferrer">
            Watch the recording
          </a>{' '}
          (opens in a new tab), or see <Link href="/events">upcoming events</Link>.
        </p>
      ) : (
        <p>
          See <Link href="/events">upcoming events</Link> for the next one.
        </p>
      )}
    </div>
  );
}
