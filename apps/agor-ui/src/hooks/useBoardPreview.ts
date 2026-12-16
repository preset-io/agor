import type {
  ArtifactID,
  BoardFileItem,
  BranchID,
  KnowledgeDocumentID,
  SessionID,
} from '@agor-live/client';
import { useRef, useState } from 'react';
import { useStableCallback } from './useStableCallback';

/**
 * What the board's preview pane shows. Branch details also stands for apps and
 * pull requests. The other kinds carry their Files item, which names them in
 * the header and says where they came from (an upload has no other metadata to
 * read). Each open is a new object, which is how the pane knows to take focus.
 */
export type BoardPreviewTarget =
  | {
      kind: 'branch';
      id: BranchID;
      /** The conversation it was opened from, if any. */
      fromSessionId?: SessionID;
    }
  | { kind: 'artifact'; id: ArtifactID; item: BoardFileItem }
  | { kind: 'document'; id: KnowledgeDocumentID; item: BoardFileItem }
  | { kind: 'upload'; ref: string; item: BoardFileItem };

/** The preview for a Files item: apps and pull requests open as Branch details. */
export function boardFilePreviewTarget(item: BoardFileItem): BoardPreviewTarget {
  switch (item.kind) {
    case 'app':
      return { kind: 'branch', id: item.id as BranchID };
    case 'artifact':
      return { kind: 'artifact', id: item.id as ArtifactID, item };
    case 'document':
      return { kind: 'document', id: item.id as KnowledgeDocumentID, item };
    case 'upload':
      return { kind: 'upload', ref: item.id, item };
  }
}

/** True when the preview shows this Files item. */
export function isPreviewing(target: BoardPreviewTarget | null | undefined, item: BoardFileItem) {
  if (!target) return false;
  const id = target.kind === 'upload' ? target.ref : target.id;
  const kind = target.kind === 'branch' ? 'app' : target.kind;
  return kind === item.kind && id === item.id;
}

/** The tab key for an item, `<kind>:<id>`; one tab per item. */
export const previewTabKey = (target: BoardPreviewTarget) =>
  `${target.kind}:${target.kind === 'upload' ? target.ref : target.id}`;

export interface OpenPreviewOptions {
  /** Where focus returns on close. Defaults to the element focused at open time. */
  returnFocus?: HTMLElement | null;
  /** Opened by new work, not by the person: focus stays where it is. */
  auto?: boolean;
  /** Adds the tab without showing it. */
  keepActive?: boolean;
}

interface BoardPreviewTabs {
  boardId: string;
  items: BoardPreviewTarget[];
  /** The item on screen; null while a fixed tab (Board, Files, Sessions) shows. */
  activeKey: string | null;
}

/**
 * The items open as tabs in the work pane, kept per board and dropped when the
 * board changes. Not persisted. Opening an item that is already open brings
 * its tab forward with the new target. `returnFocusRef` holds whatever opened
 * the last item, for focus to return to on close.
 */
export function useBoardPreview(boardId: string) {
  const [state, setState] = useState<BoardPreviewTabs | null>(null);
  // Dropped in the render the board changes in, so going back does not bring them back.
  if (state && state.boardId !== boardId) setState(null);
  const tabs = state && state.boardId === boardId ? state : null;
  const items = tabs?.items ?? EMPTY;
  const activeKey = tabs?.activeKey ?? null;
  const active = activeKey
    ? (items.find((item) => previewTabKey(item) === activeKey) ?? null)
    : null;
  const returnFocusRef = useRef<HTMLElement | null>(null);

  const openPreview = useStableCallback(
    (target: BoardPreviewTarget, options: OpenPreviewOptions = {}) => {
      const focused = document.activeElement;
      returnFocusRef.current = options.auto
        ? null
        : (options.returnFocus ??
          (focused instanceof HTMLElement && focused !== document.body ? focused : null));
      const key = previewTabKey(target);
      setState((prev) => {
        const current = prev?.boardId === boardId ? prev.items : [];
        const exists = current.some((item) => previewTabKey(item) === key);
        return {
          boardId,
          items: exists
            ? current.map((item) => (previewTabKey(item) === key ? target : item))
            : [...current, target],
          activeKey: options.keepActive && prev?.boardId === boardId ? prev.activeKey : key,
        };
      });
    }
  );

  /** Closes one item, the one on screen by default; closing the one on screen shows the fixed tab under it. */
  const closePreview = useStableCallback((key?: string) => {
    setState((prev) => {
      if (!prev || prev.boardId !== boardId) return prev;
      const closing = key ?? prev.activeKey;
      if (!closing) return prev;
      const index = prev.items.findIndex((item) => previewTabKey(item) === closing);
      if (index < 0) return prev;
      const items = prev.items.filter((_, i) => i !== index);
      return { boardId, items, activeKey: prev.activeKey === closing ? null : prev.activeKey };
    });
  });

  /** Shows an open item, or null for the fixed tab under it. */
  const activatePreview = useStableCallback((key: string | null) => {
    setState((prev) =>
      prev && prev.boardId === boardId && prev.activeKey !== key
        ? { ...prev, activeKey: key }
        : prev
    );
  });

  return { items, active, activeKey, returnFocusRef, openPreview, closePreview, activatePreview };
}

const EMPTY: BoardPreviewTarget[] = [];
