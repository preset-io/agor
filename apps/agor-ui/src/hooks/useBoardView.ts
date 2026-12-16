import { useCallback, useEffect, useRef, useState } from 'react';
import { useUserLocalStorage } from './useUserLocalStorage';

interface BoardViewVisit<V extends string> {
  boardId: string;
  view: V;
}

/**
 * Which board tab is on screen. A tab row pick is remembered per user per
 * board; every other jump (Show on board, deep links, "go to card") is a
 * visit that lasts until the board changes or the person picks a tab.
 *
 * `order` is the board's shown tab order; its first tab is where people land
 * the first time, or when their picked tab is no longer shown.
 */
export function useBoardView<V extends string>({
  userId,
  boardId,
  order,
  fallback,
}: {
  userId: string | null | undefined;
  boardId: string | null;
  order: readonly V[];
  /** Shown when the order is empty. */
  fallback: V;
}) {
  const [picked, setPicked] = useUserLocalStorage<V | null>(
    boardId ? userId : null,
    `board-view:${boardId}`,
    null
  );

  const [visit, setVisit] = useState<BoardViewVisit<V> | null>(null);
  const pickedShown = !!picked && order.includes(picked);
  const landingRef = useRef({ pickedShown, first: order[0] });
  landingRef.current = { pickedShown, first: order[0] };
  // A visit belongs to its board; one made for the board being opened survives.
  // Without a pick, the first tab is where this visit lands, so an editor
  // moving another tab first later changes nothing on screen.
  useEffect(() => {
    setVisit((current) => {
      if (current?.boardId === boardId) return current;
      const { pickedShown: hasPick, first } = landingRef.current;
      return boardId && !hasPick && first ? { boardId, view: first } : null;
    });
  }, [boardId]);

  const visitView = visit && visit.boardId === boardId ? visit.view : null;
  const view =
    (visitView && order.includes(visitView) ? visitView : null) ??
    (pickedShown ? picked : null) ??
    order[0] ??
    fallback;

  const pick = useCallback(
    (next: V) => {
      setVisit(null);
      setPicked(next);
    },
    [setPicked]
  );

  /** Shows `next` for this visit only. `forBoardId` is the board being opened, if not this one. */
  const visit_ = useCallback(
    (next: V, forBoardId?: string | null) => {
      const target = forBoardId ?? boardId;
      if (target) setVisit({ boardId: target, view: next });
    },
    [boardId]
  );

  return { view, pick, visit: visit_ };
}
