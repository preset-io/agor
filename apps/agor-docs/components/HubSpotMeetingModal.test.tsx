// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AGOR_CLOUD_DEMO_URL } from '../lib/links';
import { HubSpotMeetingModal, MeetingEmbed, SETUP_HELP_INTRO } from './HubSpotMeetingModal';

beforeEach(() => {
  window.dataLayer = [];
  window.gtag = undefined;
  window.__agorMeetingPlacement = undefined;
  document.body.style.overflow = '';
});

afterEach(() => {
  cleanup();
});

describe('MeetingEmbed', () => {
  it('embeds the HubSpot scheduler behind a spinner until it loads', () => {
    render(<MeetingEmbed placement="get-started-page" />);
    const frame = screen.getByTitle('Get setup help: scheduling calendar') as HTMLIFrameElement;
    expect(frame.src).toBe(`${AGOR_CLOUD_DEMO_URL}?embed=true`);
    expect(screen.getByLabelText('Loading scheduler')).toBeTruthy();

    fireEvent.load(frame);
    expect(screen.queryByLabelText('Loading scheduler')).toBeNull();
  });

  it('reports that the scheduler opened to GA4 and the dataLayer, once per mount, with its placement', () => {
    const gtag = vi.fn();
    window.gtag = gtag;
    const { unmount } = render(<MeetingEmbed placement="navbar" />);
    expect(window.dataLayer).toEqual([{ event: 'hubspot_meeting_open', placement: 'navbar' }]);
    expect(gtag).toHaveBeenCalledWith('event', 'hubspot_meeting_open', { placement: 'navbar' });
    expect(window.__agorMeetingPlacement).toBe('navbar');
    unmount();
    render(<MeetingEmbed placement="landing-hero" />);
    expect(window.dataLayer).toHaveLength(2);
    expect(window.__agorMeetingPlacement).toBe('landing-hero');
  });

  it('names the calendar after a custom label', () => {
    render(<MeetingEmbed placement="cloud-page-hero" label="Talk to us" />);
    expect(screen.getByTitle('Talk to us: scheduling calendar')).toBeTruthy();
  });
});

describe('HubSpotMeetingModal', () => {
  it('renders nothing while closed', () => {
    render(<HubSpotMeetingModal placement="navbar" isOpen={false} onClose={() => {}} />);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(window.dataLayer).toEqual([]);
    expect(document.body.style.overflow).toBe('');
  });

  it('shows the scheduler in a titled dialog and locks page scroll while open', () => {
    const { unmount } = render(
      <HubSpotMeetingModal placement="navbar" isOpen onClose={() => {}} />
    );
    const dialog = screen.getByRole('dialog');
    expect(dialog.getAttribute('aria-label')).toBe('Get setup help');
    expect(screen.getByRole('heading', { name: 'Get setup help' })).toBeTruthy();
    expect(screen.getByText(SETUP_HELP_INTRO)).toBeTruthy();
    expect(screen.getByTitle('Get setup help: scheduling calendar')).toBeTruthy();
    expect(window.dataLayer).toEqual([{ event: 'hubspot_meeting_open', placement: 'navbar' }]);
    expect(document.body.style.overflow).toBe('hidden');

    unmount();
    expect(document.body.style.overflow).toBe('');
  });

  it('uses a custom title', () => {
    render(
      <HubSpotMeetingModal
        placement="cloud-page-hero"
        isOpen
        onClose={() => {}}
        title="Talk to us"
      />
    );
    expect(screen.getByRole('dialog').getAttribute('aria-label')).toBe('Talk to us');
    expect(screen.getByRole('heading', { name: 'Talk to us' })).toBeTruthy();
    expect(screen.getByTitle('Talk to us: scheduling calendar')).toBeTruthy();
    expect(window.__agorMeetingPlacement).toBe('cloud-page-hero');
  });

  it('closes on Escape, the close button and the backdrop, but not a click inside', () => {
    const onClose = vi.fn();
    render(<HubSpotMeetingModal placement="navbar" isOpen onClose={onClose} />);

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
    const { rerender } = render(
      <HubSpotMeetingModal placement="navbar" isOpen onClose={onClose} />
    );
    rerender(<HubSpotMeetingModal placement="navbar" isOpen={false} onClose={onClose} />);

    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onClose).not.toHaveBeenCalled();
    expect(document.body.style.overflow).toBe('');
  });

  it('is exposed to assistive tech: nothing around the dialog is aria-hidden', () => {
    render(<HubSpotMeetingModal placement="navbar" isOpen onClose={() => {}} />);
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

    const { rerender } = render(
      <HubSpotMeetingModal placement="navbar" isOpen onClose={() => {}} />
    );
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Close' }));

    rerender(<HubSpotMeetingModal placement="navbar" isOpen={false} onClose={() => {}} />);
    expect(document.activeElement).toBe(opener);
    opener.remove();
  });

  it('keeps focus where it is when the parent re-renders with a new onClose', () => {
    const { rerender } = render(
      <HubSpotMeetingModal placement="navbar" isOpen onClose={() => {}} />
    );
    const frame = screen.getByTitle(/Get setup help/) as HTMLIFrameElement;
    const heading = screen.getByRole('heading', { name: 'Get setup help' });
    heading.tabIndex = -1;
    heading.focus();

    rerender(<HubSpotMeetingModal placement="navbar" isOpen onClose={() => {}} />);
    expect(document.activeElement).toBe(heading);
    expect(frame.isConnected).toBe(true);
  });
});
