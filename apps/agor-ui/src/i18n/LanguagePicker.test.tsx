import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { languageKey } from './index';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  localStorage.removeItem(languageKey);
  vi.resetModules();
});

async function select(label: string) {
  fireEvent.mouseDown(screen.getByRole('combobox'));
  fireEvent.click(await screen.findByText(label, { selector: 'span[lang]' }));
}

it.each([
  ['en', 'pl', 'Polski', 'Apply and reload', 'Save your changes before reloading.'],
  ['pl', 'en', 'English', 'Zastosuj i odśwież', 'Przed odświeżeniem zapisz zmiany.'],
] as const)(
  'loads %s before the site default and applies %s only on confirmation',
  async (from, to, label, apply, warning) => {
    vi.stubEnv('VITE_UI_DEFAULT_LANGUAGE', to);
    localStorage.setItem(languageKey, from);
    vi.resetModules();
    const { LanguagePicker } = await import('./LanguagePicker');
    const reload = vi.fn();
    render(<LanguagePicker reload={reload} />);
    expect(screen.queryByText(warning)).toBeNull();
    await select(label);
    expect(screen.getByText(warning)).toBeInTheDocument();
    expect(localStorage.getItem(languageKey)).toBe(from);
    expect(reload).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: apply }));
    expect(localStorage.getItem(languageKey)).toBe(to);
    expect(reload).toHaveBeenCalledOnce();
    vi.resetModules();
    vi.stubEnv('VITE_UI_DEFAULT_LANGUAGE', from);
    expect((await import('./index')).uiLanguage).toBe(to);
  }
);

it('falls back to the site default on read errors and allows cancelling after a blocked write', async () => {
  vi.stubEnv('VITE_UI_DEFAULT_LANGUAGE', 'pl');
  vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
    throw new Error('blocked');
  });
  vi.resetModules();
  expect((await import('./index')).uiLanguage).toBe('pl');
  vi.restoreAllMocks();
  const { LanguagePicker } = await import('./LanguagePicker');
  const reload = vi.fn();
  render(<LanguagePicker reload={reload} />);
  await select('English');
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
    throw new Error('blocked');
  });
  fireEvent.click(screen.getByRole('button', { name: 'Zastosuj i odśwież' }));
  expect(screen.getByText('Przeglądarka zablokowała zapis języka.')).toBeInTheDocument();
  await select('Polski');
  expect(screen.queryByText('Przed odświeżeniem zapisz zmiany.')).toBeNull();
  expect(screen.queryByText('Przeglądarka zablokowała zapis języka.')).toBeNull();
  expect(screen.queryByRole('button')).toBeNull();
  expect(localStorage.getItem(languageKey)).toBeNull();
  expect(reload).not.toHaveBeenCalled();
});
