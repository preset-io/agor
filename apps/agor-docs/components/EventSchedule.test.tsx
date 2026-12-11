// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import type { AgorEvent } from '../lib/events';
import { EventSignup } from './EventSchedule';

const event: AgorEvent = {
  slug: 'agor-live-demo-test',
  title: 'Agor Live Demo',
  shortDescription: 'Short.',
  longDescription: 'Long.',
  startsAt: '2027-01-15T12:00:00-08:00',
  durationMinutes: 30,
  location: 'Zoom (online)',
};

afterEach(cleanup);

describe('EventSignup', () => {
  it('says registration is closed, not that the event ended, once it has started', () => {
    // Started in the past relative to the real clock, so the in-browser re-check agrees.
    const started = { ...event, startsAt: '2020-01-15T12:00:00-08:00' };
    render(<EventSignup event={started} renderedAt={Date.now()} />);
    expect(screen.getByRole('heading', { name: 'Registration is closed' })).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/ended/i);
    expect(screen.getByRole('link', { name: 'upcoming events' }).getAttribute('href')).toBe(
      '/events'
    );
  });

  it('shows the Register heading before the event starts', () => {
    const later = { ...event, startsAt: '2999-01-15T12:00:00-08:00' };
    render(<EventSignup event={later} renderedAt={Date.parse('2026-01-01T00:00:00Z')} />);
    expect(screen.getByRole('heading', { name: 'Register' })).toBeTruthy();
    expect(screen.queryByText('Registration is closed')).toBeNull();
  });
});
