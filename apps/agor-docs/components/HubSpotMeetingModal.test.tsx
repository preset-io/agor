// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AGOR_CLOUD_DEMO_URL } from '../lib/links';
import { SETUP_OFFER } from '../lib/setupOffer';
import { HubSpotMeetingModal, MeetingEmbed } from './HubSpotMeetingModal';

beforeEach(() => {
  window.dataLayer = [];
  document.body.style.overflow = '';
});

afterEach(() => {
  cleanup();
});

describe('MeetingEmbed', () => {
  it('embeds the HubSpot scheduler behind a spinner until it loads', () => {
    render(<MeetingEmbed />);
    const frame = screen.getByTitle('Book a demo: scheduling calendar') as HTMLIFrameElement;
    expect(frame.src).toBe(`${AGOR_CLOUD_DEMO_URL}?embed=true`);
    expect(screen.getByLabelText('Loading scheduler')).toBeTruthy();

    fireEvent.load(frame);
    expect(screen.queryByLabelText('Loading scheduler')).toBeNull();
  });

  it('reports that the scheduler opened, once per mount', () => {
    const { unmount } = render(<MeetingEmbed />);
    expect(window.dataLayer).toEqual([{ event: 'hubspot_meeting_open' }]);
    unmount();
    render(<MeetingEmbed />);
    expect(window.dataLayer).toHaveLength(2);
  });
});

describe('HubSpotMeetingModal', () => {
  it('renders nothing while closed', () => {
    render(<HubSpotMeetingModal isOpen={false} onClose={() => {}} />);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(window.dataLayer).toEqual([]);
    expect(document.body.style.overflow).toBe('');
  });

  it('shows the scheduler in a titled dialog and locks page scroll while open', () => {
    const { unmount } = render(<HubSpotMeetingModal isOpen onClose={() => {}} />);
    const dialog = screen.getByRole('dialog');
    expect(dialog.getAttribute('aria-label')).toBe('Book a demo');
    expect(screen.getByRole('heading', { name: 'Book a demo' })).toBeTruthy();
    expect(screen.getByTitle('Book a demo: scheduling calendar')).toBeTruthy();
    expect(screen.queryByText(SETUP_OFFER.intro)).toBeNull();
    expect(document.body.style.overflow).toBe('hidden');

    unmount();
    expect(document.body.style.overflow).toBe('');
  });

  it('uses a custom title', () => {
    render(<HubSpotMeetingModal isOpen onClose={() => {}} title="Talk to us" />);
    expect(screen.getByRole('dialog').getAttribute('aria-label')).toBe('Talk to us');
    expect(screen.getByRole('heading', { name: 'Talk to us' })).toBeTruthy();
    expect(screen.getByTitle('Talk to us: scheduling calendar')).toBeTruthy();
  });

  it('shows the setup-offer line above the calendar only when asked', () => {
    render(<HubSpotMeetingModal isOpen onClose={() => {}} title={SETUP_OFFER.title} showIntro />);
    expect(screen.getByRole('heading', { name: SETUP_OFFER.title })).toBeTruthy();
    expect(screen.getByText(SETUP_OFFER.intro)).toBeTruthy();
    expect(screen.getByTitle(`${SETUP_OFFER.title}: scheduling calendar`)).toBeTruthy();
  });

  it('closes on Escape, the close button and the backdrop, but not a click inside', () => {
    const onClose = vi.fn();
    render(<HubSpotMeetingModal isOpen onClose={onClose} />);

    fireEvent.click(screen.getByRole('dialog'));
    expect(onClose).not.toHaveBeenCalled();

    fireEvent.keyDown(document, { key: 'Enter' });
    expect(onClose).not.toHaveBeenCalled();

    fireEvent.keyDown(document, { key: 'Escape' });
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    fireEvent.click(screen.getByRole('presentation'));
    expect(onClose).toHaveBeenCalledTimes(3);
  });

  it('stops listening for Escape once closed', () => {
    const onClose = vi.fn();
    const { rerender } = render(<HubSpotMeetingModal isOpen onClose={onClose} />);
    rerender(<HubSpotMeetingModal isOpen={false} onClose={onClose} />);

    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onClose).not.toHaveBeenCalled();
    expect(document.body.style.overflow).toBe('');
  });

  it('is exposed to assistive tech: nothing around the dialog is aria-hidden', () => {
    render(<HubSpotMeetingModal isOpen onClose={() => {}} />);
    let node: HTMLElement | null = screen.getByRole('dialog');
    while (node) {
      expect(node.getAttribute('aria-hidden')).not.toBe('true');
      node = node.parentElement;
    }
  });

  it('moves focus into the dialog and returns it to the opener on close', () => {
    const opener = document.createElement('button');
    document.body.append(opener);
    opener.focus();

    const { rerender } = render(<HubSpotMeetingModal isOpen onClose={() => {}} />);
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Close' }));

    rerender(<HubSpotMeetingModal isOpen={false} onClose={() => {}} />);
    expect(document.activeElement).toBe(opener);
    opener.remove();
  });

  it('keeps focus where it is when the parent re-renders with a new onClose', () => {
    const { rerender } = render(<HubSpotMeetingModal isOpen onClose={() => {}} />);
    const frame = screen.getByTitle(/Book a demo/) as HTMLIFrameElement;
    const heading = screen.getByRole('heading', { name: 'Book a demo' });
    heading.tabIndex = -1;
    heading.focus();

    rerender(<HubSpotMeetingModal isOpen onClose={() => {}} />);
    expect(document.activeElement).toBe(heading);
    expect(frame.isConnected).toBe(true);
  });
});
