import { uiCount, uiLocale, uiText } from '../../i18n';
// Import the manifest helpers from the connector-free subpath so the browser
// bundle never pulls in @slack/web-api / @slack/socket-mode (node-only) via the
// gateway barrel.

import {
  buildDiscordSetupArtifact,
  DISCORD_DEVELOPER_PORTAL_URL,
  DISCORD_MINIMUM_BOT_PERMISSION_BITMASK,
  DISCORD_MINIMUM_BOT_PERMISSION_NAMES,
  type DiscordSetupDecisions,
  discordBotInviteUrl,
  evaluateDiscordConnectionVerification,
} from '@agor/core/gateway/discord-setup';
import {
  buildSlackManifest,
  normalizeAllowedChannelIds,
  requiredBotEvents,
  requiredBotScopes,
  SLACK_APPS_URL,
  SLACK_SETUP_DEFAULTS,
  type SlackWizardOptions,
  slackAppManifestUrl,
} from '@agor/core/gateway/slack-manifest';
import {
  buildTeamsSetupManifest,
  teamsGatewayCallbackUrl,
} from '@agor/core/gateway/teams-manifest';
import {
  DEFAULT_DISCORD_CATCH_UP,
  DEFAULT_TEAMS_CATCH_UP,
  type DiscordResponseMode,
  MAX_DISCORD_CATCH_UP,
  MIN_DISCORD_CATCH_UP,
  validateDiscordConfig,
  validateTeamsUserMap,
} from '@agor/core/types';
import type {
  AgenticToolName,
  AgorClient,
  Branch,
  ChannelType,
  DefaultModelConfig,
  DirectoryUser,
  EffortLevel,
  GatewayAgenticConfig,
  GatewayChannel,
  GatewayChannelCreateData,
  GatewayChannelPatchData,
  GatewayConnectionTestResult,
  GatewayEnvVar,
  MCPServer,
  PermissionMode,
  SlackAppInfo,
  User,
  UUID,
} from '@agor-live/client';
import {
  GATEWAY_REDACTED_SENTINEL,
  hasMinimumRole,
  isAgenticToolName,
  ROLES,
  resolveDiscordAgentTools,
  resolveSlackAgentTools,
  resolveTeamsAgentTools,
  SLACK_AGENT_TOOL_DEFAULTS,
} from '@agor-live/client';
import {
  CheckCircleOutlined,
  CopyOutlined,
  DeleteOutlined,
  EditOutlined,
  ExclamationCircleOutlined,
  GithubOutlined,
  InboxOutlined,
  KeyOutlined,
  LoadingOutlined,
  LockOutlined,
  MessageOutlined,
  PlusOutlined,
  SlackOutlined,
  TeamOutlined,
  ThunderboltOutlined,
  ToolOutlined,
  UserOutlined,
} from '@ant-design/icons';
import {
  Alert,
  Badge,
  Button,
  Checkbox,
  Collapse,
  Form,
  type FormInstance,
  Input,
  InputNumber,
  Popconfirm,
  Radio,
  Select,
  Space,
  Spin,
  Steps,
  Switch,
  Tag,
  Tooltip,
  Typography,
  theme,
} from 'antd';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { getDaemonUrl } from '@/config/daemon';
import {
  type AuthorityOperationGuard,
  useAuthenticatedAuthorityScope,
  useAuthorityOperationGuard,
} from '@/hooks/useAuthorityOperationGuard';
import {
  type ActionErrorCopy,
  describeActionError,
  formatActionError,
  isInFlightConnectionLossError,
  notConnectedMessage,
} from '@/utils/connectionErrors';
import { mapToSortedArray } from '@/utils/mapHelpers';
import { useThemedMessage } from '@/utils/message';
import { sanitizeSecretValue } from '@/utils/sanitizeSecret';
import { filterBySettingsSearch } from '@/utils/settingsSearch';
import { ACCESS_TOKEN_KEY } from '@/utils/tokenRefresh';
import { useEnsureBranches } from '../../hooks/useEnsureRows';
import { buildModelConfigFromFormValues, getFormValuesFromConfig } from '../AgenticToolConfigForm';
import {
  AgenticToolConfigurationPicker,
  INLINE_AGENTIC_CONFIGURATION,
} from '../AgenticToolConfigurationPicker';
import { getUserDefaultConfigurationSource } from '../AgenticToolConfigurationPicker/useAgenticConfigurationSources';
import { AgentSelectionGrid } from '../AgentSelectionGrid';
import { AVAILABLE_AGENTS } from '../AgentSelectionGrid/availableAgents';
import { ActionErrorNotice, CompactNotice } from '../CompactNotice';
import { JSONEditor, validateJSON } from '../JSONEditor';
import { BranchSelect } from './BranchSelect';
import { GatewayTargetFields } from './GatewayTargetFields';
import { FIELD_WIDTHS } from './panelPrimitives';
import { ResponsiveSettingsHeader } from './ResponsiveSettingsHeader';
import { ResponsiveTable } from './ResponsiveTable';
import { SettingsActionGroup } from './SettingsActionGroup';
import { DrillInFrame, useDrillFormDraft, useSettingsDrill } from './SettingsDrill';
import { SettingsIdentity } from './SettingsIdentity';
import { UserSelect } from './UserSelect';

const validateTeamsUserMapField = (_: unknown, value: unknown) => {
  if (typeof value !== 'string' || !value.trim()) return Promise.resolve();
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return Promise.reject(new Error(uiText('Enter a valid JSON object.')));
  }
  const validation = validateTeamsUserMap(parsed);
  return validation.ok
    ? Promise.resolve()
    : Promise.reject(new Error(validation.errors[0] ?? uiText('Invalid Teams user map.')));
};

interface GatewayChannelsTableProps {
  client: AgorClient | null;
  gatewayChannelById: Map<string, GatewayChannel>;
  /** The store's branches (targets ensured by id); only match a search against a target name. */
  branchById: Map<string, Branch>;
  userById: Map<string, DirectoryUser>;
  mcpServerById: Map<string, MCPServer>;
  currentUser?: User | null;
  onCreate?: (data: GatewayChannelCreateData) => void;
  onUpdate?: (
    channelId: string,
    updates: GatewayChannelPatchData,
    shouldApply?: () => boolean
  ) => void | Promise<void>;
  onDelete?: (channelId: string, shouldApply?: () => boolean) => void | Promise<void>;
}

const CHANNEL_TYPE_OPTIONS: {
  value: ChannelType;
  label: string;
  icon: React.ReactNode;
  comingSoon?: boolean;
}[] = [
  { value: 'slack', label: 'Slack', icon: <SlackOutlined /> },
  { value: 'github', label: 'GitHub', icon: <GithubOutlined /> },
  { value: 'teams', label: 'Microsoft Teams', icon: <TeamOutlined /> },
  { value: 'shortcut', label: uiText('Shortcut'), icon: <ThunderboltOutlined /> },
  { value: 'discord', label: 'Discord', icon: <MessageOutlined /> },
  { value: 'whatsapp', label: uiText('WhatsApp'), icon: <MessageOutlined />, comingSoon: true },
  { value: 'telegram', label: uiText('Telegram'), icon: <MessageOutlined />, comingSoon: true },
];

function getChannelTypeIcon(type: ChannelType): React.ReactNode {
  switch (type) {
    case 'slack':
      return <SlackOutlined />;
    case 'github':
      return <GithubOutlined />;
    case 'teams':
      return <TeamOutlined />;
    case 'shortcut':
      return <ThunderboltOutlined />;
    default:
      return <MessageOutlined />;
  }
}

/** Collapsible section header with icon */
const SectionLabel: React.FC<{ icon: React.ReactNode; title: string; subtitle?: string }> = ({
  icon,
  title,
  subtitle,
}) => (
  <Space size="small">
    {icon}
    <span>
      <Typography.Text strong>{title}</Typography.Text>
      {subtitle && (
        <Typography.Text type="secondary" style={{ fontSize: 12, marginLeft: 8 }}>
          {subtitle}
        </Typography.Text>
      )}
    </span>
  </Space>
);

const getIdentitySubtitle = (alignUsers: boolean): string =>
  alignUsers ? uiText('align users') : uiText('run as selected user');

const PlatformIdentityFields: React.FC<{
  alignFieldName: string;
  alignLabel: string;
  alignDescription: string;
  alignUsers: boolean;
  alignedContent: React.ReactNode;
  userById: Map<string, DirectoryUser>;
  /** Initial choice on create; aligned identity is the safer default where supported. */
  defaultAligned?: boolean;
}> = ({
  alignFieldName,
  alignLabel,
  alignDescription,
  alignUsers,
  alignedContent,
  userById,
  defaultAligned = false,
}) => (
  <>
    <Typography.Text type="secondary" style={{ fontSize: 12, display: 'block', marginBottom: 12 }}>
      {uiText('Choose which Agor user identity gateway-created sessions run as.')}
    </Typography.Text>

    <Form.Item name={alignFieldName} initialValue={defaultAligned}>
      <Radio.Group style={{ width: '100%' }}>
        <Space orientation="vertical" style={{ width: '100%' }}>
          <Radio value={true}>
            <Space orientation="vertical" size={0}>
              <Typography.Text>{alignLabel}</Typography.Text>
              <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                {alignDescription}
              </Typography.Text>
            </Space>
          </Radio>
          <Radio value={false}>
            <Space orientation="vertical" size={0}>
              <Typography.Text>{uiText('Run as selected user')}</Typography.Text>
              <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                {uiText('Every message uses one configured Agor user.')}
              </Typography.Text>
            </Space>
          </Radio>
        </Space>
      </Radio.Group>
    </Form.Item>

    {alignUsers ? (
      alignedContent
    ) : (
      <Form.Item
        label={uiText('Run as')}
        name="agor_user_id"
        rules={[{ required: true, message: uiText('Please select a user') }]}
        tooltip={uiText('All sessions from this channel will run as this Agor user')}
      >
        <UserSelect userById={userById} />
      </Form.Item>
    )}
  </>
);

// ============================================================================
// Environment Variables Editor
// ============================================================================

/**
 * Inline editor for gateway-level environment variables.
 * Stored as GatewayEnvVar[] in agentic_config.envVars.
 */
const GatewayEnvVarsEditor: React.FC<{
  value?: GatewayEnvVar[];
  onChange?: (vars: GatewayEnvVar[]) => void;
}> = ({ value = [], onChange }) => {
  const { token } = theme.useToken();
  // Stable row IDs so React doesn't remount inputs on every keystroke.
  // Each row gets a monotonically increasing ID that persists across re-renders.
  const nextId = useRef(0);
  const rowIds = useRef<number[]>([]);
  // Sync rowIds length with value length (handles external additions/removals)
  while (rowIds.current.length < value.length) {
    rowIds.current.push(nextId.current++);
  }
  if (rowIds.current.length > value.length) {
    rowIds.current.length = value.length;
  }

  const addVar = () => {
    rowIds.current.push(nextId.current++);
    onChange?.([...value, { key: '', value: '', forceOverride: false }]);
  };

  const updateVar = (index: number, field: keyof GatewayEnvVar, newValue: string | boolean) => {
    const updated = value.map((v, i) => (i === index ? { ...v, [field]: newValue } : v));
    onChange?.(updated);
  };

  const removeVar = (index: number) => {
    rowIds.current.splice(index, 1);
    onChange?.(value.filter((_, i) => i !== index));
  };

  return (
    <div>
      {value.map((envVar, index) => (
        <div
          key={rowIds.current[index]}
          style={{
            display: 'flex',
            gap: 8,
            marginBottom: 8,
            alignItems: 'flex-start',
          }}
        >
          <Input
            placeholder="KEY_NAME"
            value={envVar.key}
            onChange={(e) => updateVar(index, 'key', e.target.value)}
            style={{ flex: '0 0 160px', fontFamily: 'monospace', fontSize: 12 }}
          />
          {envVar.value === '••••••••' ? (
            <Input
              placeholder={uiText('click to replace value')}
              value=""
              onFocus={() => updateVar(index, 'value', '')}
              readOnly
              style={{
                flex: 1,
                fontFamily: 'monospace',
                fontSize: 12,
                color: 'transparent',
                textShadow: `0 0 6px ${token.colorTextDisabled}`,
              }}
            />
          ) : (
            <Input.Password
              placeholder={uiText('value')}
              value={envVar.value}
              onChange={(e) => updateVar(index, 'value', e.target.value)}
              style={{ flex: 1, fontFamily: 'monospace', fontSize: 12 }}
            />
          )}
          <Tooltip
            title={uiText('Force override: always use this value, even if the user has their own')}
          >
            <Checkbox
              checked={envVar.forceOverride}
              onChange={(e) => updateVar(index, 'forceOverride', e.target.checked)}
              style={{ marginTop: 5 }}
            >
              <Typography.Text style={{ fontSize: 11, whiteSpace: 'nowrap' }}>
                {uiText('Force')}
              </Typography.Text>
            </Checkbox>
          </Tooltip>
          <Button
            type="text"
            size="small"
            icon={<DeleteOutlined />}
            danger
            onClick={() => removeVar(index)}
            style={{ marginTop: 2 }}
          />
        </div>
      ))}
      <Button type="dashed" size="small" icon={<PlusOutlined />} onClick={addVar} block>
        {uiText('Add Variable')}
      </Button>
      {value.length > 0 && (
        <Typography.Text type="secondary" style={{ fontSize: 11, display: 'block', marginTop: 8 }}>
          <LockOutlined style={{ marginRight: 4 }} />
          <strong>{uiText('Fallback')}</strong>{' '}
          {uiText("(default): used only when the user hasn't set this key.")}{' '}
          <strong>{uiText('Force')}</strong>
          {uiText(": always overrides the user's value.")}
        </Typography.Text>
      )}
    </div>
  );
};

// ============================================================================
// Unified create-wizard step model
// ============================================================================

/**
 * Step-indicator items for the create wizard, keyed by channel type. Every flow
 * shares a universal step 0 ("Channel": type, name, target branch, enabled);
 * platform-specific steps follow. A single modal footer drives navigation, so
 * the indicator is the only place step structure differs between platforms.
 */
function createStepsForType(type: ChannelType): { title: string }[] {
  switch (type) {
    case 'slack':
      return [
        { title: uiText('Channel') },
        { title: uiText('Options') },
        { title: uiText('Create app') },
        { title: uiText('Tokens & test') },
      ];
    case 'github':
      return [
        { title: uiText('Channel') },
        { title: uiText('Create app') },
        { title: uiText('Credentials') },
        { title: uiText('Configure') },
      ];
    case 'teams':
      return [
        { title: uiText('Channel') },
        { title: uiText('Access') },
        { title: uiText('Credentials & test') },
      ];
    case 'shortcut':
      return [{ title: uiText('Channel') }, { title: uiText('Setup') }];
    case 'discord':
      return [
        { title: uiText('Channel') },
        { title: uiText('Create app') },
        { title: uiText('Access') },
        { title: uiText('Token & test') },
      ];
    default:
      return [{ title: uiText('Channel') }];
  }
}

/**
 * Form fields the create footer validates before leaving a given step. The final
 * step returns `[]` — submission runs a full `validateFields()` instead.
 */
function createStepFields(
  type: ChannelType,
  step: number,
  alignSlackUsers: boolean,
  alignDiscordUsers: boolean,
  alignTeamsUsers = true,
  limitSlackChannels = false
): string[] {
  if (step === 0) {
    const fields = ['name', 'target_branch_id', 'channel_type'];
    // Slack and GitHub pick identity inside their platform steps; everyone else
    // chooses it on the universal Channel step.
    if (
      type !== 'slack' &&
      type !== 'github' &&
      type !== 'shortcut' &&
      type !== 'discord' &&
      type !== 'teams'
    ) {
      fields.push('agor_user_id');
    }
    return fields;
  }
  if (type === 'teams' && step === 1) {
    return [
      'teams_align_users',
      ...(alignTeamsUsers ? ['teams_user_map'] : ['agor_user_id']),
      'teams_allowed_team_ids',
      'teams_allowed_channel_ids',
      'teams_allowed_user_aad_object_ids',
    ];
  }
  if (type === 'slack' && step === 1) {
    const fields = ['slack_app_name'];
    if (!alignSlackUsers) fields.push('agor_user_id');
    if (limitSlackChannels) fields.push('allowed_channel_ids');
    return fields;
  }
  if (type === 'github' && step === 2) {
    return ['github_app_id', 'github_private_key'];
  }
  if (type === 'discord' && step === 1) {
    return [
      'discord_application_id',
      'discord_guild_id',
      'discord_message_content_enabled',
      'discord_thread_mode',
    ];
  }
  if (type === 'discord' && step === 2) {
    return [
      'discord_allowed_channel_ids',
      'discord_allow_all_public_channels',
      'discord_denied_channel_ids',
      'discord_respond_starters_channel_ids',
      'discord_respond_all_channel_ids',
      'discord_files',
      'discord_direct_messages_enabled',
      'discord_channel_history',
      'discord_align_users',
      ...(alignDiscordUsers ? ['discord_user_map'] : ['agor_user_id']),
    ];
  }
  if (type === 'discord' && step === 3) {
    return ['discord_bot_token'];
  }
  return [];
}

// ============================================================================
// Slack Setup Wizard (create mode)
// ============================================================================

/**
 * Form fields whose values feed the `gateway-channels/test` probe. Editing any
 * of them makes a previously-passing test result stale, so the green result is
 * cleared when one changes.
 */
const CONNECTION_PROBE_FIELDS = new Set<string>([
  'bot_token',
  'app_token',
  'slack_app_name',
  'enable_channels',
  'enable_groups',
  'enable_mpim',
  'align_slack_users',
  'outbound_enabled',
  'ingest_files',
  'inbound_reactions',
  'agent_thread_history',
  'agent_channel_history',
  'agent_reactions',
  'agent_file_upload',
  'agent_file_download',
  'slack_limit_channels',
  'allowed_channel_ids',
  // Shortcut probe inputs
  'shortcut_api_token',
  'shortcut_agent_member_id',
  'shortcut_mention_name',
  'discord_bot_token',
  'discord_application_id',
  'discord_guild_id',
  'discord_allowed_channel_ids',
  'discord_allow_all_public_channels',
  'discord_denied_channel_ids',
  'discord_allowed_user_ids',
  'discord_allowed_role_ids',
  'discord_respond_starters_channel_ids',
  'discord_respond_all_channel_ids',
  'discord_message_content_enabled',
  'discord_thread_mode',
  'discord_files',
  'discord_direct_messages_enabled',
  'discord_channel_history',
  'discord_thread_auto_archive_minutes',
  'discord_align_users',
  'discord_user_map',
  'discord_catch_up_max_pages',
  'discord_catch_up_max_messages',
  'discord_catch_up_max_prompt_bytes',
  'discord_catch_up_request_timeout_ms',
  'discord_catch_up_rate_limit_max_retries',
  'discord_catch_up_rate_limit_max_total_delay_ms',
  'discord_outbound_enabled',
  'discord_default_outbound_target',
  'teams_app_id',
  'teams_app_password',
  'teams_tenant_id',
]);

/**
 * Copy text to the clipboard, falling back to a transient textarea +
 * `execCommand('copy')` for browsers/contexts where the async Clipboard API is
 * unavailable (e.g. non-secure origins).
 */
async function copyTextToClipboard(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall through to the legacy path below.
  }
  try {
    const textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.style.position = 'fixed';
    textarea.style.opacity = '0';
    document.body.appendChild(textarea);
    textarea.focus();
    textarea.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(textarea);
    return ok;
  } catch {
    return false;
  }
}

const DISCORD_ID_FIELD_LABELS: Record<string, string> = {
  application_id: uiText('Application ID'),
  guild_id: uiText('Guild ID'),
};

/** Banner for a Discord config the browser rejected; the first explainable error gives the reason. */
function discordConfigError(action: string, prefix: string, errors: string[]): ActionErrorCopy {
  const raw = `${prefix}: ${errors.join('; ')}`;
  for (const error of errors) {
    const label =
      DISCORD_ID_FIELD_LABELS[/^(\w+) must be a Discord snowflake$/.exec(error)?.[1] ?? ''];
    if (label)
      return {
        message: uiText("Couldn't {0}. Use the numeric Discord ID for {1}.", action, label),
        raw,
      };
    if (error === 'allowed_channel_ids must contain one or more Discord snowflakes') {
      return {
        message: uiText(
          "Couldn't {0}. Add at least one Discord channel ID, or allow all public channels.",
          action
        ),
        raw,
      };
    }
  }
  return { message: uiText("Couldn't {0}.", action), raw };
}

/**
 * Compact inline alert — the seed of a future shared `AgorAlert`. Keeps antd
 * `Alert`'s type semantics + icon, but demotes the heading out of the large
 * title font (small strong text at `fontSizeSM`) and renders the body as small
 * muted text with tight padding. Verbose bodies fold behind a "show more"
 * expander so the resting state stays short.
 */
const CompactAlert: React.FC<{
  type?: 'success' | 'info' | 'warning' | 'error';
  icon?: React.ReactNode;
  showIcon?: boolean;
  heading?: React.ReactNode;
  description?: React.ReactNode;
  /** Fold the body behind a `rows`-line "show more" expander. */
  expandable?: boolean;
  expandRows?: number;
  style?: React.CSSProperties;
}> = ({
  type = 'info',
  icon,
  showIcon = true,
  heading,
  description,
  expandable = false,
  expandRows = 2,
  style,
}) => {
  const { token } = theme.useToken();
  const headingLineHeight = Math.round(token.fontSizeSM * 1.4);
  const body =
    description == null ? undefined : expandable ? (
      <Typography.Paragraph
        type="secondary"
        style={{ fontSize: token.fontSizeSM, marginBottom: 0 }}
        ellipsis={{ rows: expandRows, expandable: true, symbol: uiText('show more') }}
      >
        {description}
      </Typography.Paragraph>
    ) : (
      <div style={{ fontSize: token.fontSizeSM, color: token.colorTextSecondary }}>
        {description}
      </div>
    );
  return (
    <Alert
      type={type}
      showIcon={showIcon}
      icon={icon}
      title={heading}
      description={body}
      style={style}
      styles={{
        root: { padding: '6px 10px', alignItems: heading == null ? 'center' : 'flex-start' },
        // Center the icon on the first heading line instead of the alert's default line box.
        icon: {
          fontSize: token.fontSizeSM,
          marginInlineEnd: 8,
          ...(heading == null
            ? {}
            : { display: 'flex', alignItems: 'center', height: headingLineHeight }),
        },
        title: {
          fontSize: token.fontSizeSM,
          fontWeight: 600,
          lineHeight: `${headingLineHeight}px`,
          marginBottom: body == null ? 0 : 2,
        },
      }}
    />
  );
};

const TeamsManifestPanel: React.FC<{
  appId: string;
  gatewayChannelId: string;
  files: boolean;
}> = ({ appId, gatewayChannelId, files }) => {
  const { token } = theme.useToken();
  // Non-HTTPS origins (local dev) fall back to the documented placeholder host.
  const callbackOrigin =
    typeof window !== 'undefined' && window.location.protocol === 'https:'
      ? window.location.origin
      : undefined;
  const callbackUrl = teamsGatewayCallbackUrl({ appId, gatewayChannelId, callbackOrigin });
  const manifest = useMemo(
    () =>
      JSON.stringify(
        buildTeamsSetupManifest({ appId, gatewayChannelId, callbackOrigin, files }),
        null,
        2
      ),
    [appId, gatewayChannelId, callbackOrigin, files]
  );
  return (
    <CompactAlert
      type="info"
      heading={uiText('Messaging endpoint and app manifest')}
      expandable
      description={
        <>
          {uiText('Set the Azure Bot messaging endpoint to')}{' '}
          <Typography.Text code copyable>
            {callbackUrl}
          </Typography.Text>
          {uiText(', then paste this manifest into the Developer Portal for Teams.')}
          <pre
            style={{
              maxHeight: 180,
              overflow: 'auto',
              marginTop: token.marginXS,
              whiteSpace: 'pre-wrap',
            }}
          >
            {manifest}
          </pre>
        </>
      }
      style={{ marginTop: token.marginSM }}
    />
  );
};

