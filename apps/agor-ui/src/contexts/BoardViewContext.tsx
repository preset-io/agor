import { createContext, useContext } from 'react';
import type { BoardPreviewTarget, OpenPreviewOptions } from '../hooks/useBoardPreview';
import type { PaneView } from '../utils/boardViews';

/**
 * The work pane's view and the item open in it, for components inside the
 * board's main area, so App passes no pane props through them. Separate from
 * `AppActionsContext`, which carries only identity-stable handlers: `view` and
 * `previewTarget` change often. The conversation's width and Expand are not
 * here, so resizing re-renders nothing that reads this.
 */
export interface BoardViewContextValue {
  /**
   * The pane's fixed tab, or `chat` while the pane is closed. Null on the phone
   * pages, which have no pane: previews open as a bottom sheet and the session
   * page keeps its own layout (branch strip and menu).
   */
  view: PaneView | null;
  /** Shows the Board tab, pans to the branch or artifact card, outlines it and anchors a tip. */
  showOnBoard: (id: string, kind?: 'branch' | 'artifact') => void;
  /** The item on screen in the pane; null while a fixed tab shows. */
  previewTarget: BoardPreviewTarget | null;
  /** Opens the item as a tab in the pane, or brings its tab forward. */
  openPreview: (target: BoardPreviewTarget, options?: OpenPreviewOptions) => void;
  closePreview: () => void;
  /** Switches the conversation column to this conversation. */
  openConversation: (sessionId: string) => void;
  /** Set while the work is expanded: the conversation shows as a strip with this way back. */
  strip?: { onShowAll: () => void } | null;
  /** With the pane closed, the thread and composer keep this reading width under a full-width header. */
  readingWidth?: number | null;
}

export const BoardViewContext = createContext<BoardViewContextValue | null>(null);

/** Null outside a board's main area and the phone's board pages (Home). */
export const useBoardViewContext = () => useContext(BoardViewContext);
