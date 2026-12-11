// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SETUP_OFFER } from '../lib/setupOffer';
import { GetStartedLanding } from './GetStartedLanding';

beforeEach(() => {
  window.dataLayer = [];
  window.gtag = undefined;
});

afterEach(() => {
  cleanup();
});

describe('GetStartedLanding', () => {
  it('renders the offer with the scheduler inline', () => {
    render(<GetStartedLanding />);
    expect(
      screen.getByRole('heading', {
        level: 1,
        name: 'Set up your team’s first AI teammate with us',
      })
    ).toBeTruthy();
    expect(screen.getByText(SETUP_OFFER.intro)).toBeTruthy();
    expect(screen.getByTitle(`${SETUP_OFFER.title}: scheduling calendar`)).toBeTruthy();
    expect(window.dataLayer).toEqual([{ event: 'hubspot_meeting_open' }]);
  });

  it('lists the starter teammates in order, linked to the roster', () => {
    render(<GetStartedLanding />);
    const list = screen.getByRole('heading', { name: 'Teammates to start with' }).parentElement;
    const links = Array.from(list?.querySelectorAll('li a') ?? []) as HTMLAnchorElement[];
    expect(links.map((a) => a.textContent)).toEqual([
      expect.stringContaining('Milchick'),
      expect.stringContaining('Blake'),
      expect.stringContaining('Saul'),
      expect.stringContaining('Wendy'),
      expect.stringContaining('Hodor'),
    ]);
    for (const a of links) expect(a.getAttribute('href')).toMatch(/^\/agent-roster(#[a-z-]+)?$/);
  });

  it('answers what to have ready for the call, right after who should join', () => {
    const { container } = render(<GetStartedLanding />);
    const questions = Array.from(container.querySelectorAll('dt')).map((dt) => dt.textContent);
    const index = questions.indexOf('What do I need ready for the call?');
    expect(index).toBeGreaterThan(-1);
    expect(questions[index - 1]).toBe('Who should join?');
    const answer = container.querySelectorAll('dd')[index];
    expect(answer?.textContent?.replace(/\s+/g, ' ').trim()).toBe(
      'Administrative systems access for any systems involved in the workflow you want to work with and a paid ChatGPT or Claude subscription.'
    );
  });

  it('uses no em dashes in its copy', () => {
    const { container } = render(<GetStartedLanding />);
    expect(container.textContent).not.toContain('—');
  });
});
