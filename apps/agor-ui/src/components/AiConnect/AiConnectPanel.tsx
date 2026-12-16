import type { AgenticToolName, AgorClient, AuthCheckResult } from '@agor-live/client';
import { Alert, Button, Flex, Input, Segmented, Typography, theme } from 'antd';
import { useState } from 'react';
import { sanitizeSecretValue } from '@/utils/sanitizeSecret';
import { useAuthenticatedAuthorityScope } from '../../hooks/useAuthorityOperationGuard';
import { ClaudeOAuthSignIn } from '../ClaudeAuth/ClaudeOAuthSignIn';
import { CodexDeviceSignIn, CodexImportAuthJson } from '../CodexAuth';
import {
  AUTH_METHOD_OPTIONS,
  type AuthMethod,
  defaultAuthMethod,
  getKeyLabel,
  keyNameForAgent,
  keyRejectedCopy,
  LLM_OPTIONS,
  paneForAuthMethod,
  validateLlmKeyPattern,
} from '../OnboardingWizard/aiConnect';

/** What connecting an AI in place needs from the app. */
export interface AiConnectOptions {
  onCheckAuth: (tool: AgenticToolName, apiKey?: string) => Promise<AuthCheckResult>;
  /** Saves a key or token on the person's account. */
  onSaveKey: (tool: AgenticToolName, keyName: string, value: string) => Promise<void>;
  /** This deployment offers "Sign in" with a Claude account. */
  allowClaudeOAuthSignIn: boolean;
  claudeOAuthStorage?: 'backend' | 'local_file';
}

interface AiConnectPanelProps {
  tool: AgenticToolName;
  toolName: string;
  client: AgorClient | null;
  /** The signed-in person, so sign-in attempts end when the identity changes. */
  identityKey: string | null;
  options: AiConnectOptions;
  onConnected: (tool: AgenticToolName) => void;
}

/** Connect one AI where you are, the wizard's ways in: sign in, key or token, checked first. */
export const AiConnectPanel: React.FC<AiConnectPanelProps> = ({
  tool,
  toolName,
  client,
  identityKey,
  options,
  onConnected,
}) => {
  const { token } = theme.useToken();
  const { onCheckAuth, onSaveKey: onSave, allowClaudeOAuthSignIn } = options;
  const authority = useAuthenticatedAuthorityScope(client, identityKey);
  const methods = (AUTH_METHOD_OPTIONS[tool] ?? []).filter(
    (method) => method.value !== 'claude-oauth' || allowClaudeOAuthSignIn
  );
  const [method, setMethod] = useState<AuthMethod>(defaultAuthMethod(tool, allowClaudeOAuthSignIn));
  const pane = paneForAuthMethod(method);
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
        setError(keyRejectedCopy(tool, method, allowClaudeOAuthSignIn));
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
      {pane === 'claude-oauth' && (
        <ClaudeOAuthSignIn
          storage={options.claudeOAuthStorage ?? 'local_file'}
          client={client}
          operationScope={authority.operationScope}
          onVerified={() => onConnected(tool)}
        />
      )}
      {pane === 'codex-device-auth' && (
        <CodexDeviceSignIn
          client={client}
          operationScope={authority.operationScope}
          onVerified={() => onConnected(tool)}
          onUseFallback={(target) => setMethod(target === 'import' ? 'codex-auth-json' : 'api-key')}
        />
      )}
      {pane === 'codex-auth-json' && (
        <CodexImportAuthJson
          client={client}
          identityKey={authority.identityKey}
          operationScope={authority.operationScope}
          onImported={() => onConnected(tool)}
        />
      )}
      {pane === 'secret' && (
        <>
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
        </>
      )}
    </Flex>
  );
};
