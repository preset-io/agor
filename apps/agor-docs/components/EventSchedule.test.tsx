// @vitest-environment jsdom
import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AgorEvent } from '../lib/events';
import { EventLists, EventSignup, EventWhenLive } from './EventSchedule';

// The real Agor Live Demo: 2027-01-15 12:00pm PT for 30 minutes.
const START = Date.parse('2027-01-15T20:00:00Z');
const END = Date.parse('2027-01-15T20:30:00Z');

const event: AgorEvent = {
  slug: 'agor-live-demo-test',
  title: 'Agor Live Demo',
  shortDescription: 'Short.',
  longDescription: 'Long.',
  startsAt: '2027-01-15T12:00:00-08:00',
  durationMinutes: 30,
  location: 'Zoom (online)',
};

/**
 * Renders at `at`, both as the build-time renderedAt and as the browser clock
 * that useNow re-checks after mount. Only Date is faked.
 */
function at(instant: number) {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(instant);
  return instant;
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  document.getElementById('hs-forms-embed')?.remove();
});

function expectRegistrationOpen() {
  expect(screen.getByRole('heading', { name: 'Register' })).toBeTruthy();
  expect(screen.queryByText('Registration is closed')).toBeNull();
}

function expectRegistrationClosed() {
  expect(screen.getByRole('heading', { name: 'Registration is closed' })).toBeTruthy();
  expect(screen.queryByRole('heading', { name: 'Register' })).toBeNull();
  expect(document.body.textContent).not.toMatch(/ended/i);
  expect(screen.getByRole('link', { name: 'upcoming events' }).getAttribute('href')).toBe(
    '/events'
  );
}

describe('EventSignup and EventWhenLive (event page)', () => {
  function renderPage(instant: number, e: AgorEvent = event) {
    render(
      <>
        <EventWhenLive event={e} renderedAt={instant} />
        <EventSignup event={e} renderedAt={instant} />
      </>
    );
  }

  it('before the start: registration open, not live', () => {
    renderPage(at(START - 1));
    expectRegistrationOpen();
    expect(screen.queryByText('Happening now')).toBeNull();
  });

  it('from the start instant up to the end: registration open and "Happening now"', () => {
    for (const instant of [START, START + 15 * 60_000, END - 1]) {
      renderPage(at(instant));
      expectRegistrationOpen();
      expect(screen.getByText('Happening now')).toBeTruthy();
      cleanup();
      vi.useRealTimers();
    }
  });

  it('at the end instant and after: "Registration is closed", not live', () => {
    for (const instant of [END, END + 1, END + 86_400_000]) {
      renderPage(at(instant));
      expectRegistrationClosed();
      expect(screen.queryByText('Happening now')).toBeNull();
      cleanup();
      vi.useRealTimers();
    }
  });

  it('an event with no duration closes at its start and is never live', () => {
    const instant = { ...event, durationMinutes: 0 };
    renderPage(at(START - 1), instant);
    expectRegistrationOpen();
    expect(screen.queryByText(/0 hours|0 minutes/)).toBeNull();
    cleanup();
    vi.useRealTimers();
    renderPage(at(START), instant);
    expectRegistrationClosed();
    expect(screen.queryByText('Happening now')).toBeNull();
  });

  it('re-checks the clock in the browser after a build-time render', () => {
    // Built before the event; opened in the browser while it is running.
    at(START + 60_000);
    render(
      <>
        <EventWhenLive event={event} renderedAt={START - 86_400_000} />
        <EventSignup event={event} renderedAt={START - 86_400_000} />
      </>
    );
    expectRegistrationOpen();
    expect(screen.getByText('Happening now')).toBeTruthy();
  });
});

describe('EventLists (listing, real registry)', () => {
  const upcoming = () => screen.getByRole('region', { name: 'Upcoming events' });

  it('lists the Agor Live Demo as upcoming, not live, before it starts', () => {
    render(<EventLists renderedAt={at(START - 1)} />);
    expect(within(upcoming()).getByRole('link', { name: 'Agor Live Demo' })).toBeTruthy();
    expect(screen.queryByText('Happening now')).toBeNull();
    expect(screen.queryByRole('region', { name: 'Past events' })).toBeNull();
  });

  it('keeps it upcoming with "Happening now" while it runs', () => {
    for (const instant of [START, END - 1]) {
      render(<EventLists renderedAt={at(instant)} />);
      expect(within(upcoming()).getByRole('link', { name: 'Agor Live Demo' })).toBeTruthy();
      expect(within(upcoming()).getByText('Happening now')).toBeTruthy();
      expect(screen.queryByRole('region', { name: 'Past events' })).toBeNull();
      cleanup();
      vi.useRealTimers();
    }
  });

  it('moves it to Past at the end instant', () => {
    render(<EventLists renderedAt={at(END)} />);
    const past = screen.getByRole('region', { name: 'Past events' });
    expect(within(past).getByRole('link', { name: 'Agor Live Demo' })).toBeTruthy();
    expect(within(upcoming()).queryByRole('link', { name: 'Agor Live Demo' })).toBeNull();
    expect(screen.queryByText('Happening now')).toBeNull();
  });
});
