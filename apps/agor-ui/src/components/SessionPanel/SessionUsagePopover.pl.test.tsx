import type { AgorClient } from '@agor-live/client';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { SessionUsagePopover } from './SessionUsagePopover';

vi.hoisted(() => localStorage.setItem('agor.ui.language', 'pl'));

afterEach(() => {
  cleanup();
  localStorage.removeItem('agor.ui.language');
});

it('labels session token counts by direction and keeps the USD amount in Polish notation', async () => {
  const get = vi.fn().mockResolvedValue({
    usage_summary: {
      cost: 1.25,
      total: 45,
      input: 20,
      output: 10,
      cacheRead: 11,
      cacheCreation: 4,
    },
  });
  const client = { service: () => ({ get }) } as unknown as AgorClient;
  render(<SessionUsagePopover client={client} sessionId="test" />);
  fireEvent.click(screen.getByRole('button', { name: 'Pokaż zużycie tokenów w sesji' }));
  for (const [label, value] of [
    ['Szacowany koszt', '1,2500 USD'],
    ['Tokeny łącznie', '45'],
    ['Tokeny wejściowe', '20'],
    ['Tokeny wyjściowe', '10'],
    ['Odczyt z pamięci podręcznej', '11'],
    ['Zapis do pamięci podręcznej', '4'],
  ]) {
    const row = (await screen.findByText(label)).closest('tr');
    expect(row).toHaveTextContent(value);
  }
});
