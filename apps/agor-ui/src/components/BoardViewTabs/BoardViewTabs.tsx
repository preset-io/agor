import { DownOutlined } from '@ant-design/icons';
import {
  Button,
  ConfigProvider,
  Dropdown,
  Tabs,
  type TabsProps,
  Tooltip,
  Typography,
  theme,
} from 'antd';
import React, { lazy, Suspense, useRef, useState } from 'react';
import { VISUALLY_HIDDEN_STYLE } from '../../utils/accessibility';
import {
  boardViewMoveForKey,
  movePaneTab,
  PANE_HEADER_HEIGHT,
  splitPaneTabs,
} from '../../utils/boardViews';
import type { SortableTabBarProps } from './SortableTabBar';

const SortableTabBar = lazy(() => import('./SortableTabBar'));

export const BOARD_VIEW_TABS_HEIGHT = PANE_HEADER_HEIGHT;
const ITEM_TAB_MAX_WIDTH = 160;
// Pills sit centred in the row, with room above and below; never touching the pane's edge.
const PILL_HEIGHT = 28;
const PILL_RADIUS = 6;
const SELECTED_WEIGHT = 500;
const DRAG_HINT = 'Drop to place it here. Agor remembers your order.';

export interface PaneTab {
  key: string;
  label: string;
  /** Items (drafts, files, apps) close; Board, Files and Sessions always stay. */
  closable: boolean;
}

interface BoardViewTabsProps {
  /** Every tab, in the person's order. */
  tabs: PaneTab[];
  activeKey: string;
  onPick: (key: string) => void;
  onClose: (key: string) => void;
  /** The whole new order. */
  onReorder: (order: string[]) => void;
  /** The pane's own controls, after the tabs. */
  extra?: React.ReactNode;
}

/**
 * The work pane's tab row: Board, Files and Sessions, then the items open in
 * the pane, which close. Text only. Up to six show; the rest are in More.
 * Drag, the context menu or Alt + arrow keys move a tab; the order is the person's own.
 */