/**
 * Honest rendering of a connection probe ({@link GatewayConnectionTestResult}, shared by
 * the Slack and Shortcut connectors). A green result is advisory: `notVerifiable`
 * is surfaced as a warning so success is never read as "fully verified".
 * Slack-only fields (`appTokenValid`, `channelAccess`) render only when present.
 */
const ConnectionTestResultView: React.FC<{ result: GatewayConnectionTestResult }> = ({
  result,
}) => {
  const verification = result.verification;
  const hasVerificationWarning = verification?.status === 'warning';
  const hasFollowups =
    result.failures.length > 0 || result.notVerifiable.length > 0 || hasVerificationWarning;
  return (
    <div style={{ marginBottom: 16 }}>
      <CompactAlert
        type={result.ok && !hasVerificationWarning ? 'success' : result.ok ? 'warning' : 'error'}
        icon={
          result.ok && !hasVerificationWarning ? (
            <CheckCircleOutlined />
          ) : (
            <ExclamationCircleOutlined />
          )
        }
        heading={
          !result.ok
            ? uiText('Connection failed')
            : hasVerificationWarning
              ? uiText('Connection reachable; verification incomplete')
              : uiText('Connection succeeded')
        }
        description={
          <>
            {result.team && (
              <div>
                {uiText('Team:')} <strong>{result.team.name}</strong> ({result.team.id})
              </div>
            )}
            {result.bot && (
              <div>
                {uiText('Bot:')} <strong>{result.bot.name}</strong> ({result.bot.userId})
              </div>
            )}
            {result.appTokenValid !== undefined && (
              <div>
                {uiText('App token (Socket Mode):')}{' '}
                <strong>{result.appTokenValid ? uiText('valid') : uiText('not verified')}</strong>
              </div>
            )}
            {result.directMessages && (
              <Typography.Text>
                {uiText('Direct messages:')}{' '}
                {result.directMessages.enabled ? uiText('On') : uiText('Off')}
              </Typography.Text>
            )}
            {result.channelAccess && result.channelAccess.length > 0 && (
              <Typography.Paragraph
                type="secondary"
                style={{ fontSize: 'inherit', margin: '4px 0 0' }}
                ellipsis={{ rows: 1, expandable: true, symbol: uiText('show more') }}
              >
                {uiText('Sampled channel access:')}{' '}
                {result.channelAccess.map((c, i) => (
                  <span key={c.channelId}>
                    {i > 0 ? ', ' : ''}
                    <code>{c.channelId}</code>
                    {c.kind ? ` (${c.kind})` : ''}:{' '}
                    {c.permissions
                      ? c.kind === 'forum'
                        ? uiText(
                            'view {0}, history {1}, post replies {2}',
                            c.permissions.view ? 'ok' : 'no',
                            c.permissions.readHistory ? 'ok' : 'no',
                            c.permissions.sendInThreads ? 'ok' : 'no'
                          )
                        : uiText(
                            'view {0}, send {1}, history {2}, public threads {3}, thread replies {4}',
                            c.permissions.view ? 'ok' : 'no',
                            c.permissions.send ? 'ok' : 'no',
                            c.permissions.readHistory ? 'ok' : 'no',
                            c.permissions.createPublicThreads ? 'ok' : 'no',
                            c.permissions.sendInThreads ? 'ok' : 'no'
                          )
                      : c.ok
                        ? uiText('ok')
                        : uiText('no access')}
                  </span>
                ))}
              </Typography.Paragraph>
            )}
            {hasVerificationWarning &&
              verification?.warnings.map((warning) => (
                <div key={warning}>
                  <strong>{uiText('Verification warning:')}</strong> {warning}
                </div>
              ))}
          </>
        }
        style={{ marginBottom: hasFollowups ? 12 : 0 }}
      />
      {result.failures.length > 0 && (
        <CompactAlert
          type="error"
          heading={uiText('Failures')}
          expandable
          description={
            <ul style={{ margin: 0, paddingLeft: 18 }}>
              {result.failures.map((f) => (
                <li key={`${f.capability}:${f.reason}`}>
                  <strong>{f.capability}</strong>: {f.reason}
                  {f.needed ? uiText(' (needs {0})', f.needed) : ''}
                </li>
              ))}
            </ul>
          }
          style={{ marginBottom: result.notVerifiable.length > 0 ? 12 : 0 }}
        />
      )}
      {result.notVerifiable.length > 0 && (
        <CompactAlert
          type="warning"
          icon={<ExclamationCircleOutlined />}
          heading={uiText('Not verifiable from here')}
          expandable
          description={
            <>
              {uiText('A green result does not guarantee these; confirm them on the platform:')}
              <ul style={{ margin: '4px 0 0', paddingLeft: 18 }}>
                {result.notVerifiable.map((n) => (
                  <li key={n}>{n}</li>
                ))}
              </ul>
            </>
          }
        />
      )}
    </div>
  );
};

/**
 * External link to the channel's Slack app manifest editor. The app + team ids
 * are resolved server-side from the stored bot token
 * (`gateway-channels/app-info`); when unresolved the link degrades to the
 * generic Slack app list.
 */
const SlackAppManifestLink: React.FC<{ appInfo: SlackAppInfo | null }> = ({ appInfo }) => {
  const href = slackAppManifestUrl(appInfo?.appId, appInfo?.teamId);
  return (
    <Typography.Link href={href} target="_blank" rel="noopener noreferrer">
      {href === SLACK_APPS_URL ? uiText('Open Slack apps') : uiText('Open Slack app manifest')} ↗
    </Typography.Link>
  );
};

/**
 * Inline warning shown while editing a channel whenever the pending capability
 * toggles require OAuth scopes the SAVED config does not — i.e. the installed
 * Slack app is now missing scopes and must be updated + reinstalled before the
 * capability works. The delta comes from {@link requiredBotScopes} on both
 * configs (single source of truth), so unrelated edits never trigger it and
 * removing a capability never warns.
 */
const SlackScopeChangeWarning: React.FC<{
  addedScopes: string[];
  appInfo: SlackAppInfo | null;
  options: SlackWizardOptions;
  authorityGuard: AuthorityOperationGuard;
}> = ({ addedScopes, appInfo, options, authorityGuard }) => {
  const { showError } = useThemedMessage();
  const [copied, setCopied] = useState(false);
  const scopeKey = addedScopes.join(',');

  // biome-ignore lint/correctness/useExhaustiveDependencies: the scope set is the change trigger, not a value read in the body.
  useEffect(() => {
    setCopied(false);
  }, [scopeKey]);

  if (addedScopes.length === 0) return null;

  const handleCopy = async () => {
    const operation = authorityGuard.begin();
    if (!operation.isCurrent()) return;
    const ok = await copyTextToClipboard(JSON.stringify(buildSlackManifest(options), null, 2));
    if (!operation.isCurrent()) return;
    if (ok) {
      setCopied(true);
    } else {
      showError(uiText("Couldn't copy. Copy the manifest from the App manifest section."));
    }
  };

  return (
    <CompactAlert
      type="warning"
      icon={<ExclamationCircleOutlined />}
      heading={
        <>
          {uiText('This change adds the')}{' '}
          {addedScopes.map((scope, i) => (
            <span key={scope}>
              {i > 0 ? ', ' : ''}
              <code>{scope}</code>
            </span>
          ))}{' '}
          {addedScopes.length > 1 ? uiText('scopes') : uiText('scope')}
        </>
      }
      description={
        <>
          <div style={{ marginBottom: 6 }}>
            {uiText(
              'To apply the new permissions, update the Slack app manifest and reinstall the app.'
            )}
          </div>
          <Space size="small" wrap>
            <SlackAppManifestLink appInfo={appInfo} />
            <Button
              size="small"
              icon={copied ? <CheckCircleOutlined /> : <CopyOutlined />}
              onClick={handleCopy}
            >
              {copied ? uiText('Copied') : uiText('Copy manifest')}
            </Button>
          </Space>
        </>
      }
    />
  );
};

/**
 * Recommended Slack app manifest for an existing channel. Derived from the
 * channel's current capability toggles via {@link buildSlackManifest}, so it
 * always shows the manifest the app *should* have — not a readout of the app's
 * live Slack configuration. Paste it back into Slack to align scopes/events.
 */
const SlackManifestPanel: React.FC<{
  options: SlackWizardOptions;
  appInfo: SlackAppInfo | null;
  authorityGuard: AuthorityOperationGuard;
}> = ({ options, appInfo, authorityGuard }) => {
  const { token } = theme.useToken();
  const { showError } = useThemedMessage();
  const [copied, setCopied] = useState(false);

  const manifestJson = useMemo(
    () => JSON.stringify(buildSlackManifest(options), null, 2),
    [options]
  );

  // biome-ignore lint/correctness/useExhaustiveDependencies: manifestJson is the change trigger, not a value read in the body.
  useEffect(() => {
    setCopied(false);
  }, [manifestJson]);

  const handleCopy = async () => {
    const operation = authorityGuard.begin();
    if (!operation.isCurrent()) return;
    const ok = await copyTextToClipboard(manifestJson);
    if (!operation.isCurrent()) return;
    if (ok) {
      setCopied(true);
    } else {
      showError(uiText("Couldn't copy. Select the manifest text and copy it manually."));
    }
  };

  return (
    <>
      <Typography.Text
        type="secondary"
        style={{ fontSize: 12, display: 'block', marginBottom: 12 }}
      >
        {uiText(
          "The recommended manifest for this channel's current options; the desired Slack app configuration, not a readout of your app's live settings. Paste it into"
        )}{' '}
        <strong>{uiText('App Manifest')}</strong>{' '}
        {uiText('in your Slack app to align its scopes and events.')}
      </Typography.Text>
      <div
        style={{
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          marginBottom: 8,
        }}
      >
        <SlackAppManifestLink appInfo={appInfo} />
        <Button
          size="small"
          icon={copied ? <CheckCircleOutlined /> : <CopyOutlined />}
          onClick={handleCopy}
        >
          {copied ? uiText('Copied') : uiText('Copy app manifest')}
        </Button>
      </div>
      <pre
        style={{
          background: token.colorBgContainer,
          border: `1px solid ${token.colorBorder}`,
          borderRadius: token.borderRadius,
          padding: 12,
          margin: 0,
          maxHeight: 280,
          overflow: 'auto',
          fontSize: 11,
          lineHeight: 1.5,
          fontFamily: 'monospace',
        }}
      >
        {manifestJson}
      </pre>
    </>
  );
};

/** Whether a sensitive config field is already stored (API redacts it to the sentinel). */
function isSecretStored(config: Record<string, unknown> | undefined, field: string): boolean {
  const value = config?.[field];
  return value === GATEWAY_REDACTED_SENTINEL || (typeof value === 'string' && value.length > 0);
}

/** Inline "Stored" / "Not set" badge for an edit-form secret field. */
const SecretStatusTag: React.FC<{ stored: boolean }> = ({ stored }) =>
  stored ? (
    <Tag color="green" icon={<CheckCircleOutlined />} style={{ marginInlineStart: 8 }}>
      {uiText('Stored')}
    </Tag>
  ) : (
    <Tag style={{ marginInlineStart: 8 }}>{uiText('Not set')}</Tag>
  );

const GatewayAgentConfigurationFields: React.FC<{
  client: AgorClient | null;
  currentUser: User | null | undefined;
  userById: Map<string, DirectoryUser>;
  mcpServerById: Map<string, MCPServer>;
  selectedAgent: AgenticToolName | null;
  onAgentChange: (agent: AgenticToolName) => void;
  requiresSupportedToolSelection: boolean;
}> = ({
  client,
  currentUser,
  userById,
  mcpServerById,
  selectedAgent,
  onAgentChange,
  requiresSupportedToolSelection,
}) => {
  const form = Form.useFormInstance();
  const branchId = Form.useWatch('target_branch_id', form) as string | undefined;
  const executionOwnerId = Form.useWatch('agor_user_id', form) as string | undefined;
  const alignSlackUsers =
    (Form.useWatch('align_slack_users', form) as boolean | undefined) ??
    (form.getFieldValue('align_slack_users') as boolean | undefined);
  const alignGithubUsers =
    (Form.useWatch('github_align_users', form) as boolean | undefined) ??
    (form.getFieldValue('github_align_users') as boolean | undefined);
  const alignShortcutUsers =
    (Form.useWatch('shortcut_align_users', form) as boolean | undefined) ??
    (form.getFieldValue('shortcut_align_users') as boolean | undefined);
  const alignDiscordUsers =
    (Form.useWatch('discord_align_users', form) as boolean | undefined) ??
    (form.getFieldValue('discord_align_users') as boolean | undefined);
  const alignTeamsUsers =
    (Form.useWatch('teams_align_users', form) as boolean | undefined) ??
    (form.getFieldValue('teams_align_users') as boolean | undefined);
  const usesAlignedExecutionOwner = Boolean(
    alignSlackUsers ||
      alignGithubUsers ||
      alignShortcutUsers ||
      alignDiscordUsers ||
      alignTeamsUsers
  );
  const resolvedExecutionOwnerId =
    executionOwnerId ?? (form.getFieldValue('agor_user_id') as string | undefined);
  const executionOwner =
    !usesAlignedExecutionOwner && resolvedExecutionOwnerId
      ? userById.get(resolvedExecutionOwnerId)
      : undefined;
  const canUseModelCatalog = Boolean(
    currentUser && executionOwner?.user_id === currentUser.user_id
  );

  return (
    <Space orientation="vertical" size="middle" style={{ width: '100%' }}>
      <Typography.Text type="secondary" style={{ fontSize: 12 }}>
        {uiText(
          'Configure which agent and settings to use for sessions created from this channel.'
        )}
      </Typography.Text>
      {requiresSupportedToolSelection && (
        <Alert
          type="warning"
          showIcon
          title={uiText(
            "This channel's agent is no longer available. Its settings are kept, so choose another agent to use it again."
          )}
        />
      )}
      <AgentSelectionGrid
        agents={AVAILABLE_AGENTS}
        selectedAgentId={selectedAgent}
        onSelect={(agent) => onAgentChange(agent as AgenticToolName)}
        columns={2}
        showHelperText={false}
        showComparisonLink={false}
      />
      {selectedAgent && (
        <AgenticToolConfigurationPicker
          tool={selectedAgent}
          mcpServerById={mcpServerById}
          showHelpText={false}
          client={client}
          modelCatalogClient={canUseModelCatalog ? client : null}
          branchId={branchId}
          currentUser={executionOwner}
        />
      )}
    </Space>
  );
};

// ============================================================================
// Slack options (shared by the create wizard and the edit form)
// ============================================================================

/** Section titles shared by create and edit so the two screens can't drift apart. */
const SLACK_SECTION_TITLES = {
  listening: uiText('Where it listens'),
  inputs: uiText('What it receives'),
  agentActions: uiText('What agents can do'),
} as const;

type SlackFormDefaults = Partial<Record<string, boolean>>;

/** Create-only initial values; edit hydrates every Slack field from stored config in handleEdit. */
const SLACK_CREATE_FORM_DEFAULTS: SlackFormDefaults = {
  enable_channels: SLACK_SETUP_DEFAULTS.publicChannels,
  enable_groups: SLACK_SETUP_DEFAULTS.privateChannels,
  enable_mpim: SLACK_SETUP_DEFAULTS.groupDms,
  slack_limit_channels: false,
  ingest_files: SLACK_SETUP_DEFAULTS.ingestFiles,
  inbound_reactions: SLACK_SETUP_DEFAULTS.inboundReactions,
  agent_thread_history: SLACK_AGENT_TOOL_DEFAULTS.thread_history,
  agent_channel_history: SLACK_AGENT_TOOL_DEFAULTS.channel_history,
  agent_reactions: SLACK_AGENT_TOOL_DEFAULTS.reactions,
  agent_file_upload: SLACK_AGENT_TOOL_DEFAULTS.file_upload,
  agent_file_download: SLACK_AGENT_TOOL_DEFAULTS.file_download,
  outbound_enabled: SLACK_SETUP_DEFAULTS.outbound,
};

/** The whitelist applies only while "Limit to specific channels" is checked. */
function slackAllowedChannelIds(values: Record<string, unknown>): string[] {
  if (values.slack_limit_channels === false) return [];
  return (values.allowed_channel_ids as string[] | undefined) ?? [];
}

/** One-line summary of the Slack surfaces a channel listens on. */
function slackListeningSummary(
  surfaces: { publicChannels: boolean; privateChannels: boolean; groupDms: boolean },
  limitedChannelCount: number
): string {
  const parts = ['DMs'];
  if (surfaces.publicChannels) parts.push(uiText('public'));
  if (surfaces.privateChannels) parts.push(uiText('private'));
  if (surfaces.groupDms) parts.push(uiText('group DMs'));
  const summary = parts.join(', ');
  if (limitedChannelCount === 0) return summary;
  return uiText('{0} · {1} only', summary, uiCount('channel', limitedChannelCount));
}

const SlackOptionGrid: React.FC<{ children: React.ReactNode }> = ({ children }) => (
  <div
    style={{
      display: 'grid',
      gridTemplateColumns: 'repeat(auto-fill, minmax(220px, 1fr))',
      gap: '10px 16px',
    }}
  >
    {children}
  </div>
);

const SlackOptionLabel: React.FC<{ label: string; caption: string }> = ({ label, caption }) => (
  <span style={{ display: 'inline-flex', flexDirection: 'column' }}>
    <span>{label}</span>
    <Typography.Text type="secondary" style={{ fontSize: 12 }}>
      {caption}
    </Typography.Text>
  </span>
);

const SlackOptionCheckbox: React.FC<{
  name: string;
  label: string;
  caption: string;
  defaults?: SlackFormDefaults;
}> = ({ name, label, caption, defaults }) => (
  <Form.Item
    name={name}
    valuePropName="checked"
    initialValue={defaults?.[name]}
    style={{ marginBottom: 0 }}
  >
    <Checkbox>
      <SlackOptionLabel label={label} caption={caption} />
    </Checkbox>
  </Form.Item>
);

const SlackSectionCaption: React.FC<{ children: React.ReactNode }> = ({ children }) => (
  <Typography.Text type="secondary" style={{ fontSize: 12, display: 'block', marginBottom: 12 }}>
    {children}
  </Typography.Text>
);

/** Where the bot listens, plus the channel whitelist that applies to every non-DM surface. */
const SlackListeningFields: React.FC<{ defaults?: SlackFormDefaults }> = ({ defaults }) => {
  const form = Form.useFormInstance();
  const publicChannels = Boolean(
    Form.useWatch('enable_channels', form) ?? defaults?.enable_channels
  );
  const privateChannels = Boolean(Form.useWatch('enable_groups', form) ?? defaults?.enable_groups);
  const groupDms = Boolean(Form.useWatch('enable_mpim', form) ?? defaults?.enable_mpim);
  const limitChannels = Boolean(
    Form.useWatch('slack_limit_channels', form) ?? defaults?.slack_limit_channels
  );

  return (
    <>
      <SlackSectionCaption>
        {uiText(
          'The bot only hears conversations it has been added to. In channels and group DMs, people @mention it.'
        )}
      </SlackSectionCaption>
      <SlackOptionGrid>
        <Checkbox checked disabled>
          <SlackOptionLabel label={uiText('Direct messages')} caption={uiText('Always on')} />
        </Checkbox>
        <SlackOptionCheckbox
          name="enable_channels"
          label={uiText('Public channels')}
          caption={uiText('Channels the bot is added to')}
          defaults={defaults}
        />
        <SlackOptionCheckbox
          name="enable_groups"
          label={uiText('Private channels')}
          caption={uiText('After someone invites the bot')}
          defaults={defaults}
        />
        <SlackOptionCheckbox
          name="enable_mpim"
          label={uiText('Group DMs')}
          caption={uiText('When someone adds the bot')}
          defaults={defaults}
        />
      </SlackOptionGrid>

      <div style={{ marginTop: 16 }}>
        <SlackOptionCheckbox
          name="slack_limit_channels"
          label={uiText('Limit to specific channels')}
          caption={uiText(
            'Applies to channels, group DMs, outbound sends, agent posts, file downloads, and whole-conversation history reads. DMs are exempt everywhere except whole-conversation history reads.'
          )}
          defaults={defaults}
        />
        {limitChannels && (
          <Form.Item
            name="allowed_channel_ids"
            style={{ margin: '8px 0 0 24px' }}
            rules={[
              {
                required: true,
                type: 'array',
                min: 1,
                message: uiText('Add at least one Slack channel ID, or turn off the limit.'),
              },
            ]}
            extra={uiText(
              'Find a channel ID in Slack: channel details, then scroll to the bottom.'
            )}
          >
            <Select
              mode="tags"
              placeholder="C01ABC123XY"
              style={{ width: '100%' }}
              tokenSeparators={[',', ' ']}
            />
          </Form.Item>
        )}
      </div>

      {(publicChannels || privateChannels || groupDms) && (
        <CompactAlert
          type="info"
          heading={uiText('Prompts and commands in channels need an @mention')}
          expandable
          description={uiText(
            'In channels, threads, and group DMs, mention the bot for prompts and commands such as !help. Direct messages need no mention. Earlier replies in the thread are read as context on the next mention.'
          )}
          style={{ marginTop: 16 }}
        />
      )}
    </>
  );
};

/** What arrives with an inbound message besides its text. */
const SlackInputFields: React.FC<{ defaults?: SlackFormDefaults }> = ({ defaults }) => (
  <SlackOptionGrid>
    <SlackOptionCheckbox
      name="ingest_files"
      label={uiText('Attached files')}
      caption={uiText('Images and text files on incoming messages')}
      defaults={defaults}
    />
    <SlackOptionCheckbox
      name="inbound_reactions"
      label={uiText('Reactions in session threads')}
      caption={uiText('Emoji reactions become short prompts')}
      defaults={defaults}
    />
  </SlackOptionGrid>
);

/** Gateway MCP tools agents may call, plus proactive outbound sends. */
const SlackAgentActionFields: React.FC<{ defaults?: SlackFormDefaults }> = ({ defaults }) => {
  const form = Form.useFormInstance();
  const outbound = Boolean(
    (Form.useWatch('outbound_enabled', form) as boolean | undefined) ?? defaults?.outbound_enabled
  );

  return (
    <>
      <SlackOptionGrid>
        <SlackOptionCheckbox
          name="agent_thread_history"
          label={uiText('Read thread history')}
          caption={uiText("The session's own Slack thread")}
          defaults={defaults}
        />
        <SlackOptionCheckbox
          name="agent_channel_history"
          label={uiText('Read channel history')}
          caption={uiText('Recent messages in the whole channel')}
          defaults={defaults}
        />
        <SlackOptionCheckbox
          name="agent_reactions"
          label={uiText('Add and remove reactions')}
          caption={uiText('Emoji on Slack messages')}
          defaults={defaults}
        />
        <SlackOptionCheckbox
          name="agent_file_upload"
          label={uiText('Upload files')}
          caption={uiText('Files and images into a channel or thread')}
          defaults={defaults}
        />
        <SlackOptionCheckbox
          name="agent_file_download"
          label={uiText('Download files')}
          caption={uiText('Files referenced in Slack history')}
          defaults={defaults}
        />
        <SlackOptionCheckbox
          name="outbound_enabled"
          label={uiText('Send proactive messages')}
          caption={uiText('Post to channels and DM people by email')}
          defaults={defaults}
        />
      </SlackOptionGrid>
      {outbound && (
        <Form.Item
          label={uiText('Default outbound target')}
          name="default_outbound_target"
          style={{ marginTop: 16, marginBottom: 0 }}
          tooltip={uiText(
            'Optional. Used when the agent omits a target. Examples: #project-updates, channel:C01ABC123, user@example.com.'
          )}
        >
          <Input placeholder="#project-updates, channel:C01ABC123, or user@example.com" />
        </Form.Item>
      )}
    </>
  );
};

