/**
 * ThinkingBlock - Displays Claude's extended thinking content
 *
 * Features:
 * - Collapsible thinking content (collapsed by default to reduce noise)
 * - Supports streaming updates in real-time
 * - Markdown rendering for structured thinking
 * - Visual distinction from regular message content
 */

import { BulbOutlined, DownOutlined, RightOutlined } from '@ant-design/icons';
import { Collapse, Typography, theme } from 'antd';
import type React from 'react';
import { useState } from 'react';
import { TEXT_TRUNCATION } from '../../constants/ui';
import { useRetainTaskDetailsWhile } from '../../hooks/useTaskDetailRetention';
import { uiText } from '../../i18n';
import { CollapsibleText } from '../CollapsibleText';

const { Text } = Typography;

interface ThinkingBlockProps {
  /** Thinking content (markdown) */
  content: string;
  /** Whether content is still streaming */
  isStreaming?: boolean;
  /** Whether to default to expanded state */
  defaultExpanded?: boolean;
  /** A reader asked for this turn's detail: open on mount (and keep the turn). */
  revealRequested?: boolean;
}

/**
 * ThinkingBlock - Collapsible thinking content display
 *
 * Shows Claude's extended thinking process in a visually distinct,
 * collapsible block. Defaults to collapsed to keep conversation focused
 * on actual responses.
 */
export const ThinkingBlock: React.FC<ThinkingBlockProps> = ({
  content,
  isStreaming = false,
  defaultExpanded = false,
  revealRequested = false,
}) => {
  const { token } = theme.useToken();
  const [expanded, setExpanded] = useState(defaultExpanded || revealRequested);
  useRetainTaskDetailsWhile(expanded && (!!content || isStreaming));

  // Don't render if no content
  if (!content && !isStreaming) {
    return null;
  }

  const thinkingHeader = (
    <div style={{ display: 'flex', alignItems: 'center', gap: token.sizeUnit }}>
      <BulbOutlined style={{ color: token.colorTextSecondary, fontSize: 14 }} />
      <Text type="secondary" style={{ fontSize: token.fontSizeSM }}>
        {uiText('Extended Thinking')}
        {isStreaming && uiText(' (streaming...)')}
      </Text>
    </div>
  );

  return (
    <Collapse
      activeKey={expanded ? ['thinking'] : []}
      onChange={(keys) => setExpanded(keys.includes('thinking'))}
      expandIcon={({ isActive }) => (isActive ? <DownOutlined /> : <RightOutlined />)}
      style={{
        background: token.colorWarningBg,
        border: `1px solid ${token.colorWarningBorder}`,
        borderRadius: token.borderRadius,
        marginBottom: token.sizeUnit * 1.5,
      }}
      items={[
        {
          key: 'thinking',
          label: thinkingHeader,
          style: { border: 'none' },
          styles: {
            header: {
              padding: `${token.sizeUnit * 0.75}px ${token.sizeUnit * 1.5}px`,
              background: 'transparent',
              border: 'none',
            },
            body: {
              padding: `${token.sizeUnit * 0.5}px ${token.sizeUnit * 1.5}px`,
              background: 'transparent',
              fontSize: token.fontSizeSM,
            },
          },
          children: content ? (
            <CollapsibleText
              maxLines={TEXT_TRUNCATION.DEFAULT_LINES}
              preserveWhitespace
              style={{
                fontSize: token.fontSizeSM,
                margin: 0,
                color: token.colorTextSecondary,
              }}
            >
              {content}
            </CollapsibleText>
          ) : (
            <Text type="secondary">{uiText('Thinking...')}</Text>
          ),
        },
      ]}
    />
  );
};
