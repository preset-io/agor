import { GlobalOutlined, WarningOutlined } from '@ant-design/icons';
import { Alert, Space, Switch, Typography } from 'antd';
import { uiText } from '../../i18n';

export interface CodexNetworkAccessToggleProps {
  /** Value passed by parent Form.Item (legacy `value` or Switch-friendly `checked`) */
  value?: boolean;
  checked?: boolean;
  onChange?: (value: boolean) => void;
  /** Show detailed security warning */
  showWarning?: boolean;
}

/**
 * Toggle for Codex network access configuration
 *
 * Controls [sandbox_workspace_write].network_access in config.toml.
 * Only applies when sandboxMode = 'workspace-write'.
 */
export const CodexNetworkAccessToggle: React.FC<CodexNetworkAccessToggleProps> = ({
  value,
  checked,
  onChange,
  showWarning = true,
}) => {
  const isEnabled = typeof checked === 'boolean' ? checked : !!value;

  return (
    <Space orientation="vertical" style={{ width: '100%' }}>
      <Space>
        <Switch
          aria-label={uiText('Enable Network Access')}
          checked={isEnabled}
          onChange={onChange}
          checkedChildren={<GlobalOutlined />}
          unCheckedChildren={<GlobalOutlined />}
        />
        <Typography.Text strong>{uiText('Enable Network Access')}</Typography.Text>
        <Typography.Text type="secondary">
          {uiText('(workspace-write sandbox only)')}
        </Typography.Text>
      </Space>

      <Typography.Text type="secondary" style={{ fontSize: 12, display: 'block' }}>
        {isEnabled
          ? uiText('Allows outbound HTTP/HTTPS requests for package installation and API calls')
          : uiText('Network access disabled (default, most secure)')}
      </Typography.Text>

      {showWarning && isEnabled && (
        <Alert
          title={uiText('Security Warning')}
          description={
            <div>
              {uiText('Enabling network access exposes your environment to:')}
              <ul style={{ marginTop: 8, marginBottom: 0, paddingLeft: 20 }}>
                <li>{uiText('Prompt injection attacks')}</li>
                <li>{uiText('Data exfiltration of code/secrets')}</li>
                <li>{uiText('Inclusion of malware or vulnerable dependencies')}</li>
              </ul>
              {uiText('Only enable for trusted tasks.')}
            </div>
          }
          type="warning"
          icon={<WarningOutlined />}
          showIcon
          style={{ marginTop: 8 }}
        />
      )}
    </Space>
  );
};