/** Derived bot scopes and events, folded so the option list stays short. */
const SlackScopeSummary: React.FC<{
  scopes: string[];
  events: string[];
  style?: React.CSSProperties;
}> = ({ scopes, events, style }) => (
  <CompactAlert
    type="info"
    heading={uiText(
      'Required Slack scopes and events ({0} scopes, {1} events)',
      scopes.length,
      events.length
    )}
    expandable
    expandRows={1}
    style={style}
    description={
      <div>
        <Typography.Text type="secondary" style={{ fontSize: 'inherit' }}>
          {uiText('Derived from the options above. Channels and group DMs trigger on')}{' '}
          <code>app_mention</code>
          {uiText(', without subscribing to all channel messages.')}
        </Typography.Text>
        <div style={{ marginTop: 8 }}>
          <Typography.Text strong style={{ fontSize: 'inherit' }}>
            {uiText('Bot scopes (')}
            {scopes.length})
          </Typography.Text>
          <div style={{ marginTop: 6 }}>
            {scopes.map((s) => (
              <Tag key={s} style={{ marginBottom: 4, fontFamily: 'monospace', fontSize: 11 }}>
                {s}
              </Tag>
            ))}
          </div>
        </div>
        <div style={{ marginTop: 8 }}>
          <Typography.Text strong style={{ fontSize: 'inherit' }}>
            {uiText('Event subscriptions (')}
            {events.length})
          </Typography.Text>
          <div style={{ marginTop: 6 }}>
            {events.map((e) => (
              <Tag
                key={e}
                color="blue"
                style={{ marginBottom: 4, fontFamily: 'monospace', fontSize: 11 }}
              >
                {e}
              </Tag>
            ))}
          </div>
        </div>
      </div>
    }
  />
);

/** Plain section heading for the create wizard; edit uses collapsible panels instead. */
const SlackOptionSection: React.FC<{
  icon: React.ReactNode;
  title: string;
  children: React.ReactNode;
}> = ({ icon, title, children }) => (
  <div style={{ marginBottom: 24 }}>
    <div style={{ marginBottom: 8 }}>
      <SectionLabel icon={icon} title={title} />
    </div>
    {children}
  </div>
);

/**
 * Guided Slack setup wizard shown on create. Step state is lifted to the parent
 * and navigation lives in the unified modal footer. Selections drive the derived
 * scope/event list on the Options step ({@link requiredBotScopes}) and the
 * copyable manifest on the Create app step ({@link buildSlackManifest}), so the
 * user never adds a scope by hand.
 */
const SlackSetupWizard: React.FC<{
  client: AgorClient | null;
  currentUser: User | null | undefined;
  form: FormInstance;
  userById: Map<string, DirectoryUser>;
  mcpServerById: Map<string, MCPServer>;
  selectedAgent: AgenticToolName | null;
  onAgentChange: (agent: AgenticToolName) => void;
  requiresSupportedToolSelection: boolean;
  /** Slack sub-step within the unified create wizard (0=Options, 1=Create app, 2=Tokens). */
  step: number;
  testResult: GatewayConnectionTestResult | null;
  testLoading: boolean;
  onTest: () => void;
  authorityGuard: AuthorityOperationGuard;
}> = ({
  client,
  currentUser,
  form,
  userById,
  mcpServerById,
  selectedAgent,
  onAgentChange,
  requiresSupportedToolSelection,
  step,
  testResult,
  testLoading,
  onTest,
  authorityGuard,
}) => {
  const { token } = theme.useToken();
  const { showError } = useThemedMessage();
  const [copied, setCopied] = useState(false);

  const appName = (Form.useWatch('slack_app_name', form) as string) ?? '';
  const enableChannels =
    Form.useWatch('enable_channels', form) ?? SLACK_SETUP_DEFAULTS.publicChannels;
  const enableGroups = Form.useWatch('enable_groups', form) ?? SLACK_SETUP_DEFAULTS.privateChannels;
  const enableMpim = Form.useWatch('enable_mpim', form) ?? SLACK_SETUP_DEFAULTS.groupDms;
  const alignUsers = Form.useWatch('align_slack_users', form) ?? SLACK_SETUP_DEFAULTS.alignUsers;
  const outbound = Form.useWatch('outbound_enabled', form) ?? SLACK_SETUP_DEFAULTS.outbound;
  const ingestFiles = Form.useWatch('ingest_files', form) ?? SLACK_SETUP_DEFAULTS.ingestFiles;
  const inboundReactions =
    Form.useWatch('inbound_reactions', form) ?? SLACK_SETUP_DEFAULTS.inboundReactions;
  const agentThreadHistory =
    Form.useWatch('agent_thread_history', form) ?? SLACK_AGENT_TOOL_DEFAULTS.thread_history;
  const agentChannelHistory =
    Form.useWatch('agent_channel_history', form) ?? SLACK_AGENT_TOOL_DEFAULTS.channel_history;
  const agentReactions =
    Form.useWatch('agent_reactions', form) ?? SLACK_AGENT_TOOL_DEFAULTS.reactions;
  const agentFileUpload =
    Form.useWatch('agent_file_upload', form) ?? SLACK_AGENT_TOOL_DEFAULTS.file_upload;
  const agentFileDownload =
    Form.useWatch('agent_file_download', form) ?? SLACK_AGENT_TOOL_DEFAULTS.file_download;

  const wizardOptions: SlackWizardOptions = useMemo(
    () => ({
      appName: appName || 'Agor',
      publicChannels: enableChannels,
      privateChannels: enableGroups,
      groupDms: enableMpim,
      alignUsers,
      outbound,
      ingestFiles,
      inboundReactions,
      agentTools: {
        thread_history: agentThreadHistory,
        channel_history: agentChannelHistory,
        reactions: agentReactions,
        file_upload: agentFileUpload,
        file_download: agentFileDownload,
      },
    }),
    [
      appName,
      enableChannels,
      enableGroups,
      enableMpim,
      alignUsers,
      outbound,
      ingestFiles,
      inboundReactions,
      agentThreadHistory,
      agentChannelHistory,
      agentReactions,
      agentFileUpload,
      agentFileDownload,
    ]
  );

  const manifestJson = useMemo(
    () => JSON.stringify(buildSlackManifest(wizardOptions), null, 2),
    [wizardOptions]
  );
  const scopes = useMemo(() => requiredBotScopes(wizardOptions), [wizardOptions]);
  const events = useMemo(() => requiredBotEvents(wizardOptions), [wizardOptions]);

  // Reset the "Copied" affordance whenever the manifest content changes.
  // (Stale test-result invalidation is owned by the parent's Form onValuesChange,
  // which fires on real edits without racing useWatch against the async probe.)
  // biome-ignore lint/correctness/useExhaustiveDependencies: manifestJson is the change trigger, not a value read in the body.
  useEffect(() => {
    setCopied(false);
  }, [manifestJson]);

  const manifestPreview = (
    <pre
      style={{
        background: token.colorBgContainer,
        border: `1px solid ${token.colorBorder}`,
        borderRadius: token.borderRadius,
        padding: 12,
        margin: '0 0 16px',
        maxHeight: 280,
        overflow: 'auto',
        fontSize: 11,
        lineHeight: 1.5,
        fontFamily: 'monospace',
      }}
    >
      {manifestJson}
    </pre>
  );

  const handleCopy = async () => {
    const operation = authorityGuard.begin();
    if (!operation.isCurrent()) return;
    const ok = await copyTextToClipboard(manifestJson);
    if (!operation.isCurrent()) return;
    if (ok) {
      setCopied(true);
    } else {
      showError(uiText("Couldn't copy. Select the manifest text and copy it manually."));
    }
  };

  const handleTestClick = async () => {
    const operation = authorityGuard.begin();
    if (!operation.isCurrent()) return;
    try {
      await form.validateFields(['bot_token', 'app_token']);
      if (!operation.isCurrent()) return;
    } catch {
      return;
    }
    onTest();
  };

  return (
    <>
      {/* Step 0: Options (kept mounted so Form.Items stay registered for validation) */}
      <div style={{ display: step === 0 ? undefined : 'none' }}>
        <Typography.Paragraph type="secondary" style={{ fontSize: 13 }}>
          {uiText(
            "Choose what the bot can do. Your selections become a Slack app manifest you'll paste into Slack on the next step, so every scope and event is preconfigured for you."
          )}
        </Typography.Paragraph>

        <Form.Item
          label={uiText('App Name')}
          name="slack_app_name"
          initialValue="Agor"
          rules={[{ required: true, message: uiText('Enter a name for the Slack app') }]}
          tooltip={uiText('Display name for the Slack app created from the manifest')}
        >
          <Input placeholder="Agor" />
        </Form.Item>

        <SlackOptionSection icon={<MessageOutlined />} title={SLACK_SECTION_TITLES.listening}>
          <SlackListeningFields defaults={SLACK_CREATE_FORM_DEFAULTS} />
        </SlackOptionSection>

        <SlackOptionSection icon={<TeamOutlined />} title={uiText('Identity')}>
          <PlatformIdentityFields
            alignFieldName="align_slack_users"
            alignLabel={uiText('Align Slack users')}
            alignDescription={uiText(
              'Match each Slack profile email to an Agor user. Unmatched users are rejected.'
            )}
            alignUsers={alignUsers}
            userById={userById}
            defaultAligned={SLACK_SETUP_DEFAULTS.alignUsers}
            alignedContent={
              <CompactAlert
                type="info"
                heading={uiText('Requires users:read.email scope')}
                description={uiText(
                  'Added to the manifest automatically so Agor can match Slack profiles by email.'
                )}
              />
            }
          />
        </SlackOptionSection>

        <SlackOptionSection icon={<InboxOutlined />} title={SLACK_SECTION_TITLES.inputs}>
          <SlackInputFields defaults={SLACK_CREATE_FORM_DEFAULTS} />
        </SlackOptionSection>

        <SlackOptionSection icon={<ToolOutlined />} title={SLACK_SECTION_TITLES.agentActions}>
          <SlackAgentActionFields defaults={SLACK_CREATE_FORM_DEFAULTS} />
        </SlackOptionSection>

        <SlackScopeSummary scopes={scopes} events={events} />
      </div>

      {/* Step 1: Create app from manifest */}
      <div style={{ display: step === 1 ? undefined : 'none' }}>
        <Typography.Paragraph type="secondary" style={{ fontSize: 13 }}>
          {uiText(
            'Create the Slack app from this manifest. Slack preconfigures every scope and event for you with no manual scope entry needed.'
          )}
        </Typography.Paragraph>

        <div style={{ display: 'flex', justifyContent: 'flex-end', marginBottom: 8 }}>
          <Button
            size="small"
            icon={copied ? <CheckCircleOutlined /> : <CopyOutlined />}
            onClick={handleCopy}
          >
            {copied ? uiText('Copied') : uiText('Copy manifest')}
          </Button>
        </div>
        {manifestPreview}

        <ol style={{ paddingLeft: 20, margin: '0 0 16px', fontSize: 13 }}>
          <li>
            {uiText('Open')}{' '}
            <Typography.Link
              href="https://api.slack.com/apps?new_app=1"
              target="_blank"
              rel="noopener noreferrer"
            >
              api.slack.com/apps
            </Typography.Link>{' '}
            → <strong>{uiText('Create New App')}</strong> →{' '}
            <strong>{uiText('From a manifest')}</strong>.
          </li>
          <li>
            {uiText('Pick your workspace, paste the manifest above, and click')}{' '}
            <strong>{uiText('Create')}</strong>.
          </li>
          <li>
            <strong>{uiText('Install')}</strong>{' '}
            {uiText('the app to your workspace when prompted.')}
          </li>
          <li>
            {uiText('Go to')} <strong>{uiText('Basic Information → App-Level Tokens')}</strong>{' '}
            {uiText('and generate a token with the')} <code>connections:write</code>{' '}
            {uiText('scope; this is your')} <code>xapp-</code> {uiText('token.')}
          </li>
        </ol>
      </div>

      {/* Step 2: Tokens + test */}
      <div style={{ display: step === 2 ? undefined : 'none' }}>
        <CompactAlert
          type="info"
          heading={uiText('Where to find these tokens')}
          description={
            <span>
              <strong>{uiText('Bot token (xoxb-)')}</strong>
              {uiText(': OAuth & Permissions → Bot User OAuth Token.')}
              <br />
              <strong>{uiText('App token (xapp-)')}</strong>
              {uiText(': Basic Information → App-Level Tokens.')}
            </span>
          }
          style={{ marginBottom: 16 }}
        />

        <Form.Item
          label={uiText('Bot Token')}
          name="bot_token"
          rules={[{ required: true, message: uiText('Bot token is required') }]}
          tooltip={uiText('OAuth & Permissions → Bot User OAuth Token (xoxb-...)')}
        >
          <Input.Password placeholder="xoxb-..." />
        </Form.Item>

        <Form.Item
          label={uiText('App Token')}
          name="app_token"
          rules={[{ required: true, message: uiText('App token is required') }]}
          tooltip={uiText('Basic Information → App-Level Tokens (xapp-...)')}
        >
          <Input.Password placeholder="xapp-..." />
        </Form.Item>

        <Button
          icon={<ThunderboltOutlined />}
          loading={testLoading}
          onClick={handleTestClick}
          style={{ marginBottom: 12 }}
        >
          {uiText('Test connection')}
        </Button>

        {testResult && <ConnectionTestResultView result={testResult} />}

        {!testResult?.ok && (
          <CompactAlert
            type="warning"
            heading={uiText('Testing is optional')}
            description={uiText(
              "Slack can't be fully verified up front. Save now and confirm by messaging the bot, but an untested channel may not work."
            )}
            style={{ marginBottom: 16 }}
          />
        )}

        <Collapse
          ghost
          destroyOnHidden={false}
          style={{ marginLeft: -16, marginRight: -16 }}
          items={[
            {
              key: 'agentic-tool-config',
              label: (
                <SectionLabel
                  icon={<ThunderboltOutlined />}
                  title={uiText('Agent Configuration')}
                  subtitle={selectedAgent ?? uiText('Choose a supported tool')}
                />
              ),
              children: (
                <GatewayAgentConfigurationFields
                  client={client}
                  currentUser={currentUser}
                  userById={userById}
                  mcpServerById={mcpServerById}
                  selectedAgent={selectedAgent}
                  onAgentChange={onAgentChange}
                  requiresSupportedToolSelection={requiresSupportedToolSelection}
                />
              ),
            },
            {
              key: 'env-vars',
              label: (
                <SectionLabel
                  icon={<LockOutlined />}
                  title={uiText('Environment Variables')}
                  subtitle={uiText('channel-level secrets')}
                />
              ),
              children: (
                <>
                  <Typography.Text
                    type="secondary"
                    style={{ fontSize: 12, display: 'block', marginBottom: 12 }}
                  >
                    {uiText(
                      'Define environment variables for sessions created from this channel. Useful for service account tokens or API keys for MCP servers.'
                    )}
                  </Typography.Text>
                  <Form.Item name="envVars" noStyle>
                    <GatewayEnvVarsEditor />
                  </Form.Item>
                </>
              ),
            },
          ]}
        />
      </div>
    </>
  );
};