export const BoardViewTabs: React.FC<BoardViewTabsProps> = ({
  tabs,
  activeKey,
  onPick,
  onClose,
  onReorder,
  extra,
}) => {
  const { token } = theme.useToken();
  const rowRef = useRef<HTMLDivElement>(null);
  const order = tabs.map((tab) => tab.key);
  const byKey = new Map(tabs.map((tab) => [tab.key, tab]));
  const { visible, more } = splitPaneTabs(order, activeKey);
  const [dragging, setDragging] = useState<string | null>(null);
  const [hovered, setHovered] = useState<string | null>(null);

  const focusTab = (key: string) =>
    rowRef.current
      ?.querySelector<HTMLElement>(`[data-node-key="${CSS.escape(key)}"] [role="tab"]`)
      ?.focus();

  const move = (moved: string, to: string | number) => {
    onReorder(movePaneTab(order, moved, to));
    // Keyed nodes move in the DOM, which can drop focus; keep it on the moved tab.
    requestAnimationFrame(() => focusTab(moved));
  };

  // The pointer is released over the dragged tab; that click is not a pick.
  const justDraggedRef = useRef(false);
  const handleDragEnd = (moved: string, over: string | null) => {
    setDragging(null);
    justDraggedRef.current = true;
    window.setTimeout(() => {
      justDraggedRef.current = false;
    }, 0);
    if (over && over !== moved) move(moved, over);
  };

  // The whole tab node carries the Move menu, so the keyboard's context-menu key
  // on the focused tab opens it too. Alt + arrows run in the capture phase: before
  // rc-tabs' arrow navigation, and stopping the browser's Alt + Left "back".
  const wrapNode: SortableTabBarProps['wrapNode'] = (node) => {
    const key = String(node.key);
    const index = order.indexOf(key);
    const tab = byKey.get(key);
    return (
      <Dropdown
        key={key}
        trigger={['contextMenu']}
        autoFocus
        onOpenChange={(open) => {
          const active = document.activeElement;
          if (!open && (!active || active === document.body || active.closest('.ant-dropdown'))) {
            focusTab(key);
          }
        }}
        menu={{
          items: [
            { key: 'left', label: 'Move left', disabled: index <= 0, onClick: () => move(key, -1) },
            {
              key: 'right',
              label: 'Move right',
              disabled: index >= order.length - 1,
              onClick: () => move(key, 1),
            },
            ...(tab?.closable
              ? [{ key: 'close', label: 'Close', onClick: () => onClose(key) }]
              : []),
          ],
        }}
      >
        {React.cloneElement(node as React.ReactElement<React.HTMLAttributes<HTMLElement>>, {
          // Hover is the selected fill at half strength; the selected pill keeps its own.
          style: {
            ...(node.props as React.HTMLAttributes<HTMLElement>).style,
            ...(hovered === key && key !== activeKey
              ? { background: token.colorFillQuaternary }
              : null),
          },
          onMouseEnter: () => setHovered(key),
          onMouseLeave: () => setHovered((current) => (current === key ? null : current)),
          onKeyDownCapture: (event: React.KeyboardEvent<HTMLElement>) => {
            const delta = boardViewMoveForKey(event);
            if (!delta) return;
            event.preventDefault();
            event.stopPropagation();
            move(key, delta);
          },
        })}
      </Dropdown>
    );
  };

  const items: TabsProps['items'] = visible.map((key) => {
    const tab = byKey.get(key);
    const text = tab?.label ?? key;
    const label = <SteadyLabel key={key} text={text} selected={key === activeKey} />;
    return {
      key,
      closable: !!tab?.closable,
      label:
        dragging === key ? (
          <Tooltip open placement="bottom" title={DRAG_HINT}>
            <span>{label}</span>
          </Tooltip>
        ) : tab?.closable ? (
          <Typography.Text
            ellipsis={{ tooltip: text }}
            style={{ maxWidth: ITEM_TAB_MAX_WIDTH, color: 'inherit' }}
          >
            <SteadyLabel text={text} selected={key === activeKey} />
          </Typography.Text>
        ) : (
          label
        ),
    };
  });

  const moreMenu = more.length > 0 && (
    <Dropdown
      menu={{
        items: more.map((key) => ({ key, label: byKey.get(key)?.label ?? key })),
        onClick: ({ key }) => onPick(key),
      }}
    >
      <Button type="text" size="small">
        More <DownOutlined />
      </Button>
    </Dropdown>
  );

  const renderTabBar: TabsProps['renderTabBar'] = (tabBarProps, DefaultTabBar) => (
    <Suspense fallback={<DefaultTabBar {...tabBarProps}>{wrapNode}</DefaultTabBar>}>
      <SortableTabBar
        tabBarProps={tabBarProps}
        DefaultTabBar={DefaultTabBar}
        keys={visible}
        wrapNode={wrapNode}
        regionRef={rowRef}
        onDragStart={setDragging}
        onDragEnd={handleDragEnd}
        onDragCancel={() => setDragging(null)}
      />
    </Suspense>
  );

  return (
    <div
      ref={rowRef}
      style={{
        flexShrink: 0,
        // A fixed row: it never changes height, and lines up with the conversation's header.
        boxSizing: 'border-box',
        height: PANE_HEADER_HEIGHT + 1,
        overflow: 'hidden',
        background: token.colorBgContainer,
        borderBottom: `1px solid ${token.colorBorderSecondary}`,
      }}
    >
      {/* Pills: antd's closable card tabs with a filled active tab and no borders. */}
      <ConfigProvider
        theme={{
          components: {
            Tabs: {
              // Card tabs without the card: no border or fill, the active tab's
              // background (colorBgContainer here) is the selected fill, and the
              // nav's own bottom line is off (the row draws the one divider).
              cardBg: 'transparent',
              cardGutter: token.marginXXS,
              cardHeightSM: PILL_HEIGHT,
              cardPaddingSM: `0 ${token.paddingSM}px`,
              itemColor: token.colorTextSecondary,
              itemHoverColor: token.colorText,
              itemSelectedColor: token.colorText,
              colorBorderSecondary: 'transparent',
              colorBgContainer: token.colorFillTertiary,
            },
          },
        }}
      >
        <Tabs
          type="editable-card"
          hideAdd
          size="small"
          activeKey={activeKey}
          onChange={(key) => {
            if (!justDraggedRef.current) onPick(key);
          }}
          onEdit={(key, action) => {
            if (action === 'remove' && typeof key === 'string') onClose(key);
          }}
          items={items}
          renderTabBar={renderTabBar}
          tabBarExtraContent={{
            right: (
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: token.marginXXS }}>
                {moreMenu}
                {extra}
              </span>
            ),
          }}
          tabBarStyle={{
            height: BOARD_VIEW_TABS_HEIGHT,
            margin: 0,
            paddingInline: token.paddingXS,
            alignItems: 'center',
          }}
          styles={{
            item: {
              height: PILL_HEIGHT,
              alignSelf: 'center',
              border: 'none',
              borderRadius: PILL_RADIUS,
              fontSize: token.fontSize,
            },
          }}
        />
      </ConfigProvider>
      <span role="status" aria-live="polite" style={VISUALLY_HIDDEN_STYLE}>
        {dragging ? DRAG_HINT : ''}
      </span>
    </div>
  );
};

/**
 * A tab's text in a width that never changes with selection: an invisible
 * weight-500 copy shares the grid cell, so picking a tab moves nothing.
 */
const SteadyLabel: React.FC<{ text: string; selected: boolean }> = ({ text, selected }) => (
  <span style={{ display: 'inline-grid' }}>
    <span style={{ gridArea: '1 / 1', fontWeight: selected ? SELECTED_WEIGHT : undefined }}>
      {text}
    </span>
    <span
      aria-hidden
      style={{ gridArea: '1 / 1', fontWeight: SELECTED_WEIGHT, visibility: 'hidden' }}
    >
      {text}
    </span>
  </span>
);
