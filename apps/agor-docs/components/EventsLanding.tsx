import { EventLists } from './EventSchedule';
import styles from './Events.module.css';
import { YouTubeFacade } from './YouTubeFacade';

// Demo teaser shown beside the hero: https://youtu.be/C5WzhcBhh-o
const TEASER_VIDEO_ID = 'C5WzhcBhh-o';
const TEASER_VIDEO_TITLE = 'Agor Demo: Meet an AI Teammate for Your Whole Team';

// /events listing (content/events.mdx). The registry is lib/events.ts; the
// upcoming/past split happens in EventLists so it can re-check the clock in
// the browser after a static build.
export function EventsLanding() {
  return (
    // <main> with Nextra's skip-nav id; the "full" layout provides no main
    // landmark of its own, so this is the page's only one.
    <main id="nextra-skip-nav" className={styles.landingShell}>
      <div className={styles.inner}>
        <div className={styles.heroSplit}>
          <header className={styles.hero}>
            <span className={styles.eyebrow}>Events</span>
            <h1>See Agor live</h1>
            <p className={styles.sub}>
              Watch the Agor team demo Agor live, then ask your questions. Bring the problems you'd
              like agents to take on.
            </p>
          </header>
          <figure className={styles.heroVideo}>
            <YouTubeFacade videoId={TEASER_VIDEO_ID} title={TEASER_VIDEO_TITLE} />
            <figcaption className={styles.heroVideoCaption}>
              A 2-minute preview of the live demo
            </figcaption>
          </figure>
        </div>
        <EventLists renderedAt={Date.now()} />
      </div>
    </main>
  );
}
