import { describe, expect, it } from 'vitest';
import {
  AGOR_EVENTS,
  AGOR_EVENTS_FORM_ID,
  type AgorEvent,
  eventBlocks,
  eventEndsAt,
  eventEndTime,
  eventParagraphs,
  formatEventDate,
  formatEventDuration,
  formatEventTime,
  getEvent,
  isEventHappening,
  isRegistrationOpen,
  pastEvents,
  upcomingEvents,
} from './events';

function event(slug: string, startsAt: string, extra: Partial<AgorEvent> = {}): AgorEvent {
  return {
    slug,
    title: slug,
    shortDescription: '',
    longDescription: '',
    startsAt,
    durationMinutes: 30,
    location: 'Zoom (online)',
    ...extra,
  };
}

const events = [
  event('feb', '2027-02-12T13:00:00-08:00'),
  event('nov', '2026-11-13T13:00:00-08:00'),
  event('jan', '2027-01-15T12:00:00-08:00'),
  event('oct', '2026-10-09T13:00:00-07:00'),
];
const now = new Date('2026-12-11T12:00:00Z');

describe('upcomingEvents / pastEvents', () => {
  it('lists upcoming events soonest first', () => {
    expect(upcomingEvents(now, events).map((e) => e.slug)).toEqual(['jan', 'feb']);
  });

  it('lists past events most recent first', () => {
    expect(pastEvents(now, events).map((e) => e.slug)).toEqual(['nov', 'oct']);
  });

  it('keeps an event upcoming while it runs and moves it to past when it ends', () => {
    const start = Date.parse('2027-01-15T20:00:00Z'); // 12:00pm PST
    const end = Date.parse('2027-01-15T20:30:00Z'); // start + 30 minutes
    for (const at of [start - 1, start, start + 1, end - 1]) {
      expect(upcomingEvents(at, events).map((e) => e.slug)).toContain('jan');
      expect(pastEvents(at, events).map((e) => e.slug)).not.toContain('jan');
    }
    for (const at of [end, end + 1]) {
      expect(upcomingEvents(at, events).map((e) => e.slug)).not.toContain('jan');
      expect(pastEvents(at, events).map((e) => e.slug)).toContain('jan');
    }
  });

  it('sorts a running event with the upcoming ones by start time', () => {
    const during = Date.parse('2027-01-15T20:10:00Z');
    expect(upcomingEvents(during, events).map((e) => e.slug)).toEqual(['jan', 'feb']);
    expect(pastEvents(during, events).map((e) => e.slug)).toEqual(['nov', 'oct']);
  });

  it('treats an event with no duration as ending when it starts', () => {
    const start = Date.parse('2027-01-15T20:00:00Z');
    for (const durationMinutes of [0, Number.NaN, -5]) {
      const instant = [event('flash', '2027-01-15T12:00:00-08:00', { durationMinutes })];
      expect(eventEndTime(instant[0])).toBe(start);
      expect(upcomingEvents(start - 1, instant)).toHaveLength(1);
      expect(pastEvents(start, instant)).toHaveLength(1);
      expect(upcomingEvents(start, instant)).toHaveLength(0);
      expect(isEventHappening(instant[0], start)).toBe(false);
    }
  });

  it('returns empty lists without throwing', () => {
    expect(upcomingEvents(now, [])).toEqual([]);
    expect(pastEvents(now, [])).toEqual([]);
  });

  it('does not reorder the registry it was given', () => {
    const copy = [...events];
    upcomingEvents(now, copy);
    pastEvents(now, copy);
    expect(copy).toEqual(events);
  });
});

describe('getEvent', () => {
  it('finds an event by slug', () => {
    expect(getEvent('jan', events)?.startsAt).toBe('2027-01-15T12:00:00-08:00');
    expect(getEvent('missing', events)).toBeUndefined();
  });
});

describe('isRegistrationOpen', () => {
  it('needs both the shared form and a webinar ID', () => {
    const withWebinar = event('a', '2027-01-15T12:00:00-08:00', { zoomWebinarId: '12345678901' });
    expect(isRegistrationOpen(withWebinar, 'form-guid')).toBe(true);
    expect(isRegistrationOpen(withWebinar, '')).toBe(false);
    expect(isRegistrationOpen(event('b', '2027-01-15T12:00:00-08:00'), 'form-guid')).toBe(false);
  });
});

