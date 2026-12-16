import type { BoardView } from '@agor-live/client';
import { AppstoreOutlined, FolderOutlined, MessageOutlined } from '@ant-design/icons';
import type React from 'react';

/** The tabs this build shows, in any stored order. */
export const AVAILABLE_BOARD_VIEWS: readonly BoardView[] = ['chat', 'board', 'files'];

export const BOARD_VIEW_LABELS: Record<BoardView, string> = {
  chat: 'Chat',
  board: 'Board',
  files: 'Files',
};

export const BOARD_VIEW_ICONS: Record<BoardView, React.ReactNode> = {
  chat: <MessageOutlined />,
  board: <AppstoreOutlined />,
  files: <FolderOutlined />,
};

/** The views to draw, in the board's order. */
export const availableBoardViews = (order: readonly BoardView[]): BoardView[] =>
  order.filter((view) => AVAILABLE_BOARD_VIEWS.includes(view));

/**
 * Moves `view` by `delta` places among the shown views. Views that are not
 * shown keep their slots, so the full order always stays a permutation.
 */
export function moveBoardView(
  order: readonly BoardView[],
  view: BoardView,
  delta: number
): BoardView[] {
  const shown = availableBoardViews(order);
  const from = shown.indexOf(view);
  const to = Math.min(shown.length - 1, Math.max(0, from + delta));
  if (from < 0 || from === to) return [...order];
  shown.splice(from, 1);
  shown.splice(to, 0, view);
  let next = 0;
  return order.map((item) => (AVAILABLE_BOARD_VIEWS.includes(item) ? shown[next++] : item));
}

/** Alt + Left / Right on a focused tab moves it; any other key is not a move. */
export function boardViewMoveForKey(event: Pick<KeyboardEvent, 'altKey' | 'key'>): -1 | 1 | null {
  if (!event.altKey) return null;
  if (event.key === 'ArrowLeft') return -1;
  if (event.key === 'ArrowRight') return 1;
  return null;
}

/**
 * What the work pane beside the conversation shows. `chat` means the pane is
 * closed and the conversation has the width; Sessions is a pane tab only, so it
 * is not part of a board's stored order.
 */
export type PaneView = BoardView | 'sessions';
export type FixedPaneTab = Exclude<PaneView, 'chat'>;

export const PANE_TAB_LABELS: Record<FixedPaneTab, string> = {
  board: 'Board',
  files: 'Files',
  sessions: 'Sessions',
};

/** The board's stored order with Sessions after it: the landing order and the default tab order. */
export const paneViewOrder = (order: readonly BoardView[]): PaneView[] => [
  ...availableBoardViews(order),
  'sessions',
];

export const isFixedPaneTab = (key: string): key is FixedPaneTab => key in PANE_TAB_LABELS;

/** Up to this many tabs show in the row; the rest go in More. */
export const MAX_VISIBLE_PANE_TABS = 6;

/**
 * The tabs in the person's order: keys they have placed keep their places, new
 * ones follow in `present` order. Keys no longer present are dropped.
 */
export function orderPaneTabs(stored: readonly string[], present: readonly string[]): string[] {
  const shown = new Set(present);
  const placed = stored.filter((key) => shown.has(key));
  const placedSet = new Set(placed);
  return [...placed, ...present.filter((key) => !placedSet.has(key))];
}

/** Moves `key` to `to`'s place (or by `delta` places), keeping every other key in order. */
export function movePaneTab(order: readonly string[], key: string, to: string | number): string[] {
  const from = order.indexOf(key);
  if (from < 0) return [...order];
  const target =
    typeof to === 'number' ? Math.min(order.length - 1, Math.max(0, from + to)) : order.indexOf(to);
  if (target < 0 || target === from) return [...order];
  const next = [...order];
  next.splice(from, 1);
  next.splice(target, 0, key);
  return next;
}

/** The tabs in the row and in More. The active tab always shows, in the last slot if it would overflow. */
export function splitPaneTabs(
  order: readonly string[],
  active: string | null,
  max = MAX_VISIBLE_PANE_TABS
): { visible: string[]; more: string[] } {
  if (order.length <= max) return { visible: [...order], more: [] };
  const visible = order.slice(0, max);
  if (active && !visible.includes(active) && order.includes(active)) visible[max - 1] = active;
  const shown = new Set(visible);
  return { visible, more: order.filter((key) => !shown.has(key)) };
}

/**
 * The conversation's header and the work pane's tab row share this height
 * (plus their 1px divider), so the two dividers form one line across the screen.
 */
export const PANE_HEADER_HEIGHT = 56;
