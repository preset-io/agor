import Link from 'next/link';
import { SETUP_OFFER } from '../lib/setupOffer';
import styles from './GetStartedLanding.module.css';
import { MeetingEmbed } from './HubSpotMeetingModal';
import { ROSTER } from './landing/roster';
import { RedirectTo } from './RedirectTo';

const STEPS = [
  {
    title: 'Bring a workflow',
    body: 'Pick one piece of recurring work your team wants help with, like a weekly report, a request queue, or a review step.',
  },
  {
    title: 'We set up a teammate on it with you',
    body: 'We build it together on Agor Cloud, so your team knows how it works and how to change it.',
  },
  {
    title: 'You leave with it running',
    body: 'The teammate is working on your workflow when the call ends, and you have a plan for the next ones.',
  },
];

// Business roles first. Names come from the roster, so a renamed or removed
// teammate fails the build instead of shipping a dead link.
const STARTERS: { id: string; job: string; summary: string }[] = [
  {
    id: 'milchick',
    job: 'Chief of staff',
    summary: 'A chief-of-staff orchestrator that works in Slack, with a nightly run.',
  },
  {
    id: 'blake',
    job: 'Deal desk',
    summary: 'Reviews order forms and checks CRM records against what the customer signed.',
  },
  {
    id: 'saul',
    job: 'Legal, contracts, redlines',
    summary: 'Works on contracts and redlines in Slack. It doesn’t give legal advice.',
  },
  {
    id: 'wendy',
    job: 'Competitive intel',
    summary: 'Scans the market every day and writes a Monday briefing.',
  },
  {
    id: 'hodor',
    job: 'PM',
    summary: 'Runs standups, triages issues, and keeps the project board in step with open work.',
  },
];

function starter(id: string) {
  const member = ROSTER.find((m) => m.id === id);
  if (!member) throw new Error(`GetStartedLanding: no roster member "${id}"`);
  // Only teammates with a listing have an anchor on /agent-roster.
  return { name: member.name, href: member.story ? `/agent-roster#${id}` : '/agent-roster' };
}

/**
 * /get-started-with-agor: the free setup-call offer, linked from the hero's
 * "How it works" and the docs callouts. The scheduler is the same HubSpot embed
 * the modal uses, rendered inline. Once the offer ends (SETUP_OFFER.active is
 * false), the page redirects to /contact.
 */
export function GetStartedLanding() {
  if (!SETUP_OFFER.active) return <RedirectTo href="/contact" />;
  return (
    // <main> with Nextra's skip-nav id; the "full" layout provides no main
    // landmark of its own, so this is the page's only one.
    <main id="nextra-skip-nav" className={styles.landingShell}>
      <div className={styles.inner}>
        <div className={styles.hero}>
          <h1>Set up your team’s first AI teammate with us</h1>
          <p className={styles.sub}>
            For teams that want to fast-track human and agentic work, together.
          </p>
        </div>

        <div id="schedule" className={styles.schedulerCard}>
          <p className={styles.schedulerIntro}>{SETUP_OFFER.intro}</p>
          <MeetingEmbed label={SETUP_OFFER.title} />
        </div>

        <section className={styles.section} aria-labelledby="on-the-call">
          <h2 id="on-the-call">What happens on the call</h2>
          <ol className={styles.steps}>
            {STEPS.map((step) => (
              <li key={step.title}>
                <h3>{step.title}</h3>
                <p>{step.body}</p>
              </li>
            ))}
          </ol>
        </section>

        <section className={styles.section} aria-labelledby="teammates-to-start-with">
          <h2 id="teammates-to-start-with">Teammates to start with</h2>
          <p className={styles.sectionIntro}>
            These run on Preset’s own Agor instance. Each one is a starting point you shape to your
            team’s work.
          </p>
          <ul className={styles.starters}>
            {STARTERS.map(({ id, job, summary }) => {
              const { name, href } = starter(id);
              return (
                <li key={id}>
                  <Link href={href}>
                    <span className={styles.starterJob}>{job}</span>
                    <span className={styles.starterName}>{name}</span>
                    <span className={styles.starterSummary}>{summary}</span>
                  </Link>
                </li>
              );
            })}
          </ul>
          <p className={styles.sectionFoot}>
            <Link href="/agent-roster">See the full agent roster</Link>
          </p>
        </section>

        <section className={styles.section} aria-labelledby="setup-help-faq">
          <h2 id="setup-help-faq">Questions</h2>
          <dl className={styles.faq}>
            <div>
              <dt>Is it free?</dt>
              <dd>The call and the setup help are free. Model and API usage is not included.</dd>
            </div>
            <div>
              <dt>Who should join?</dt>
              <dd>The person who owns the workflow, and whoever would approve trying it.</dd>
            </div>
            <div>
              <dt>What do I need ready for the call?</dt>
              <dd>
                Administrative systems access for any systems involved in the workflow you want to
                work with and a paid ChatGPT or Claude subscription.
              </dd>
            </div>
            <div>
              <dt>Agor Cloud or Community Edition?</dt>
              <dd>
                We set up on <Link href="/cloud">Agor Cloud</Link> during the call. If you’d rather
                self-host Community Edition, the{' '}
                <Link href="/guide/getting-started">self-hosting docs</Link> are there after.
              </dd>
            </div>
            <div>
              <dt>What happens after?</dt>
              <dd>
                Keep going on your own, or <a href="#schedule">book another setup call</a> when you
                want help with the next one.
              </dd>
            </div>
          </dl>
        </section>
      </div>
    </main>
  );
}
