// @vitest-environment jsdom
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgorEvent } from '../lib/events';

const FORM_ID = '00000000-1111-2222-3333-444444444444';

const baseEvent: AgorEvent = {
  slug: 'agor-live-demo-test',
  title: 'Agor Live Demo',
  shortDescription: 'Short.',
  longDescription: 'Long.',
  startsAt: '2027-01-15T12:00:00-08:00',
  durationMinutes: 30,
  location: 'Zoom (online)',
};
const withWebinar: AgorEvent = {
  ...baseEvent,
  zoomWebinarId: '12345678901',
  linkedInConversionId: 33043722,
};

/** EventRegistration reads AGOR_EVENTS_FORM_ID at import, so load it per test. */
async function loadEventRegistration(formId: string) {
  vi.resetModules();
  vi.doMock('../lib/events', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../lib/events')>()),
    AGOR_EVENTS_FORM_ID: formId,
  }));
  return (await import('./EventRegistration')).EventRegistration;
}

type CreateOptions = {
  region: string;
  portalId: string;
  formId: string;
  target: string;
  css: string;
  cssRequired: string;
  onFormReady: (form: unknown) => void;
  onFormSubmitted: (form: unknown) => void;
};

/** Stands in for HubSpot's embed/v2.js finishing its load. */
async function loadHubSpot() {
  const create = vi.fn<(options: CreateOptions) => void>();
  // The component always passes both callbacks; the cast lets tests call them directly.
  window.hbspt = { forms: { create: (options) => create(options as CreateOptions) } };
  const script = document.getElementById('hs-forms-embed');
  await act(async () => {
    script?.dispatchEvent(new Event('load'));
    for (let i = 0; i < 5; i++) await Promise.resolve();
  });
  return create;
}

function hiddenForm(fields: string[]) {
  const form = document.createElement('form');
  for (const name of fields) {
    const input = document.createElement('input');
    input.type = 'hidden';
    input.name = name;
    form.appendChild(input);
  }
  return form;
}

/** The container HubSpot renders into for baseEvent's slug. */
function target() {
  return document.getElementById('event-registration-agor-live-demo-test') as HTMLDivElement;
}

/** A hidden-field form placed in the target, as HubSpot's embed would leave it. */
function renderedForm(fields: string[]) {
  const form = hiddenForm(fields);
  target().appendChild(form);
  return form;
}

beforeEach(() => {
  window.dataLayer = [];
  delete window.hbspt;
  delete window.lintrk;
  document.getElementById('hs-forms-embed')?.remove();
});

afterEach(() => {
  cleanup();
  vi.doUnmock('../lib/events');
});