const DiscordSetupFields: React.FC<{
  mode: 'create' | 'edit';
  step: number;
  editingChannel?: GatewayChannel | null;
  userById: Map<string, DirectoryUser>;
  testResult: GatewayConnectionTestResult | null;
  testLoading: boolean;
  draftCreated?: boolean;
  onTest: () => void;
}> = ({ mode, step, editingChannel, userById, testResult, testLoading, draftCreated, onTest }) => {
  const form = Form.useFormInstance();
  const config = editingChannel?.config as Record<string, unknown> | undefined;
  const enabled = (Form.useWatch('enabled', form) as boolean | undefined) ?? true;
  const alignUsers =
    (Form.useWatch('discord_align_users', form) as boolean | undefined) ??
    (config?.align_discord_users as boolean | undefined) ??
    false;
  const filesEnabled =
    (Form.useWatch('discord_files', form) as boolean | undefined) ??
    (config?.files as boolean | undefined) ??
    false;
  const channelHistoryEnabled =
    (Form.useWatch('discord_channel_history', form) as boolean | undefined) ??
    resolveDiscordAgentTools(config?.agent_tools).channel_history;
  const allowAllPublicChannels =
    (Form.useWatch('discord_allow_all_public_channels', form) as boolean | undefined) ??
    config?.allow_all_public_channels === true;
  const applicationId = Form.useWatch('discord_application_id', form) as string | undefined;
  const allowedUserIds =
    (Form.useWatch('discord_allowed_user_ids', form) as string[] | undefined) ?? [];
  const allowedRoleIds =
    (Form.useWatch('discord_allowed_role_ids', form) as string[] | undefined) ?? [];
  const show = (stepNumber: number) => mode === 'edit' || step === stepNumber;
  const sectionStyle = (stepNumber: number): React.CSSProperties => ({
    display: show(stepNumber) ? undefined : 'none',
  });
  const validateSnowflakes = (_: unknown, value: unknown) => {
    if (!Array.isArray(value) || value.length === 0) return Promise.resolve();
    if (value.some((id) => typeof id !== 'string' || !/^\d{17,20}$/.test(id))) {
      return Promise.reject(new Error(uiText('Use Discord snowflake IDs (17–20 digits).')));
    }
    return Promise.resolve();
  };
  const validateAllowedChannels = (_: unknown, value: unknown) => {
    if (allowAllPublicChannels) return validateSnowflakes(_, value);
    if (!Array.isArray(value) || value.length === 0) {
      return Promise.reject(
        new Error(uiText('Add at least one Discord channel ID, or allow all public channels.'))
      );
    }
    return validateSnowflakes(_, value);
  };
  const validateUserMap = (_: unknown, value: unknown) => {
    if (typeof value !== 'string' || !value.trim()) {
      return Promise.reject(new Error(uiText('A tenant-owned Discord user map is required.')));
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(value);
    } catch {
      return Promise.reject(new Error(uiText('Enter a valid JSON object.')));
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return Promise.reject(
        new Error(uiText('Use a JSON object mapping Discord IDs to Agor emails.'))
      );
    }
    const entries = Object.entries(parsed as Record<string, unknown>);
    if (
      entries.length === 0 ||
      entries.some(
        ([key, email]) => !/^\d{17,20}$/.test(key) || typeof email !== 'string' || !email.trim()
      )
    ) {
      return Promise.reject(
        new Error(uiText('Map each 17–20 digit Discord user ID to a non-empty Agor email.'))
      );
    }
    return Promise.resolve();
  };
  const validateAuthorAllowlist = (_: unknown, value: unknown) => {
    if (allowedUserIds.length === 0 && allowedRoleIds.length === 0) {
      return Promise.reject(new Error(uiText('Add at least one allowed user or role ID.')));
    }
    return validateSnowflakes(_, value);
  };
  return (
    <div style={{ paddingTop: 8 }}>
      <CompactAlert
        type="info"
        heading={uiText('Discord setup')}
        description={uiText(
          'This explicit contract uses structured mentions as the wake-up trigger, REST catch-up for the bounded interval, and one public thread per top-level summon. Older implicit Discord configurations remain inert until translated.'
        )}
        style={{ marginBottom: 16 }}
      />
      {(mode === 'edit' || step >= 1) && (
        <div style={sectionStyle(1)}>
          <CompactAlert
            type="info"
            heading={uiText('Create the Discord app')}
            description={
              <span>
                {uiText('Open the')}{' '}
                <Typography.Link
                  href={DISCORD_DEVELOPER_PORTAL_URL}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  {uiText('Discord Developer Portal')}
                </Typography.Link>
                {uiText(
                  ", create an application and bot, and copy the Application ID and the target Guild ID. Enable and acknowledge Discord's privileged"
                )}{' '}
                <strong>{uiText('Message Content')}</strong>{' '}
                {uiText('intent; an explicit mention is not a substitute for that intent.')}
              </span>
            }
            style={{ marginBottom: 16 }}
          />
          <Typography.Paragraph type="secondary" style={{ fontSize: 12 }}>
            {uiText(
              'Required Gateway Intents: Guilds, Guild Messages, and Message Content. Minimum bot permissions ('
            )}
            {DISCORD_MINIMUM_BOT_PERMISSION_BITMASK}):{' '}
            {DISCORD_MINIMUM_BOT_PERMISSION_NAMES.join(', ')}.
            {applicationId ? (
              <>
                {' '}
                <Typography.Link
                  href={discordBotInviteUrl(applicationId)}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  {uiText('Open the exact bot invite URL')}
                </Typography.Link>
              </>
            ) : null}
          </Typography.Paragraph>
          <Form.Item
            label={uiText('Application ID')}
            name="discord_application_id"
            rules={[{ required: true, message: uiText('Application ID is required') }]}
          >
            <Input placeholder="123456789012345678" />
          </Form.Item>
          <Form.Item
            label={uiText('Guild ID')}
            name="discord_guild_id"
            rules={[{ required: true, message: uiText('Guild ID is required') }]}
          >
            <Input placeholder="123456789012345678" />
          </Form.Item>
          <Form.Item
            name="discord_message_content_enabled"
            valuePropName="checked"
            rules={[
              {
                validator: (_, value) =>
                  value === true
                    ? Promise.resolve()
                    : Promise.reject(
                        new Error(uiText('Enable and acknowledge Message Content intent.'))
                      ),
              },
            ]}
          >
            <Checkbox>
              {uiText('I enabled the privileged')} <strong>{uiText('Message Content')}</strong>{' '}
              {uiText('intent in the Discord Developer Portal')}
            </Checkbox>
          </Form.Item>
          <Form.Item
            label={uiText('Thread mode')}
            name="discord_thread_mode"
            initialValue="public_thread_per_summon"
            rules={[
              { required: true, message: uiText('Choose the supported Discord thread mode') },
            ]}
            tooltip={uiText(
              'Top-level summons create or reuse one public thread; existing public-thread mappings remain readable for compatibility.'
            )}
          >
            <Select>
              <Select.Option value="public_thread_per_summon">
                {uiText('Public thread per summon')}
              </Select.Option>
            </Select>
          </Form.Item>
        </div>
      )}

      {(mode === 'edit' || step >= 1) && (
        <div style={sectionStyle(2)}>
          <CompactAlert
            type="info"
            heading={uiText('Grant minimum access')}
            description={uiText(
              'Invite the bot to the guild and each allowed channel with View Channel, Read Message History, and Send Messages in Threads, plus Send Messages and Create Public Threads in text channels. Forum channels need only the first three; the bot answers mentions inside their posts. The probe can inspect these bits, but cannot prove future event delivery, role matchability, or an end-to-end Agor session.'
            )}
            style={{ marginBottom: 16 }}
          />
          <Form.Item
            label={uiText('Allowed public channel IDs')}
            name="discord_allowed_channel_ids"
            dependencies={['discord_allow_all_public_channels']}
            rules={[{ validator: validateAllowedChannels }]}
            tooltip={uiText(
              'Public text or forum channels. Inbound traffic is restricted to this list unless all public channels are allowed; proactive messages always target a listed text channel.'
            )}
          >
            <Select
              mode="tags"
              tokenSeparators={[',', ' ']}
              placeholder={uiText('Channel snowflakes')}
            />
          </Form.Item>
          <Form.Item
            name="discord_allow_all_public_channels"
            label={uiText('All public channels')}
            valuePropName="checked"
            initialValue={false}
            help={uiText(
              'Also answer mentions in every public text or forum channel the bot can see, including channels added later. User and role allowlists still apply.'
            )}
          >
            <Switch />
          </Form.Item>
          {allowAllPublicChannels && (
            <Form.Item
              label={uiText('Excluded channel IDs')}
              name="discord_denied_channel_ids"
              rules={[{ validator: validateSnowflakes }]}
              tooltip={uiText(
                'Public channels the bot ignores, such as staff or moderation channels. Threads and forum posts under them are ignored too.'
              )}
            >
              <Select
                mode="tags"
                tokenSeparators={[',', ' ']}
                placeholder={uiText('Channel snowflakes')}
              />
            </Form.Item>
          )}
          <Form.Item
            label={uiText('Answer new forum posts in')}
            name="discord_respond_starters_channel_ids"
            tooltip={uiText(
              'Allowed forum channels where the bot answers each new post without a mention. Follow-ups in the post still need a mention. Forum channels only; text channels stay mention-only.'
            )}
          >
            <Select
              mode="tags"
              tokenSeparators={[',', ' ']}
              placeholder={uiText('Channel snowflakes')}
            />
          </Form.Item>
          <Form.Item
            label={uiText('Answer every forum message in')}
            name="discord_respond_all_channel_ids"
            tooltip={uiText(
              'Allowed forum channels where the bot answers every message from allowed authors in their posts, without a mention. It may stay silent when it has nothing useful to add. Forum channels only; text channels stay mention-only.'
            )}
          >
            <Select
              mode="tags"
              tokenSeparators={[',', ' ']}
              placeholder={uiText('Channel snowflakes')}
            />
          </Form.Item>
          <Form.Item
            label={uiText('Allowed user IDs')}
            name="discord_allowed_user_ids"
            rules={[{ validator: validateAuthorAllowlist }]}
            tooltip={uiText('At least one user or role allowlist entry is required.')}
          >
            <Select
              mode="tags"
              tokenSeparators={[',', ' ']}
              placeholder={uiText('User snowflakes')}
            />
          </Form.Item>
          <Form.Item
            label={uiText('Allowed role IDs')}
            name="discord_allowed_role_ids"
            rules={[{ validator: validateAuthorAllowlist }]}
            tooltip={uiText(
              'At least one user or role allowlist entry is required. Add the Guild ID to admit every member (@everyone).'
            )}
          >
            <Select
              mode="tags"
              tokenSeparators={[',', ' ']}
              placeholder={uiText('Role snowflakes')}
            />
          </Form.Item>
          <PlatformIdentityFields
            alignFieldName="discord_align_users"
            alignLabel={uiText('Align Discord users')}
            alignDescription={uiText(
              'Use a tenant-owned Discord user ID → Agor email map. Unmapped authors are rejected; there is no fallback identity.'
            )}
            alignUsers={alignUsers}
            userById={userById}
            alignedContent={
              <Form.Item
                label={uiText('Tenant-owned Discord user map')}
                name="discord_user_map"
                tooltip={uiText(
                  'JSON object mapping Discord user snowflakes to Agor email addresses.'
                )}
                rules={[{ validator: validateUserMap }]}
              >
                <JSONEditor
                  rows={4}
                  placeholder={'{\n  "123456789012345678": "user@example.com"\n}'}
                />
              </Form.Item>
            }
          />
          <Form.Item
            label={uiText('Thread auto-archive')}
            name="discord_thread_auto_archive_minutes"
            initialValue={1440}
            tooltip={uiText('Applied to threads created for top-level summons.')}
          >
            <Select>
              {[60, 1440, 4320, 10080].map((minutes) => (
                <Select.Option key={minutes} value={minutes}>
                  {minutes >= 1440 ? uiCount('day', minutes / 1440) : uiCount('minute', minutes)}
                </Select.Option>
              ))}
            </Select>
          </Form.Item>
          <Form.Item
            name="discord_direct_messages_enabled"
            label={uiText('Direct messages')}
            valuePropName="checked"
            initialValue={false}
            help={uiText(
              'Allowed current server members can DM the bot. DM sessions are visible to people with access to the target branch.'
            )}
          >
            <Switch />
          </Form.Item>
          <Form.Item name="discord_files" valuePropName="checked" initialValue={false}>
            <Checkbox>
              {uiText('Enable inbound image and text attachments (')}
              <code>files:true</code>)
            </Checkbox>
          </Form.Item>
          <Typography.Text type="secondary" style={{ display: 'block', marginBottom: 12 }}>
            {uiText(
              'Images (PNG, JPEG, GIF, WebP) and text files (.txt, .log, .md, .csv, .json) are passed to the agent. Other files are not read, and the agent tells the user which ones it skipped; existing text-only channels remain'
            )}
            <code> files:false</code>.
          </Typography.Text>
          <Form.Item name="discord_channel_history" valuePropName="checked" initialValue={false}>
            <Checkbox>
              {uiText('Let session agents read channel history (')}
              <code>agent_tools.channel_history</code>)
            </Checkbox>
          </Form.Item>
          <Typography.Text type="secondary" style={{ display: 'block', marginBottom: 12 }}>
            {uiText(
              "Agents on this channel's branch can read recent messages from the allowed channels and public threads under them, and list the posts (titles, tags, authors) of allowed forums, through tools that never expose the bot token. This content is untrusted and is kept only in the reading session's transcript."
            )}
          </Typography.Text>
          <Typography.Text strong style={{ display: 'block', margin: '16px 0 8px' }}>
            {uiText('Bounded Discord REST catch-up')}
          </Typography.Text>
          <Typography.Text type="secondary" style={{ display: 'block', marginBottom: 12 }}>
            {uiText(
              'The live mention is the only wake-up trigger. Messages fetched after the last admitted cursor are bounded, treated as untrusted context, and are not stored as a transcript.'
            )}
          </Typography.Text>
          <Space orientation="vertical" size="small" style={{ width: '100%' }}>
            <Form.Item
              label={uiText('Maximum REST pages')}
              name="discord_catch_up_max_pages"
              initialValue={DEFAULT_DISCORD_CATCH_UP.max_pages}
            >
              <InputNumber
                min={MIN_DISCORD_CATCH_UP.max_pages}
                max={MAX_DISCORD_CATCH_UP.max_pages}
                style={{ width: '100%', ...FIELD_WIDTHS.tiny }}
              />
            </Form.Item>
            <Form.Item
              label={uiText('Maximum messages')}
              name="discord_catch_up_max_messages"
              initialValue={DEFAULT_DISCORD_CATCH_UP.max_messages}
            >
              <InputNumber
                min={MIN_DISCORD_CATCH_UP.max_messages}
                max={MAX_DISCORD_CATCH_UP.max_messages}
                style={{ width: '100%', ...FIELD_WIDTHS.tiny }}
              />
            </Form.Item>
            <Form.Item
              label={uiText('Maximum prompt bytes')}
              name="discord_catch_up_max_prompt_bytes"
              initialValue={DEFAULT_DISCORD_CATCH_UP.max_prompt_bytes}
            >
              <InputNumber
                min={MIN_DISCORD_CATCH_UP.max_prompt_bytes}
                max={MAX_DISCORD_CATCH_UP.max_prompt_bytes}
                style={{ width: '100%', ...FIELD_WIDTHS.tiny }}
              />
            </Form.Item>
            <Form.Item
              label={uiText('REST request timeout (ms)')}
              name="discord_catch_up_request_timeout_ms"
              initialValue={DEFAULT_DISCORD_CATCH_UP.request_timeout_ms}
            >
              <InputNumber
                min={MIN_DISCORD_CATCH_UP.request_timeout_ms}
                max={MAX_DISCORD_CATCH_UP.request_timeout_ms}
                style={{ width: '100%', ...FIELD_WIDTHS.tiny }}
              />
            </Form.Item>
            <Form.Item
              label={uiText('Rate-limit retries')}
              name="discord_catch_up_rate_limit_max_retries"
              initialValue={DEFAULT_DISCORD_CATCH_UP.rate_limit_max_retries}
            >
              <InputNumber
                min={MIN_DISCORD_CATCH_UP.rate_limit_max_retries}
                max={MAX_DISCORD_CATCH_UP.rate_limit_max_retries}
                style={{ width: '100%', ...FIELD_WIDTHS.tiny }}
              />
            </Form.Item>
            <Form.Item
              label={uiText('Maximum rate-limit delay (ms)')}
              name="discord_catch_up_rate_limit_max_total_delay_ms"
              initialValue={DEFAULT_DISCORD_CATCH_UP.rate_limit_max_total_delay_ms}
            >
              <InputNumber
                min={MIN_DISCORD_CATCH_UP.rate_limit_max_total_delay_ms}
                max={MAX_DISCORD_CATCH_UP.rate_limit_max_total_delay_ms}
                style={{ width: '100%', ...FIELD_WIDTHS.tiny }}
              />
            </Form.Item>
          </Space>
          <CompactAlert
            type="info"
            heading={uiText('Capabilities')}
            description={uiText(
              'Files: {0}. Agent tools: {1}.',
              filesEnabled
                ? uiText('inbound image and text attachments enabled (files:true)')
                : uiText('disabled (files:false)'),
              channelHistoryEnabled
                ? uiText('channel history enabled (agent_tools.channel_history:true)')
                : 'none'
            )}
            style={{ marginTop: 12 }}
          />
        </div>
      )}

      {(mode === 'edit' || step >= 1) && (
        <div style={sectionStyle(3)}>
          <CompactAlert
            type="info"
            heading={uiText('Token & test')}
            description={uiText(
              'Copy the bot token from Developer Portal → Bot. Store it here only; it is encrypted and never returned. A passing probe is advisory and does not replace live Discord QA.'
            )}
            style={{ marginBottom: 16 }}
          />
          <Form.Item
            label={uiText('Discord bot token')}
            name="discord_bot_token"
            rules={
              mode === 'create' && draftCreated === true && enabled !== false
                ? [{ required: true, message: uiText('Bot token is required') }]
                : []
            }
            tooltip={uiText(
              'Discord Developer Portal → Bot. Stored encrypted; never paste it into chat.'
            )}
          >
            <Input.Password
              disabled={mode === 'create' && draftCreated !== true}
              placeholder={
                mode === 'edit' && isSecretStored(config, 'bot_token')
                  ? '••••••••'
                  : uiText('Discord bot token')
              }
            />
          </Form.Item>
          <Typography.Text type="secondary" style={{ display: 'block', marginBottom: 12 }}>
            {uiText(
              'Proactive sends target an allowlisted text channel and create a durable seed. The first human reply consumes that seed; it does not create a summon thread.'
            )}
          </Typography.Text>
          <Form.Item
            label={uiText('Enable proactive outbound')}
            name="discord_outbound_enabled"
            valuePropName="checked"
            initialValue={false}
          >
            <Switch />
          </Form.Item>
          <Form.Item
            label={uiText('Default outbound target')}
            name="discord_default_outbound_target"
            tooltip={uiText(
              'Optional. Must be channel:<snowflake> and match one allowed text channel. Forum channels and Discord thread targets are rejected.'
            )}
          >
            <Input placeholder="channel:123456789012345678" />
          </Form.Item>
          <Button loading={testLoading} onClick={onTest} block>
            {uiText('Test Discord connection')}
          </Button>
          {testResult && <ConnectionTestResultView result={testResult} />}
        </div>
      )}
    </div>
  );
};

function readFormString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function readFormStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const strings = value.filter((item): item is string => typeof item === 'string');
  return strings.length === value.length ? strings : [];
}

function readFormBoolean(value: unknown, fallback: boolean): boolean {
  if (typeof value === 'boolean') return value;
  if (value === 'true') return true;
  if (value === 'false') return false;
  return fallback;
}

function readFormNumber(value: unknown, fallback: number): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim()) {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallback;
}

function readFormStringRecord(value: unknown): Record<string, string> | undefined {
  const serialized = readFormString(value);
  if (!serialized?.trim()) return undefined;

  let parsed: unknown;
  try {
    parsed = JSON.parse(serialized);
  } catch {
    return undefined;
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return undefined;
  }

  const record: Record<string, string> = {};
  for (const [key, entry] of Object.entries(parsed)) {
    if (typeof entry !== 'string') return undefined;
    record[key] = entry;
  }
  return record;
}

function toDiscordSetupDecisions(values: Record<string, unknown>): DiscordSetupDecisions {
  const alignUsers = readFormBoolean(values.discord_align_users, false);
  const allowAllPublicChannels = readFormBoolean(values.discord_allow_all_public_channels, false);
  const catch_up = {
    max_pages: readFormNumber(
      values.discord_catch_up_max_pages,
      DEFAULT_DISCORD_CATCH_UP.max_pages
    ),
    max_messages: readFormNumber(
      values.discord_catch_up_max_messages,
      DEFAULT_DISCORD_CATCH_UP.max_messages
    ),
    max_prompt_bytes: readFormNumber(
      values.discord_catch_up_max_prompt_bytes,
      DEFAULT_DISCORD_CATCH_UP.max_prompt_bytes
    ),
    request_timeout_ms: readFormNumber(
      values.discord_catch_up_request_timeout_ms,
      DEFAULT_DISCORD_CATCH_UP.request_timeout_ms
    ),
    rate_limit_max_retries: readFormNumber(
      values.discord_catch_up_rate_limit_max_retries,
      DEFAULT_DISCORD_CATCH_UP.rate_limit_max_retries
    ),
    rate_limit_max_total_delay_ms: readFormNumber(
      values.discord_catch_up_rate_limit_max_total_delay_ms,
      DEFAULT_DISCORD_CATCH_UP.rate_limit_max_total_delay_ms
    ),
  };
  const userMap = readFormStringRecord(values.discord_user_map);

  return {
    applicationId: readFormString(values.discord_application_id) ?? '',
    guildId: readFormString(values.discord_guild_id) ?? '',
    messageContentAcknowledged: readFormBoolean(values.discord_message_content_enabled, false),
    allowedChannelIds: readFormStringArray(values.discord_allowed_channel_ids),
    allowAllPublicChannels,
    deniedChannelIds: allowAllPublicChannels
      ? readFormStringArray(values.discord_denied_channel_ids)
      : [],
    allowedUserIds: readFormStringArray(values.discord_allowed_user_ids),
    allowedRoleIds: readFormStringArray(values.discord_allowed_role_ids),
    agorUserId: alignUsers ? null : readFormString(values.agor_user_id),
    alignUsers,
    userMap: alignUsers ? userMap : undefined,
    files: readFormBoolean(values.discord_files, false),
    directMessagesEnabled: readFormBoolean(values.discord_direct_messages_enabled, false),
    channelHistory: readFormBoolean(values.discord_channel_history, false),
    responseModes: discordResponseModesFromForm(values),
    outboundEnabled: readFormBoolean(values.discord_outbound_enabled, false),
    defaultOutboundTarget: readFormString(values.discord_default_outbound_target) || null,
    catchUp: catch_up,
    threadAutoArchiveMinutes: readFormNumber(values.discord_thread_auto_archive_minutes, 1440),
  };
}

/**
 * Response modes from the form; a channel in both fields answers every
 * message. Entries outside the allowed channels are kept so validation
 * reports them instead of silently dropping them.
 */
function discordResponseModesFromForm(
  values: Record<string, unknown>
): Record<string, DiscordResponseMode> {
  const modes: Record<string, DiscordResponseMode> = {};
  for (const id of readFormStringArray(values.discord_respond_starters_channel_ids)) {
    modes[id] = 'starters';
  }
  for (const id of readFormStringArray(values.discord_respond_all_channel_ids)) {
    modes[id] = 'all';
  }
  return modes;
}

function discordConfigFromFormValues(values: Record<string, unknown>): Record<string, unknown> {
  const artifact = buildDiscordSetupArtifact(toDiscordSetupDecisions(values));
  const botToken = readFormString(values.discord_bot_token);
  return {
    ...artifact.draft.config,
    ...(botToken ? { bot_token: sanitizeSecretValue(botToken) } : {}),
  };
}

