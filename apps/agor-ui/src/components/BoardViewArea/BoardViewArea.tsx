import type { AgorClient, Board, User } from '@agor-live/client';
import {
  ArrowsAltOutlined,
  CloseOutlined,
  CommentOutlined,
  SettingOutlined,
  ShrinkOutlined,
} from '@ant-design/icons';
import { Badge, Button, Flex, Tooltip, theme } from 'antd';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  type ImperativePanelHandle,
  Panel,
  PanelGroup,
  PanelResizeHandle,
} from 'react-resizable-panels';
import { useAppActions } from '../../contexts/AppActionsContext';
import { BoardViewContext, type BoardViewContextValue } from '../../contexts/BoardViewContext';
import {
  type BoardPreviewTarget,
  type OpenPreviewOptions,
  previewTabKey,
  useBoardPreview,
} from '../../hooks/useBoardPreview';
import type { BoardViewShell } from '../../hooks/useBoardViewShell';
import { useElementWidth } from '../../hooks/useElementWidth';
import { useStableCallback } from '../../hooks/useStableCallback';
import { useUserLocalStorage } from '../../hooks/useUserLocalStorage';
import {
  type FixedPaneTab,
  isFixedPaneTab,
  orderPaneTabs,
  PANE_TAB_LABELS,
} from '../../utils/boardViews';
import { BoardEditModal } from '../BoardEditModal';
import { BoardFiles } from '../BoardFiles';
import { BoardPreviewPane } from '../BoardPreview';
import { BoardViewTabs, type PaneTab } from '../BoardViewTabs/BoardViewTabs';
import { BoardSessionsView } from './BoardSessionsView';
import { WorkPaneRail, type WorkPaneRailKey } from './WorkPaneRail';

// Matches the canvas panel's own `minSize` below; App caps the session panel with it.
export const CANVAS_MIN_SIZE_PERCENT = 20;

// The conversation beside the work: 420px, dragged between 360 and 560.
export const CHAT_WIDTH_PX = 420;
export const CHAT_MIN_WIDTH_PX = 360;
export const CHAT_MAX_WIDTH_PX = 560;
// Expanded, the conversation is a strip you can still type in.
export const CHAT_STRIP_WIDTH_PX = 272;
// With nothing open, the conversation reads at this width.
export const CHAT_READING_WIDTH_PX = 720;
// Narrower than the conversation plus this, the open pane takes the width and the conversation is a strip.
export const PANE_MIN_WIDTH_PX = 400;
// The card padding and the gap between the conversation and the pane.
const BOARD_GUTTERS_PX = 24;

/** What the conversation may use beside the open pane in `width`. */
export const chatRoomBesidePane = (width: number) => width - BOARD_GUTTERS_PX - PANE_MIN_WIDTH_PX;

/**
 * Whether a board's left panel goes to icons by itself: while the work is
 * expanded, or when the conversation could not keep 360px beside the open
 * pane with the panel open. A choice the person made is applied by the caller.
 */
export const leftPanelAutoRail = ({
  paneOpen,
  expanded,
  viewportWidth,
  leftPanelWidth,
}: {
  paneOpen: boolean;
  expanded: boolean;
  viewportWidth: number;
  leftPanelWidth: number;
}) =>
  paneOpen && (expanded || chatRoomBesidePane(viewportWidth - leftPanelWidth) < CHAT_MIN_WIDTH_PX);
const CHAT_KEY_STEP_PX = 16;
// Below this pane width the header's Comments button is icon and count only.
const PANE_COMPACT_HEADER_PX = 640;
const NO_EXTRA_TABS: ExtraPaneTab[] = [];
// Stable: useUserLocalStorage re-reads storage whenever its initial value changes identity.
const NO_TAB_ORDER: string[] = [];

const clampChatWidth = (px: number) =>
  Math.min(CHAT_MAX_WIDTH_PX, Math.max(CHAT_MIN_WIDTH_PX, Math.round(px)));

/** Whether focus can land on `element`: still on the page, and not inert or hidden. */
const canTakeFocus = (element: HTMLElement | null): element is HTMLElement =>
  !!element?.isConnected &&
  !element.closest('[inert], [aria-hidden="true"]') &&
  (element.checkVisibility?.() ?? true);

