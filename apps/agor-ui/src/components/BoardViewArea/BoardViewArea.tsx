import type { AgorClient, Board, User } from '@agor-live/client';
import { ArrowsAltOutlined, CloseOutlined, ShrinkOutlined } from '@ant-design/icons';
import { Button, Flex, Tooltip, theme } from 'antd';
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
const CHAT_KEY_STEP_PX = 16;
const EVENTS_TAB_KEY = 'events';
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
  /** Boards: the event stream, shown as a closable pane tab while it is on. */
  eventStream?: { node: React.ReactNode; onClose: () => void };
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
  eventStream,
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
  const [news, setNews] = useState<Partial<Record<WorkPaneRailKey, string>>>({});

  const paneOpen = view !== 'chat';
  const fixedTabs = useMemo(() => paneOrder.filter(isFixedPaneTab), [paneOrder]);
  // The fixed tab under the items, and the one the pane reopens on.
  const lastFixedRef = useRef<FixedPaneTab>(fixedTabs[0] ?? 'board');
  if (isFixedPaneTab(view)) lastFixedRef.current = view;
  // The event stream tab shows over whatever else is open while it is picked.
  const [eventsPicked, setEventsPicked] = useState(false);
  const eventsShown = eventsPicked && !!eventStream;
  const activeKey = eventsShown
    ? EVENTS_TAB_KEY
    : activeItem
      ? (activeItemKey as string)
      : isFixedPaneTab(view)
        ? view
        : null;

  const areaRef = useRef<HTMLDivElement>(null);
  const areaWidth = useElementWidth(areaRef);
  const narrow = areaWidth > 0 && areaWidth < clampChatWidth(keptChatWidth) + PANE_MIN_WIDTH_PX;
  const expanded = paneOpen && (expandedPick || narrow);
  const chatWidth = expanded ? CHAT_STRIP_WIDTH_PX : clampChatWidth(keptChatWidth);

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
    setEventsPicked(key === EVENTS_TAB_KEY);
    if (key === EVENTS_TAB_KEY) {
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
    }),
    [view, showOnBoard, activeItem, openPreview, closePreview, openConversation]
  );

  // Show on board, a branch link or "go to card" pick Board: an item on screen gives way.
  // biome-ignore lint/correctness/useExhaustiveDependencies: only when Board is asked for.
  useEffect(() => {
    if (view === 'board' && shell.highlightTip) activatePreview(null);
  }, [view, shell.highlightTip]);

  // Turning the event stream on shows its tab.
  const eventsOn = !!eventStream;
  useEffect(() => {
    if (eventsOn) pickTab(EVENTS_TAB_KEY);
  }, [eventsOn, pickTab]);

  // Files, Sessions mount the first time they are shown, then stay (hidden elsewhere).
  const shownTab = eventsShown || activeItem ? null : paneOpen ? view : null;
  const [mounted, setMounted] = useState<Partial<Record<FixedPaneTab, true>>>({});
  if (shownTab && isFixedPaneTab(shownTab) && !mounted[shownTab]) {
    setMounted((current) => ({ ...current, [shownTab]: true }));
  }

  const tabs: PaneTab[] = useMemo(() => {
    const present = [
      ...fixedTabs,
      ...items.map(previewTabKey),
      ...(eventsOn ? [EVENTS_TAB_KEY] : []),
    ];
    const labels = new Map(items.map((item) => [previewTabKey(item), previewTabLabel(item)]));
    return orderPaneTabs(tabOrder, present).map((key) => ({
      key,
      label: isFixedPaneTab(key)
        ? PANE_TAB_LABELS[key]
        : key === EVENTS_TAB_KEY
          ? 'Events'
          : (labels.get(key) ?? 'Preview'),
      closable: !isFixedPaneTab(key),
    }));
  }, [fixedTabs, items, tabOrder, eventsOn]);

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

  const layer = (shown: boolean): React.CSSProperties => ({
    position: 'absolute',
    inset: 0,
    visibility: shown ? 'visible' : 'hidden',
  });

  return (
    <BoardViewContext.Provider value={context}>
      <div ref={areaRef} style={{ display: 'flex', height: '100%', minWidth: 0 }}>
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
          }}
        >
          <div
            style={{
              width: '100%',
              maxWidth: paneOpen ? undefined : CHAT_READING_WIDTH_PX,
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
              width: 4,
              flexShrink: 0,
              cursor: resizable ? 'col-resize' : 'default',
              background: token.colorBorderSecondary,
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
          }}
        >
          <BoardViewTabs
            tabs={tabs}
            activeKey={activeKey ?? ''}
            onPick={pickTab}
            onClose={(key) => {
              if (key !== EVENTS_TAB_KEY) {
                closeItem(key);
                return;
              }
              setEventsPicked(false);
              eventStream?.onClose();
            }}
            onReorder={(order) => setTabOrder(order)}
            extra={
              <>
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
            {eventsShown && <div style={layer(true)}>{eventStream?.node}</div>}
            {activeItem && !eventsShown && (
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
