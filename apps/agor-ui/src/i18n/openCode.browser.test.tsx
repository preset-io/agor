import { getAgenticToolUIIntegration } from '@agor/agentic-tools/ui';
import type { AgorClient } from '@agor/core/client';
import type { OpenCodeProviderSettings } from '@agor/core/types';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { page } from 'vitest/browser';
import { formatMessage } from './index';

const Providers = getAgenticToolUIIntegration('opencode').ProviderSettings!;
const originalWidth = window.innerWidth;
const originalHeight = window.innerHeight;
const settings: OpenCodeProviderSettings = {
  runtime: 'available',
  runtimeVersion: 'test',
  isolation: { mode: 'simple', boundary: 'logical' },
  providers: [
    {
      id: 'example',
      name: 'Board',
      runtimeAvailable: true,
      credentialPresence: 'present',
      authMethods: [],
      models: [],
    },
  ],
};

afterEach(async () => {
  cleanup();
  await page.viewport(originalWidth, originalHeight);
});

describe.each(['pl', 'en'] as const)('OpenCode provider layout (%s)', (language) => {
  it.each([360, 390, 1440])('fits both statuses at %i px', async (width) => {
    await page.viewport(width, 844);
    const client = { service: () => ({ find: async () => settings }) } as unknown as AgorClient;
    const text = formatMessage.bind(null, language);
    render(
      <div style={{ paddingInline: 32 }}>
        <Providers client={client} copyText={vi.fn()} text={text} />
      </div>
    );

    const name = await screen.findByText('Board');
    const title = name.closest('h4')!.getBoundingClientRect();
    const range = document.createRange();
    range.selectNodeContents(name);
    expect(range.getClientRects()).toHaveLength(1);
    const nameBox = range.getBoundingClientRect();

    for (const label of [text('Available in runtime'), text('Saved credential')]) {
      const tag = screen.getByText(label);
      expect(tag).toBeVisible();
      const box = tag.getBoundingClientRect();
      expect(box.left).toBeGreaterThanOrEqual(Math.max(0, title.left) - 1);
      expect(box.right).toBeLessThanOrEqual(Math.min(width, title.right) + 1);
      expect(tag.scrollWidth).toBeLessThanOrEqual(tag.clientWidth);
      if (width === 1440) {
        expect(box.top).toBeLessThan(nameBox.bottom);
        expect(box.bottom).toBeGreaterThan(nameBox.top);
      }
    }
  });
});
