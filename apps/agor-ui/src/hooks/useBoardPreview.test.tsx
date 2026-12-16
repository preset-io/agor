import type { BranchID } from '@agor-live/client';
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { previewTabKey, useBoardPreview } from './useBoardPreview';

const branchA = { kind: 'branch', id: 'branch-a' as BranchID } as const;
const branchB = { kind: 'branch', id: 'branch-b' as BranchID } as const;

afterEach(() => {
  cleanup();
  document.body.innerHTML = '';
});

describe('useBoardPreview', () => {
  it('opens items as tabs, brings an open one forward and closes them', () => {
    const { result } = renderHook(() => useBoardPreview('board-1'));
    expect(result.current.active).toBeNull();

    act(() => result.current.openPreview(branchA));
    act(() => result.current.openPreview(branchB));
    expect(result.current.items).toEqual([branchA, branchB]);
    expect(result.current.active).toEqual(branchB);

    // Opening an open item shows its tab instead of adding another.
    act(() => result.current.openPreview({ ...branchA }));
    expect(result.current.items).toHaveLength(2);
    expect(result.current.activeKey).toBe(previewTabKey(branchA));

    // Closing the one on screen shows the fixed tab under it.
    act(() => result.current.closePreview());
    expect(result.current.items).toEqual([branchB]);
    expect(result.current.active).toBeNull();

    act(() => result.current.activatePreview(previewTabKey(branchB)));
    expect(result.current.active).toEqual(branchB);
    act(() => result.current.closePreview(previewTabKey(branchB)));
    expect(result.current.items).toEqual([]);
  });

  it('adds a tab without showing it when asked to keep the one on screen', () => {
    const { result } = renderHook(() => useBoardPreview('board-1'));
    act(() => result.current.openPreview(branchA));
    act(() => result.current.openPreview(branchB, { auto: true, keepActive: true }));
    expect(result.current.items).toHaveLength(2);
    expect(result.current.active).toEqual(branchA);
  });

  it('drops the tabs when the board changes', () => {
    const { result, rerender } = renderHook(({ boardId }) => useBoardPreview(boardId), {
      initialProps: { boardId: 'board-1' },
    });
    act(() => result.current.openPreview(branchA));
    rerender({ boardId: 'board-2' });
    expect(result.current.items).toEqual([]);
    rerender({ boardId: 'board-1' });
    expect(result.current.items).toEqual([]);
  });

  it('keeps the trigger it was given, for focus to return to', () => {
    const trigger = document.createElement('button');
    const other = document.createElement('button');
    document.body.append(trigger, other);
    const { result } = renderHook(() => useBoardPreview('board-1'));

    other.focus();
    act(() => result.current.openPreview(branchA, { returnFocus: trigger }));
    expect(result.current.returnFocusRef.current).toBe(trigger);
  });

  it('defaults to the element focused at open time', () => {
    const trigger = document.createElement('button');
    document.body.append(trigger);
    const { result } = renderHook(() => useBoardPreview('board-1'));

    trigger.focus();
    act(() => result.current.openPreview(branchA));
    expect(result.current.returnFocusRef.current).toBe(trigger);
  });
});