/** Shared form fields for create and edit modals */
const ChannelFormFields: React.FC<{
  client: AgorClient | null;
  currentUser: User | null | undefined;
  form: FormInstance;
  mode: 'create' | 'edit';
  channelType: ChannelType;
  onChannelTypeChange: (type: ChannelType) => void;
  userById: Map<string, DirectoryUser>;
  mcpServerById: Map<string, MCPServer>;
  selectedAgent: AgenticToolName | null;
  onAgentChange: (agent: AgenticToolName) => void;
  requiresSupportedToolSelection: boolean;
  editingChannel?: GatewayChannel | null;
  /** Current step in the unified create wizard (0 = universal "Channel" step). */
  createStep: number;
  /** GitHub setup status (create mode only). */
  githubLoading: boolean;
  githubError: string | null;
  /** Slack guided-setup state (create mode only). */
  connectionTestResult: GatewayConnectionTestResult | null;
  connectionTestLoading: boolean;
  /** Discord draft id; token entry is write-only and starts after draft creation. */
  discordDraftId?: string | null;
  onSlackTest: () => void;
  onShortcutTest: () => void;
  onDiscordTest: () => void;
  onTeamsTest: () => void;
  /** Slack app identity resolved server-side on edit open (edit mode only). */
  slackAppInfo: SlackAppInfo | null;
  authorityGuard: AuthorityOperationGuard;
}> = ({
  client,
  currentUser,
  form,
  mode,
  channelType,
  onChannelTypeChange,
  userById,
  mcpServerById,
  selectedAgent,
  onAgentChange,
  requiresSupportedToolSelection,
  editingChannel,
  createStep,
  githubLoading,
  githubError,
  connectionTestResult,
  connectionTestLoading,
  discordDraftId,
  onSlackTest,
  onShortcutTest,
  onDiscordTest,
  onTeamsTest,
  slackAppInfo,
  authorityGuard,
}) => {
  const { showError } = useThemedMessage();
  const { token } = theme.useToken();

  // Watch message source settings for showing warnings/scope requirements. A
  // watched value is `undefined` while its (lazily-rendered) Collapse panel is
  // still collapsed, so on edit fall back to the channel's stored config —
  // otherwise the manifest/scope sections would render as if every surface were
  // off until the user first expands Where it listens.
  const slackConfig = editingChannel?.config as Record<string, unknown> | undefined;
  const enableChannels = Boolean(
    Form.useWatch('enable_channels', form) ?? slackConfig?.enable_channels
  );
  const enableGroups = Boolean(Form.useWatch('enable_groups', form) ?? slackConfig?.enable_groups);
  const enableMpim = Boolean(Form.useWatch('enable_mpim', form) ?? slackConfig?.enable_mpim);
  const alignSlackUsers = Boolean(
    Form.useWatch('align_slack_users', form) ?? slackConfig?.align_slack_users
  );
  const outboundEnabled = Boolean(
    Form.useWatch('outbound_enabled', form) ?? slackConfig?.outbound_enabled
  );
  const ingestFiles = Boolean(Form.useWatch('ingest_files', form) ?? slackConfig?.ingest_files);
  const inboundReactions = Boolean(
    Form.useWatch('inbound_reactions', form) ?? slackConfig?.inbound_reactions
  );
  const storedAgentTools = useMemo(
    () => resolveSlackAgentTools(slackConfig?.agent_tools),
    [slackConfig]
  );
  const agentThreadHistory = Boolean(
    Form.useWatch('agent_thread_history', form) ?? storedAgentTools.thread_history
  );
  const agentChannelHistory = Boolean(
    Form.useWatch('agent_channel_history', form) ?? storedAgentTools.channel_history
  );
  const agentReactions = Boolean(
    Form.useWatch('agent_reactions', form) ?? storedAgentTools.reactions
  );
  const agentFileUpload = Boolean(
    Form.useWatch('agent_file_upload', form) ?? storedAgentTools.file_upload
  );
  const agentFileDownload = Boolean(
    Form.useWatch('agent_file_download', form) ?? storedAgentTools.file_download
  );
  const alignGithubUsers = Form.useWatch('github_align_users', form) ?? false;
  const alignShortcutUsers = Form.useWatch('shortcut_align_users', form) ?? false;
  const alignTeamsUsers = Boolean(
    Form.useWatch('teams_align_users', form) ??
      (mode === 'create' ? true : slackConfig?.align_teams_users)
  );
  const teamsFiles = Boolean(Form.useWatch('teams_files', form) ?? slackConfig?.files);
  // Track the live Name field so the manifest preview reflects in-progress edits,
  // falling back to the stored channel name.
  const channelName = (Form.useWatch('name', form) as string | undefined) ?? editingChannel?.name;

  const storedAllowedChannelIds = normalizeAllowedChannelIds(slackConfig?.allowed_channel_ids);
  const limitSlackChannels = Boolean(
    Form.useWatch('slack_limit_channels', form) ?? storedAllowedChannelIds.length > 0
  );
  const slackAllowedIds =
    (Form.useWatch('allowed_channel_ids', form) as string[] | undefined) ?? storedAllowedChannelIds;
  const slackListeningSubtitle = slackListeningSummary(
    { publicChannels: enableChannels, privateChannels: enableGroups, groupDms: enableMpim },
    limitSlackChannels ? slackAllowedIds.length : 0
  );
  const slackInputsSubtitle =
    [ingestFiles && 'files', inboundReactions && 'reactions'].filter(Boolean).join(', ') ||
    uiText('message text only');
  const slackAgentActionCount = [
    agentThreadHistory,
    agentChannelHistory,
    agentReactions,
    agentFileUpload,
    agentFileDownload,
    outboundEnabled,
  ].filter(Boolean).length;

  // Derive the recommended manifest + required scopes/events from the channel's
  // live toggles so the edit form is a single source of truth that can never
  // drift from the core generator.
  const slackOptions: SlackWizardOptions = useMemo(
    () => ({
      appName: channelName || 'Agor',
      publicChannels: enableChannels,
      privateChannels: enableGroups,
      groupDms: enableMpim,
      alignUsers: alignSlackUsers,
      outbound: outboundEnabled,
      ingestFiles,
      inboundReactions,
      agentTools: {
        thread_history: agentThreadHistory,
        channel_history: agentChannelHistory,
        reactions: agentReactions,
        file_upload: agentFileUpload,
        file_download: agentFileDownload,
      },
    }),
    [
      channelName,
      enableChannels,
      enableGroups,
      enableMpim,
      alignSlackUsers,
      outboundEnabled,
      ingestFiles,
      inboundReactions,
      agentThreadHistory,
      agentChannelHistory,
      agentReactions,
      agentFileUpload,
      agentFileDownload,
    ]
  );
  const slackScopes = useMemo(() => requiredBotScopes(slackOptions), [slackOptions]);
  const slackEvents = useMemo(() => requiredBotEvents(slackOptions), [slackOptions]);

  // Scopes the channel's SAVED config requires — the baseline for detecting
  // that a pending toggle ADDS a scope the installed Slack app may not hold.
  const savedSlackScopes = useMemo(() => {
    if (mode !== 'edit' || editingChannel?.channel_type !== 'slack') return null;
    return requiredBotScopes({
      appName: editingChannel.name || 'Agor',
      publicChannels: Boolean(slackConfig?.enable_channels),
      privateChannels: Boolean(slackConfig?.enable_groups),
      groupDms: Boolean(slackConfig?.enable_mpim),
      alignUsers: Boolean(slackConfig?.align_slack_users),
      outbound: Boolean(slackConfig?.outbound_enabled),
      ingestFiles: Boolean(slackConfig?.ingest_files),
      inboundReactions: Boolean(slackConfig?.inbound_reactions),
      agentTools: storedAgentTools,
    });
  }, [mode, editingChannel, slackConfig, storedAgentTools]);

  const addedSlackScopes = useMemo(() => {
    if (!savedSlackScopes) return [];
    const saved = new Set(savedSlackScopes);
    return slackScopes.filter((scope) => !saved.has(scope));
  }, [savedSlackScopes, slackScopes]);

  const scopeChangeWarning = (
    <SlackScopeChangeWarning
      addedScopes={addedSlackScopes}
      appInfo={slackAppInfo}
      options={slackOptions}
      authorityGuard={authorityGuard}
    />
  );

  const botTokenStored = isSecretStored(slackConfig, 'bot_token');
  const appTokenStored = isSecretStored(slackConfig, 'app_token');

  // Teams: credentials (with a live probe) and access are separate wizard steps.
  const teamsCredentialItems = [
    {
      key: 'teams-credentials',
      label: (
        <SectionLabel
          icon={<KeyOutlined />}
          title={uiText('Azure Bot Credentials')}
          subtitle={mode === 'edit' ? uiText('leave blank to keep current') : undefined}
        />
      ),
      children: (
        <>
          <Form.Item
            label={uiText('App ID')}
            name="teams_app_id"
            rules={
              mode === 'create'
                ? [{ required: true, message: uiText('Azure Bot App ID is required') }]
                : []
            }
            tooltip={uiText('Azure Bot Registration Application (client) ID')}
          >
            <Input placeholder="00000000-0000-0000-0000-000000000000" />
          </Form.Item>

          <Form.Item
            label={uiText('App Password')}
            name="teams_app_password"
            rules={
              mode === 'create'
                ? [{ required: true, message: uiText('Azure Bot App Password is required') }]
                : []
            }
            tooltip={uiText('Azure Bot Registration client secret (value, not the secret ID)')}
          >
            <Input.Password
              placeholder={mode === 'edit' ? '••••••••' : uiText('Client secret value')}
            />
          </Form.Item>

          <Form.Item
            label={uiText('Tenant ID')}
            name="teams_tenant_id"
            rules={[{ required: true, message: uiText('Tenant ID is required for Teams bots') }]}
            tooltip={uiText('Microsoft Entra tenant ID of the single-tenant app registration.')}
          >
            <Input placeholder="00000000-0000-0000-0000-000000000000" />
          </Form.Item>

          <CompactAlert
            type="info"
            heading={uiText('Azure Bot Setup · Experimental')}
            expandable
            description={
              <span>
                {uiText('Create a single-tenant Azure Bot in the')}{' '}
                <Typography.Link
                  href="https://portal.azure.com/#create/Microsoft.AzureBotService"
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  {uiText('Azure Portal')}
                </Typography.Link>
                {uiText(
                  ", add the Microsoft Teams channel, and set its messaging endpoint to this channel's callback URL. The channel is enabled only after Agor verifies these credentials."
                )}
              </span>
            }
          />
          {mode === 'edit' &&
            editingChannel?.id &&
            typeof editingChannel.config?.app_id === 'string' && (
              <TeamsManifestPanel
                appId={editingChannel.config.app_id}
                gatewayChannelId={editingChannel.id}
                files={teamsFiles}
              />
            )}

          <Button
            icon={<ThunderboltOutlined />}
            loading={connectionTestLoading}
            onClick={async () => {
              const operation = authorityGuard.begin();
              if (!operation.isCurrent()) return;
              // In edit the stored password backs the redacted field, so only create validates it.
              try {
                await form.validateFields(
                  mode === 'create'
                    ? ['teams_app_id', 'teams_app_password', 'teams_tenant_id']
                    : ['teams_tenant_id']
                );
                if (!operation.isCurrent()) return;
              } catch {
                return;
              }
              onTeamsTest();
            }}
            style={{ marginTop: 12 }}
          >
            {uiText('Test connection')}
          </Button>

          {connectionTestResult && (
            <div style={{ marginTop: 12 }}>
              <ConnectionTestResultView result={connectionTestResult} />
            </div>
          )}
        </>
      ),
    },
  ];
  const teamsAccessItems = [
    {
      key: 'identity',
      label: (
        <SectionLabel
          icon={<UserOutlined />}
          title={uiText('Identity')}
          subtitle={getIdentitySubtitle(alignTeamsUsers)}
        />
      ),
      children: (
        <>
          <PlatformIdentityFields
            alignFieldName="teams_align_users"
            alignLabel={uiText('Align Teams users')}
            alignDescription={uiText(
              "Match each sender's Teams email to an Agor user. Unmatched senders are rejected."
            )}
            alignUsers={alignTeamsUsers}
            defaultAligned
            userById={userById}
            alignedContent={
              <Form.Item
                label={uiText('User map override (optional)')}
                name="teams_user_map"
                rules={[{ validator: validateTeamsUserMapField }]}
                tooltip={uiText(
                  'JSON object mapping Teams AAD object IDs to Agor User IDs, for people whose Teams email differs from their Agor email.'
                )}
              >
                <Input.TextArea
                  rows={3}
                  placeholder={'{"<aad-object-id>":"01933e4a-7b89-7c35-a8f3-9d2e1c4b5a6f"}'}
                />
              </Form.Item>
            }
          />
          {!alignTeamsUsers && (
            <CompactAlert
              type="warning"
              heading={uiText('Every sender runs as this user')}
              description={uiText(
                "Anyone in your Microsoft tenant who can message the bot runs sessions with this user's branch access and credentials. Allowlists narrow who can reach the bot; aligning users is safer."
              )}
              style={{ marginBottom: 16 }}
            />
          )}
        </>
      ),
    },
    {
      key: 'teams-message-sources',
      label: (
        <SectionLabel
          icon={<MessageOutlined />}
          title={uiText('Message Sources')}
          subtitle={uiText('optional')}
        />
      ),
      children: (
        <>
          <Typography.Text
            type="secondary"
            style={{ fontSize: token.fontSizeSM, display: 'block', marginBottom: token.margin }}
          >
            {uiText(
              'Personal chats are accepted without a mention. Group chats and channels require an @mention of this bot. Leave the allowlists blank to accept every team, channel, and user in your Microsoft tenant.'
            )}
          </Typography.Text>

          <Form.Item
            label={uiText('Allowed team IDs')}
            name="teams_allowed_team_ids"
            tooltip={uiText('Optional. Separate IDs with commas or new lines.')}
          >
            <Input.TextArea rows={2} placeholder={uiText('team-id-1, team-id-2')} />
          </Form.Item>

          <Form.Item
            label={uiText('Allowed channel IDs')}
            name="teams_allowed_channel_ids"
            tooltip={uiText('Optional. Separate IDs with commas or new lines.')}
          >
            <Input.TextArea rows={2} placeholder="19:...@thread.tacv2" />
          </Form.Item>

          <Form.Item
            label={uiText('Allowed user AAD object IDs')}
            name="teams_allowed_user_aad_object_ids"
            tooltip={uiText('Optional. Separate IDs with commas or new lines.')}
          >
            <Input.TextArea rows={2} placeholder={uiText('aad-object-id-1, aad-object-id-2')} />
          </Form.Item>
        </>
      ),
    },
    {
      key: 'teams-delivery',
      label: (
        <SectionLabel
          icon={<ToolOutlined />}
          title={uiText('Delivery and catch-up')}
          subtitle={uiText('optional')}
        />
      ),
      children: (
        <>
          <Form.Item
            label={uiText('Catch-up mode')}
            name="teams_catch_up_mode"
            initialValue={DEFAULT_TEAMS_CATCH_UP.mode}
          >
            <Select
              options={[
                { value: 'best_effort', label: uiText('Best effort (bounded)') },
                { value: 'off', label: uiText('Off') },
              ]}
            />
          </Form.Item>

          <Space.Compact block>
            <Form.Item
              label={uiText('Max catch-up messages')}
              name="teams_catch_up_max_messages"
              initialValue={50}
              style={{ flex: 1 }}
            >
              <InputNumber min={1} max={100} style={{ width: '100%' }} />
            </Form.Item>
            <Form.Item
              label={uiText('Max prompt bytes')}
              name="teams_catch_up_max_prompt_bytes"
              initialValue={16384}
              style={{ flex: 1 }}
            >
              <InputNumber min={1} max={65536} style={{ width: '100%' }} />
            </Form.Item>
          </Space.Compact>

          <Form.Item name="teams_files" valuePropName="checked" initialValue={false}>
            <Checkbox>
              {uiText('Enable inbound images and files (')}
              <code>files:true</code>)
            </Checkbox>
          </Form.Item>
          <Typography.Text type="secondary" style={{ display: 'block', marginBottom: 12 }}>
            {uiText(
              'Images (PNG, JPEG, GIF, WebP) and text files (.txt, .log, .md, .csv, .json) are passed to the agent in personal chats, and in channels once an Entra admin grants the app file access ('
            )}
            <code>Sites.Selected</code> {uiText('on the team site, or')} <code>Files.Read.All</code>
            {uiText(
              '). Group chat files are not read; the agent tells the user which ones it skipped. Turning this on changes the app manifest, so upload the app again.'
            )}
          </Typography.Text>
          <Form.Item name="teams_channel_history" valuePropName="checked" initialValue={false}>
            <Checkbox>
              {uiText('Let session agents read channel history (')}
              <code>agent_tools.channel_history</code>)
            </Checkbox>
          </Form.Item>
          <Typography.Text type="secondary" style={{ display: 'block', marginBottom: 12 }}>
            {uiText(
              "Agents on this channel's branch can read threads and list posts in standard channels this bot has been mentioned in, through tools that never expose a token. It uses the same resource-specific consent as catch-up. This content is untrusted and is kept only in the reading session's transcript."
            )}
          </Typography.Text>
          <Form.Item name="teams_inbound_reactions" valuePropName="checked" initialValue={false}>
            <Checkbox>
              {uiText('Deliver reactions to sessions (')}
              <code>inbound_reactions</code>)
            </Checkbox>
          </Form.Item>
          <Typography.Text type="secondary" style={{ display: 'block', marginBottom: 12 }}>
            {uiText(
              "When someone reacts to the bot's message in a conversation that already has a session, the reaction reaches that session as a short prompt. It never starts a session and is rate limited per conversation. Teams reports reactions only on the bot's own messages."
            )}
          </Typography.Text>

          <Typography.Text type="secondary" style={{ display: 'block', marginBottom: 12 }}>
            {uiText(
              'Proactive sends post a new thread in a standard channel the bot can reach, or DM a member of a team the bot is in ('
            )}
            <code>user:&lt;work email&gt;</code>
            {uiText(
              "). Channel replies that @mention the bot start a session, and a DM reply goes to that person's chat session; answers to people who mention the bot are always on."
            )}
          </Typography.Text>
          <Form.Item
            label={uiText('Enable proactive outbound')}
            name="teams_outbound_enabled"
            valuePropName="checked"
            initialValue={false}
          >
            <Switch />
          </Form.Item>
          <Form.Item
            label={uiText('Default outbound target')}
            name="teams_default_outbound_target"
            tooltip={uiText(
              'Optional. Must be channel:<19:…@thread.tacv2> for a standard channel, and in the allowed channel IDs when that list is set.'
            )}
          >
            <Input placeholder="channel:19:…@thread.tacv2" />
          </Form.Item>
        </>
      ),
    },
    {
      key: 'agentic-tool-config',
      label: (
        <SectionLabel
          icon={<ThunderboltOutlined />}
          title={uiText('Agent Configuration')}
          subtitle={selectedAgent ?? uiText('Choose a supported tool')}
        />
      ),
      children: (
        <GatewayAgentConfigurationFields
          client={client}
          currentUser={currentUser}
          userById={userById}
          mcpServerById={mcpServerById}
          selectedAgent={selectedAgent}
          onAgentChange={onAgentChange}
          requiresSupportedToolSelection={requiresSupportedToolSelection}
        />
      ),
    },
    {
      key: 'env-vars',
      label: (
        <SectionLabel
          icon={<LockOutlined />}
          title={uiText('Environment Variables')}
          subtitle={uiText('channel-level secrets')}
        />
      ),
      children: (
        <>
          <Typography.Text
            type="secondary"
            style={{ fontSize: token.fontSizeSM, display: 'block', marginBottom: token.marginSM }}
          >
            {uiText(
              'Define environment variables for sessions created from this channel. Useful for service account tokens or API keys for MCP servers.'
            )}
          </Typography.Text>
          <Form.Item name="envVars" noStyle>
            <GatewayEnvVarsEditor />
          </Form.Item>
        </>
      ),
    },
  ];

  return (
    <>
      {/* Unified step indicator — sits directly under the modal title on create,
          fixed above the scrollable content so it never scrolls away. */}
      {mode === 'create' && (
        <Steps
          current={createStep}
          size="small"
          items={createStepsForType(channelType)}
          style={{ marginBottom: 16, flexShrink: 0 }}
        />
      )}

      {/* On create the step content scrolls inside a viewport-capped region while
          the title (antd), step indicator (above) and footer (antd) stay fixed.
          The paddingInline/marginInline pair lets edge-bleeding Collapses align to
          the body edge without producing a horizontal scrollbar. */}
      <div
        style={
          mode === 'create'
            ? {
                maxHeight: '56vh',
                overflowY: 'auto',
                overflowX: 'hidden',
                paddingInline: 16,
                marginInline: -16,
              }
            : undefined
        }
      >
        {/* ── Step 0 "Channel": universal basics. Kept mounted on create so its
            required fields stay registered for the final validateFields(). ── */}
        <div style={{ display: mode === 'create' && createStep !== 0 ? 'none' : undefined }}>
          <Form.Item
            label={uiText('Channel Type')}
            name="channel_type"
            initialValue={mode === 'create' ? 'slack' : undefined}
            rules={[{ required: true }]}
          >
            <Select onChange={(value: ChannelType) => onChannelTypeChange(value)}>
              {CHANNEL_TYPE_OPTIONS.map((opt) => (
                <Select.Option key={opt.value} value={opt.value} disabled={opt.comingSoon}>
                  <Space>
                    {opt.icon}
                    {opt.label}
                    {opt.comingSoon && (
                      <Tag style={{ marginInlineStart: 4 }}>{uiText('Coming soon')}</Tag>
                    )}
                  </Space>
                </Select.Option>
              ))}
            </Select>
          </Form.Item>

          {mode === 'edit' && (
            <Form.Item
              label={uiText('Name')}
              name="name"
              rules={[{ required: true, message: uiText('Please enter a channel name') }]}
            >
              <Input placeholder={uiText('e.g., Team Slack, Personal Discord')} />
            </Form.Item>
          )}

          {mode === 'create' ? (
            <GatewayTargetFields
              client={client}
              channelTypeLabel={
                CHANNEL_TYPE_OPTIONS.find((option) => option.value === channelType)?.label ??
                channelType
              }
            />
          ) : (
            <Form.Item
              label={uiText('Target Branch')}
              name="target_branch_id"
              rules={[{ required: true, message: uiText('Please select a target branch') }]}
            >
              <BranchSelect client={client} />
            </Form.Item>
          )}

          {/* Platform-specific identity sections own Slack/GitHub/Shortcut/Discord/Teams identity. */}
          {channelType !== 'slack' &&
            channelType !== 'github' &&
            channelType !== 'shortcut' &&
            channelType !== 'discord' &&
            channelType !== 'teams' && (
              <Form.Item
                label={uiText('Post messages as')}
                name="agor_user_id"
                rules={[{ required: true, message: uiText('Please select a user') }]}
                tooltip={uiText('Sessions from this channel will run as this Agor user')}
              >
                <UserSelect userById={userById} />
              </Form.Item>
            )}

          <Form.Item
            label={uiText('Enabled')}
            name="enabled"
            valuePropName="checked"
            initialValue={mode === 'create' ? true : undefined}
          >
            <Switch />
          </Form.Item>

          {channelType !== 'slack' &&
            channelType !== 'github' &&
            channelType !== 'teams' &&
            channelType !== 'shortcut' &&
            channelType !== 'discord' && (
              <CompactAlert
                type="info"
                heading={uiText(
                  '{0} support coming soon',
                  channelType.charAt(0).toUpperCase() + channelType.slice(1)
                )}
                description={uiText(
                  'Not yet available. Slack, Discord, GitHub, and Microsoft Teams are currently supported.'
                )}
                style={{ marginBottom: 16 }}
              />
            )}
        </div>

        {channelType === 'discord' && (mode === 'edit' || createStep >= 1) && (
          <DiscordSetupFields
            mode={mode}
            step={createStep}
            editingChannel={editingChannel}
            userById={userById}
            testResult={connectionTestResult}
            testLoading={connectionTestLoading}
            draftCreated={mode === 'edit' || Boolean(discordDraftId)}
            onTest={onDiscordTest}
          />
        )}

        {/* ── GitHub App Setup (create steps + shared config collapse) ── */}
        {channelType === 'github' && (
          <>
            {githubLoading && (
              <div style={{ textAlign: 'center', padding: '24px 0' }}>
                <Spin indicator={<LoadingOutlined spin />} />
                <Typography.Text type="secondary" style={{ display: 'block', marginTop: 8 }}>
                  {uiText('Loading GitHub App data...')}
                </Typography.Text>
              </div>
            )}

            {githubError && (
              <CompactAlert
                type="error"
                heading={uiText('GitHub Setup Error')}
                description={githubError}
                style={{ marginBottom: 16 }}
              />
            )}

            {/* Step 1 (Create app): register the GitHub App. */}
            {mode === 'create' && createStep === 1 && !githubLoading && (
              <div style={{ marginBottom: 16 }}>
                <Typography.Paragraph type="secondary" style={{ fontSize: 13 }}>
                  {uiText(
                    "Create a GitHub App to connect Agor to your repositories. This uses GitHub's URL-parameters registration flow; you'll be redirected to GitHub with the form pre-filled, then brought back here to complete setup."
                  )}
                </Typography.Paragraph>

                <Form.Item label={uiText('App Name')} name="github_app_name">
                  <Input placeholder={uiText("Agor (optional, defaults to 'Agor')")} />
                </Form.Item>

                <Form.Item
                  label={uiText('Target Organization')}
                  name="github_org"
                  tooltip={uiText(
                    'Leave empty to create the app under your personal GitHub account'
                  )}
                >
                  <Input placeholder={uiText('my-org (optional)')} />
                </Form.Item>

                <Button
                  type="primary"
                  icon={<GithubOutlined />}
                  block
                  onClick={async () => {
                    const operation = authorityGuard.begin();
                    if (!operation.isCurrent()) return;
                    const daemonUrl = getDaemonUrl();
                    const params = new URLSearchParams();
                    const appName = form.getFieldValue('github_app_name');
                    const org = form.getFieldValue('github_org');
                    if (appName) params.set('name', appName);
                    if (org) params.set('org', org);

                    // Fetch a one-time CSRF state token bound to the current admin.
                    // This authenticates the install-initiation step and binds the
                    // post-install callback to this user_id.
                    try {
                      const accessToken = localStorage.getItem(ACCESS_TOKEN_KEY);
                      if (!accessToken) {
                        showError(
                          uiText("Couldn't start the GitHub App install. Sign in again first.")
                        );
                        return;
                      }
                      const stateRes = await fetch(`${daemonUrl}/api/github/setup/state`, {
                        method: 'POST',
                        headers: {
                          Authorization: `Bearer ${accessToken}`,
                          'Content-Type': 'application/json',
                        },
                      });
                      if (!operation.isCurrent()) return;
                      if (!stateRes.ok) {
                        const body = await stateRes
                          .json()
                          .catch(() => ({}) as Record<string, unknown>);
                        if (!operation.isCurrent()) return;
                        const err = Object.assign(
                          new Error(
                            typeof body?.error === 'string' ? body.error : `HTTP ${stateRes.status}`
                          ),
                          { code: stateRes.status }
                        );
                        showError(
                          formatActionError(uiText('start the GitHub App install'), err, {
                            idempotent: true,
                          })
                        );
                        return;
                      }
                      const { state } = (await stateRes.json()) as { state?: string };
                      if (!operation.isCurrent()) return;
                      if (!state) {
                        showError(
                          uiText(
                            "Couldn't start the GitHub App install. (No install token returned.)"
                          )
                        );
                        return;
                      }
                      params.set('state', state);
                      window.open(
                        `${daemonUrl}/api/github/setup/new?${params.toString()}`,
                        '_blank'
                      );
                    } catch (err) {
                      if (!operation.isCurrent()) return;
                      showError(
                        formatActionError(uiText('start the GitHub App install'), err, {
                          idempotent: true,
                        })
                      );
                    }
                  }}
                >
                  {uiText('Create GitHub App on GitHub')}
                </Button>

                <Typography.Paragraph type="secondary" style={{ fontSize: 12, margin: '12px 0 0' }}>
                  {uiText('Already created the app? Click')} <strong>{uiText('Continue')}</strong>{' '}
                  {uiText('below to enter its credentials.')}
                </Typography.Paragraph>
              </div>
            )}

            {/* Step 2 (Credentials): App ID + private key. */}
            {mode === 'create' && createStep === 2 && !githubLoading && (
              <div style={{ marginBottom: 16 }}>
                <CompactAlert
                  type="info"
                  heading={uiText('Enter your GitHub App credentials')}
                  expandable
                  description={
                    <span>
                      {uiText("On your GitHub App's settings page:")}
                      <br />
                      {uiText('1. Copy the')} <strong>{uiText('App ID')}</strong>{' '}
                      {uiText('(shown at the top under "About")')}
                      <br />
                      {uiText('2. Scroll to "Private keys" and click')}{' '}
                      <strong>{uiText('"Generate a private key"')}</strong>
                      <br />
                      {uiText('3. Paste the downloaded .pem file contents below')}
                    </span>
                  }
                  style={{ marginBottom: 16 }}
                />

                <Form.Item
                  label={uiText('App ID')}
                  name="github_app_id"
                  rules={[{ required: true, message: uiText('Enter your GitHub App ID') }]}
                  tooltip={uiText("Found on your GitHub App's settings page (General → About)")}
                >
                  <Input placeholder="123456" />
                </Form.Item>

                <Form.Item
                  label={uiText('Private Key (PEM)')}
                  name="github_private_key"
                  rules={[{ required: true, message: uiText('Paste your GitHub App private key') }]}
                  tooltip={uiText(
                    "Generate a private key on your GitHub App's settings page, then paste the .pem file contents"
                  )}
                >
                  <Input.TextArea
                    rows={4}
                    placeholder="-----BEGIN RSA PRIVATE KEY-----&#10;..."
                    style={{ fontFamily: 'monospace', fontSize: 11 }}
                  />
                </Form.Item>

                <Form.Item
                  label={uiText('Installation ID')}
                  name="github_installation_id"
                  tooltip={uiText(
                    "Shown by the setup callback, or available in your GitHub App's installation URL"
                  )}
                >
                  <Input placeholder="123456789" />
                </Form.Item>

                {githubError && (
                  <CompactAlert type="error" heading={githubError} style={{ marginBottom: 12 }} />
                )}
              </div>
            )}

            {/* Step 3 (Configure): shared settings collapse — also the edit-mode body. */}
            {((mode === 'create' && createStep === 3) || mode === 'edit') && !githubLoading && (
              <Collapse
                ghost
                destroyOnHidden={false}
                defaultActiveKey={mode === 'create' ? ['identity', 'github-config'] : []}
                style={{ marginLeft: -16, marginRight: -16 }}
                items={[
                  // ── Credentials (edit mode) ──
                  ...(mode === 'edit'
                    ? [
                        {
                          key: 'github-credentials',
                          label: (
                            <SectionLabel
                              icon={<GithubOutlined />}
                              title={uiText('App Credentials')}
                              subtitle={
                                editingChannel?.config &&
                                (editingChannel.config as Record<string, unknown>).private_key
                                  ? uiText('configured')
                                  : uiText('not set')
                              }
                            />
                          ),
                          children: (
                            <>
                              <Form.Item
                                label={uiText('App ID')}
                                name="github_app_id"
                                tooltip={uiText(
                                  "Found on your GitHub App's settings page (General → About)"
                                )}
                              >
                                <Input placeholder="123456" />
                              </Form.Item>
                              <Form.Item
                                label={uiText('Private Key (PEM)')}
                                name="github_private_key"
                                tooltip={uiText(
                                  'Leave empty to keep the existing key. Paste a new .pem to replace it.'
                                )}
                              >
                                <Input.TextArea
                                  rows={3}
                                  placeholder={
                                    editingChannel?.config &&
                                    (editingChannel.config as Record<string, unknown>).private_key
                                      ? uiText('(private key is set; paste new key to replace)')
                                      : '-----BEGIN RSA PRIVATE KEY-----\n...'
                                  }
                                  style={{ fontFamily: 'monospace', fontSize: 11 }}
                                />
                              </Form.Item>
                              <Form.Item
                                label={uiText('Installation ID')}
                                name="github_installation_id"
                                tooltip={uiText(
                                  "Shown by the setup callback, or available in your GitHub App's installation URL"
                                )}
                              >
                                <Input placeholder="123456789" />
                              </Form.Item>
                            </>
                          ),
                        },
                      ]
                    : []),
                  {
                    key: 'github-config',
                    label: (
                      <SectionLabel
                        icon={<GithubOutlined />}
                        title={uiText('GitHub Settings')}
                        subtitle={uiText('polling & mentions')}
                      />
                    ),
                    children: (
                      <>
                        <Form.Item
                          label={uiText('Watch Repos')}
                          name="github_watch_repos"
                          rules={[
                            { required: true, message: uiText('At least one repo is required') },
                          ]}
                          tooltip={uiText('Repos to watch for @mentions, in owner/repo format')}
                        >
                          <Select
                            mode="tags"
                            placeholder="preset-io/agor"
                            tokenSeparators={[',', ' ']}
                          />
                        </Form.Item>

                        <Form.Item
                          label={uiText('Require @mention')}
                          name="github_require_mention"
                          valuePropName="checked"
                          initialValue={true}
                          tooltip={uiText(
                            'Only respond to PR/issue comments that @mention the bot'
                          )}
                        >
                          <Switch />
                        </Form.Item>

                        <Form.Item
                          label={uiText('Mention Name')}
                          name="github_mention_name"
                          tooltip={uiText(
                            "The name users type to trigger the bot (e.g., 'agor' for @agor)"
                          )}
                          initialValue="agor"
                        >
                          <Input prefix="@" placeholder="agor" />
                        </Form.Item>

                        <Form.Item
                          label={uiText('Poll Interval (seconds)')}
                          name="github_poll_interval_s"
                          initialValue={30}
                          tooltip={uiText('How frequently to poll the GitHub API for new mentions')}
                        >
                          <InputNumber
                            min={10}
                            max={300}
                            style={{ width: '100%', ...FIELD_WIDTHS.tiny }}
                          />
                        </Form.Item>
                      </>
                    ),
                  },
                  // ── Identity ──
                  {
                    key: 'identity',
                    label: (
                      <SectionLabel
                        icon={<UserOutlined />}
                        title={uiText('Identity')}
                        subtitle={getIdentitySubtitle(alignGithubUsers)}
                      />
                    ),
                    children: (
                      <PlatformIdentityFields
                        alignFieldName="github_align_users"
                        alignLabel={uiText('Align GitHub users')}
                        alignDescription={uiText(
                          'Map GitHub logins to Agor users. Unmapped users are rejected.'
                        )}
                        alignUsers={alignGithubUsers}
                        userById={userById}
                        alignedContent={
                          <Form.Item
                            label={uiText('User Map')}
                            name="github_user_map"
                            tooltip={uiText(
                              'JSON object mapping GitHub logins to Agor email addresses'
                            )}
                            rules={[{ validator: validateJSON }]}
                          >
                            <JSONEditor
                              rows={4}
                              placeholder={'{\n  "octocat": "user@example.com"\n}'}
                            />
                          </Form.Item>
                        }
                      />
                    ),
                  },
                  // ── Agentic Tool Configuration ──
                  {
                    key: 'agentic-tool-config',
                    label: (
                      <SectionLabel
                        icon={<ThunderboltOutlined />}
                        title={uiText('Agent Configuration')}
                        subtitle={selectedAgent ?? uiText('Choose a supported tool')}
                      />
                    ),
                    children: (
                      <GatewayAgentConfigurationFields
                        client={client}
                        currentUser={currentUser}
                        userById={userById}
                        mcpServerById={mcpServerById}
                        selectedAgent={selectedAgent}
                        onAgentChange={onAgentChange}
                        requiresSupportedToolSelection={requiresSupportedToolSelection}
                      />
                    ),
                  },
                  // ── Environment Variables ──
                  {
                    key: 'env-vars',
                    label: (
                      <SectionLabel
                        icon={<LockOutlined />}
                        title={uiText('Environment Variables')}
                        subtitle={uiText('channel-level secrets')}
                      />
                    ),
                    children: (
                      <>
                        <Typography.Text
                          type="secondary"
                          style={{ fontSize: 12, display: 'block', marginBottom: 12 }}
                        >
                          {uiText(
                            'Define environment variables for sessions created from this channel. Useful for service account tokens or API keys for MCP servers.'
                          )}
                        </Typography.Text>
                        <Form.Item name="envVars" noStyle>
                          <GatewayEnvVarsEditor />
                        </Form.Item>
                      </>
                    ),
                  },
                ]}
              />
            )}
          </>
        )}

        {/* ── Teams setup (create steps 1–2, or the whole edit body) ── */}
        {channelType === 'teams' && mode === 'edit' && (
          <Collapse
            ghost
            destroyOnHidden={false}
            defaultActiveKey={[]}
            style={{ marginLeft: -16, marginRight: -16 }}
            items={[...teamsCredentialItems, ...teamsAccessItems]}
          />
        )}
        {channelType === 'teams' && mode === 'create' && createStep >= 1 && (
          <>
            <div style={{ display: createStep === 1 ? undefined : 'none' }}>
              <Collapse
                ghost
                destroyOnHidden={false}
                defaultActiveKey={['identity']}
                style={{ marginLeft: -16, marginRight: -16 }}
                items={teamsAccessItems}
              />
            </div>
            <div style={{ display: createStep === 2 ? undefined : 'none' }}>
              <Collapse
                ghost
                destroyOnHidden={false}
                defaultActiveKey={['teams-credentials']}
                style={{ marginLeft: -16, marginRight: -16 }}
                items={teamsCredentialItems}
              />
            </div>
          </>
        )}

        {/* ── Shortcut setup (create step 1, or the whole edit body) ── */}
        {channelType === 'shortcut' && (mode === 'edit' || createStep === 1) && (
          <Collapse
            ghost
            destroyOnHidden={false}
            defaultActiveKey={mode === 'create' ? ['shortcut-credentials', 'identity'] : []}
            style={{ marginLeft: -16, marginRight: -16 }}
            items={[
              // ── Credentials ──
              {
                key: 'shortcut-credentials',
                label: (
                  <SectionLabel
                    icon={<KeyOutlined />}
                    title={uiText('Shortcut Credentials')}
                    subtitle={mode === 'edit' ? uiText('leave blank to keep current') : undefined}
                  />
                ),
                children: (
                  <>
                    <Form.Item
                      label={uiText('API Token')}
                      name="shortcut_api_token"
                      rules={
                        mode === 'create'
                          ? [{ required: true, message: uiText('Shortcut API token is required') }]
                          : []
                      }
                      tooltip={uiText(
                        'Shortcut API token (Settings → API Tokens). Sent in the Shortcut-Token header.'
                      )}
                    >
                      <Input.Password
                        placeholder={mode === 'edit' ? '••••••••' : uiText('Shortcut API token')}
                      />
                    </Form.Item>

                    <Form.Item
                      label={uiText('Agent Member ID (optional)')}
                      name="shortcut_agent_member_id"
                      tooltip={uiText(
                        "Override the mention target. Leave blank to auto-resolve from the API token's own member; comments that @mention that member trigger the agent."
                      )}
                    >
                      <Input placeholder={uiText('(auto-resolved from token)')} />
                    </Form.Item>

                    <Alert
                      type="info"
                      showIcon
                      message={uiText('Shortcut Setup')}
                      description={
                        <span>
                          {uiText('Create an API token under')}{' '}
                          <Typography.Link
                            href="https://app.shortcut.com/settings/account/api-tokens"
                            target="_blank"
                            rel="noopener noreferrer"
                          >
                            {uiText('Shortcut → Settings → API Tokens')}
                          </Typography.Link>
                          {uiText(
                            '. The agent member ID is the Shortcut member the agent is mentioned as; @mentioning it on a story comment triggers the agent.'
                          )}
                        </span>
                      }
                      style={{ fontSize: 12 }}
                    />

                    <Button
                      icon={<ThunderboltOutlined />}
                      loading={connectionTestLoading}
                      onClick={async () => {
                        const operation = authorityGuard.begin();
                        if (!operation.isCurrent()) return;
                        // The token is required only on create; in edit the stored
                        // token backs the redacted field, so skip validation there.
                        if (mode === 'create') {
                          try {
                            await form.validateFields(['shortcut_api_token']);
                            if (!operation.isCurrent()) return;
                          } catch {
                            return;
                          }
                        }
                        onShortcutTest();
                      }}
                      style={{ marginTop: 12 }}
                    >
                      {uiText('Test connection')}
                    </Button>

                    {connectionTestResult && (
                      <div style={{ marginTop: 12 }}>
                        <ConnectionTestResultView result={connectionTestResult} />
                      </div>
                    )}
                  </>
                ),
              },

              // ── Discovery ──
              {
                key: 'shortcut-config',
                label: (
                  <SectionLabel
                    icon={<MessageOutlined />}
                    title={uiText('Discovery')}
                    subtitle={uiText('mentions & polling')}
                  />
                ),
                children: (
                  <>
                    <Form.Item
                      label={uiText('Require @mention')}
                      name="shortcut_require_mention"
                      valuePropName="checked"
                      initialValue={true}
                      tooltip={uiText('Only respond to comments that @mention the agent member')}
                    >
                      <Switch />
                    </Form.Item>

                    <Form.Item
                      label={uiText('Mention Name')}
                      name="shortcut_mention_name"
                      tooltip={uiText(
                        'Handle used in the comment-discovery search. Auto-resolved from the agent member if left blank.'
                      )}
                    >
                      <Input prefix="@" placeholder={uiText('(auto-resolved)')} />
                    </Form.Item>

                    <Form.Item
                      label={uiText('Search Scope (optional)')}
                      name="shortcut_search_query_extra"
                      tooltip={uiText(
                        'Appended to the discovery search for scoping, e.g. team:"Backend". Use one channel per repo/team and scope each so a mention maps to exactly one channel.'
                      )}
                    >
                      <Input placeholder={'team:"Backend"'} />
                    </Form.Item>

                    <Form.Item
                      label={uiText('Poll Interval (seconds)')}
                      name="shortcut_poll_interval_s"
                      initialValue={15}
                      tooltip={uiText('How frequently to poll the Shortcut API for new mentions')}
                    >
                      <InputNumber
                        min={5}
                        max={300}
                        style={{ width: '100%', ...FIELD_WIDTHS.tiny }}
                      />
                    </Form.Item>
                  </>
                ),
              },

              // ── Identity ──
              {
                key: 'identity',
                label: (
                  <SectionLabel
                    icon={<UserOutlined />}
                    title={uiText('Identity')}
                    subtitle={getIdentitySubtitle(alignShortcutUsers)}
                  />
                ),
                children: (
                  <PlatformIdentityFields
                    alignFieldName="shortcut_align_users"
                    alignLabel={uiText('Align Shortcut users')}
                    alignDescription={uiText(
                      'Map Shortcut members to Agor users by email. Unmapped users are rejected.'
                    )}
                    alignUsers={alignShortcutUsers}
                    userById={userById}
                    alignedContent={
                      <Form.Item
                        label={uiText('User Map')}
                        name="shortcut_user_map"
                        tooltip={uiText(
                          'JSON object mapping Shortcut member IDs to Agor email addresses (for members whose Shortcut email differs from their Agor email)'
                        )}
                        rules={[{ validator: validateJSON }]}
                      >
                        <JSONEditor
                          rows={4}
                          placeholder={'{\n  "<shortcut-member-id>": "user@example.com"\n}'}
                        />
                      </Form.Item>
                    }
                  />
                ),
              },

              // ── Agentic Tool Configuration ──
              {
                key: 'agentic-tool-config',
                label: (
                  <SectionLabel
                    icon={<ThunderboltOutlined />}
                    title={uiText('Agent Configuration')}
                    subtitle={selectedAgent ?? uiText('Choose a supported tool')}
                  />
                ),
                children: (
                  <GatewayAgentConfigurationFields
                    client={client}
                    currentUser={currentUser}
                    userById={userById}
                    mcpServerById={mcpServerById}
                    selectedAgent={selectedAgent}
                    onAgentChange={onAgentChange}
                    requiresSupportedToolSelection={requiresSupportedToolSelection}
                  />
                ),
              },

              // ── Environment Variables ──
              {
                key: 'env-vars',
                label: (
                  <SectionLabel
                    icon={<LockOutlined />}
                    title={uiText('Environment Variables')}
                    subtitle={uiText('channel-level secrets')}
                  />
                ),
                children: (
                  <>
                    <Typography.Text
                      type="secondary"
                      style={{ fontSize: 12, display: 'block', marginBottom: 12 }}
                    >
                      {uiText(
                        'Define environment variables for sessions created from this channel. Useful for service account tokens or API keys for MCP servers.'
                      )}
                    </Typography.Text>
                    <Form.Item name="envVars" noStyle>
                      <GatewayEnvVarsEditor />
                    </Form.Item>
                  </>
                ),
              },
            ]}
          />
        )}

        {/* ── Slack guided setup wizard (create steps 1–3) ── */}
        {channelType === 'slack' && mode === 'create' && createStep >= 1 && (
          <SlackSetupWizard
            client={client}
            currentUser={currentUser}
            form={form}
            userById={userById}
            mcpServerById={mcpServerById}
            selectedAgent={selectedAgent}
            onAgentChange={onAgentChange}
            requiresSupportedToolSelection={requiresSupportedToolSelection}
            step={createStep - 1}
            testResult={connectionTestResult}
            testLoading={connectionTestLoading}
            onTest={onSlackTest}
            authorityGuard={authorityGuard}
          />
        )}

        {/* ── Collapsible sections (Slack edit) ── */}
        {channelType === 'slack' && mode === 'edit' && (
          <div style={{ marginBottom: 8 }}>
            <SlackOutlined style={{ marginInlineEnd: 6 }} />
            <SlackAppManifestLink appInfo={slackAppInfo} />
          </div>
        )}
        {channelType === 'slack' && mode === 'edit' && (
          <Collapse
            ghost
            destroyOnHidden={false}
            defaultActiveKey={['listening']}
            style={{ marginLeft: -16, marginRight: -16 }}
            items={[
              // ── Where it listens ──
              {
                key: 'listening',
                label: (
                  <SectionLabel
                    icon={<MessageOutlined />}
                    title={SLACK_SECTION_TITLES.listening}
                    subtitle={slackListeningSubtitle}
                  />
                ),
                children: <SlackListeningFields />,
              },
              // ── Identity ──
              {
                key: 'identity',
                label: (
                  <SectionLabel
                    icon={<TeamOutlined />}
                    title={uiText('Identity')}
                    subtitle={getIdentitySubtitle(alignSlackUsers)}
                  />
                ),
                children: (
                  <>
                    <PlatformIdentityFields
                      alignFieldName="align_slack_users"
                      alignLabel={uiText('Align Slack users')}
                      alignDescription={uiText(
                        'Match Slack profile email to an Agor user. Unmatched users are rejected.'
                      )}
                      alignUsers={alignSlackUsers}
                      userById={userById}
                      alignedContent={
                        <CompactAlert
                          type="info"
                          heading={uiText('Requires users:read.email scope')}
                          description={
                            <span>
                              {uiText('Add')} <code>users:read.email</code>{' '}
                              {uiText(
                                'to your Slack app so Agor can match Slack profiles by email.'
                              )}
                            </span>
                          }
                        />
                      }
                    />
                  </>
                ),
              },
              // ── What it receives ──
              {
                key: 'inputs',
                label: (
                  <SectionLabel
                    icon={<InboxOutlined />}
                    title={SLACK_SECTION_TITLES.inputs}
                    subtitle={slackInputsSubtitle}
                  />
                ),
                children: <SlackInputFields />,
              },
              // ── What agents can do ──
              {
                key: 'agent-actions',
                label: (
                  <SectionLabel
                    icon={<ToolOutlined />}
                    title={SLACK_SECTION_TITLES.agentActions}
                    subtitle={uiText('{0} of 6 on', slackAgentActionCount)}
                  />
                ),
                children: <SlackAgentActionFields />,
              },
              // ── Credentials ──
              {
                key: 'credentials',
                label: (
                  <SectionLabel
                    icon={<KeyOutlined />}
                    title={uiText('Credentials')}
                    subtitle={uiText('blank keeps stored values')}
                  />
                ),
                children: (
                  <>
                    <Form.Item
                      label={
                        <span>
                          {uiText('Bot Token')} <SecretStatusTag stored={botTokenStored} />
                        </span>
                      }
                      name="bot_token"
                      tooltip={uiText('Slack Bot User OAuth Token (xoxb-...)')}
                      extra={
                        botTokenStored
                          ? uiText(
                              'A token is stored. Leave blank to keep it; enter a value to overwrite it.'
                            )
                          : uiText('No token stored yet. Enter the bot token (xoxb-...).')
                      }
                    >
                      <Input.Password placeholder={botTokenStored ? '••••••••' : 'xoxb-...'} />
                    </Form.Item>

                    <Form.Item
                      label={
                        <span>
                          {uiText('App Token')} <SecretStatusTag stored={appTokenStored} />
                        </span>
                      }
                      name="app_token"
                      tooltip={uiText('Slack App-Level Token for Socket Mode (xapp-...)')}
                      extra={
                        appTokenStored
                          ? uiText(
                              'A token is stored. Leave blank to keep it; enter a value to overwrite it.'
                            )
                          : uiText('No token stored yet. Enter the app token (xapp-...).')
                      }
                    >
                      <Input.Password placeholder={appTokenStored ? '••••••••' : 'xapp-...'} />
                    </Form.Item>

                    <CompactAlert
                      type="info"
                      heading={uiText('Socket Mode Required')}
                      description={uiText(
                        'Enable Socket Mode and generate an app-level token with connections:write scope.'
                      )}
                      style={{ marginBottom: 12 }}
                    />

                    <Button
                      icon={<ThunderboltOutlined />}
                      loading={connectionTestLoading}
                      onClick={onSlackTest}
                      style={{ marginBottom: 12 }}
                    >
                      {uiText('Test connection')}
                    </Button>
                    <Typography.Text type="secondary" style={{ fontSize: 12, marginLeft: 8 }}>
                      {uiText('Tests the stored credentials against your Slack workspace.')}
                    </Typography.Text>

                    {connectionTestResult && (
                      <ConnectionTestResultView result={connectionTestResult} />
                    )}
                  </>
                ),
              },

              // ── App Manifest ──
              {
                key: 'manifest',
                label: (
                  <SectionLabel
                    icon={<SlackOutlined />}
                    title={uiText('App Manifest')}
                    subtitle={uiText('recommended scopes & events')}
                  />
                ),
                children: (
                  <>
                    <SlackManifestPanel
                      options={slackOptions}
                      appInfo={slackAppInfo}
                      authorityGuard={authorityGuard}
                    />
                    <SlackScopeSummary
                      scopes={slackScopes}
                      events={slackEvents}
                      style={{ marginTop: 12 }}
                    />
                  </>
                ),
              },

              // ── Agentic Tool Configuration ──
              {
                key: 'agentic-tool-config',
                label: (
                  <SectionLabel
                    icon={<ThunderboltOutlined />}
                    title={uiText('Agent Configuration')}
                    subtitle={selectedAgent ?? uiText('Choose a supported tool')}
                  />
                ),
                children: (
                  <GatewayAgentConfigurationFields
                    client={client}
                    currentUser={currentUser}
                    userById={userById}
                    mcpServerById={mcpServerById}
                    selectedAgent={selectedAgent}
                    onAgentChange={onAgentChange}
                    requiresSupportedToolSelection={requiresSupportedToolSelection}
                  />
                ),
              },
              // ── Environment Variables ──
              {
                key: 'env-vars',
                label: (
                  <SectionLabel
                    icon={<LockOutlined />}
                    title={uiText('Environment Variables')}
                    subtitle={uiText('channel-level secrets')}
                  />
                ),
                children: (
                  <>
                    <Typography.Text
                      type="secondary"
                      style={{ fontSize: 12, display: 'block', marginBottom: 12 }}
                    >
                      {uiText(
                        'Define environment variables for sessions created from this channel. Useful for service account tokens or API keys for MCP servers.'
                      )}
                    </Typography.Text>
                    <Form.Item name="envVars" noStyle>
                      <GatewayEnvVarsEditor />
                    </Form.Item>
                  </>
                ),
              },
            ]}
          />
        )}

        {/* Pinned to the bottom of the scrollable form body: the toggles that
            add scopes live deep inside collapse panels, so an in-flow alert
            above them is off-screen at the moment the user acts. Sticky keeps
            it visible while toggling anywhere in the form and again at save
            time. Solid background so form items don't show through the
            (translucent) alert fill while it floats. */}
        {channelType === 'slack' && mode === 'edit' && addedSlackScopes.length > 0 && (
          <div
            style={{
              position: 'sticky',
              bottom: 0,
              zIndex: 2,
              marginTop: 12,
              padding: '8px 0',
              background: token.colorBgElevated,
            }}
          >
            {scopeChangeWarning}
          </div>
        )}
      </div>
    </>
  );
};

