import { AGENTIC_TOOL_BILLING_URL, AGENTIC_TOOL_DISPLAY_NAMES } from '@agor/agentic-tools';
import type { AgenticToolName } from '@agor-live/client';
import { Button, Space, Typography, theme } from 'antd';
import type React from 'react';
import { uiText } from '../../i18n';
import { SystemMessage } from '../SystemMessage';

const { Text, Link } = Typography;

export interface ProviderBillingRecoveryPanelProps {
  tool: AgenticToolName;
  /** Opens Settings deep-linked to this tool's Agentic Tools tab. */
  onOpenAgenticToolSettings?: (tool: AgenticToolName) => void;
}

export const ProviderBillingRecoveryPanel: React.FC<ProviderBillingRecoveryPanelProps> = ({
  tool,
  onOpenAgenticToolSettings,
}) => {
  const { token } = theme.useToken();
  const displayName = AGENTIC_TOOL_DISPLAY_NAMES[tool] ?? tool;
  const accountUrl = AGENTIC_TOOL_BILLING_URL[tool];

  return (
    <SystemMessage
      content={
        <div style={{ maxWidth: 480 }}>
          <Text style={{ fontSize: 13 }}>
            {uiText(
              'The {0} account used for this run needs available credit or quota. Your workspace and teammate are still set up. Check your settings or provider console, then send a new message.',
              displayName
            )}
          </Text>

          <div style={{ marginTop: token.marginSM }}>
            <Button
              type="primary"
              onClick={() => onOpenAgenticToolSettings?.(tool)}
              disabled={!onOpenAgenticToolSettings}
            >
              {uiText('Open {0} settings', displayName)}
            </Button>
          </div>

          {accountUrl && (
            <Space orientation="vertical" size={4} style={{ marginTop: token.marginSM }}>
              <Text type="secondary" style={{ fontSize: 12 }}>
                {uiText('Need to update your account?')}{' '}
                <Link
                  href={accountUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  style={{ fontSize: 12 }}
                >
                  {uiText("Open {0}'s console →", displayName)}
                </Link>
              </Text>
            </Space>
          )}
        </div>
      }
    />
  );
};
