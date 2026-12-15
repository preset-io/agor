/**
 * The single source of truth for agor.live events (/events and
 * /events/<slug>).
 *
 * Every event registers through ONE shared HubSpot form
 * (AGOR_EVENTS_FORM_ID). The form carries two hidden fields, `zoom_webinar_id`
 * and `event_slug`, which EventRegistration fills from the event entry below;
 * a HubSpot workflow then reads `zoom_webinar_id` to register the contact into
 * the right Zoom webinar. preset.io clones a form per event instead; keeping
 * the per-event data here means adding an event is one entry in AGOR_EVENTS
 * and nothing in HubSpot changes.
 */

/** HubSpot portal and region; same portal as the tracking code in CookieConsent. */
export const HUBSPOT_PORTAL_ID = '246818610';
export const HUBSPOT_REGION = 'na2';
export const HUBSPOT_FORMS_EMBED_SRC = 'https://js-na2.hsforms.net/forms/embed/v2.js';

/**
 * GUID of the shared event registration form in HubSpot portal 246818610.
 * It carries the hidden fields `zoom_webinar_id`, `event_slug` and
 * `source_page`. An event still shows "Registration opens soon" until it
 * also has a zoomWebinarId.
 */
export const AGOR_EVENTS_FORM_ID = '3bf20c00-283a-4e09-b4e2-6a2ed3ebd1a8';

/** Event times are shown in Pacific time, labelled "PT". */
export const EVENT_TIME_ZONE = 'America/Los_Angeles';

export interface EventSpeaker {
  name: string;
  title: string;
}

export interface AgorEvent {
  /** URL segment: /events/<slug>. Include the date, since titles repeat. */
  slug: string;
  title: string;
  /** One or two sentences for the listing card and meta description. */
  shortDescription: string;
  /**
   * Plain text; blank lines separate paragraphs. A paragraph whose lines all
   * start with "- " is shown as a bulleted list.
   */
  longDescription: string;
  /** ISO 8601 with an explicit UTC offset, e.g. 2027-01-15T12:00:00-08:00. */
  startsAt: string;
  durationMinutes: number;
  location: string;
  /**
   * The Zoom webinar the HubSpot workflow registers people into (11 digits).
   * Registration stays closed on the page until this is set.
   */
  zoomWebinarId?: string;
  /**
   * This event's LinkedIn conversion (Agor's LinkedIn ad account 557691219),
   * fired once per successful registration so LinkedIn ads can count
   * registrants. Each event has its own, so one event's signups are never
   * counted as another's. Leave unset and no LinkedIn conversion fires.
   */
  linkedInConversionId?: number;
  /** Recording link for past events. */
  videoUrl?: string;
  speakers?: EventSpeaker[];
}

export const AGOR_EVENTS: readonly AgorEvent[] = [
  {
    slug: 'agor-live-demo-jan-2027',
    title: 'Agor Live Demo',
    shortDescription:
      'A live demo of AI teammates doing real work for a team in Slack, with time for your questions.',
    longDescription: [
      "We'll start with AI teammates already at work in Slack, shared by a whole team, then show how they were set up and how to keep them useful over time.",
      "Bring your own use cases and we'll talk them through, and stay on after we wrap if there's more to ask. This is for anyone curious about Agor who wants to see it working before trying it themselves.",
    ].join('\n\n'),
    startsAt: '2027-01-15T12:00:00-08:00',
    durationMinutes: 30,
    location: 'Zoom (online)',
    zoomWebinarId: '83143876422',
    // "Agor Live Demo registration" (event-specific, category Register event).
    linkedInConversionId: 33043722,
  },
  {
    slug: 'agor-live-demo-deep-dive-jan-2027',
    title: 'Agor Live Demo: Deep Dive',
    shortDescription:
      "A longer session on building and running AI teammates in Agor: how to scope a teammate, connect it to your team's tools, and manage it once people start relying on it.",
    longDescription: [
      "The January 15 demo shows AI teammates at work in Slack. This session spends more time on how they're built and how to keep them useful after launch.",
      "We'll cover:",
      [
        '- Agent modeling: choosing the right scope for a teammate, what your first one should be, and what it should have access to',
        '- Setup: creating a teammate, connecting it to the tools your team already uses through MCP, and the workflow behind a teammate that several people rely on',
        '- Management: onboarding a new teammate, giving it a home channel in Slack, weekly reports, and expanding its responsibilities over time',
      ].join('\n'),
    ].join('\n\n'),
    startsAt: '2027-01-22T12:00:00-08:00',
    durationMinutes: 45,
    location: 'Zoom (online)',
    zoomWebinarId: '89342390499',
    // PLACEHOLDER: linkedInConversionId is deliberately unset until Anna sends
    // this event's own conversion ID from LinkedIn Campaign Manager. Until then
    // no LinkedIn conversion fires for this event. Do not reuse 33043722 (the
    // January 15 conversion), or deep dive signups would count as that event's.
  },
];

