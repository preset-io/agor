import type { AgorClient, BoardFileItem } from '@agor-live/client';
import { renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useSessionWork } from './useSessionWork';

const pages = vi.hoisted(() => ({ next: [] as BoardFileItem[][] }));
vi.mock('./useBoardFiles', () => ({
  fetchBoardFiles: vi.fn(async () => ({ data: pages.next.shift() ?? [] })),
}));

const item = (id: string): BoardFileItem =>
  ({ kind: 'artifact', id, name: id, created_at: `2026-12-16T10:00:0${id}Z` }) as BoardFileItem;

const service = { on: vi.fn(), removeListener: vi.fn() };
const client = { service: () => service } as unknown as AgorClient;

afterEach(() => {
  pages.next = [];
});

describe('useSessionWork', () => {
  it('reports only work that appears after the first read', async () => {
    pages.next = [[item('1')], [item('1'), item('2')]];
    const onNewWork = vi.fn();
    const { result, rerender } = renderHook(
      ({ status }) =>
        useSessionWork(client, { session_id: 's1' as never, status }, 'b1', onNewWork),
      { initialProps: { status: 'running' as never } }
    );
    await waitFor(() => expect(result.current).toHaveLength(1));
    expect(onNewWork).not.toHaveBeenCalled();

    // The turn finishes: a fresh read finds the new artifact.
    rerender({ status: 'idle' as never });
    await waitFor(() => expect(result.current).toHaveLength(2));
    expect(onNewWork).toHaveBeenCalledWith([item('2')]);
  });
});