interface BoardViewAreaProps {
  shell: BoardViewShell;
  client: AgorClient | null;
  user: User | null | undefined;
  board: Board | undefined;
  /** The conversation on screen, marked as current in the preview. */
  currentSessionId?: string | null;
  /** The canvas, or Home / the teammates directory in its place. */
  canvas: React.ReactNode;
  /** The conversation column's content. */
  conversation: React.ReactNode;
  /** Home and the teammates directory only: session panel sizes, in percent of this area. */
  sessionPanel: { size: number; minSize: number; maxSize: number };
  /** A divider drag while a session is shown on Home; drags without one are not kept. */
  onSessionPanelResize?: (size: number) => void;
  /** Closable pane tabs owned by App (the event stream, comments), shown while present. */
  extraTabs?: ExtraPaneTab[];
  /** The Comments button in the pane's header: the board's unread count. */
  comments?: { unread: number; mentioned: boolean; onOpen: () => void };
  onUpdateBoard?: (boardId: string, updates: Partial<Board>) => unknown;
}

export interface ExtraPaneTab {
  key: string;
  label: string;
  node: React.ReactNode;
  onClose: () => void;
  /** A change shows the tab again, as when its button is pressed while it is open. */
  reveal?: number;
}

/**
 * A board's main area: the conversation, always on screen, and one work pane
 * beside it with Board, Files and Sessions and the items opened from them
 * (drafts, files, apps) as tabs that close. Closed, the pane is an icon rail on
 * the right edge and the conversation centers at reading width. Expand gives
 * the work the width and leaves the conversation as a strip. The canvas,
 * Files and Sessions stay mounted once shown, so their state survives a switch.
 *
 * Home and the teammates directory keep the canvas-and-session split.
 */
export const BoardViewArea: React.FC<BoardViewAreaProps> = (props) =>
  props.shell.ready && props.board ? (
    <BoardWorkLayout {...props} board={props.board} />
  ) : (
    <HomeSplit {...props} />
  );