function startTime(event: AgorEvent): number {
  return Date.parse(event.startsAt);
}

/**
 * When the event ends, in ms: start plus duration. An event without a usable
 * duration ends when it starts. Everything that decides whether an event is
 * over (listing, registration) goes through this.
 */
export function eventEndTime(event: AgorEvent): number {
  const minutes = event.durationMinutes;
  const duration = Number.isFinite(minutes) && minutes > 0 ? minutes * 60_000 : 0;
  return startTime(event) + duration;
}

/** When the event ends, as a Date (structured data). */
export function eventEndsAt(event: AgorEvent): Date {
  return new Date(eventEndTime(event));
}

/** Whether the event is running: started, not yet ended. */
export function isEventHappening(event: AgorEvent, now: Date | number = Date.now()): boolean {
  const at = Number(now);
  return startTime(event) <= at && at < eventEndTime(event);
}

/**
 * Events that haven't ended yet, soonest first. An event stays here (and keeps
 * registration open) while it runs, so people can still join.
 */
export function upcomingEvents(
  now: Date | number = Date.now(),
  events: readonly AgorEvent[] = AGOR_EVENTS
): AgorEvent[] {
  const at = Number(now);
  return events.filter((e) => eventEndTime(e) > at).sort((a, b) => startTime(a) - startTime(b));
}

/** Events that have ended, most recent first. */
export function pastEvents(
  now: Date | number = Date.now(),
  events: readonly AgorEvent[] = AGOR_EVENTS
): AgorEvent[] {
  const at = Number(now);
  return events.filter((e) => eventEndTime(e) <= at).sort((a, b) => startTime(b) - startTime(a));
}

export function getEvent(
  slug: string,
  events: readonly AgorEvent[] = AGOR_EVENTS
): AgorEvent | undefined {
  return events.find((e) => e.slug === slug);
}

/**
 * Whether the page can show a working form: it needs both the shared HubSpot
 * form and this event's Zoom webinar, or registrations would go nowhere.
 * Callers pass AGOR_EVENTS_FORM_ID.
 */
export function isRegistrationOpen(event: AgorEvent, formId: string): boolean {
  return Boolean(formId && event.zoomWebinarId);
}

/** "Friday, January 15, 2027", in Pacific time. */
export function formatEventDate(event: AgorEvent): string {
  return new Intl.DateTimeFormat('en-US', {
    timeZone: EVENT_TIME_ZONE,
    weekday: 'long',
    month: 'long',
    day: 'numeric',
    year: 'numeric',
  }).format(new Date(event.startsAt));
}

/** "12:00 PM PT". */
export function formatEventTime(event: AgorEvent): string {
  const time = new Intl.DateTimeFormat('en-US', {
    timeZone: EVENT_TIME_ZONE,
    hour: 'numeric',
    minute: '2-digit',
  }).format(new Date(event.startsAt));
  return `${time} PT`;
}

/** "30 minutes", "1 hour", "90 minutes". */
export function formatEventDuration(event: AgorEvent): string {
  const minutes = event.durationMinutes;
  if (minutes % 60 === 0) {
    const hours = minutes / 60;
    return hours === 1 ? '1 hour' : `${hours} hours`;
  }
  return `${minutes} minutes`;
}

export type EventBlock = { type: 'paragraph'; text: string } | { type: 'list'; items: string[] };

/**
 * The long description as paragraphs and bulleted lists: a paragraph whose
 * lines all start with "- " becomes a list.
 */
export function eventBlocks(event: AgorEvent): EventBlock[] {
  return eventParagraphs(event).map((paragraph) => {
    const lines = paragraph.split('\n').map((line) => line.trim());
    return lines.every((line) => line.startsWith('- '))
      ? { type: 'list', items: lines.map((line) => line.slice(2).trim()) }
      : { type: 'paragraph', text: paragraph };
  });
}

/** The long description split into paragraphs. */
export function eventParagraphs(event: AgorEvent): string[] {
  return event.longDescription
    .split(/\n\s*\n/)
    .map((p) => p.trim())
    .filter(Boolean);
}
