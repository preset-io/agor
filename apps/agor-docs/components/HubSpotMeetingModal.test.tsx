// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AGOR_CLOUD_DEMO_URL } from '../lib/links';
import { HubSpotMeetingModal, MeetingEmbed } from './HubSpotMeetingModal';

// The backdrop is aria-hidden, so role queries must include hidden elements.
const hidden = { hidden: true } as const;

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
    const frame = screen.getByTitle(/Book a demo/) as HTMLIFrameElement;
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
    expect(screen.queryByRole('dialog', hidden)).toBeNull();
    expect(window.dataLayer).toEqual([]);
    expect(document.body.style.overflow).toBe('');
  });

  it('shows the scheduler in a titled dialog and locks page scroll while open', () => {
    const { unmount } = render(<HubSpotMeetingModal isOpen onClose={() => {}} />);
    const dialog = screen.getByRole('dialog', hidden);
    expect(dialog.getAttribute('aria-label')).toBe('Book a demo');
    expect(screen.getByRole('heading', { ...hidden, name: 'Book a demo' })).toBeTruthy();
    expect(screen.getByTitle(/Book a demo/)).toBeTruthy();
    expect(document.body.style.overflow).toBe('hidden');

    unmount();
    expect(document.body.style.overflow).toBe('');
  });

  it('uses a custom title', () => {
    render(<HubSpotMeetingModal isOpen onClose={() => {}} title="Talk to us" />);
    expect(screen.getByRole('dialog', hidden).getAttribute('aria-label')).toBe('Talk to us');
  });

  it('closes on Escape, the close button and the backdrop, but not a click inside', () => {
    const onClose = vi.fn();
    render(<HubSpotMeetingModal isOpen onClose={onClose} />);

    fireEvent.click(screen.getByRole('dialog', hidden));
    expect(onClose).not.toHaveBeenCalled();

    fireEvent.keyDown(document, { key: 'Enter' });
    expect(onClose).not.toHaveBeenCalled();

    fireEvent.keyDown(document, { key: 'Escape' });
    fireEvent.click(screen.getByRole('button', { ...hidden, name: 'Close' }));
    fireEvent.click(screen.getByRole('presentation', hidden));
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
});
