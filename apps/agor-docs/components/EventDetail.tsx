import Link from 'next/link';
import { type AgorEvent, eventBlocks } from '../lib/events';
import { EventSignup, EventWhenLive } from './EventSchedule';
import styles from './Events.module.css';

/** One event page, /events/<slug> (app/(docs)/events/[slug]/page.tsx). */
export function EventDetail({ event }: { event: AgorEvent }) {
  // Build time in the static export; both client parts re-check in the browser.
  const renderedAt = Date.now();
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
            <EventWhenLive event={event} renderedAt={renderedAt} />
            {eventBlocks(event).map((block) =>
              block.type === 'list' ? (
                <ul key={block.items.join('\n')} className={styles.descriptionList}>
                  {block.items.map((item) => (
                    <li key={item}>{item}</li>
                  ))}
                </ul>
              ) : (
                <p key={block.text} className={styles.paragraph}>
                  {block.text}
                </p>
              )
            )}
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
            <EventSignup event={event} renderedAt={renderedAt} />
          </section>
        </div>
      </div>
    </main>
  );
}
