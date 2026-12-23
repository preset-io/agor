// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SetupHelpLink } from './SetupHelpLink';

beforeEach(() => {
  window.dataLayer = [];
});

afterEach(() => {
  cleanup();
  window.gtag = undefined;
});

describe('SetupHelpLink', () => {
  it('links to the setup-help page and reports the click with its placement', () => {
    const gtag = vi.fn<(...args: unknown[]) => void>();
    window.gtag = gtag;
    render(<SetupHelpLink placement="docs-first-teammate">Book free setup help</SetupHelpLink>);
    const link = screen.getByRole('link', { name: 'Book free setup help' });
    expect(link.getAttribute('href')).toBe('/get-started-with-agor');

    link.addEventListener('click', (event) => event.preventDefault());
    fireEvent.click(link);

    const params = { target: '/get-started-with-agor', placement: 'docs-first-teammate' };
    expect(gtag).toHaveBeenCalledWith('event', 'nav_click', params);
    expect(window.dataLayer).toEqual([{ event: 'nav_click', ...params }]);
  });
});
