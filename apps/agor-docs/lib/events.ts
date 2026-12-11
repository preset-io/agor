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
 * TODO: the form does not exist yet. Paste its GUID here before this ships;
 * until then every event page shows "Registration opens soon" instead of a form.
 */
export const AGOR_EVENTS_FORM_ID = '';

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
  /** Plain text; blank lines separate paragraphs. */
  longDescription: string;
  /** ISO 8601 with an explicit UTC offset, e.g. 2027-01-15T13:00:00-08:00. */
  startsAt: string;
  durationMinutes: number;
  location: string;
  /**
   * The Zoom webinar the HubSpot workflow registers people into (11 digits).
   * Registration stays closed on the page until this is set.
   */
  zoomWebinarId?: string;
  /** Recording link for past events. */
  videoUrl?: string;
  speakers?: EventSpeaker[];
}

export const AGOR_EVENTS: readonly AgorEvent[] = [
  {
    slug: 'agor-office-hours-jan-2027',
    title: 'Agor Office Hours',
    shortDescription:
      "A live walkthrough of Agor followed by open Q&A. Bring your questions and the work you'd like to hand to agents.",
    longDescription: [
      "We'll start by running Agor live: a shared board, agent sessions working on their own branches, and the AI teammates we use at Preset every day. The rest of the half hour is open Q&A.",
      "Bring questions and your own use cases, and we'll work through them on screen. This session is for anyone curious about Agor who wants to see it running before trying it themselves.",
    ].join('\n\n'),
    startsAt: '2027-01-15T13:00:00-08:00',
    durationMinutes: 30,
    location: 'Zoom (online)',
    // TODO: set the 11-digit Zoom webinar ID once the webinar is created.
  },
];

function startTime(event: AgorEvent): number {
  return Date.parse(event.startsAt);
}

/** When the event ends, from its start time and duration. */
export function eventEndsAt(event: AgorEvent): Date {
  return new Date(startTime(event) + event.durationMinutes * 60_000);
}

/** Events that have not started yet, soonest first. */
export function upcomingEvents(
  now: Date | number = Date.now(),
  events: readonly AgorEvent[] = AGOR_EVENTS
): AgorEvent[] {
  const at = Number(now);
  return events.filter((e) => startTime(e) > at).sort((a, b) => startTime(a) - startTime(b));
}

/** Events that have started, most recent first. */
export function pastEvents(
  now: Date | number = Date.now(),
  events: readonly AgorEvent[] = AGOR_EVENTS
): AgorEvent[] {
  const at = Number(now);
  return events.filter((e) => startTime(e) <= at).sort((a, b) => startTime(b) - startTime(a));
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

/** "1:00 PM PT". */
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

/** The long description split into paragraphs. */
export function eventParagraphs(event: AgorEvent): string[] {
  return event.longDescription
    .split(/\n\s*\n/)
    .map((p) => p.trim())
    .filter(Boolean);
}
