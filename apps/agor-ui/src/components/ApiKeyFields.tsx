import type { AgenticToolConfigField, AgenticToolName } from '@agor-live/client';
import {
  CheckCircleOutlined,
  CloseCircleOutlined,
  DeleteOutlined,
  InfoCircleOutlined,
} from '@ant-design/icons';
import { Alert, Button, Input, Space, Tooltip, Typography, theme } from 'antd';
import { useLayoutEffect, useState } from 'react';
import { useAuthorityOperationGuard } from '@/hooks/useAuthorityOperationGuard';
import { describeActionError } from '@/utils/connectionErrors';
import { sanitizeSecretValue } from '@/utils/sanitizeSecret';
import { uiText } from '../i18n';
import { ClaudeSubscriptionTokenInstructions } from './ClaudeSubscriptionTokenInstructions';
import { FIELD_WIDTHS } from './SettingsModal/panelPrimitives';
import { Tag } from './Tag';

const { Text, Link } = Typography;

/**
 * One configurable credential / config field for a given agentic tool.
 * Field name is the env var name exported into the SDK CLI environment.
 */
export interface AgenticToolFieldConfig {
  /** Env var name. Matches the key under `agentic_tools[tool][field]` on disk. */
  field: AgenticToolConfigField;
  /** Human-readable label shown above the input. */
  label: string;
  /** Short qualifier shown next to the label (e.g. "Pro / Max plan"). */
  description?: string;
  /** Placeholder for the input. */
  placeholder?: string;
  /** "Get your key at" link (omit for non-credential fields like base URLs). */
  docUrl?: string;
  /** Inline helper rendered under the doc link (CLI hint, fallback caveats, etc.). */
  helper?: React.ReactNode;
  /**
   * Render mode. Default 'password' (masked). Use 'text' for non-secret config
   * like ANTHROPIC_BASE_URL where the user benefits from seeing the value.
   */
  type?: 'password' | 'text';
}

/**
 * Per-tool field definitions. Field names are env var names — the executor
 * spawns the SDK with these literal env vars set. Adding a new SDK config knob
 * means: (a) declare it here, (b) declare it on `AgenticToolsConfig` in
 * packages/core/src/types/user.ts, (c) the migration is automatic.
 */
export const TOOL_FIELD_CONFIGS: Record<AgenticToolName, AgenticToolFieldConfig[]> = {
  'claude-code': [
    {
      field: 'ANTHROPIC_API_KEY',
      label: uiText('Anthropic API Key'),
      description: uiText('(pay-as-you-go / Console)'),
      placeholder: 'sk-ant-api03-...',
      docUrl: 'https://platform.claude.com/settings/keys',
      helper: (
        <Text type="secondary" style={{ fontSize: 12 }}>
          {uiText(
            'If you use a Claude subscription, use the Claude Subscription Token below instead.'
          )}
        </Text>
      ),
    },
    {
      field: 'CLAUDE_CODE_OAUTH_TOKEN',
      label: uiText('Claude Subscription Token'),
      description: uiText('(Pro / Max plan)'),
      placeholder: 'sk-ant-oat01-...',
      docUrl: 'https://docs.claude.com/en/docs/claude-code/setup',
    },
    {
      field: 'ANTHROPIC_AUTH_TOKEN',
      label: uiText('Anthropic Auth Token'),
      description: uiText('(optional — proxy / enterprise)'),
      placeholder: 'token...',
    },
    {
      field: 'ANTHROPIC_BASE_URL',
      label: uiText('Anthropic Base URL'),
      description: uiText('(optional — gateway / proxy)'),
      placeholder: 'https://api.anthropic.com',
      type: 'text',
    },
  ],
  codex: [
    {
      field: 'OPENAI_API_KEY',
      label: uiText('OpenAI API Key'),
      description: uiText('(Codex)'),
      placeholder: 'sk-proj-...',
      docUrl: 'https://platform.openai.com/api-keys',
      helper: (
        <Text type="secondary" style={{ fontSize: 12 }}>
          {uiText('Alternative: on the machine Agor runs sessions on, run')}{' '}
          <Text code style={{ fontSize: 12 }}>
            codex login --device-auth
          </Text>{' '}
          {uiText('to use Codex CLI account auth without storing an OpenAI key in Agor.')}{' '}
          <Link href="https://agor.live/guide/extended-install#authentication" target="_blank">
            {uiText('Learn more →')}
          </Link>
        </Text>
      ),
    },
    {
      field: 'OPENAI_BASE_URL',
      label: uiText('OpenAI Base URL'),
      description: uiText('(optional — gateway / proxy / self-hosted)'),
      placeholder: 'https://api.openai.com/v1',
      type: 'text',
    },
  ],
  gemini: [
    {
      field: 'GEMINI_API_KEY',
      label: uiText('Gemini API Key'),
      placeholder: 'AIza...',
      docUrl: 'https://aistudio.google.com/app/apikey',
    },
  ],
  copilot: [
    {
      field: 'COPILOT_GITHUB_TOKEN',
      label: uiText('GitHub Token'),
      description: uiText('(Copilot)'),
      placeholder: 'ghp_...',
      docUrl: 'https://github.com/settings/tokens',
    },
  ],
  cursor: [
    {
      field: 'CURSOR_API_KEY',
      label: uiText('Cursor API Key'),
      description: uiText('(experimental SDK)'),
      placeholder: 'key_...',
      docUrl: 'https://cursor.com/dashboard/integrations',
    },
  ],
  opencode: [],
};

