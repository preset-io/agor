import { EventLists } from './EventSchedule';
import styles from './Events.module.css';

// /events listing (content/events.mdx). The registry is lib/events.ts; the
// upcoming/past split happens in EventLists so it can re-check the clock in
// the browser after a static build.
export function EventsLanding() {
  return (
    // <main> with Nextra's skip-nav id; the "full" layout provides no main
    // landmark of its own, so this is the page's only one.
    <main id="nextra-skip-nav" className={styles.landingShell}>
      <div className={styles.inner}>
        <header className={styles.hero}>
          <span className={styles.eyebrow}>Events</span>
          <h1>See Agor live</h1>
          <p className={styles.sub}>
            Join the Agor team online for a live walkthrough and open Q&amp;A. Bring your questions
            and the problems you'd like agents to take on.
          </p>
        </header>
        <EventLists renderedAt={Date.now()} />
      </div>
    </main>
  );
}
