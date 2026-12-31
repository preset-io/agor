/**
 * RateLimitBlock - Renders rate limit, API wait, and SDK events
 *
 * Handles system messages with content types:
 * - rate_limit → Shows rate limit info with status and reset time
 * - api_wait → Shows API delay warning
 * - sdk_event → Shows unhandled SDK events (blacklist approach: surface by default)
 */

import { shouldHidePersistedClaudeSdkEvent } from '@agor/core/client/claude-system-suppression';
import type { Message } from '@agor-live/client';
import { ClockCircleOutlined, InfoCircleOutlined, WarningOutlined } from '@ant-design/icons';
import { Space, Typography, theme } from 'antd';
import type React from 'react';
import { uiFixed, uiLocale, uiText } from '../../i18n';
import { SystemMessage } from '../SystemMessage';

const { Text } = Typography;

interface RateLimitBlockProps {
  message: Message;
  agentic_tool?: string;
  /** The turn has ended, so nothing is still waiting on the limit. */
  settled?: boolean;
  /** The turn's outcome banner already states when the limit resets. */
  resetShownInOutcome?: boolean;
}

export const RateLimitBlock: React.FC<RateLimitBlockProps> = ({
  message,
  agentic_tool,
  settled = false,
  resetShownInOutcome = false,
}) => {
  const { token } = theme.useToken();

  if (!Array.isArray(message.content)) return null;

  const rateLimitBlock = message.content.find((b) => b.type === 'rate_limit');
  const apiWaitBlock = message.content.find((b) => b.type === 'api_wait');
  const sdkEventBlock = message.content.find((b) => b.type === 'sdk_event');

  const block = rateLimitBlock || apiWaitBlock || sdkEventBlock;
  if (!block) return null;

  // Defensive filter for sdk_event rows already in the DB. The server-side
  // suppression in message-processor.ts is forward-only; the shared helper
  // keeps both sides honest. See @agor/core/client/claude-system-suppression.
  if (shouldHidePersistedClaudeSdkEvent(block)) {
    return null;
  }

  const isRateLimit = block.type === 'rate_limit';
  const isSdkEvent = block.type === 'sdk_event';
  const status = isRateLimit && 'status' in block ? (block.status as string) : undefined;
  const rateLimitType =
    isRateLimit && 'rateLimitType' in block ? (block.rateLimitType as string) : undefined;
  const resetsAt =
    isRateLimit && !resetShownInOutcome && 'resetsAt' in block
      ? (block.resetsAt as number)
      : undefined;
  const waitMs = !isRateLimit && 'waitMs' in block ? (block.waitMs as number) : undefined;
  const sdkType = isSdkEvent && 'sdkType' in block ? (block.sdkType as string) : undefined;
  const sdkSubtype = isSdkEvent && 'sdkSubtype' in block ? (block.sdkSubtype as string) : undefined;

  const rawText = ('text' in block ? block.text : '') as string;
  const text =
    isRateLimit && settled
      ? `${status === 'rejected' ? uiText('Rate limited') : uiText('Approaching rate limit')} (${rateLimitType ?? 'unknown'}).`
      : rawText;
  const isWarning = isRateLimit && status !== 'allowed';
  const iconColor = isWarning ? token.colorWarning : token.colorTextTertiary;

  const icon = isRateLimit ? (
    <WarningOutlined style={{ color: iconColor, fontSize: 14 }} />
  ) : isSdkEvent ? (
    <InfoCircleOutlined style={{ color: token.colorTextTertiary, fontSize: 14 }} />
  ) : (
    <ClockCircleOutlined style={{ color: iconColor, fontSize: 14 }} />
  );

  const formattedContent = (
    <Space orientation="vertical" size="small" style={{ width: '100%' }}>
      <Space>
        {icon}
        <Text type="secondary">{text}</Text>
      </Space>
      {/* Show metadata details */}
      {(rateLimitType || resetsAt || waitMs || sdkType) && (
        <div
          style={{
            fontSize: 12,
            color: token.colorTextTertiary,
            paddingLeft: 22,
          }}
        >
          {rateLimitType && (
            <div>
              {uiText('Type:')} {rateLimitType}
            </div>
          )}
          {resetsAt && (
            <div>
              {uiText('Resets:')} {new Date(resetsAt * 1000).toLocaleString(uiLocale)}
            </div>
          )}
          {waitMs && (
            <div>
              {uiText('Wait time:')} {uiFixed(waitMs / 1000, 1)}s
            </div>
          )}
          {sdkType && (
            <div>
              {uiText('Source:')} {sdkType}
              {sdkSubtype ? `/${sdkSubtype}` : ''}
            </div>
          )}
        </div>
      )}
    </Space>
  );

  return <SystemMessage content={formattedContent} raw={block} agenticTool={agentic_tool} />;
};