describe('formatting', () => {
  const jan = event('jan', '2027-01-15T12:00:00-08:00');

  it('shows the date and time in Pacific time', () => {
    expect(formatEventDate(jan)).toBe('Friday, January 15, 2027');
    expect(formatEventTime(jan)).toBe('12:00 PM PT');
    // Late evening Pacific is the next day in UTC; the date must not roll over.
    const late = event('late', '2027-01-15T22:30:00-08:00');
    expect(formatEventDate(late)).toBe('Friday, January 15, 2027');
    expect(formatEventTime(late)).toBe('10:30 PM PT');
  });

  it('formats durations', () => {
    expect(formatEventDuration(jan)).toBe('30 minutes');
    expect(formatEventDuration({ ...jan, durationMinutes: 60 })).toBe('1 hour');
    expect(formatEventDuration({ ...jan, durationMinutes: 120 })).toBe('2 hours');
    expect(formatEventDuration({ ...jan, durationMinutes: 90 })).toBe('90 minutes');
  });

  it('computes the end time', () => {
    expect(eventEndsAt(jan).toISOString()).toBe('2027-01-15T20:30:00.000Z');
    expect(eventEndTime(jan)).toBe(Date.parse('2027-01-15T20:30:00Z'));
  });

  it('is happening from the start instant up to, not including, the end instant', () => {
    const start = Date.parse('2027-01-15T20:00:00Z');
    const end = Date.parse('2027-01-15T20:30:00Z');
    expect(isEventHappening(jan, start - 1)).toBe(false);
    expect(isEventHappening(jan, start)).toBe(true);
    expect(isEventHappening(jan, end - 1)).toBe(true);
    expect(isEventHappening(jan, end)).toBe(false);
  });

  it('splits the long description into paragraphs', () => {
    expect(eventParagraphs({ ...jan, longDescription: 'One.\n\nTwo.\n  \nThree.' })).toEqual([
      'One.',
      'Two.',
      'Three.',
    ]);
  });

  it('turns a paragraph of "- " lines into a list and leaves other paragraphs alone', () => {
    const longDescription = "Intro.\n\nWe'll cover:\n\n- One: a\n- Two\n\nNot - a list.";
    expect(eventBlocks({ ...jan, longDescription })).toEqual([
      { type: 'paragraph', text: 'Intro.' },
      { type: 'paragraph', text: "We'll cover:" },
      { type: 'list', items: ['One: a', 'Two'] },
      { type: 'paragraph', text: 'Not - a list.' },
    ]);
  });
});

describe('AGOR_EVENTS_FORM_ID', () => {
  it('is a HubSpot form GUID', () => {
    expect(AGOR_EVENTS_FORM_ID).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
    );
  });
});

// Guards on the real registry, so a bad entry fails CI rather than the page.
describe('AGOR_EVENTS', () => {
  it('has unique, URL-safe slugs', () => {
    const slugs = AGOR_EVENTS.map((e) => e.slug);
    expect(new Set(slugs).size).toBe(slugs.length);
    for (const slug of slugs) expect(slug).toMatch(/^[a-z0-9]+(-[a-z0-9]+)*$/);
  });

  it('gives every start time an explicit UTC offset', () => {
    for (const e of AGOR_EVENTS) {
      expect(e.startsAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}$/);
      expect(Number.isNaN(Date.parse(e.startsAt))).toBe(false);
    }
  });

  it('uses 11-digit Zoom webinar IDs when set', () => {
    for (const e of AGOR_EVENTS) {
      if (e.zoomWebinarId !== undefined) expect(e.zoomWebinarId).toMatch(/^\d{11}$/);
    }
  });

  it('keeps the Agor Live Demo upcoming until 12:30pm PT on Jan 15, 2027', () => {
    const demo = getEvent('agor-live-demo-jan-2027');
    expect(demo).toBeDefined();
    if (!demo) return;
    const end = Date.parse('2027-01-15T12:30:00-08:00');
    expect(eventEndTime(demo)).toBe(end);
    expect(upcomingEvents(end - 1).map((e) => e.slug)).toContain(demo.slug);
    expect(pastEvents(end).map((e) => e.slug)).toContain(demo.slug);
  });

  it('keeps the deep dive upcoming until 12:45pm PT on Jan 22, 2027, after the first demo', () => {
    const deepDive = getEvent('agor-live-demo-deep-dive-jan-2027');
    expect(deepDive?.zoomWebinarId).toBe('89342390499');
    if (!deepDive) return;
    const end = Date.parse('2027-01-22T12:45:00-08:00');
    expect(eventEndTime(deepDive)).toBe(end);
    expect(upcomingEvents(new Date('2026-12-15T12:00:00Z')).map((e) => e.slug)).toEqual([
      'agor-live-demo-jan-2027',
      'agor-live-demo-deep-dive-jan-2027',
    ]);
    expect(eventBlocks(deepDive).map((b) => b.type)).toEqual(['paragraph', 'paragraph', 'list']);
  });

  it("gives each event its own LinkedIn conversion, never another event's", () => {
    expect(getEvent('agor-live-demo-jan-2027')?.linkedInConversionId).toBe(33043722);
    // Placeholder until the deep dive's own conversion exists: nothing fires.
    expect(getEvent('agor-live-demo-deep-dive-jan-2027')?.linkedInConversionId).toBeUndefined();
    const ids = AGOR_EVENTS.flatMap((e) =>
      e.linkedInConversionId === undefined ? [] : [e.linkedInConversionId]
    );
    expect(new Set(ids).size).toBe(ids.length);
    for (const id of ids) expect(Number.isInteger(id) && id > 0).toBe(true);
  });

  it('has a positive duration and copy for every event', () => {
    for (const e of AGOR_EVENTS) {
      expect(e.durationMinutes).toBeGreaterThan(0);
      expect(e.shortDescription.length).toBeGreaterThan(0);
      expect(eventParagraphs(e).length).toBeGreaterThan(0);
    }
  });
});