const BoardWorkLayout: React.FC<BoardViewAreaProps & { board: Board }> = ({
  shell,
  client,
  user,
  board,
  currentSessionId,
  canvas,
  conversation,
  extraTabs = NO_EXTRA_TABS,
  comments,
  onUpdateBoard,
}) => {
  const { token } = theme.useToken();
  const { onSessionClick } = useAppActions();
  const userId = user?.user_id;
  const { view, pick, visit, paneOrder, showOnBoard, boardId } = shell;
  const {
    items,
    active: activeItem,
    activeKey: activeItemKey,
    returnFocusRef,
    openPreview: openItem,
    closePreview: closeItem,
    activatePreview,
  } = useBoardPreview(boardId);

  const [keptChatWidth, setChatWidth] = useUserLocalStorage<number>(
    userId,
    'work-pane:chat-width',
    CHAT_WIDTH_PX
  );
  const [expandedPick, setExpanded] = useUserLocalStorage<boolean>(
    userId,
    'work-pane:expanded',
    false
  );
  const [tabOrder, setTabOrder] = useUserLocalStorage<string[]>(
    userId,
    'work-pane:tab-order',
    NO_TAB_ORDER
  );
  // Set when the person closes the pane; new work then waits behind a dot.
  const [closedByUser, setClosedByUser] = useUserLocalStorage<boolean>(
    userId,
    `work-pane:closed:${boardId}`,
    false
  );
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [news, setNews] = useState<Partial<Record<WorkPaneRailKey, string>>>({});

  const paneOpen = view !== 'chat';
  const fixedTabs = useMemo(() => paneOrder.filter(isFixedPaneTab), [paneOrder]);
  // The fixed tab under the items, and the one the pane reopens on.
  const lastFixedRef = useRef<FixedPaneTab>(fixedTabs[0] ?? 'board');
  if (isFixedPaneTab(view)) lastFixedRef.current = view;
  // An extra tab (Events, Comments) shows over whatever else is open while it is picked.
  const [pickedExtra, setPickedExtra] = useState<string | null>(null);
  const shownExtra = extraTabs.find((tab) => tab.key === pickedExtra) ?? null;
  const activeKey = shownExtra
    ? shownExtra.key
    : activeItem
      ? (activeItemKey as string)
      : isFixedPaneTab(view)
        ? view
        : null;

  const areaRef = useRef<HTMLDivElement>(null);
  const areaWidth = useElementWidth(areaRef);
  // Short of room the conversation shrinks first, to 360; App then takes the
  // left panel to icons; still short, the work expands by itself.
  const room = chatRoomBesidePane(areaWidth);
  const narrow = areaWidth > 0 && room < CHAT_MIN_WIDTH_PX;
  const expanded = paneOpen && (expandedPick || narrow);
  const chatWidth = expanded
    ? CHAT_STRIP_WIDTH_PX
    : areaWidth > 0
      ? Math.max(CHAT_MIN_WIDTH_PX, Math.min(clampChatWidth(keptChatWidth), room))
      : clampChatWidth(keptChatWidth);
  // A narrow pane keeps its tabs in view: the header's Comments button drops its label.
  const compactHeader = areaWidth > 0 && areaWidth - chatWidth < PANE_COMPACT_HEADER_PX;

  const openPane = (tab: FixedPaneTab = lastFixedRef.current, persist = true) => {
    setClosedByUser(false);
    setNews((current) => {
      const { [tab]: _seen, ...rest } = current;
      return rest;
    });
    if (persist) pick(tab);
    else visit(tab);
  };

  const pickTab = useStableCallback((key: string) => {
    const extra = extraTabs.some((tab) => tab.key === key);
    setPickedExtra(extra ? key : null);
    if (extra) {
      if (!paneOpen) openPane();
      return;
    }
    if (isFixedPaneTab(key)) {
      activatePreview(null);
      openPane(key);
      return;
    }
    activatePreview(key);
    if (!paneOpen) openPane();
  });

  const closePane = useStableCallback(() => {
    setClosedByUser(true);
    setExpanded(false);
    pick('chat');
  });

  // New work opens the pane by itself (a draft in its own tab), unless the
  // person closed it: then it waits behind a dot on the rail.
  const openPreview = useStableCallback(
    (target: BoardPreviewTarget, options: OpenPreviewOptions = {}) => {
      const waits = options.auto && !paneOpen && closedByUser;
      openItem(target, { ...options, keepActive: waits });
      if (waits) {
        setNews((current) => ({ ...current, preview: 'Something new is ready' }));
        return;
      }
      if (!paneOpen) openPane(lastFixedRef.current, !options.auto);
    }
  );

  const closePreview = useStableCallback(() => closeItem());

  // From the strip: give the conversation its width back, or close the pane when there is no room for both.
  const showWholeConversation = useStableCallback(() => {
    if (narrow) closePane();
    else setExpanded(false);
  });

  const openConversation = useStableCallback((sessionId: string) => {
    onSessionClick?.(sessionId);
  });

  const context = useMemo<BoardViewContextValue>(
    () => ({
      view,
      showOnBoard,
      previewTarget: activeItem,
      openPreview,
      closePreview,
      openConversation,
      strip: expanded ? { onShowAll: showWholeConversation } : null,
      readingWidth: paneOpen ? null : CHAT_READING_WIDTH_PX,
    }),
    [
      view,
      showOnBoard,
      activeItem,
      openPreview,
      closePreview,
      openConversation,
      expanded,
      showWholeConversation,
      paneOpen,
    ]
  );

  // Show on board, a branch link or "go to card" pick Board: an item on screen gives way.
  // biome-ignore lint/correctness/useExhaustiveDependencies: only when Board is asked for.
  useEffect(() => {
    if (view === 'board' && shell.highlightTip) activatePreview(null);
  }, [view, shell.highlightTip]);

  // An extra tab that appears, or is asked for again, shows.
  const reveals = extraTabs.map((tab) => `${tab.key}:${tab.reveal ?? 0}`).join('|');
  const revealedRef = useRef(new Set<string>());
  useEffect(() => {
    const next = new Set(reveals ? reveals.split('|') : []);
    for (const signature of next) {
      if (!revealedRef.current.has(signature))
        pickTab(signature.slice(0, signature.lastIndexOf(':')));
    }
    revealedRef.current = next;
  }, [reveals, pickTab]);

  // Files, Sessions mount the first time they are shown, then stay (hidden elsewhere).
  const shownTab = shownExtra || activeItem ? null : paneOpen ? view : null;
  const [mounted, setMounted] = useState<Partial<Record<FixedPaneTab, true>>>({});
  if (shownTab && isFixedPaneTab(shownTab) && !mounted[shownTab]) {
    setMounted((current) => ({ ...current, [shownTab]: true }));
  }

  const tabs: PaneTab[] = useMemo(() => {
    const present = [...fixedTabs, ...items.map(previewTabKey), ...extraTabs.map((tab) => tab.key)];
    const labels = new Map([
      ...items.map((item) => [previewTabKey(item), previewTabLabel(item)] as const),
      ...extraTabs.map((tab) => [tab.key, tab.label] as const),
    ]);
    return orderPaneTabs(tabOrder, present).map((key) => ({
      key,
      label: isFixedPaneTab(key) ? PANE_TAB_LABELS[key] : (labels.get(key) ?? 'Preview'),
      closable: !isFixedPaneTab(key),
    }));
  }, [fixedTabs, items, tabOrder, extraTabs]);

  // Focus follows an item the person opened; closing it returns focus to whatever opened it.
  const paneBodyRef = useRef<HTMLElement>(null);
  const focusedKeyRef = useRef<string | null>(null);
  useLayoutEffect(() => {
    if (!activeItem) {
      if (!focusedKeyRef.current) return;
      focusedKeyRef.current = null;
      const trigger = returnFocusRef.current;
      returnFocusRef.current = null;
      const focused = document.activeElement;
      if (focused && focused !== document.body) return;
      if (canTakeFocus(trigger)) trigger.focus();
      return;
    }
    if (focusedKeyRef.current !== activeItemKey && paneOpen && returnFocusRef.current) {
      focusedKeyRef.current = activeItemKey;
      paneBodyRef.current?.focus();
    }
  }, [activeItem, activeItemKey, paneOpen, returnFocusRef]);

  // Drag or arrow keys on the divider set the conversation's width, kept per person.
  const dragRef = useRef<{ startX: number; startWidth: number } | null>(null);
  const resizable = paneOpen && !expanded;

  const card: React.CSSProperties = {
    borderRadius: token.borderRadiusLG,
    border: `${token.lineWidth}px ${token.lineType} ${token.colorBorderSecondary}`,
    overflow: 'hidden',
  };

  // A hidden layer must not paint: React Flow sets `visibility: visible` on its
  // nodes, which beats a hidden parent, so opacity and stacking hide it too.
  const layer = (shown: boolean): React.CSSProperties => ({
    position: 'absolute',
    inset: 0,
    visibility: shown ? 'visible' : 'hidden',
    opacity: shown ? 1 : 0,
    zIndex: shown ? 1 : 0,
    pointerEvents: shown ? undefined : 'none',
  });

  return (
    <BoardViewContext.Provider value={context}>
      <div
        ref={areaRef}
        style={{
          display: 'flex',
          height: '100%',
          minWidth: 0,
          // Cards on the layout background, as in the prototype. The left side is
          // 4px: with the left panel's 4px resize handle the gap is 8px, like chat to pane.
          padding: token.paddingXS,
          paddingInlineStart: token.paddingXXS,
          background: token.colorBgLayout,
        }}
      >
        <section
          aria-label="Conversation"
          style={{
            width: paneOpen ? chatWidth : undefined,
            flex: paneOpen ? 'none' : 1,
            minWidth: 0,
            height: '100%',
            display: 'flex',
            justifyContent: 'center',
            background: token.colorBgContainer,
            ...card,
          }}
        >
          <div
            style={{
              width: '100%',
              height: '100%',
              minWidth: 0,
            }}
          >
            {conversation}
          </div>
        </section>
        {paneOpen && (
          // biome-ignore lint/a11y/useSemanticElements: a draggable divider has no native element; role=separator is the ARIA pattern.
          <div
            role="separator"
            aria-orientation="vertical"
            aria-label="Conversation width"
            aria-valuemin={CHAT_MIN_WIDTH_PX}
            aria-valuemax={CHAT_MAX_WIDTH_PX}
            aria-valuenow={chatWidth}
            tabIndex={resizable ? 0 : -1}
            onKeyDown={(event) => {
              if (!resizable) return;
              const step =
                event.key === 'ArrowLeft'
                  ? -CHAT_KEY_STEP_PX
                  : event.key === 'ArrowRight'
                    ? CHAT_KEY_STEP_PX
                    : 0;
              if (!step) return;
              event.preventDefault();
              setChatWidth(clampChatWidth(chatWidth + step));
            }}
            onPointerDown={(event) => {
              if (!resizable) return;
              event.currentTarget.setPointerCapture(event.pointerId);
              dragRef.current = { startX: event.clientX, startWidth: chatWidth };
            }}
            onPointerMove={(event) => {
              const drag = dragRef.current;
              if (!drag) return;
              setChatWidth(clampChatWidth(drag.startWidth + event.clientX - drag.startX));
            }}
            onPointerUp={() => {
              dragRef.current = null;
            }}
            style={{
              width: token.paddingXS,
              flexShrink: 0,
              cursor: resizable ? 'col-resize' : 'default',
              background: 'transparent',
              touchAction: 'none',
            }}
          />
        )}
        <section
          aria-label="Work"
          inert={!paneOpen}
          style={{
            display: paneOpen ? 'flex' : 'none',
            flexDirection: 'column',
            flex: 1,
            minWidth: 0,
            height: '100%',
            background: token.colorBgContainer,
            ...card,
          }}
        >
          <BoardViewTabs
            tabs={tabs}
            activeKey={activeKey ?? ''}
            onPick={pickTab}
            onClose={(key) => {
              const extra = extraTabs.find((tab) => tab.key === key);
              if (!extra) {
                closeItem(key);
                return;
              }
              if (pickedExtra === key) setPickedExtra(null);
              extra.onClose();
            }}
            onReorder={(order) => setTabOrder(order)}
            extra={
              <>
                {comments && (
                  <Tooltip title="Comments on this board">
                    <Badge
                      count={comments.unread}
                      size="small"
                      color={comments.mentioned ? token.colorError : token.colorPrimary}
                    >
                      <Button
                        type="text"
                        size="small"
                        icon={<CommentOutlined />}
                        aria-label={
                          comments.unread > 0 ? `Comments, ${comments.unread} unread` : 'Comments'
                        }
                        onClick={comments.onOpen}
                      >
                        {compactHeader ? null : 'Comments'}
                      </Button>
                    </Badge>
                  </Tooltip>
                )}
                <Tooltip title="Board settings">
                  <Button
                    type="text"
                    size="small"
                    aria-label="Board settings"
                    icon={<SettingOutlined />}
                    onClick={() => setSettingsOpen(true)}
                  />
                </Tooltip>
                <Tooltip
                  title={
                    expanded
                      ? 'Give the conversation its width back'
                      : 'Expand: give the work the full width'
                  }
                >
                  <Button
                    type="text"
                    size="small"
                    aria-label={expanded ? 'Shrink the work' : 'Expand the work'}
                    aria-pressed={expanded}
                    disabled={narrow}
                    icon={expanded ? <ShrinkOutlined /> : <ArrowsAltOutlined />}
                    onClick={() => setExpanded(!expandedPick)}
                  />
                </Tooltip>
                <Tooltip title="Close. The conversation goes back to full width.">
                  <Button
                    type="text"
                    size="small"
                    aria-label="Close the work pane"
                    icon={<CloseOutlined />}
                    onClick={closePane}
                  />
                </Tooltip>
              </>
            }
          />
          <div style={{ flex: 1, minHeight: 0, position: 'relative' }}>
            {/* Hidden, not unmounted: React Flow keeps its camera, Files and Sessions their state. */}
            <div
              inert={shownTab !== 'board'}
              aria-hidden={shownTab !== 'board' || undefined}
              style={{ ...layer(shownTab === 'board'), overflow: 'hidden' }}
            >
              {canvas}
            </div>
            {mounted.files && (
              <div
                inert={shownTab !== 'files'}
                aria-hidden={shownTab !== 'files' || undefined}
                style={layer(shownTab === 'files')}
              >
                <BoardFiles client={client} boardId={boardId} active={shownTab === 'files'} />
              </div>
            )}
            {mounted.sessions && (
              <div
                inert={shownTab !== 'sessions'}
                aria-hidden={shownTab !== 'sessions' || undefined}
                style={layer(shownTab === 'sessions')}
              >
                <BoardSessionsView
                  board={board}
                  onSessionClick={(sessionId) => onSessionClick?.(sessionId)}
                />
              </div>
            )}
            {shownExtra && <div style={layer(true)}>{shownExtra.node}</div>}
            {activeItem && !shownExtra && (
              <div style={layer(true)}>
                <BoardPreviewPane
                  ref={paneBodyRef}
                  target={activeItem}
                  client={client}
                  user={user}
                  currentSessionId={currentSessionId}
                  onShowOnBoard={(id, kind) => {
                    activatePreview(null);
                    showOnBoard(id, kind);
                  }}
                  onClose={closePreview}
                />
              </div>
            )}
          </div>
        </section>
        {!paneOpen && (
          <WorkPaneRail
            news={news}
            hasPreview={items.length > 0}
            onOpen={(key) => {
              if (key === 'preview') {
                const last =
                  activeItemKey ?? (items.length ? previewTabKey(items[items.length - 1]) : null);
                if (last) pickTab(last);
                setNews(({ preview: _seen, ...rest }) => rest);
                return;
              }
              pickTab(key);
            }}
          />
        )}
      </div>
      {settingsOpen && (
        <BoardEditModal
          board={board}
          client={client}
          open
          onClose={() => setSettingsOpen(false)}
          onUpdate={onUpdateBoard}
          currentUser={user}
        />
      )}
    </BoardViewContext.Provider>
  );
};