describe('EventRegistration', () => {
  it('shows "Registration opens soon" while the shared form is not set up', async () => {
    const EventRegistration = await loadEventRegistration('');
    render(<EventRegistration event={withWebinar} />);
    expect(screen.getByText('Registration opens soon')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'get in touch' }).getAttribute('href')).toBe(
      '/contact'
    );
    expect(document.getElementById('hs-forms-embed')).toBeNull();
  });

  it("with the real shared form ID set, still waits for the event's webinar", async () => {
    vi.resetModules();
    vi.doUnmock('../lib/events');
    const events = await import('../lib/events');
    expect(events.AGOR_EVENTS_FORM_ID).not.toBe('');
    const { EventRegistration } = await import('./EventRegistration');
    render(<EventRegistration event={baseEvent} />);
    expect(screen.getByText('Registration opens soon')).toBeTruthy();
    expect(document.getElementById('hs-forms-embed')).toBeNull();
    expect(window.hbspt).toBeUndefined();
  });

  it('renders the form container for the real first event, now that both IDs are set', async () => {
    vi.resetModules();
    vi.doUnmock('../lib/events');
    const events = await import('../lib/events');
    const live = events.getEvent('agor-live-demo-jan-2027');
    expect(live?.zoomWebinarId).toBe('83143876422');
    if (!live) return;
    expect(events.isRegistrationOpen(live, events.AGOR_EVENTS_FORM_ID)).toBe(true);
    const { EventRegistration } = await import('./EventRegistration');
    render(<EventRegistration event={live} />);
    expect(screen.queryByText('Registration opens soon')).toBeNull();
    expect(document.getElementById('event-registration-agor-live-demo-jan-2027')).not.toBeNull();
    expect(document.getElementById('hs-forms-embed')).not.toBeNull();
  });

  it('shows "Registration opens soon" while the event has no webinar', async () => {
    const EventRegistration = await loadEventRegistration(FORM_ID);
    render(<EventRegistration event={baseEvent} />);
    expect(screen.getByText('Registration opens soon')).toBeTruthy();
    expect(document.getElementById('hs-forms-embed')).toBeNull();
  });

  it('embeds the shared form and fills the hidden fields', async () => {
    const EventRegistration = await loadEventRegistration(FORM_ID);
    render(<EventRegistration event={withWebinar} />);

    const script = document.getElementById('hs-forms-embed') as HTMLScriptElement;
    expect(script.src).toBe('https://js-na2.hsforms.net/forms/embed/v2.js');
    expect(screen.getByRole('status', { name: 'Loading registration form' })).toBeTruthy();

    const create = await loadHubSpot();
    expect(create).toHaveBeenCalledTimes(1);
    const options = create.mock.calls[0][0];
    expect(options).toMatchObject({
      region: 'na2',
      portalId: '246818610',
      formId: FORM_ID,
      target: '#event-registration-agor-live-demo-test',
      css: '',
      cssRequired: '',
    });
    expect(document.querySelector(options.target)).not.toBeNull();

    window.history.replaceState(null, '', '/events/agor-live-demo-test');
    const form = hiddenForm(['zoom_webinar_id', 'event_slug', 'source_page']);
    act(() => options.onFormReady(form));
    expect((form.elements.namedItem('source_page') as HTMLInputElement).value).toBe(
      '/events/agor-live-demo-test'
    );
    expect((form.elements.namedItem('zoom_webinar_id') as HTMLInputElement).value).toBe(
      '12345678901'
    );
    expect((form.elements.namedItem('event_slug') as HTMLInputElement).value).toBe(
      'agor-live-demo-test'
    );
    expect(screen.queryByRole('status')).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(target().hidden).toBe(false);
  });

  it('accepts a jQuery-wrapped form', async () => {
    const EventRegistration = await loadEventRegistration(FORM_ID);
    render(<EventRegistration event={withWebinar} />);
    const options = (await loadHubSpot()).mock.calls[0][0];

    const form = renderedForm(['zoom_webinar_id', 'event_slug', 'source_page']);
    expect(() => act(() => options.onFormReady({ 0: form, length: 1 }))).not.toThrow();
    expect((form.elements.namedItem('zoom_webinar_id') as HTMLInputElement).value).toBe(
      '12345678901'
    );
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('still shows the form when event_slug or source_page is missing', async () => {
    const EventRegistration = await loadEventRegistration(FORM_ID);
    render(<EventRegistration event={withWebinar} />);
    const options = (await loadHubSpot()).mock.calls[0][0];
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const form = renderedForm(['zoom_webinar_id']);
      act(() => options.onFormReady(form));
      expect((form.elements.namedItem('zoom_webinar_id') as HTMLInputElement).value).toBe(
        '12345678901'
      );
      expect(form.isConnected).toBe(true);
      expect(target().hidden).toBe(false);
      expect(screen.queryByRole('status')).toBeNull();
      expect(screen.queryByRole('alert')).toBeNull();
      expect(consoleError).not.toHaveBeenCalled();
    } finally {
      consoleError.mockRestore();
    }
  });

  it('takes the form down and shows the contact fallback when zoom_webinar_id is missing', async () => {
    const EventRegistration = await loadEventRegistration(FORM_ID);
    render(<EventRegistration event={withWebinar} />);
    const options = (await loadHubSpot()).mock.calls[0][0];
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const form = renderedForm(['event_slug', 'source_page']);
      act(() => options.onFormReady(form));
      expect(form.isConnected).toBe(false);
      expect(target().hidden).toBe(true);
      expect(target().querySelector('form')).toBeNull();
      expect(screen.queryByRole('status')).toBeNull();
      expect(screen.getByRole('alert').textContent).toContain("didn't load");
      expect(screen.getByRole('link', { name: 'contact us' }).getAttribute('href')).toBe(
        '/contact'
      );
      expect(consoleError).toHaveBeenCalledTimes(1);
      expect(String(consoleError.mock.calls[0][0])).toContain('zoom_webinar_id');
      expect(window.dataLayer).toEqual([]);
    } finally {
      consoleError.mockRestore();
    }
  });

  it('shows the contact fallback when HubSpot hands over no form at all', async () => {
    const EventRegistration = await loadEventRegistration(FORM_ID);
    render(<EventRegistration event={withWebinar} />);
    const options = (await loadHubSpot()).mock.calls[0][0];
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(() => act(() => options.onFormReady(null))).not.toThrow();
      expect(screen.getByRole('alert')).toBeTruthy();
      expect(target().hidden).toBe(true);
    } finally {
      consoleError.mockRestore();
    }
  });

  it('reports a submission without anything the visitor typed', async () => {
    const EventRegistration = await loadEventRegistration(FORM_ID);
    render(<EventRegistration event={withWebinar} />);
    const options = (await loadHubSpot()).mock.calls[0][0];

    options.onFormSubmitted(hiddenForm([]));
    expect(window.dataLayer).toEqual([
      {
        event: 'event_registration',
        form_name: 'Event registration - Agor Live Demo',
        event_slug: 'agor-live-demo-test',
      },
    ]);
  });

  it('reports a submission to LinkedIn when the Insight Tag is on the page', async () => {
    const lintrk = vi.fn();
    window.lintrk = lintrk;
    const EventRegistration = await loadEventRegistration(FORM_ID);
    render(<EventRegistration event={withWebinar} />);
    const options = (await loadHubSpot()).mock.calls[0][0];

    options.onFormSubmitted(hiddenForm([]));
    expect(lintrk).toHaveBeenCalledTimes(1);
    expect(lintrk).toHaveBeenCalledWith('track', { conversion_id: 33043722 });
  });

  it("fires the event's own LinkedIn conversion", async () => {
    const lintrk = vi.fn();
    window.lintrk = lintrk;
    const EventRegistration = await loadEventRegistration(FORM_ID);
    render(<EventRegistration event={{ ...withWebinar, linkedInConversionId: 44444444 }} />);
    const options = (await loadHubSpot()).mock.calls[0][0];

    options.onFormSubmitted(hiddenForm([]));
    expect(lintrk).toHaveBeenCalledTimes(1);
    expect(lintrk).toHaveBeenCalledWith('track', { conversion_id: 44444444 });
  });

  it('fires no LinkedIn conversion for an event without one, but still reports to GA4', async () => {
    const lintrk = vi.fn();
    window.lintrk = lintrk;
    const EventRegistration = await loadEventRegistration(FORM_ID);
    const { linkedInConversionId: _omit, ...noConversion } = withWebinar;
    render(<EventRegistration event={noConversion} />);
    const options = (await loadHubSpot()).mock.calls[0][0];

    options.onFormSubmitted(hiddenForm([]));
    expect(lintrk).not.toHaveBeenCalled();
    expect(window.dataLayer).toHaveLength(1);
  });

  it('creates the form once, however often it re-renders', async () => {
    const EventRegistration = await loadEventRegistration(FORM_ID);
    const { rerender } = render(<EventRegistration event={withWebinar} />);
    rerender(<EventRegistration event={withWebinar} />);
    rerender(<EventRegistration event={{ ...withWebinar }} />);
    const create = await loadHubSpot();
    expect(create).toHaveBeenCalledTimes(1);
    expect(document.querySelectorAll('[id^="event-registration-"]')).toHaveLength(1);
  });

  it('gives up on the spinner if the form never loads (e.g. an ad blocker)', async () => {
    vi.useFakeTimers();
    try {
      const EventRegistration = await loadEventRegistration(FORM_ID);
      const { FORM_LOAD_TIMEOUT_MS } = await import('./EventRegistration');
      render(<EventRegistration event={withWebinar} />);
      expect(screen.getByRole('status')).toBeTruthy();
      act(() => vi.advanceTimersByTime(FORM_LOAD_TIMEOUT_MS));
      expect(screen.queryByRole('status')).toBeNull();
      expect(screen.getByRole('link', { name: 'contact us' }).getAttribute('href')).toBe(
        '/contact'
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('falls back to a contact link if the HubSpot script fails', async () => {
    const EventRegistration = await loadEventRegistration(FORM_ID);
    render(<EventRegistration event={withWebinar} />);
    await act(async () => {
      document.getElementById('hs-forms-embed')?.dispatchEvent(new Event('error'));
      for (let i = 0; i < 5; i++) await Promise.resolve();
    });
    expect(screen.getByRole('alert').textContent).toContain("didn't load");
    expect(screen.getByRole('link', { name: 'contact us' }).getAttribute('href')).toBe('/contact');
  });
});