/** Map field name → presence flag (true if the user has a value stored). */
export type FieldStatus = Partial<Record<AgenticToolConfigField, boolean>>;

export interface ApiKeyFieldsProps {
  /**
   * Tool whose credential/config fields are being edited. Used for the
   * "Passed to the X SDK as Y" tooltip and as the default field-set lookup.
   */
  tool: AgenticToolName;
  /** Per-field set/unset flags from `user.agentic_tools[tool]`. */
  fieldStatus: FieldStatus;
  /** Persist a new value for one field (encrypts at rest). */
  onSave: (field: AgenticToolConfigField, value: string) => Promise<void>;
  /** Clear the stored value for one field. */
  onClear: (field: AgenticToolConfigField) => Promise<void>;
  /** Per-field saving spinner state. */
  saving?: Partial<Record<AgenticToolConfigField, boolean>>;
  /** Disable all inputs (e.g. while RBAC is loading). */
  disabled?: boolean;
  /**
   * Override the field set rendered for this tool. Defaults to
   * `TOOL_FIELD_CONFIGS[tool]`. Used by the global/admin config screen to
   * exclude per-user-only fields (e.g. `CLAUDE_CODE_OAUTH_TOKEN` is a
   * Pro/Max subscription token and is meaningless at global scope).
   */
  fields?: AgenticToolFieldConfig[];
  /**
   * Plaintext values for non-secret fields the requester is allowed to see
   * (server returns this only for the field's owner; see
   * `AGENTIC_TOOLS_PUBLIC_FIELDS` on the daemon side). When a value is
   * present and the field is `type: 'text'`, the saved value is rendered
   * back to the user instead of just a "Set" tag — useful for base URLs
   * where the exact path matters.
   */
  publicValues?: Partial<Record<AgenticToolConfigField, string>>;
  /** Erases raw drafts only when the caller identity/role changes. */
  identityKey: string | null;
  /** Cancels async continuations on reconnect/token/authority changes. */
  operationScope: readonly unknown[] | null;
}

