import Link from 'next/link';
import { type AgorEvent, eventParagraphs } from '../lib/events';
import { EventSignup, EventWhen } from './EventSchedule';
import styles from './Events.module.css';

/** One event page, /events/<slug> (app/(docs)/events/[slug]/page.tsx). */
export function EventDetail({ event }: { event: AgorEvent }) {
  return (
    <main id="nextra-skip-nav" className={styles.landingShell}>
      <div className={styles.inner}>
        <p className={styles.back}>
          <Link href="/events">All events</Link>
        </p>
        <div className={styles.detailGrid}>
          <article className={styles.detailBody}>
            <span className={styles.eyebrow}>Live on Zoom</span>
            <h1 className={styles.detailTitle}>{event.title}</h1>
            <EventWhen event={event} />
            {eventParagraphs(event).map((paragraph) => (
              <p key={paragraph} className={styles.paragraph}>
                {paragraph}
              </p>
            ))}
            {event.speakers && event.speakers.length > 0 ? (
              <section aria-labelledby="event-speakers">
                <h2 id="event-speakers" className={styles.speakersTitle}>
                  {event.speakers.length === 1 ? 'Speaker' : 'Speakers'}
                </h2>
                <ul className={styles.speakers}>
                  {event.speakers.map((speaker) => (
                    <li key={speaker.name}>
                      <span className={styles.speakerName}>{speaker.name}</span>
                      <span className={styles.speakerTitle}>{speaker.title}</span>
                    </li>
                  ))}
                </ul>
              </section>
            ) : null}
          </article>
          <section className={styles.signupCard} aria-label="Registration">
            <EventSignup event={event} renderedAt={Date.now()} />
          </section>
        </div>
      </div>
    </main>
  );
}
