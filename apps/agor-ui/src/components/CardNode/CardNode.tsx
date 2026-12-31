/**
 * CardNode - React Flow node component for rendering cards on the board canvas.
 *
 * Visual hierarchy:
 * - Colored left border from CardType (or override)
 * - Zone border color when pinned to a zone (matching BranchCard pattern)
 * - CardType emoji + title (with optional URL link)
 * - Pin icon when in a zone (click to unpin)
 * - Description (markdown, collapsed after ~3 lines)
 * - Note (always shown in full, distinct background)
 */

import type { CardWithType } from '@agor-live/client';
import { DragOutlined, LinkOutlined, PushpinFilled } from '@ant-design/icons';
import { Button, Tooltip, Typography, theme } from 'antd';
import React, { useMemo } from 'react';
import { uiText } from '../../i18n';
import {
  REACT_FLOW_DRAG_HANDLE_CLASS,
  REACT_FLOW_NO_DRAG_CLASS,
} from '../../utils/reactFlowDragClasses';
import { isSafeExternalUrl } from '../../utils/safeExternalUrl';
import { ensureColorVisible, isDarkTheme } from '../../utils/theme';
import { MarkdownPreview } from '../MarkdownRenderer';

export const CARD_WIDTH = 380;

export interface CardNodeData {
  card: CardWithType;
  isPinned?: boolean;
  zoneName?: string;
  zoneColor?: string;
  onClick?: (cardId: string) => void;
  onUnpin?: (cardId: string) => void;
  /** Width of the arranged-zone slot to fill instead of the standard width. */
  slotWidth?: number;
}

const CardNodeComponent = ({ data }: { data: CardNodeData }) => {
  const { token } = theme.useToken();
  const { card, isPinned, zoneName, zoneColor, onClick, onUnpin } = data;

  const borderColor = card.effective_color || token.colorBorder;
  const emoji = card.effective_emoji;

  // Match BranchCard pattern: ensure pin icon color is visible
  const isDarkMode = isDarkTheme(token);
  const visiblePinColor = useMemo(() => {
    if (!zoneColor) return undefined;
    return ensureColorVisible(zoneColor, isDarkMode, 50, 50);
  }, [zoneColor, isDarkMode]);

  return (
    <div
      onClick={() => onClick?.(card.card_id)}
      style={{
        width: data.slotWidth ?? CARD_WIDTH,
        background: token.colorBgContainer,
        border:
          isPinned && zoneColor
            ? `1px solid ${zoneColor}`
            : `1px solid ${token.colorBorderSecondary}`,
        borderLeft: `4px solid ${isPinned && zoneColor ? zoneColor : borderColor}`,
        borderRadius: token.borderRadiusLG,
        cursor: 'pointer',
        overflow: 'hidden',
        boxShadow: token.boxShadowTertiary,
        transition: 'box-shadow 0.2s, border-color 0.3s',
      }}
    >
      {/* Header: emoji + title + link + pin + drag */}
      <div
        className={REACT_FLOW_DRAG_HANDLE_CLASS}
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: 8,
          padding: '10px 12px',
          cursor: 'grab',
          borderBottom:
            card.description || card.note ? `1px solid ${token.colorBorderSecondary}` : 'none',
        }}
      >
        {emoji && <span style={{ fontSize: 16, flexShrink: 0 }}>{emoji}</span>}
        <Typography.Text
          strong
          style={{
            flex: 1,
            fontSize: 13,
            lineHeight: '1.3',
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            display: '-webkit-box',
            WebkitLineClamp: 2,
            WebkitBoxOrient: 'vertical',
          }}
        >
          {card.title}
        </Typography.Text>
        {isSafeExternalUrl(card.url) && (
          <a
            href={card.url}
            target="_blank"
            rel="noopener noreferrer"
            onClick={(e) => e.stopPropagation()}
            className={REACT_FLOW_NO_DRAG_CLASS}
            style={{ color: token.colorTextSecondary, flexShrink: 0 }}
          >
            <LinkOutlined style={{ fontSize: 12 }} />
          </a>
        )}
        {isPinned && (
          <Tooltip
            title={
              zoneName
                ? uiText('Pinned to [{0}] zone (click to unpin)', zoneName)
                : uiText('Pinned (click to unpin)')
            }
          >
            <Button
              type="text"
              size="small"
              icon={<PushpinFilled style={{ color: visiblePinColor }} />}
              onClick={(e) => {
                e.stopPropagation();
                onUnpin?.(card.card_id);
              }}
              className={REACT_FLOW_NO_DRAG_CLASS}
              style={{ flexShrink: 0, width: 24, height: 24, padding: 0 }}
            />
          </Tooltip>
        )}
        <Button
          type="text"
          size="small"
          icon={<DragOutlined />}
          className={REACT_FLOW_DRAG_HANDLE_CLASS}
          style={{ cursor: 'grab', flexShrink: 0, width: 24, height: 24, padding: 0 }}
        />
      </div>

      {/* Description (collapsed) */}
      {card.description && (
        <div
          className={REACT_FLOW_NO_DRAG_CLASS}
          style={{
            padding: '8px 12px',
            borderBottom: card.note ? `1px solid ${token.colorBorderSecondary}` : 'none',
          }}
        >
          <MarkdownPreview key={card.card_id} content={card.description} />
        </div>
      )}

      {/* Note (always shown in full, distinct background) */}
      {card.note && (
        <div
          style={{
            padding: '8px 12px',
            background: token.colorFillQuaternary,
            borderTop: !card.description ? `1px solid ${token.colorBorderSecondary}` : 'none',
          }}
        >
          <Typography.Text
            style={{
              fontSize: 12,
              color: token.colorText,
              lineHeight: '1.5',
              whiteSpace: 'pre-wrap',
              wordBreak: 'break-word',
            }}
          >
            {card.note}
          </Typography.Text>
        </div>
      )}
    </div>
  );
};

const CardNode = React.memo(CardNodeComponent);

export default CardNode;