/** An item tab's text: the item's own name where it has one. */
function previewTabLabel(target: BoardPreviewTarget): string {
  if (target.kind === 'branch') return 'Branch details';
  return target.item.name || 'Preview';
}

/** Home and the teammates directory: the page with the session panel beside it, as before. */
const HomeSplit: React.FC<BoardViewAreaProps> = ({
  canvas,
  conversation,
  sessionPanel,
  onSessionPanelResize,
}) => {
  const { token } = theme.useToken();
  const resizeDraggingRef = useRef(false);
  const sessionPanelRef = useRef<ImperativePanelHandle>(null);
  const conversationShown = conversation != null;
  // Re-resize when the kept size or the area's share changes (the left panel toggling).
  useEffect(() => {
    if (conversationShown) sessionPanelRef.current?.resize(sessionPanel.size);
  }, [conversationShown, sessionPanel.size]);
  return (
    <Flex vertical style={{ height: '100%' }}>
      <PanelGroup
        id="canvas-session"
        direction="horizontal"
        onLayout={(sizes) => {
          // Persist only user drags, so panel open/close does not overwrite the preference.
          if (resizeDraggingRef.current && sizes.length === 2) onSessionPanelResize?.(sizes[1]);
        }}
      >
        <Panel
          id="canvas-panel"
          order={1}
          defaultSize={conversationShown ? 100 - sessionPanel.size : 100}
          minSize={CANVAS_MIN_SIZE_PERCENT}
        >
          <div style={{ position: 'relative', overflow: 'hidden', height: '100%' }}>{canvas}</div>
        </Panel>
        {conversationShown && (
          <>
            <PanelResizeHandle
              style={{
                width: 4,
                background: token.colorBorderSecondary,
                cursor: 'col-resize',
              }}
              onDragging={(isDragging) => {
                resizeDraggingRef.current = isDragging;
              }}
            />
            <Panel
              id="session-panel"
              order={2}
              ref={sessionPanelRef}
              defaultSize={sessionPanel.size}
              minSize={sessionPanel.minSize}
              maxSize={sessionPanel.maxSize}
            >
              {conversation}
            </Panel>
          </>
        )}
      </PanelGroup>
    </Flex>
  );
};