export const GatewayChannelsTable: React.FC<GatewayChannelsTableProps> = ({
  client,
  gatewayChannelById,
  branchById,
  userById,
  mcpServerById,
  currentUser,
  onCreate,
  onUpdate,
  onDelete,
}) => {
  const { showSuccess, showError } = useThemedMessage();
  const { token } = theme.useToken();
  const callerAuthority = useAuthenticatedAuthorityScope(
    client,
    currentUser ? `${currentUser.user_id}:${currentUser.role}` : null
  );
  const operationGuard = useAuthorityOperationGuard(callerAuthority.operationScope);
  const canManage = !!currentUser && hasMinimumRole(currentUser.role, ROLES.ADMIN);
  // Create/edit are drill-ins (no stacked modal on top of Settings), driven by
  // the shell's drill state.
  const { drill, openDrill, closeDrill, confirmLeaveIfDirty } = useSettingsDrill();
  const createModalOpen = drill?.mode === 'create';
  const editModalOpen = drill?.mode === 'edit';
  const editingChannel =
    editModalOpen && drill.recordId ? (gatewayChannelById.get(drill.recordId) ?? null) : null;
  const [saveError, setSaveError] = useState<ActionErrorCopy | null>(null);
  const [agentWarning, setAgentWarning] = useState<string | null>(null);
  const [channelType, setChannelType] = useState<ChannelType>('slack');
  const [selectedAgent, setSelectedAgent] = useState<AgenticToolName | null>('claude-code');
  const [requiresSupportedToolSelection, setRequiresSupportedToolSelection] = useState(false);
  const [searchTerm, setSearchTerm] = useState('');

  const [createForm] = Form.useForm();
  const [editForm] = Form.useForm();
  // Both forms are seeded by the open handlers, before the editor mounts.
  const isCreateDirty = useDrillFormDraft(createForm, createModalOpen ? drill : null);
  const isEditDirty = useDrillFormDraft(editForm, editModalOpen ? drill : null);
  const handleAgentChange = useCallback(
    (agent: AgenticToolName) => {
      const form = editModalOpen ? editForm : createForm;
      const usesAlignedExecutionOwner = Boolean(
        form.getFieldValue('align_slack_users') ||
          form.getFieldValue('github_align_users') ||
          form.getFieldValue('shortcut_align_users') ||
          form.getFieldValue('discord_align_users') ||
          form.getFieldValue('teams_align_users')
      );
      const ownerId = form.getFieldValue('agor_user_id') as string | undefined;
      const executionOwner = !usesAlignedExecutionOwner && ownerId ? userById.get(ownerId) : null;
      const defaults = executionOwner?.default_agentic_config?.[agent];
      form.setFieldsValue({
        agenticToolPresetId: getUserDefaultConfigurationSource(executionOwner, agent),
        ...getFormValuesFromConfig(agent, defaults),
      });
      setSelectedAgent(agent);
      setRequiresSupportedToolSelection(false);
      setAgentWarning(null);
    },
    [createForm, editForm, editModalOpen, userById]
  );

  // ── Unified create-wizard step (0 = universal "Channel" step) ──
  const [createStep, setCreateStep] = useState(0);
  const [creating, setCreating] = useState(false);
  const [discordDraftId, setDiscordDraftId] = useState<string | null>(null);
  // A create whose reply was lost may have landed; block a second click until the form changes.
  const [createUnconfirmed, setCreateUnconfirmed] = useState(false);

  // ── GitHub App Setup State (create mode) ──
  const [githubLoading, setGithubLoading] = useState(false);
  const [githubError, setGithubError] = useState<string | null>(null);

  // ── Slack guided-setup state (create mode) ──
  const [connectionTestLoading, setConnectionTestLoading] = useState(false);
  const [connectionTestResult, setConnectionTestResult] =
    useState<GatewayConnectionTestResult | null>(null);
  // Slack app identity resolved server-side when the edit modal opens (edit mode).
  const [slackAppInfo, setSlackAppInfo] = useState<SlackAppInfo | null>(null);
  // Channel id the in-flight app-info fetch belongs to; a response is dropped
  // unless it still matches, so reopening the modal on another channel can't
  // be overwritten by a slower earlier response.
  const slackAppInfoChannelIdRef = useRef<string | null>(null);

  // No automatic credential fetch — user provides App ID and PEM manually

  const resetGithubState = useCallback(() => {
    setGithubLoading(false);
    setGithubError(null);
  }, []);

  const resetConnectionTest = useCallback(() => {
    setConnectionTestLoading(false);
    setConnectionTestResult(null);
    setSlackAppInfo(null);
    slackAppInfoChannelIdRef.current = null;
  }, []);

  // Reset the whole create flow back to its universal first step.
  const resetCreateFlow = useCallback(() => {
    setCreateStep(0);
    setDiscordDraftId(null);
    setCreateUnconfirmed(false);
    setSaveError(null);
    setAgentWarning(null);
    resetGithubState();
    resetConnectionTest();
  }, [resetGithubState, resetConnectionTest]);

  // Passwords/tokens and selected saved rows belong to the authenticated
  // caller. Erase them during the identity commit, while the operation guard
  // prevents an older validation/fetch continuation from recreating them.
  // biome-ignore lint/correctness/useExhaustiveDependencies: authenticated identity and role intentionally erase credential-bearing forms
  useLayoutEffect(() => {
    createForm.resetFields();
    editForm.resetFields();
    closeDrill();
    setChannelType('slack');
    setSelectedAgent('claude-code');
    setRequiresSupportedToolSelection(false);
    setCreating(false);
    resetCreateFlow();
  }, [createForm, currentUser?.role, currentUser?.user_id, editForm, resetCreateFlow]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: operationScope intentionally releases stale generation-owned UI locks
  useLayoutEffect(() => {
    setCreating(false);
    setGithubLoading(false);
    setConnectionTestLoading(false);
    setConnectionTestResult(null);
  }, [callerAuthority.operationScope]);

  const invalidateConnectionTest = useCallback(() => {
    setConnectionTestResult(null);
  }, []);

  // Clear a passing Slack test result the moment any probe-affecting field is
  // edited. Driven by the Form's onValuesChange (real edits only) rather than a
  // useWatch effect, so it never races the async probe that sets the result.
  const handleProbeFieldsChange = useCallback(
    (changed: Record<string, unknown>) => {
      if (Object.keys(changed).some((field) => CONNECTION_PROBE_FIELDS.has(field))) {
        invalidateConnectionTest();
      }
    },
    [invalidateConnectionTest]
  );

  // Switching channel type changes the step structure, so snap back to the
  // universal first step and clear any in-progress platform setup.
  const handleChannelTypeChange = useCallback(
    (type: ChannelType) => {
      setChannelType(type);
      resetCreateFlow();
    },
    [resetCreateFlow]
  );

  // Run the connector-agnostic `gateway-channels/test` probe against a supplied
  // config and record the result. In create mode the channel does not exist yet,
  // so the connector type is stated explicitly; in edit mode the channel id is
  // passed instead, which lets the service resolve the type from the stored
  // channel AND fall back to the stored (decrypted) credential when a sensitive
  // field is left at the redaction sentinel.
  const runConnectionProbe = useCallback(
    async (
      channelType: ChannelType,
      config: Record<string, unknown>,
      gatewayChannelId?: string
    ): Promise<GatewayConnectionTestResult | null> => {
      const operation = operationGuard.begin();
      if (!operation.isCurrent()) return null;
      if (!client) {
        showError(notConnectedMessage(uiText('test the connection')));
        return null;
      }
      setConnectionTestLoading(true);
      setConnectionTestResult(null);
      try {
        // In edit mode (gatewayChannelId) the backend resolves stored decrypted
        // credentials; only forward config when the user entered overrides, so a
        // stored-credential probe stays `{ gatewayChannelId }`.
        const payload = gatewayChannelId
          ? Object.keys(config).length > 0
            ? { gatewayChannelId, config }
            : { gatewayChannelId }
          : { channelType, config };
        const result = (await client
          .service('gateway-channels/test')
          .create(payload)) as GatewayConnectionTestResult;
        if (!operation.isCurrent()) return null;
        setConnectionTestResult(result);
        return result;
      } catch (error) {
        if (!operation.isCurrent()) return null;
        const result: GatewayConnectionTestResult = {
          ok: false,
          failures: [
            {
              capability: 'connection',
              reason: error instanceof Error ? error.message : String(error),
            },
          ],
          notVerifiable: [],
        };
        setConnectionTestResult(result);
        return result;
      } finally {
        if (operation.isCurrent()) setConnectionTestLoading(false);
      }
    },
    [client, operationGuard, showError]
  );

  // Probe the entered Slack tokens against the live workspace. No
  // gatewayChannelId — the create wizard's channel doesn't exist yet, so the
  // probe runs purely against the supplied config.
  const handleSlackTest = useCallback(async () => {
    const values = createForm.getFieldsValue(true);
    await runConnectionProbe('slack', {
      bot_token: values.bot_token ? sanitizeSecretValue(values.bot_token) : values.bot_token,
      app_token: values.app_token ? sanitizeSecretValue(values.app_token) : values.app_token,
      enable_channels: values.enable_channels ?? false,
      enable_groups: values.enable_groups ?? false,
      enable_mpim: values.enable_mpim ?? false,
      align_slack_users: values.align_slack_users ?? false,
      allowed_channel_ids: slackAllowedChannelIds(values),
      outbound_enabled: values.outbound_enabled ?? false,
      ingest_files: values.ingest_files ?? false,
      inbound_reactions: values.inbound_reactions ?? false,
      agent_tools: {
        thread_history: values.agent_thread_history ?? SLACK_AGENT_TOOL_DEFAULTS.thread_history,
        channel_history: values.agent_channel_history ?? SLACK_AGENT_TOOL_DEFAULTS.channel_history,
        reactions: values.agent_reactions ?? SLACK_AGENT_TOOL_DEFAULTS.reactions,
        file_upload: values.agent_file_upload ?? SLACK_AGENT_TOOL_DEFAULTS.file_upload,
        file_download: values.agent_file_download ?? SLACK_AGENT_TOOL_DEFAULTS.file_download,
      },
    });
  }, [createForm, runConnectionProbe]);

  // Probe the Shortcut API token (and mention target) via GET /member +
  // GET /members/{id}. Only the fields the probe reads are sent. Works in both
  // create and edit; in edit the stored token backs the redacted field, so the
  // channel id is passed for the stored-credential fallback.
  const handleShortcutTest = useCallback(async () => {
    const form = editModalOpen ? editForm : createForm;
    const values = form.getFieldsValue(true);
    const config: Record<string, unknown> = {};
    if (values.shortcut_api_token)
      config.api_token = sanitizeSecretValue(values.shortcut_api_token);
    if (values.shortcut_agent_member_id) config.agent_member_id = values.shortcut_agent_member_id;
    if (values.shortcut_mention_name) config.mention_name = values.shortcut_mention_name;
    await runConnectionProbe(
      'shortcut',
      config,
      editModalOpen ? (editingChannel?.id ?? undefined) : undefined
    );
  }, [editModalOpen, editForm, createForm, editingChannel, runConnectionProbe]);

  // Probe Teams credentials; in edit the channel id lets the stored password back a blank field.
  const handleTeamsTest = useCallback(async () => {
    const form = editModalOpen ? editForm : createForm;
    const values = form.getFieldsValue(true);
    const config: Record<string, unknown> = {};
    if (values.teams_app_id) config.app_id = values.teams_app_id;
    if (values.teams_app_password && values.teams_app_password !== GATEWAY_REDACTED_SENTINEL) {
      config.app_password = sanitizeSecretValue(values.teams_app_password);
    }
    if (values.teams_tenant_id) config.microsoft_tenant_id = values.teams_tenant_id;
    await runConnectionProbe(
      'teams',
      config,
      editModalOpen ? (editingChannel?.id ?? undefined) : undefined
    );
  }, [editModalOpen, editForm, createForm, editingChannel, runConnectionProbe]);

  const handleDiscordTest = useCallback(async () => {
    const form = editModalOpen ? editForm : createForm;
    const values = form.getFieldsValue(true);
    const config = discordConfigFromFormValues(values);
    const draftId = editModalOpen ? undefined : (discordDraftId ?? undefined);
    if (draftId && client) {
      // A Discord draft is the probe authority. Persist the complete form
      // configuration while it is still disabled, then probe only the stored
      // configuration so a later enable cannot bind a different draft.
      await client.service('gateway-channels').patch(draftId, {
        config,
        enabled: false,
      });
    }
    await runConnectionProbe(
      'discord',
      config,
      editModalOpen ? (editingChannel?.id ?? undefined) : draftId
    );
  }, [
    client,
    editModalOpen,
    editForm,
    createForm,
    editingChannel,
    discordDraftId,
    runConnectionProbe,
  ]);

  // Probe an existing Slack channel via the `gateway-channels/test` service.
  // Tokens typed into the edit form are forwarded as overrides so the probe
  // tests what the user just entered; fields left blank fall back to the stored
  // decrypted credentials the backend resolves from `gatewayChannelId`.
  const handleSlackEditTest = useCallback(async () => {
    if (!editingChannel) return;
    const values = editForm.getFieldsValue(true);
    const config: Record<string, unknown> = {};
    if (values.bot_token && values.bot_token !== GATEWAY_REDACTED_SENTINEL) {
      config.bot_token = sanitizeSecretValue(values.bot_token);
    }
    if (values.app_token && values.app_token !== GATEWAY_REDACTED_SENTINEL) {
      config.app_token = sanitizeSecretValue(values.app_token);
    }
    await runConnectionProbe('slack', config, editingChannel.id);
  }, [editingChannel, editForm, runConnectionProbe]);

  const extractFormData = (
    values: Record<string, unknown>,
    existingConfig?: Record<string, unknown>,
    agent?: AgenticToolName
  ): GatewayChannelCreateData => {
    // Strip redacted sentinel values from existingConfig so they're never sent
    // back to the server. The API redacts tokens to '••••••••' — if we spread
    // that into the config object, the backend would save the sentinel as the
    // actual token (wiping the real credentials).
    const SENSITIVE_FIELDS = [
      'bot_token',
      'app_token',
      'signing_secret',
      'private_key',
      'app_password',
      'api_token',
    ];
    const sanitizedExisting = { ...(existingConfig || {}) };
    for (const field of SENSITIVE_FIELDS) {
      delete sanitizedExisting[field];
    }
    const config: Record<string, unknown> = { ...sanitizedExisting };
    if (values.channel_type === 'github') {
      // GitHub App credentials from form input
      if (values.github_app_id) {
        config.app_id = Number(values.github_app_id);
      }
      if (values.github_private_key) {
        config.private_key = values.github_private_key;
      }
      if (values.github_installation_id) {
        config.installation_id = Number(values.github_installation_id);
      }
      // Form has preserve={true}, so all values are available even from collapsed panels.
      config.watch_repos = values.github_watch_repos ?? [];
      config.require_mention = values.github_require_mention ?? true;
      config.mention_name = values.github_mention_name || 'agor';
      config.poll_interval_ms = ((values.github_poll_interval_s as number) ?? 30) * 1000;
      config.align_github_users = values.github_align_users ?? false;
      if (values.github_user_map) {
        try {
          config.user_map = JSON.parse(values.github_user_map as string);
        } catch {
          // validateJSON rule handles the error display
        }
      }
    } else if (values.channel_type === 'teams') {
      if (values.teams_app_id) config.app_id = values.teams_app_id;
      if (values.teams_app_password) {
        config.app_password = sanitizeSecretValue(values.teams_app_password as string);
      }
      config.microsoft_tenant_id = values.teams_tenant_id;
      const teamsList = (value: unknown): string[] =>
        typeof value === 'string'
          ? value
              .split(/[\n,]/)
              .map((item) => item.trim())
              .filter(Boolean)
          : Array.isArray(value)
            ? value.filter(
                (item): item is string => typeof item === 'string' && item.trim().length > 0
              )
            : [];
      config.allowed_team_ids = teamsList(values.teams_allowed_team_ids);
      config.allowed_channel_ids = teamsList(values.teams_allowed_channel_ids);
      config.allowed_user_aad_object_ids = teamsList(values.teams_allowed_user_aad_object_ids);
      config.align_teams_users = values.teams_align_users ?? true;
      // Empty, not delete: the shallow merge would keep a stored map the admin removed.
      config.user_map = {};
      if (
        config.align_teams_users &&
        typeof values.teams_user_map === 'string' &&
        values.teams_user_map.trim()
      ) {
        try {
          config.user_map = JSON.parse(values.teams_user_map as string);
        } catch {
          // The field validator reports malformed JSON before submit.
        }
      }
      config.outbound_enabled = values.teams_outbound_enabled ?? false;
      const teamsTarget =
        typeof values.teams_default_outbound_target === 'string'
          ? values.teams_default_outbound_target.trim()
          : '';
      // Null, not delete: the stored config is merged shallowly, so a deleted key would survive.
      config.default_outbound_target = teamsTarget || null;
      config.agent_tools = { channel_history: values.teams_channel_history === true };
      config.files = values.teams_files === true;
      config.inbound_reactions = values.teams_inbound_reactions === true;
      // The timeout is daemon-defaulted and bounded; the wizard keeps any stored value.
      const storedCatchUp =
        config.catch_up && typeof config.catch_up === 'object' && !Array.isArray(config.catch_up)
          ? (config.catch_up as Record<string, unknown>)
          : {};
      config.catch_up = {
        ...storedCatchUp,
        mode: values.teams_catch_up_mode ?? DEFAULT_TEAMS_CATCH_UP.mode,
        max_messages: (values.teams_catch_up_max_messages as number) ?? 50,
        max_prompt_bytes: (values.teams_catch_up_max_prompt_bytes as number) ?? 16 * 1024,
      };
    } else if (values.channel_type === 'shortcut') {
      if (values.shortcut_api_token) {
        config.api_token = sanitizeSecretValue(values.shortcut_api_token as string);
      }
      if (values.shortcut_agent_member_id) {
        config.agent_member_id = values.shortcut_agent_member_id;
      } else {
        delete config.agent_member_id;
      }
      if (values.shortcut_mention_name) {
        config.mention_name = values.shortcut_mention_name;
      } else {
        delete config.mention_name;
      }
      if (values.shortcut_search_query_extra) {
        config.search_query_extra = values.shortcut_search_query_extra;
      } else {
        delete config.search_query_extra;
      }
      config.require_mention = values.shortcut_require_mention ?? true;
      config.poll_interval_ms = ((values.shortcut_poll_interval_s as number) ?? 15) * 1000;
      config.align_shortcut_users = values.shortcut_align_users ?? false;
      if (values.shortcut_user_map) {
        try {
          config.user_map = JSON.parse(values.shortcut_user_map as string);
        } catch {
          // validateJSON rule handles the error display
        }
      }
    } else if (values.channel_type === 'slack') {
      if (values.bot_token) config.bot_token = sanitizeSecretValue(values.bot_token as string);
      if (values.app_token) config.app_token = sanitizeSecretValue(values.app_token as string);
      // The Slack wizard only creates inbound/Socket-Mode channels (bot + app
      // token, Socket Mode required), so record that intent by default. This
      // makes getRequiredSecretFields require app_token for UI-created inbound
      // channels; outbound is an added toggle on the same Socket-Mode channel,
      // not a separate app_token-free create path.
      config.connection_mode = (values.connection_mode as string) || 'socket';

      // Form has preserve={true}, so all values are available even from collapsed panels.
      config.enable_channels = values.enable_channels ?? false;
      config.enable_groups = values.enable_groups ?? false;
      config.enable_mpim = values.enable_mpim ?? false;
      config.require_mention = true;
      config.align_slack_users = values.align_slack_users ?? false;
      config.allowed_channel_ids = slackAllowedChannelIds(values);
      config.outbound_enabled = values.outbound_enabled ?? false;
      config.default_outbound_target = values.default_outbound_target || null;
      config.ingest_files = values.ingest_files ?? false;
      config.inbound_reactions = values.inbound_reactions ?? false;
      config.agent_tools = {
        thread_history: values.agent_thread_history ?? SLACK_AGENT_TOOL_DEFAULTS.thread_history,
        channel_history: values.agent_channel_history ?? SLACK_AGENT_TOOL_DEFAULTS.channel_history,
        reactions: values.agent_reactions ?? SLACK_AGENT_TOOL_DEFAULTS.reactions,
        file_upload: values.agent_file_upload ?? SLACK_AGENT_TOOL_DEFAULTS.file_upload,
        file_download: values.agent_file_download ?? SLACK_AGENT_TOOL_DEFAULTS.file_download,
      };
    } else if (values.channel_type === 'discord') {
      if (values.discord_bot_token) config.bot_token = values.discord_bot_token;
      Object.assign(config, discordConfigFromFormValues(values));
      if (!values.discord_align_users) delete config.user_map;
    }

    // Build agentic config from form values
    const presetId =
      values.agenticToolPresetId && values.agenticToolPresetId !== INLINE_AGENTIC_CONFIGURATION
        ? (values.agenticToolPresetId as GatewayAgenticConfig['presetId'])
        : undefined;
    const modelConfig = !presetId
      ? buildModelConfigFromFormValues({
          modelConfig: values.modelConfig as DefaultModelConfig | undefined,
          effort: values.effort as EffortLevel | undefined,
        })
      : undefined;
    const commonAgenticConfig = {
      agent: agent ?? 'claude-code',
      // Include env vars — filter out empty-key entries only.
      // Sentinel values ('••••••••') are sent through so the backend can
      // substitute real values from the database. Empty array = delete all.
      ...(values.envVars !== undefined
        ? {
            envVars: (values.envVars as GatewayEnvVar[]).filter((v) => v.key.trim() !== ''),
          }
        : {}),
    };
    const agenticConfig: GatewayAgenticConfig = presetId
      ? { ...commonAgenticConfig, presetId }
      : {
          ...commonAgenticConfig,
          ...(values.permissionMode
            ? { permissionMode: values.permissionMode as PermissionMode }
            : {}),
          ...(modelConfig ? { modelConfig } : {}),
          ...(values.codexSandboxMode
            ? {
                codexSandboxMode:
                  values.codexSandboxMode as GatewayAgenticConfig['codexSandboxMode'],
              }
            : {}),
          ...(values.codexApprovalPolicy
            ? {
                codexApprovalPolicy:
                  values.codexApprovalPolicy as GatewayAgenticConfig['codexApprovalPolicy'],
              }
            : {}),
          ...(values.codexNetworkAccess !== undefined
            ? { codexNetworkAccess: values.codexNetworkAccess as boolean }
            : {}),
          ...(values.codexIncludePlugins !== undefined
            ? { codexIncludePlugins: values.codexIncludePlugins as boolean }
            : {}),
        };

    const usesAlignedIdentity = Boolean(
      values.align_slack_users ||
        values.github_align_users ||
        values.shortcut_align_users ||
        values.discord_align_users ||
        (values.channel_type === 'teams' && (values.teams_align_users ?? true))
    );
    return {
      name: values.name as string,
      channel_type: values.channel_type as ChannelType,
      target_branch_id: values.target_branch_id as UUID,
      // Clear a previously selected fixed user when alignment is enabled; an
      // aligned channel must never retain a fallback execution identity.
      agor_user_id: usesAlignedIdentity ? null : (values.agor_user_id as UUID),
      config,
      agentic_config: agenticConfig,
      mcp_server_ids: (values.mcpServerIds as string[] | undefined) ?? [],
      enabled: (values.enabled as boolean) ?? true,
    };
  };

  const handleCreate = async () => {
    const operation = operationGuard.begin();
    if (!operation.isCurrent()) return;
    if (!selectedAgent) {
      setAgentWarning(
        uiText("Choose an agent that's still available before you create this channel.")
      );
      return;
    }
    setCreating(true);
    setSaveError(null);
    let sentCreate = false;
    try {
      await createForm.validateFields();
      if (!operation.isCurrent()) return;
      // Use getFieldsValue(true) to include values from collapsed (unmounted)
      // panels that validateFields() may omit.
      const values = createForm.getFieldsValue(true);
      if (values.channel_type === 'discord') {
        const discordConfig = discordConfigFromFormValues(values);
        if (!discordDraftId) {
          const validation = validateDiscordConfig(discordConfig, { requireBotToken: false });
          if (!validation.ok) {
            setSaveError(
              discordConfigError(
                uiText('create the channel'),
                uiText('Invalid Discord draft'),
                validation.errors
              )
            );
            return;
          }
          const draftData = extractFormData(values, undefined, selectedAgent);
          delete draftData.config.bot_token;
          draftData.enabled = false;
          if (!client) {
            setSaveError({ message: notConnectedMessage(uiText('create the channel')), raw: null });
            return;
          }
          sentCreate = true;
          const created = (await client
            .service('gateway-channels')
            .create(draftData)) as GatewayChannel;
          if (!created?.id) throw new Error(uiText('Discord draft did not return a channel id'));
          setDiscordDraftId(created.id);
          showSuccess(
            uiText('Discord draft created. Enter the bot token in the secure field, then test.')
          );
          return;
        }
        if (!values.discord_bot_token) {
          throw new Error(uiText('Discord bot token is required after the draft is created'));
        }
        if (!client) {
          setSaveError({ message: notConnectedMessage(uiText('create the channel')), raw: null });
          return;
        }
        // Persist the exact form configuration in the encrypted, disabled
        // draft. The following probe reads that stored draft, and the service
        // performs a generation-fenced verification again before enabling.
        await client.service('gateway-channels').patch(discordDraftId, {
          config: discordConfig,
          enabled: false,
        });
        const result = await runConnectionProbe('discord', {}, discordDraftId);
        const verification = evaluateDiscordConnectionVerification(
          result,
          values.discord_application_id
        );
        if (!verification.verified) {
          throw new Error(
            uiText(
              '{0}; the draft remains disabled',
              verification.failure.warnings.join('; ') || verification.failure.reason
            )
          );
        }
        await client.service('gateway-channels').patch(discordDraftId, { enabled: true });
        showSuccess(uiText('Discord channel verified and turned on.'));
        createForm.resetFields();
        closeDrill();
        setChannelType('slack');
        resetCreateFlow();
        return;
      }
      const data = extractFormData(values, undefined, selectedAgent);

      if (!client) {
        setSaveError({ message: notConnectedMessage(uiText('create the channel')), raw: null });
        return;
      }

      if (!operation.isCurrent()) return;
      sentCreate = true;
      await client.service('gateway-channels').create(data);
      if (!operation.isCurrent()) return;
      showSuccess(uiText('Channel created.'));
      createForm.resetFields();
      closeDrill();
      setChannelType('slack');
      resetCreateFlow();
    } catch (error: unknown) {
      if (!operation.isCurrent()) return;
      const err = error as { errorFields?: { errors: string[] }[]; message?: string };
      if (err.errorFields?.length) {
        showError(err.errorFields[0].errors[0] || uiText('Fill in the required fields.'));
      } else {
        setSaveError(
          describeActionError(uiText('create the channel'), error, { idempotent: false })
        );
        if (sentCreate && isInFlightConnectionLossError(error)) {
          setCreateUnconfirmed(true);
        }
      }
    } finally {
      if (operation.isCurrent()) setCreating(false);
    }
  };

  // Single create-footer primary action: validate the current step, then either
  // advance or (on the final step) submit. Navigation lives only in the footer.
  const createSteps = createStepsForType(channelType);
  const isFinalCreateStep = createStep >= createSteps.length - 1;

  const handleCreatePrimary = async () => {
    const operation = operationGuard.begin();
    if (!operation.isCurrent()) return;
    if (isFinalCreateStep) {
      await handleCreate();
      return;
    }
    const fields = createStepFields(
      channelType,
      createStep,
      createForm.getFieldValue('align_slack_users') ?? false,
      createForm.getFieldValue('discord_align_users') ?? false,
      createForm.getFieldValue('teams_align_users') ?? true,
      createForm.getFieldValue('slack_limit_channels') ?? false
    );
    if (fields.length > 0) {
      try {
        await createForm.validateFields(fields);
        if (!operation.isCurrent()) return;
      } catch {
        return;
      }
    }
    setCreateStep((step) => step + 1);
  };

  const closeCreateModal = () => {
    createForm.resetFields();
    closeDrill();
    setChannelType('slack');
    setSelectedAgent('claude-code');
    setRequiresSupportedToolSelection(false);
    resetCreateFlow();
  };

  const handleEdit = (channel: GatewayChannel) => {
    if (!canManage) return;
    setSaveError(null);
    setAgentWarning(null);
    resetConnectionTest();
    setChannelType(channel.channel_type);
    const persistedAgent = channel.agentic_config?.agent ?? 'claude-code';
    const agent = isAgenticToolName(persistedAgent) ? persistedAgent : null;
    setSelectedAgent(agent);
    setRequiresSupportedToolSelection(agent === null);
    resetConnectionTest();
    // Resolve the Slack app id behind the stored bot token (best-effort; the
    // backend returns nulls rather than erroring). Fire-and-forget so the modal
    // opens instantly; the app link degrades to a generic Slack link meanwhile.
    // The ref pins the response to the channel still being edited — a slow
    // response for a previously-opened channel must not deep-link this one to
    // the wrong Slack app.
    slackAppInfoChannelIdRef.current = channel.channel_type === 'slack' ? channel.id : null;
    if (channel.channel_type === 'slack' && client) {
      const operation = operationGuard.begin();
      void (async () => {
        let info: SlackAppInfo | null = null;
        try {
          info =
            ((await client
              .service('gateway-channels/app-info')
              .create({ gatewayChannelId: channel.id })) as SlackAppInfo | undefined) ?? null;
        } catch {
          info = null;
        }
        if (operation.isCurrent() && slackAppInfoChannelIdRef.current === channel.id) {
          setSlackAppInfo(info);
        }
      })();
    }
    editForm.resetFields();

    const config = channel.config as Record<string, unknown>;

    const formValues: Record<string, unknown> = {
      name: channel.name,
      channel_type: channel.channel_type,
      target_branch_id: channel.target_branch_id,
      agor_user_id: channel.agor_user_id,
      enabled: channel.enabled,
      // Agentic config fields
      permissionMode: channel.agentic_config?.permissionMode,
      modelConfig: channel.agentic_config?.modelConfig,
      effort: channel.agentic_config?.modelConfig?.effort,
      mcpServerIds: channel.mcp_server_ids ?? [],
      codexSandboxMode: channel.agentic_config?.codexSandboxMode,
      codexApprovalPolicy: channel.agentic_config?.codexApprovalPolicy,
      codexNetworkAccess: channel.agentic_config?.codexNetworkAccess,
      codexIncludePlugins: channel.agentic_config?.codexIncludePlugins,
      agenticToolPresetId: channel.agentic_config?.presetId ?? INLINE_AGENTIC_CONFIGURATION,
      // Env vars: values are masked by the API, so on edit we show the
      // existing keys with empty values — the user re-enters values to update.
      envVars: channel.agentic_config?.envVars ?? [],
    };

    if (channel.channel_type === 'slack') {
      formValues.connection_mode = config?.connection_mode || 'socket';
      formValues.enable_channels = config?.enable_channels ?? false;
      formValues.enable_groups = config?.enable_groups ?? false;
      formValues.enable_mpim = config?.enable_mpim ?? false;
      formValues.require_mention = true;
      formValues.align_slack_users = config?.align_slack_users ?? false;
      formValues.allowed_channel_ids = normalizeAllowedChannelIds(config?.allowed_channel_ids);
      formValues.slack_limit_channels = (formValues.allowed_channel_ids as string[]).length > 0;
      formValues.outbound_enabled = config?.outbound_enabled ?? false;
      formValues.default_outbound_target = config?.default_outbound_target;
      formValues.ingest_files = config?.ingest_files ?? false;
      formValues.inbound_reactions = config?.inbound_reactions ?? false;
      const agentTools = resolveSlackAgentTools(config?.agent_tools);
      formValues.agent_thread_history = agentTools.thread_history;
      formValues.agent_channel_history = agentTools.channel_history;
      formValues.agent_reactions = agentTools.reactions;
      formValues.agent_file_upload = agentTools.file_upload;
      formValues.agent_file_download = agentTools.file_download;
    } else if (channel.channel_type === 'github') {
      formValues.github_app_id = config?.app_id;
      formValues.github_installation_id = config?.installation_id;
      formValues.github_watch_repos = (config?.watch_repos as string[]) ?? [];
      formValues.github_require_mention = config?.require_mention ?? true;
      formValues.github_mention_name = (config?.mention_name as string) || 'agor';
      formValues.github_poll_interval_s = ((config?.poll_interval_ms as number) ?? 30000) / 1000;
      formValues.github_align_users = config?.align_github_users ?? false;
      const userMap = config?.user_map as Record<string, string> | undefined;
      if (userMap && typeof userMap === 'object' && Object.keys(userMap).length > 0) {
        formValues.github_user_map = JSON.stringify(userMap, null, 2);
      }
    } else if (channel.channel_type === 'teams') {
      formValues.teams_app_id = config?.app_id;
      formValues.teams_tenant_id = config?.microsoft_tenant_id ?? config?.tenant_id;
      formValues.teams_allowed_team_ids = ((config?.allowed_team_ids as string[]) ?? []).join('\n');
      formValues.teams_allowed_channel_ids = ((config?.allowed_channel_ids as string[]) ?? []).join(
        '\n'
      );
      formValues.teams_allowed_user_aad_object_ids = (
        (config?.allowed_user_aad_object_ids as string[]) ?? []
      ).join('\n');
      formValues.teams_align_users = config?.align_teams_users === true;
      const teamsUserMap = config?.user_map as Record<string, string> | undefined;
      if (
        teamsUserMap &&
        typeof teamsUserMap === 'object' &&
        Object.keys(teamsUserMap).length > 0
      ) {
        formValues.teams_user_map = JSON.stringify(teamsUserMap, null, 2);
      }
      const catchUp = config?.catch_up as Record<string, unknown> | undefined;
      formValues.teams_catch_up_mode = catchUp?.mode ?? DEFAULT_TEAMS_CATCH_UP.mode;
      formValues.teams_catch_up_max_messages = catchUp?.max_messages ?? 50;
      formValues.teams_catch_up_max_prompt_bytes = catchUp?.max_prompt_bytes ?? 16 * 1024;
      formValues.teams_outbound_enabled = config?.outbound_enabled ?? false;
      formValues.teams_default_outbound_target = config?.default_outbound_target;
      formValues.teams_channel_history = resolveTeamsAgentTools(
        config?.agent_tools
      ).channel_history;
      formValues.teams_files = config?.files === true;
      formValues.teams_inbound_reactions = config?.inbound_reactions === true;
    } else if (channel.channel_type === 'shortcut') {
      formValues.shortcut_agent_member_id = config?.agent_member_id;
      formValues.shortcut_mention_name = config?.mention_name;
      formValues.shortcut_search_query_extra = config?.search_query_extra;
      formValues.shortcut_require_mention = config?.require_mention ?? true;
      formValues.shortcut_poll_interval_s = ((config?.poll_interval_ms as number) ?? 15000) / 1000;
      formValues.shortcut_align_users = config?.align_shortcut_users ?? false;
      const userMap = config?.user_map as Record<string, string> | undefined;
      if (userMap && typeof userMap === 'object' && Object.keys(userMap).length > 0) {
        formValues.shortcut_user_map = JSON.stringify(userMap, null, 2);
      }
    } else if (channel.channel_type === 'discord') {
      formValues.discord_application_id = config?.application_id;
      formValues.discord_guild_id = config?.guild_id;
      formValues.discord_allowed_channel_ids = (config?.allowed_channel_ids as string[]) ?? [];
      formValues.discord_allow_all_public_channels = config?.allow_all_public_channels === true;
      formValues.discord_denied_channel_ids = (config?.denied_channel_ids as string[]) ?? [];
      formValues.discord_allowed_user_ids = (config?.allowed_user_ids as string[]) ?? [];
      formValues.discord_allowed_role_ids = (config?.allowed_role_ids as string[]) ?? [];
      formValues.discord_message_content_enabled = config?.message_content_enabled ?? false;
      formValues.discord_thread_mode = config?.thread_mode ?? 'public_thread_per_summon';
      formValues.discord_thread_auto_archive_minutes = config?.thread_auto_archive_minutes ?? 1440;
      formValues.discord_align_users = config?.align_discord_users ?? false;
      const discordUserMap = config?.user_map as Record<string, string> | undefined;
      if (
        discordUserMap &&
        typeof discordUserMap === 'object' &&
        Object.keys(discordUserMap).length > 0
      ) {
        formValues.discord_user_map = JSON.stringify(discordUserMap, null, 2);
      }
      const catchUp = (config?.catch_up ?? {}) as Record<string, unknown>;
      formValues.discord_catch_up_max_pages =
        catchUp.max_pages ?? DEFAULT_DISCORD_CATCH_UP.max_pages;
      formValues.discord_catch_up_max_messages =
        catchUp.max_messages ?? DEFAULT_DISCORD_CATCH_UP.max_messages;
      formValues.discord_catch_up_max_prompt_bytes =
        catchUp.max_prompt_bytes ?? DEFAULT_DISCORD_CATCH_UP.max_prompt_bytes;
      formValues.discord_catch_up_request_timeout_ms =
        catchUp.request_timeout_ms ?? DEFAULT_DISCORD_CATCH_UP.request_timeout_ms;
      formValues.discord_catch_up_rate_limit_max_retries =
        catchUp.rate_limit_max_retries ?? DEFAULT_DISCORD_CATCH_UP.rate_limit_max_retries;
      formValues.discord_catch_up_rate_limit_max_total_delay_ms =
        catchUp.rate_limit_max_total_delay_ms ??
        DEFAULT_DISCORD_CATCH_UP.rate_limit_max_total_delay_ms;
      formValues.discord_files = config?.files === true;
      formValues.discord_direct_messages_enabled = config?.direct_messages_enabled === true;
      formValues.discord_channel_history = resolveDiscordAgentTools(
        config?.agent_tools
      ).channel_history;
      formValues.discord_outbound_enabled = config?.outbound_enabled ?? false;
      formValues.discord_default_outbound_target = config?.default_outbound_target;
      const responseModes = Object.entries(
        (config?.response_modes as Record<string, string> | undefined) ?? {}
      );
      formValues.discord_respond_starters_channel_ids = responseModes
        .filter(([, mode]) => mode === 'starters')
        .map(([id]) => id);
      formValues.discord_respond_all_channel_ids = responseModes
        .filter(([, mode]) => mode === 'all')
        .map(([id]) => id);
    }

    editForm.setFieldsValue(formValues);
    openDrill({ mode: 'edit', recordId: channel.id });
  };

  const handleUpdate = async () => {
    const operation = operationGuard.begin();
    if (!operation.isCurrent()) return;
    if (!editingChannel) return;
    if (!selectedAgent) {
      setAgentWarning(
        uiText("Choose an agent that's still available before you save this channel.")
      );
      return;
    }
    setSaveError(null);
    try {
      await editForm.validateFields();
      if (!operation.isCurrent()) return;
      // Use getFieldsValue(true) to include values from collapsed (unmounted)
      // panels that validateFields() may omit.
      const values = editForm.getFieldsValue(true);
      if (values.channel_type === 'discord' && values.enabled !== false) {
        const validation = validateDiscordConfig(discordConfigFromFormValues(values), {
          requireBotToken: false,
        });
        if (!validation.ok) {
          setSaveError(
            discordConfigError(
              uiText('save the channel'),
              uiText('Invalid Discord configuration'),
              validation.errors
            )
          );
          return;
        }
      }
      const updates = extractFormData(
        values,
        editingChannel.config as Record<string, unknown>,
        selectedAgent
      );
      if (!operation.isCurrent()) return;
      await onUpdate?.(editingChannel.id, updates, operation.isCurrent);
      if (!operation.isCurrent()) return;
      editForm.resetFields();
      closeDrill();
      setChannelType('slack');
      setRequiresSupportedToolSelection(false);
    } catch (error) {
      if (!operation.isCurrent()) return;
      const validation = error as { errorFields?: { errors?: string[] }[] };
      if (validation.errorFields?.length) {
        showError(validation.errorFields[0]?.errors?.[0] || uiText('Fill in the required fields.'));
      } else {
        setSaveError(describeActionError(uiText('save the channel'), error, { idempotent: true }));
      }
    }
  };

  const handleDelete = (channelId: string) => {
    if (!canManage) return;
    const operation = operationGuard.begin();
    if (!operation.isCurrent()) return;
    onDelete?.(channelId, operation.isCurrent);
  };

  const columns = [
    {
      title: uiText('Channel'),
      key: 'name',
      render: (_: unknown, channel: GatewayChannel) => (
        <SettingsIdentity
          name={channel.name}
          query={searchTerm}
          icon={getChannelTypeIcon(channel.channel_type)}
          metadata={<Tag>{channel.channel_type}</Tag>}
        />
      ),
    },
    {
      title: uiText('Created by'),
      key: 'creator',
      width: 150,
      render: (_: unknown, channel: GatewayChannel) => {
        const creator = userById.get(channel.created_by);
        const name = creator?.name || creator?.email || uiText('Unknown user');
        return (
          <Typography.Text ellipsis={{ tooltip: name }} style={{ display: 'block' }}>
            {name}
          </Typography.Text>
        );
      },
    },
    {
      title: uiText('Enabled'),
      key: 'enabled',
      width: 94,
      render: (_: unknown, channel: GatewayChannel) => (
        <Badge
          status={channel.enabled ? 'success' : 'default'}
          text={channel.enabled ? uiText('Enabled') : uiText('Disabled')}
        />
      ),
    },
    {
      title: uiText('Actions'),
      key: 'actions',
      width: 80,
      render: (_: unknown, channel: GatewayChannel) => (
        <SettingsActionGroup>
          <Button
            type="text"
            size="small"
            icon={<EditOutlined />}
            onClick={() => handleEdit(channel)}
            title={uiText('Edit')}
            aria-label={uiText('Edit')}
            disabled={!canManage}
          />
          <Popconfirm
            disabled={!canManage}
            title={uiText('Delete gateway channel?')}
            description={uiText(
              'Are you sure you want to delete "{0}"? All thread mappings will be lost.',
              channel.name
            )}
            onConfirm={() => handleDelete(channel.id)}
            okText={uiText('Delete')}
            cancelText={uiText('Cancel')}
            okButtonProps={{ danger: true }}
          >
            <Button
              type="text"
              size="small"
              icon={<DeleteOutlined />}
              danger
              title={uiText('Delete')}
              disabled={!canManage}
              aria-label={uiText('Delete')}
            />
          </Popconfirm>
        </SettingsActionGroup>
      ),
    },
  ];

  // The store holds only the loaded scopes' branches: read the channels' targets.
  useEnsureBranches(
    client,
    Array.from(gatewayChannelById.values(), (channel) => channel.target_branch_id)
  );
  const channels = useMemo(() => {
    const sorted = mapToSortedArray(
      gatewayChannelById,
      (a, b) =>
        a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }) || a.id.localeCompare(b.id)
    );
    return filterBySettingsSearch(sorted, searchTerm, [
      (channel) => channel.name,
      (channel) => channel.channel_type,
      (channel) => (channel.enabled ? 'enabled' : 'disabled'),
      (channel) => channel.last_message_at,
      (channel) => {
        const branch = branchById.get(channel.target_branch_id);
        return [branch?.name, branch?.ref, channel.target_branch_id];
      },
      (channel) => userById.get(channel.created_by)?.name,
      (channel) => (channel.agor_user_id ? userById.get(channel.agor_user_id)?.name : undefined),
    ]);
  }, [gatewayChannelById, searchTerm, branchById, userById]);

  // Create/edit drill in place of the list (no modal on modal).
  if (createModalOpen) {
    // The wizard keeps its own footer; the frame supplies the breadcrumb and guard.
    return (
      <DrillInFrame
        title={uiText('Add Gateway Channel')}
        dirty={isCreateDirty}
        onBack={closeCreateModal}
        ownsFooter
      >
        {agentWarning && <CompactNotice type="warning" role="alert" message={agentWarning} />}
        {saveError && <ActionErrorNotice error={saveError} />}
        <Form
          form={createForm}
          layout="vertical"
          preserve
          onValuesChange={(changed) => {
            setCreateUnconfirmed(false);
            handleProbeFieldsChange(changed);
          }}
          style={{ marginTop: 16 }}
        >
          <ChannelFormFields
            client={client}
            currentUser={currentUser}
            form={createForm}
            mode="create"
            channelType={channelType}
            onChannelTypeChange={handleChannelTypeChange}
            userById={userById}
            mcpServerById={mcpServerById}
            selectedAgent={selectedAgent}
            onAgentChange={handleAgentChange}
            requiresSupportedToolSelection={requiresSupportedToolSelection}
            createStep={createStep}
            githubLoading={githubLoading}
            githubError={githubError}
            connectionTestResult={connectionTestResult}
            connectionTestLoading={connectionTestLoading}
            discordDraftId={discordDraftId}
            onSlackTest={handleSlackTest}
            onShortcutTest={handleShortcutTest}
            onTeamsTest={handleTeamsTest}
            onDiscordTest={handleDiscordTest}
            slackAppInfo={null}
            authorityGuard={operationGuard}
          />
        </Form>
        {/* One structurally-identical footer on every step: Back (left),
            Cancel + primary (right). Buttons never move between steps. */}
        <div style={{ display: 'flex', alignItems: 'center', marginTop: 16 }}>
          <Button
            type="link"
            disabled={createStep === 0}
            onClick={() => setCreateStep((step) => Math.max(0, step - 1))}
            style={{ paddingLeft: 0 }}
          >
            {uiText('Back')}
          </Button>
          <Space style={{ marginLeft: 'auto' }}>
            <Button onClick={() => confirmLeaveIfDirty(closeCreateModal)}>
              {uiText('Cancel')}
            </Button>
            <Button
              type="primary"
              loading={creating}
              disabled={isFinalCreateStep && createUnconfirmed}
              onClick={handleCreatePrimary}
            >
              {isFinalCreateStep
                ? channelType === 'discord'
                  ? discordDraftId
                    ? uiText('Verify and enable')
                    : uiText('Create secure draft')
                  : uiText('Create channel')
                : uiText('Continue')}
            </Button>
          </Space>
        </div>
      </DrillInFrame>
    );
  }

  if (editModalOpen) {
    return (
      <DrillInFrame
        title={uiText('Edit Gateway Channel')}
        dirty={isEditDirty}
        onSave={handleUpdate}
        saveDisabled={requiresSupportedToolSelection}
        onBack={() => {
          editForm.resetFields();
          closeDrill();
          setChannelType('slack');
          setSelectedAgent('claude-code');
          setRequiresSupportedToolSelection(false);
          setSaveError(null);
          resetConnectionTest();
        }}
      >
        {requiresSupportedToolSelection && (
          <Alert
            type="warning"
            showIcon
            title={uiText(
              "This channel's agent is no longer available. Choose another agent before you save."
            )}
            style={{ marginTop: 16 }}
          />
        )}
        {agentWarning && <CompactNotice type="warning" role="alert" message={agentWarning} />}
        {saveError && <ActionErrorNotice error={saveError} />}
        {editingChannel && (
          <Typography.Paragraph type="secondary">
            {uiText('Last message:')}{' '}
            {editingChannel.last_message_at
              ? new Date(editingChannel.last_message_at).toLocaleString(uiLocale)
              : uiText('Never')}
          </Typography.Paragraph>
        )}
        <Form
          form={editForm}
          layout="vertical"
          preserve
          onValuesChange={handleProbeFieldsChange}
          style={{ marginTop: 16 }}
        >
          <ChannelFormFields
            client={client}
            currentUser={currentUser}
            form={editForm}
            mode="edit"
            channelType={channelType}
            onChannelTypeChange={setChannelType}
            userById={userById}
            mcpServerById={mcpServerById}
            selectedAgent={selectedAgent}
            onAgentChange={handleAgentChange}
            requiresSupportedToolSelection={requiresSupportedToolSelection}
            editingChannel={editingChannel}
            createStep={0}
            githubLoading={false}
            githubError={null}
            connectionTestResult={connectionTestResult}
            connectionTestLoading={connectionTestLoading}
            discordDraftId={null}
            onSlackTest={handleSlackEditTest}
            onShortcutTest={handleShortcutTest}
            onTeamsTest={handleTeamsTest}
            onDiscordTest={handleDiscordTest}
            slackAppInfo={slackAppInfo}
            authorityGuard={operationGuard}
          />
        </Form>
      </DrillInFrame>
    );
  }

  return (
    <div>
      <ResponsiveSettingsHeader
        title={uiText('Gateway Channels')}
        description={uiText(
          'Route messages from Slack, Discord, GitHub, Microsoft Teams, and other platforms to Agor sessions.'
        )}
        search={
          <Input
            allowClear
            placeholder={uiText('Search name, type, target branch, or person')}
            value={searchTerm}
            onChange={(event) => setSearchTerm(event.target.value)}
          />
        }
        count={`${channels.length} ${channels.length === 1 ? 'channel' : 'channels'}`}
        primaryActions={
          <Button
            type="primary"
            icon={<PlusOutlined />}
            disabled={!canManage}
            onClick={() => {
              resetConnectionTest();
              createForm.setFieldValue('mcpServerIds', currentUser?.default_mcp_server_ids ?? []);
              openDrill({ mode: 'create' });
            }}
          >
            {uiText('Add Channel')}
          </Button>
        }
      />

      {channels.length === 0 ? (
        <div
          style={{
            padding: '60px 20px',
            textAlign: 'center',
            color: token.colorTextTertiary,
          }}
        >
          <MessageOutlined style={{ fontSize: 48, marginBottom: 16, display: 'block' }} />
          <Typography.Text type="secondary" style={{ display: 'block', marginBottom: 8 }}>
            {searchTerm ? uiText('No matching channels.') : uiText('No channels configured.')}
          </Typography.Text>
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            {uiText(
              'Add a channel to route messages from Slack, Discord, Teams, or other platforms to Agor sessions.'
            )}
          </Typography.Text>
        </div>
      ) : (
        <ResponsiveTable
          primaryColumnKey="name"
          dataSource={channels}
          columns={columns}
          tableLayout="fixed"
          key={searchTerm}
          rowKey="id"
          pagination={{ defaultPageSize: 10, showSizeChanger: true }}
          size="small"
        />
      )}
    </div>
  );
};
