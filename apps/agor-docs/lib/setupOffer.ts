/**
 * The free setup-call offer, in one place. The homepage hero, the scheduler
 * modal, /get-started-with-agor (copy and meta description), and the docs
 * callouts all read from here.
 *
 * To end the offer, set `active` to false: the hero block and the docs callouts
 * disappear, and /get-started-with-agor redirects to /contact.
 */
export const SETUP_OFFER = {
  active: true,
  href: '/get-started-with-agor',
  heroLine:
    'Let us get you up and running. Book a time and we’ll set up your first AI teammate with you, free.',
  cta: 'Book a setup call',
  /** Scheduler modal title, and the calendar's accessible name. */
  title: 'Let us get you up and running',
  /** Shown above the calendar in the modal and on /get-started-with-agor. */
  intro:
    'Bring one workflow you want help with. You’ll leave with a teammate working on it and a plan for the next ones.',
  metaDescription:
    "Book a free setup call. Bring one workflow and we'll set up your first AI teammate on it with you on Agor Cloud.",
  /** Docs callouts, keyed by placement: text before and after the link. */
  callouts: {
    'docs-first-teammate': {
      before: 'Want a hand with your first teammate? ',
      after: " and we'll set one up with you, free.",
    },
    'docs-getting-started': {
      before: 'Prefer to start with help? ',
      after: " and we'll get your first AI teammate running with you, free.",
    },
  },
  /** Link text inside the docs callouts (starts the sentence). */
  calloutLink: 'Book a setup call',
} as const;

export type SetupOfferPlacement = keyof typeof SETUP_OFFER.callouts;