export const ApiKeyFields: React.FC<ApiKeyFieldsProps> = ({
  tool,
  fieldStatus,
  onSave,
  onClear,
  saving = {},
  disabled = false,
  fields,
  publicValues,
  identityKey,
  operationScope,
}) => {
  const { token } = theme.useToken();
  const [inputValues, setInputValues] = useState<Partial<Record<AgenticToolConfigField, string>>>(
    {}
  );
  const operationGuard = useAuthorityOperationGuard(operationScope);
  const [fieldErrors, setFieldErrors] = useState<Partial<Record<AgenticToolConfigField, string>>>(
    {}
  );

  // biome-ignore lint/correctness/useExhaustiveDependencies: identityKey is the caller-private draft lifecycle key
  useLayoutEffect(() => {
    setInputValues({});
    setFieldErrors({});
  }, [identityKey]);

  const configs = fields ?? TOOL_FIELD_CONFIGS[tool] ?? [];

  const handleSave = async (field: AgenticToolConfigField) => {
    const operation = operationGuard.begin();
    const raw = inputValues[field];
    // Non-secret fields (base URLs) only need outer whitespace trimmed.
    // Secret fields (API keys, OAuth tokens) can pick up an embedded space
    // or newline when pasted from a terminal that soft-wrapped the value
    // (e.g. `claude setup-token` output), so strip whitespace everywhere.
    const config = configs.find((c) => c.field === field);
    const value = raw ? (config?.type === 'text' ? raw.trim() : sanitizeSecretValue(raw)) : '';
    if (!value || !operation.isCurrent()) return;

    setFieldErrors((previous) => ({ ...previous, [field]: undefined }));
    try {
      await onSave(field, value);
      if (!operation.isCurrent()) return;
      setInputValues((previous) =>
        previous[field] === raw ? { ...previous, [field]: '' } : previous
      );
    } catch (error) {
      if (!operation.isCurrent()) return;
      // Only the formatted message, never the raw error: it can contain credential values.
      const { message } = describeActionError(uiText('save this field'), error, {
        idempotent: true,
      });
      setFieldErrors((previous) => ({ ...previous, [field]: message }));
    }
  };

  const handleClear = async (field: AgenticToolConfigField) => {
    const operation = operationGuard.begin();
    if (!operation.isCurrent()) return;
    setFieldErrors((previous) => ({ ...previous, [field]: undefined }));
    try {
      await onClear(field);
    } catch (error) {
      if (!operation.isCurrent()) return;
      const { message } = describeActionError(uiText('clear this field'), error, {
        idempotent: true,
      });
      setFieldErrors((previous) => ({ ...previous, [field]: message }));
    }
  };

  const renderField = (config: AgenticToolFieldConfig) => {
    const { field, label, description, placeholder, docUrl, helper, type = 'password' } = config;
    const isSet = !!fieldStatus[field];
    const InputComponent = type === 'password' ? Input.Password : Input;
    // A key/token is a fixed-length string — cap it to `short` so the field
    // matches what you type into it. Base URLs (`type: 'text'`) run longer, so
    // they get `medium` instead of full-bleed.
    const widthStyle = type === 'text' ? FIELD_WIDTHS.medium : FIELD_WIDTHS.short;
    // Non-secret fields (`type: 'text'`, e.g. base URLs) get their saved
    // value echoed back to the owner so they can verify the exact value
    // without clearing and retyping. Secret fields never show plaintext.
    const visibleSavedValue = type === 'text' && isSet ? publicValues?.[field] : undefined;

    return (
      <div key={field} style={{ marginBottom: token.marginLG }}>
        <Space orientation="vertical" size="small" style={{ width: '100%' }}>
          <Space wrap>
            <Text strong>{label}</Text>
            {description && <Text type="secondary">{description}</Text>}
            {/*
              Info bubble surfaces the env-var contract: the literal name that
              gets exported into the SDK CLI process. This is the connection
              between "Anthropic API Key" (UI affordance) and ANTHROPIC_API_KEY
              (what claude-code's CLI actually reads).
            */}
            <Tooltip
              title={
                <span>
                  {uiText('Passed to the')} {tool} {uiText('SDK as')} <code>{field}</code>
                </span>
              }
            >
              <InfoCircleOutlined style={{ color: token.colorTextSecondary, cursor: 'help' }} />
            </Tooltip>
            {isSet ? (
              <Tag icon={<CheckCircleOutlined />} color="success">
                {uiText('Set')}
              </Tag>
            ) : (
              <Tag icon={<CloseCircleOutlined />} color="default">
                {uiText('Not Set')}
              </Tag>
            )}
          </Space>

          {isSet ? (
            <Space wrap size="small" style={{ width: '100%' }}>
              {visibleSavedValue && (
                <Text code copyable style={{ fontSize: token.fontSizeSM, wordBreak: 'break-all' }}>
                  {visibleSavedValue}
                </Text>
              )}
              <Button
                danger
                icon={<DeleteOutlined />}
                onClick={() => void handleClear(field)}
                loading={saving[field]}
                disabled={disabled || saving[field]}
              >
                {uiText('Clear')}
              </Button>
            </Space>
          ) : (
            <Space.Compact style={{ width: '100%', ...widthStyle }}>
              <InputComponent
                placeholder={placeholder}
                value={inputValues[field] || ''}
                onChange={(e) => setInputValues((prev) => ({ ...prev, [field]: e.target.value }))}
                onPressEnter={() => handleSave(field)}
                style={{ flex: 1 }}
                disabled={disabled || saving[field]}
              />
              <Button
                type="primary"
                onClick={() => handleSave(field)}
                loading={saving[field]}
                disabled={disabled || saving[field] || !inputValues[field]?.trim()}
              >
                {uiText('Save')}
              </Button>
            </Space.Compact>
          )}

          {fieldErrors[field] && <Alert type="error" showIcon title={fieldErrors[field]} />}
          {docUrl && (
            <Text type="secondary" style={{ fontSize: token.fontSizeSM }}>
              {uiText('Get your key at:')}{' '}
              <Link href={docUrl} target="_blank">
                {docUrl}
              </Link>
            </Text>
          )}
          {helper}
          {/* Built-in per-field helpers retained from the legacy component. */}
          {field === 'CLAUDE_CODE_OAUTH_TOKEN' && !isSet && (
            <Text type="secondary" style={{ fontSize: token.fontSizeSM }}>
              <ClaudeSubscriptionTokenInstructions />
            </Text>
          )}
          {field === 'ANTHROPIC_AUTH_TOKEN' && (
            <Text type="secondary" style={{ fontSize: token.fontSizeSM }}>
              {uiText(
                'Alternative to the API key for token-based auth (AWS Bedrock, OAuth proxies, custom auth flows). Leave empty unless your gateway requires it.'
              )}
            </Text>
          )}
          {field === 'ANTHROPIC_BASE_URL' && (
            <Text type="secondary" style={{ fontSize: token.fontSizeSM }}>
              {uiText(
                "Override only when routing Claude Code through an internal gateway, proxy, or regional endpoint. Leave empty to use Anthropic's default API."
              )}
            </Text>
          )}
          {field === 'OPENAI_BASE_URL' && (
            <Text type="secondary" style={{ fontSize: token.fontSizeSM }}>
              {uiText(
                "Point Codex at any OpenAI-compatible endpoint (internal gateway, corporate proxy, or a localhost server like vLLM / Ollama / LM Studio). Leave empty to use OpenAI's default API. The OpenAI API Key above is sent as the bearer token."
              )}
            </Text>
          )}
          {field === 'COPILOT_GITHUB_TOKEN' && (
            <Text type="secondary" style={{ fontSize: token.fontSizeSM }}>
              {uiText('Falls back to')}{' '}
              <Text code style={{ fontSize: token.fontSizeSM }}>
                GH_TOKEN
              </Text>{' '}
              /{' '}
              <Text code style={{ fontSize: token.fontSizeSM }}>
                GITHUB_TOKEN
              </Text>{' '}
              {uiText(
                'if unset. Set this explicitly to point Copilot at a different account (e.g. one with an active Copilot subscription) or to limit blast radius — the global git token often has broader scopes than Copilot needs.'
              )}
            </Text>
          )}
        </Space>
      </div>
    );
  };

  if (configs.length === 0) {
    return null;
  }

  return (
    <Space orientation="vertical" size="large" style={{ width: '100%' }}>
      {configs.map((config) => renderField(config))}
    </Space>
  );
};
