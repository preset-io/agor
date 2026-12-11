import { describe, expect, it } from 'vitest';
import {
  AGOR_EVENTS,
  AGOR_EVENTS_FORM_ID,
  type AgorEvent,
  eventEndsAt,
  eventParagraphs,
  formatEventDate,
  formatEventDuration,
  formatEventTime,
  getEvent,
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

  it('moves an event to past the moment it starts, whatever the offset', () => {
    const start = new Date('2027-01-15T20:00:00Z'); // 12:00pm PST
    expect(upcomingEvents(start.getTime() - 1, events).map((e) => e.slug)).toContain('jan');
    expect(pastEvents(start, events).map((e) => e.slug)).toContain('jan');
    expect(upcomingEvents(start, events).map((e) => e.slug)).not.toContain('jan');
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
  });

  it('splits the long description into paragraphs', () => {
    expect(eventParagraphs({ ...jan, longDescription: 'One.\n\nTwo.\n  \nThree.' })).toEqual([
      'One.',
      'Two.',
      'Three.',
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

  it('has a positive duration and copy for every event', () => {
    for (const e of AGOR_EVENTS) {
      expect(e.durationMinutes).toBeGreaterThan(0);
      expect(e.shortDescription.length).toBeGreaterThan(0);
      expect(eventParagraphs(e).length).toBeGreaterThan(0);
    }
  });
});
