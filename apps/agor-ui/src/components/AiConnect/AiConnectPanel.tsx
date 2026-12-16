import type { AgenticToolName, AuthCheckResult } from '@agor-live/client';
import { Alert, Button, Flex, Input, Segmented, Typography, theme } from 'antd';
import { useState } from 'react';
import { sanitizeSecretValue } from '@/utils/sanitizeSecret';
import {
  AUTH_METHOD_OPTIONS,
  type AuthMethod,
  getKeyLabel,
  keyNameForAgent,
  keyRejectedCopy,
  LLM_OPTIONS,
  paneForAuthMethod,
  validateLlmKeyPattern,
} from '../OnboardingWizard/aiConnect';

interface AiConnectPanelProps {
  tool: AgenticToolName;
  toolName: string;
  onCheckAuth: (tool: AgenticToolName, apiKey?: string) => Promise<AuthCheckResult>;
  /** Saves the key or token on the person's account. */
  onSave: (tool: AgenticToolName, keyName: string, value: string) => Promise<void>;
  onConnected: (tool: AgenticToolName) => void;
}

/** Connect one AI where you are: the wizard's key and token methods, checked before saving. */
export const AiConnectPanel: React.FC<AiConnectPanelProps> = ({
  tool,
  toolName,
  onCheckAuth,
  onSave,
  onConnected,
}) => {
  const { token } = theme.useToken();
  // Sign-in methods need the wizard's sign-in panes; here, the key and token ways in.
  const methods = (AUTH_METHOD_OPTIONS[tool] ?? []).filter(
    (method) => paneForAuthMethod(method.value) === 'secret'
  );
  const [method, setMethod] = useState<AuthMethod>(methods[0]?.value ?? 'api-key');
  const [value, setValue] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const option = LLM_OPTIONS.find((o) => o.agent === tool);

  const connect = async () => {
    const secret = sanitizeSecretValue(value);
    if (!secret || saving) return;
    const patternError =
      method === 'claude-subscription-token' ? null : validateLlmKeyPattern(tool, secret);
    if (patternError) {
      setError(patternError);
      return;
    }
    setSaving(true);
    setError(null);
    try {
      const result = await onCheckAuth(tool, secret).catch(() => null);
      if (result?.status === 'unauthenticated') {
        setError(keyRejectedCopy(tool, method, false));
        return;
      }
      await onSave(tool, keyNameForAgent(tool, method), secret);
      onConnected(tool);
    } catch {
      setError(`Couldn't save the connection for ${toolName}. Try again.`);
    } finally {
      setSaving(false);
    }
  };

  return (
    <Flex vertical gap={token.marginSM} style={{ padding: token.paddingSM, width: '100%' }}>
      <Typography.Text strong>Connect {toolName}</Typography.Text>
      {methods.length > 1 && (
        <Segmented
          size="small"
          aria-label={`${toolName} connection method`}
          value={method}
          onChange={(next) => {
            setMethod(next as AuthMethod);
            setValue('');
            setError(null);
          }}
          options={methods.map((m) => ({ value: m.value, label: m.label }))}
        />
      )}
      <Input.Password
        aria-label={getKeyLabel(tool, method)}
        placeholder={
          method === 'claude-subscription-token' ? 'sk-ant-oat…' : (option?.placeholder ?? '')
        }
        value={value}
        onChange={(event) => {
          setValue(event.target.value);
          setError(null);
        }}
        onPressEnter={() => void connect()}
      />
      {error && <Alert type="error" showIcon={false} title={error} />}
      <Button
        type="primary"
        loading={saving}
        disabled={!sanitizeSecretValue(value)}
        onClick={() => void connect()}
      >
        {error ? 'Try again' : 'Connect and test'}
      </Button>
    </Flex>
  );
};
