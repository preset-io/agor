import type { MCPDiscoveryResult } from '@agor/core/types';
import type { AgorClient, MCPScope, MCPTransport } from '@agor-live/client';
import { MCP_SCOPES, MCP_TRANSPORTS } from '@agor-live/client';
import { ApiOutlined, DownOutlined } from '@ant-design/icons';
import type { FormInstance } from 'antd';
import {
  Alert,
  Badge,
  Button,
  Col,
  Collapse,
  Form,
  Input,
  Modal,
  Popconfirm,
  Row,
  Select,
  Space,
  Switch,
  Tag,
  Tooltip,
  Typography,
} from 'antd';
import { useCallback, useState } from 'react';
import { useAuthorityOperationGuard } from '@/hooks/useAuthorityOperationGuard';
import { formatActionError, notConnectedMessage } from '@/utils/connectionErrors';
import { useThemedMessage } from '@/utils/message';
import { sanitizeSecretValue } from '@/utils/sanitizeSecret';
import { uiText } from '../../i18n';
import { CompactNotice, type CompactNoticeProps } from '../CompactNotice';
import { MCPOAuthRecoveryAlert } from './MCPOAuthRecoveryAlert';
import { describeMissingForOAuth, missingMCPFieldLabels } from './mcp-form-requirements';
import {
  extractOAuthConfigForTesting,
  isTemplateValue,
  validateEnvJSON,
  validateHeadersJSON,
} from './mcp-oauth-utils';
import { connectionTestErrorMessage } from './useMCPServerDiscovery';
import { useMCPServerOAuthStart } from './useMCPServerOAuthStart';

const { TextArea } = Input;

const REMOVE_SIGN_IN_ACTION = uiText('remove the sign-in');
const TEST_AUTH_ACTION = uiText('test authentication');

type AuthTestNotice = Pick<CompactNoticeProps, 'type' | 'message' | 'details'>;

function isRemoteTransportValue(transport?: MCPTransport): boolean {
  return transport !== 'stdio';
}

const TRANSPORT_LABELS: Record<MCPTransport, string> = {
  stdio: uiText('stdio (Local process)'),
  http: 'HTTP',
  sse: uiText('SSE (Server-Sent Events)'),
};

const ALL_TRANSPORTS: MCPTransport[] = [...MCP_TRANSPORTS];

const SCOPE_LABELS: Record<MCPScope, string> = {
  global: uiText('Global (all eligible sessions)'),
  session: uiText('Session'),
};

const ALL_SCOPES: MCPScope[] = [...MCP_SCOPES];

export interface MCPServerFormFieldsProps {
  mode: 'create' | 'edit';
  transport?: MCPTransport;
  onTransportChange?: (transport: MCPTransport) => void;
  /**
   * The transports this user may configure. Omit to offer all of them — the
   * daemon still decides, so this only keeps a form from being filled in
   * towards a refusal.
   */
  offeredTransports?: MCPTransport[];
  /** The scopes this user may configure, on the same terms as the transports. */
  offeredScopes?: MCPScope[];
  allowSharedOwnership?: boolean;
  /** Immutable saved ownership; edit forms never submit an ownership change. */
  savedOwnership?: 'private' | 'shared';
  authType?: 'none' | 'bearer' | 'jwt' | 'oauth';
  onAuthTypeChange?: (authType: 'none' | 'bearer' | 'jwt' | 'oauth') => void;
  form: FormInstance;
  client: AgorClient | null;
  /** Current identity/role/auth generation, null while authority is unavailable. */
  authorityKey: string | null;
  serverId?: string;
  onTestConnection?: () => Promise<void>;
  testing?: boolean;
  testResult?: MCPDiscoveryResult | null;
  /** The owner is persisting this form; actions that save first wait for it. */
  saving?: boolean;
  /** Persist current settings and return the authoritative server ID before every OAuth start. */
  onPrepareOAuthStart: () => Promise<string | null>;
  /** Whether persistent mutations/OAuth preparation remain authorized. */
  mutationAllowed?: boolean;
  mutationBlockedReason?: string;
  /**
   * Changes whenever the owner's form values do. The connection actions read
   * the form store directly, so they need a reason to re-render — see
   * `useFormRevision`.
   */
  formRevision?: number;
  /** Effective catalog-managed policy shown read-only in Settings. */
  managedOAuthCompatibilityMode?: 'strict' | 'marketplace';
}

/**
 * Reusable form fields for creating / editing an MCP server.
 *
 * Layout (top → bottom):
 *   1. Basic Information (open)        — name, display name, scope, enabled, description
 *   2. Connection (open)
 *      a. Transport + URL/command + Auth type + auth-specific KEY fields
 *      b. Connection action buttons (Test Auth, Start OAuth, Disconnect, Test Connection)
 *      c. Advanced (collapsed) — OAuth fields that are normally auto-discovered
 *   3. Environment variables (collapsed) — server-scoped JSON, last because it's
 *      orthogonal to "how I connect"
 */
export const MCPServerFormFields: React.FC<MCPServerFormFieldsProps> = ({
  mode,
  savedOwnership,
  transport,
  onTransportChange,
  offeredTransports = ALL_TRANSPORTS,
  offeredScopes = ALL_SCOPES,
  allowSharedOwnership = false,
  authType = 'none',
  onAuthTypeChange,
  form,
  client,
  authorityKey,
  serverId,
  onTestConnection,
  testing = false,
  saving = false,
  testResult,
  onPrepareOAuthStart,
  mutationAllowed = true,
  mutationBlockedReason = uiText('You can no longer change this MCP server.'),
  // Re-renders on every edit (see `formRevision` above) and dates the auth test notice.
  formRevision,
  managedOAuthCompatibilityMode,
}) => {
  const { showSuccess, showError, showWarning, showInfo } = useThemedMessage();
  const [testingAuth, setTestingAuth] = useState(false);
  const [oauthBrowserFlowAvailable, setOauthBrowserFlowAvailable] = useState(false);
  const [oauthAdvancedOpen, setOauthAdvancedOpen] = useState(false);

  const [disconnectingOAuth, setDisconnectingOAuth] = useState(false);
  // Tied to the draft it tested, like `testResult`: an edit clears it.
  const [authTest, setAuthTest] = useState<{ notice: AuthTestNotice; revision?: number } | null>(
    null
  );
  const setAuthTestNotice = (notice: AuthTestNotice | null) =>
    setAuthTest(notice && { notice, revision: formRevision });
  const authTestNotice = authTest && authTest.revision === formRevision ? authTest.notice : null;
  const showPersistentWarning = useCallback(
    (warning: string) => showWarning(warning, { duration: 0 }),
    [showWarning]
  );
  const oauthStartAllowed = mutationAllowed && authorityKey !== null;
  const operationGuard = useAuthorityOperationGuard(
    oauthStartAllowed ? [authorityKey, client, mutationAllowed] : null
  );

  // `Start OAuth Flow` writes the server row before it redirects, so it needs
  // everything a save needs — not just the URL it puts in the request. Read
  // from the store the save itself reads; `formRevision` is what re-renders us.
  const missingRequiredFields = missingMCPFieldLabels(form.getFieldsValue(true), {
    mode,
    transport,
    authType,
  });

  const {
    cancelOAuthWait,
    clearOAuthFailure,
    handleStartOAuthFlow,
    oauthCallbackModalVisible,
    oauthFailure,
    startingOAuthFlow,
  } = useMCPServerOAuthStart({
    client,
    authorityKey,
    onPrepareOAuthStart,
    onOAuthSucceeded: () => setOauthBrowserFlowAvailable(false),
    showError,
    showInfo,
    showSuccess,
    showWarning: showPersistentWarning,
    errorShownInline: true,
    startAllowed: oauthStartAllowed,
    blockedMessage: mutationBlockedReason,
  });

  // Watch advanced OAuth field values so we can show a "customized" dot on
  // the Advanced collapse header when any of them has a non-default value.
  const watchedAuthorizationUrl = Form.useWatch('oauth_authorization_url', form);
  const watchedTokenUrl = Form.useWatch('oauth_token_url', form);
  const watchedScope = Form.useWatch('oauth_scope', form);
  const watchedClientId = Form.useWatch('oauth_client_id', form);
  const watchedClientSecret = Form.useWatch('oauth_client_secret', form);
  const watchedOauthMode = Form.useWatch('oauth_mode', form);
  const ownership = Form.useWatch('ownership', form);
  const watchedCompatibilityMode = Form.useWatch('oauth_compatibility_mode', form);
  const watchedDcrMode = Form.useWatch('oauth_dcr_mode', form);
  const watchedEnv = Form.useWatch('env', form);
  const watchedHeaders = Form.useWatch('headers', form);
  const hasEnvConfigured = typeof watchedEnv === 'string' && watchedEnv.trim().length > 0;
  const hasHeadersConfigured =
    isRemoteTransportValue(transport) &&
    typeof watchedHeaders === 'string' &&
    watchedHeaders.trim().length > 0;
  // Only per-user OAuth with no literal client secret is user-specific. A secret
  // (saved ones hydrate masked) is what a client-credentials grant mints machine
  // tokens with; the form always carries that grant type, so the secret decides.
  const hasLiteralClientSecret =
    typeof watchedClientSecret === 'string' &&
    watchedClientSecret.trim().length > 0 &&
    !isTemplateValue(watchedClientSecret);
  const configSharesCredential =
    authType !== 'oauth' ||
    watchedOauthMode === 'shared' ||
    hasLiteralClientSecret ||
    hasEnvConfigured ||
    hasHeadersConfigured;
  const hasCustomizedAdvanced =
    [
      watchedAuthorizationUrl,
      watchedTokenUrl,
      watchedScope,
      watchedClientId,
      watchedClientSecret,
    ].some((v) => typeof v === 'string' && v.trim().length > 0) ||
    (typeof watchedOauthMode === 'string' && watchedOauthMode !== 'per_user') ||
    watchedCompatibilityMode === 'legacy' ||
    (typeof watchedDcrMode === 'string' && watchedDcrMode !== 'advertised');

  const handleDisconnectOAuth = async () => {
    const operation = operationGuard.begin();
    // Disconnect is disabled while blocked and hidden until the server is saved.
    if (!operation.isCurrent() || !mutationAllowed || !serverId) return;
    if (!client) {
      showError(notConnectedMessage(REMOVE_SIGN_IN_ACTION));
      return;
    }

    setDisconnectingOAuth(true);
    try {
      const data = (await client.service('mcp-servers/oauth-disconnect').create({
        mcp_server_id: serverId,
      })) as { success: boolean; message?: string; error?: string };
      if (!operation.isCurrent()) return;

      if (data.success) {
        showSuccess(data.message || uiText('Sign-in removed.'));
        setOauthBrowserFlowAvailable(true);
      } else {
        showError(
          data.error
            ? formatActionError(REMOVE_SIGN_IN_ACTION, new Error(data.error), { idempotent: true })
            : uiText("Couldn't {0}.", REMOVE_SIGN_IN_ACTION)
        );
      }
    } catch (error) {
      if (!operation.isCurrent()) return;
      showError(formatActionError(REMOVE_SIGN_IN_ACTION, error, { idempotent: true }));
    } finally {
      if (operation.isCurrent()) setDisconnectingOAuth(false);
    }
  };

  const handleTestAuth = async () => {
    const operation = operationGuard.begin();
    if (!operation.isCurrent()) return;
    if (!client) {
      showError(notConnectedMessage(TEST_AUTH_ACTION));
      return;
    }
    setAuthTestNotice(null);

    const values = form.getFieldsValue(true);
    const currentAuthType = values.auth_type || authType;
    if (currentAuthType === 'oauth') clearOAuthFailure();

    setTestingAuth(true);
    try {
      if (currentAuthType === 'jwt') {
        const apiUrl = values.jwt_api_url;
        const apiToken =
          typeof values.jwt_api_token === 'string'
            ? sanitizeSecretValue(values.jwt_api_token)
            : values.jwt_api_token;
        const apiSecret =
          typeof values.jwt_api_secret === 'string'
            ? sanitizeSecretValue(values.jwt_api_secret)
            : values.jwt_api_secret;

        if (!apiUrl || !apiToken || !apiSecret) {
          setAuthTestNotice({
            type: 'warning',
            message: uiText('Fill in all the JWT fields to test.'),
          });
          return;
        }

        const data = (await client.service('mcp-servers/test-jwt').create({
          api_url: apiUrl,
          api_token: apiToken,
          api_secret: apiSecret,
        })) as { success: boolean; error?: string; category?: string };
        if (!operation.isCurrent()) return;

        if (data.success) {
          showSuccess(uiText('JWT authentication successful - token received'));
        } else if (data.category === 'provider_rejected') {
          // The test uses the unsaved values, so the server's "saved credentials" wording is wrong here.
          setAuthTestNotice({
            type: 'error',
            message: uiText('The provider rejected these credentials. Check them and test again.'),
          });
        } else {
          setAuthTestNotice({
            type: 'error',
            message: uiText("Couldn't {0}.", TEST_AUTH_ACTION),
            details: data.error
              ? [{ label: uiText('Error'), value: data.error, code: true }]
              : undefined,
          });
        }
      } else if (currentAuthType === 'oauth') {
        const requestData = extractOAuthConfigForTesting({
          ...values,
          ...(serverId && managedOAuthCompatibilityMode ? { mcp_server_id: serverId } : {}),
        });
        if (!requestData) {
          setAuthTestNotice({
            type: 'warning',
            message: uiText('Enter the server URL to {0}.', TEST_AUTH_ACTION),
          });
          return;
        }

        const data = (await client.service('mcp-servers/test-oauth').create(requestData)) as {
          success: boolean;
          error?: string;
          message?: string;
          oauthType?: string;
          tokenValid?: boolean;
          mcpStatus?: number;
          mcpStatusText?: string;
          tokenUrlSource?: string;
          requiresBrowserFlow?: boolean;
          wwwAuthenticate?: string;
          responseHeaders?: Record<string, string>;
          hint?: string;
          debugInfo?: unknown;
        };
        if (!operation.isCurrent()) return;

        if (data.success) {
          if (data.requiresBrowserFlow) {
            setOauthBrowserFlowAvailable(true);
            showInfo(
              data.message ||
                uiText('OAuth 2.1 detected. Click "Start OAuth Flow" to authenticate in browser.')
            );
          } else if (data.oauthType === 'none') {
            setOauthBrowserFlowAvailable(false);
            showSuccess(uiText('This MCP server works without signing in.'));
          } else {
            let message = data.message || uiText('OAuth authentication successful');
            if (data.tokenUrlSource === 'auto-detected') {
              message += uiText(' (token URL auto-detected)');
            }
            if (data.mcpStatus !== undefined) {
              message += uiText(' | MCP server responded with {0}', data.mcpStatus);
            }
            showSuccess(message);
          }
        } else {
          const details = [
            ...(data.error ? [{ label: uiText('Error'), value: data.error, code: true }] : []),
            ...(data.hint ? [{ label: uiText('Hint'), value: data.hint }] : []),
          ];
          setAuthTestNotice({
            type: 'error',
            message: uiText("Couldn't sign in to this server."),
            details: details.length > 0 ? details : undefined,
          });
        }
      } else if (currentAuthType === 'bearer') {
        const token = values.auth_token;
        if (token) {
          showSuccess(uiText('Bearer token configured'));
        } else {
          setAuthTestNotice({ type: 'warning', message: uiText('Enter a token to test.') });
        }
      } else {
        showInfo(uiText('No authentication required - ready to use'));
      }
    } catch (error) {
      if (!operation.isCurrent()) return;
      setAuthTestNotice({
        type: 'error',
        message: connectionTestErrorMessage(error, TEST_AUTH_ACTION),
      });
    } finally {
      if (operation.isCurrent()) setTestingAuth(false);
    }
  };

  // One label for both the live and the blocked button, so a retry still reads
  // as a retry while it waits on a field.
  const oauthStartLabel = oauthFailure?.recovery
    ? uiText('Save OAuth settings & retry')
    : oauthFailure
      ? uiText('Retry OAuth Flow')
      : uiText('Start OAuth Flow');

  const isRemoteTransport = isRemoteTransportValue(transport);
  const showAdvancedSection = isRemoteTransport && authType === 'oauth';
  const savedSecretExtra = (formField: string) =>
    mode === 'edit' ? (
      <Space size={8} wrap>
        <Typography.Text type="secondary">
          {uiText('Leaving this blank preserves the saved secret.')}
        </Typography.Text>
        <Button
          size="small"
          danger
          onClick={() => {
            form.setFieldValue(formField, '');
            form.setFieldValue(`${formField}_clear`, true);
          }}
        >
          {uiText('Clear saved secret')}
        </Button>
      </Space>
    ) : undefined;

  // ── Basic Information section ──────────────────────────────────────
  const isCreate = mode === 'create';
  const basicChildren = (
    <>
      <Row gutter={16}>
        <Col span={12}>
          {isCreate ? (
            <Form.Item
              label={uiText('Name (Internal ID)')}
              name="name"
              rules={[
                { required: true, message: uiText('Please enter a server name') },
                {
                  pattern: /^[a-z][a-z0-9_-]*$/,
                  message: uiText(
                    'Lowercase letters, digits, _ or - only; must start with a letter'
                  ),
                },
                { max: 64, message: uiText('Maximum 64 characters') },
              ]}
              tooltip={uiText(
                'Internal identifier - lowercase, no spaces (e.g., filesystem, sentry, context7)'
              )}
            >
              <Input placeholder="context7" />
            </Form.Item>
          ) : (
            <Form.Item
              label={uiText('Name (Internal ID)')}
              name="name"
              tooltip={uiText('Internal identifier - cannot be changed after creation')}
            >
              <Input disabled />
            </Form.Item>
          )}
        </Col>
        <Col span={12}>
          <Form.Item
            label={isCreate ? uiText('Display Name (Optional)') : uiText('Display Name')}
            name="display_name"
            tooltip={uiText('User-friendly name shown in UI (e.g., Context7 MCP)')}
          >
            <Input placeholder={isCreate ? uiText('Context7 MCP') : uiText('Filesystem Access')} />
          </Form.Item>
        </Col>
      </Row>
      {isCreate && (
        <Form.Item
          label={uiText('Installation ownership')}
          name="ownership"
          initialValue="private"
          extra={uiText(
            'Ownership controls who can use the configuration. Scope below controls automatic availability.'
          )}
        >
          <Select
            options={[
              { value: 'private', label: uiText('Private (only you)') },
              ...(allowSharedOwnership
                ? [{ value: 'shared', label: uiText('Shared (workspace)') }]
                : []),
            ]}
          />
        </Form.Item>
      )}
      {(isCreate ? ownership : savedOwnership) === 'shared' && configSharesCredential && (
        <Alert
          type="warning"
          showIcon
          title={uiText('Shared configuration can share credentials')}
          description={uiText(
            'Bearer tokens, custom headers, literal environment values, and shared OAuth grants can be used by everyone with access. Per-user OAuth requires each user to sign in separately; user environment references resolve for the acting user.'
          )}
        />
      )}
      <Row gutter={16}>
        <Col span={12}>
          <Form.Item
            label={uiText('Scope')}
            extra={
              (isCreate ? ownership : savedOwnership) === 'private' &&
              offeredScopes.includes('global')
                ? uiText(
                    "Private + Global applies only to the owner's sessions, not everyone in the workspace."
                  )
                : undefined
            }
            name="scope"
            initialValue={isCreate ? 'session' : 'global'}
            tooltip={
              offeredScopes.includes('global')
                ? uiText('Where this server is available')
                : uiText(
                    "Where this server is available. A workspace-wide server is admin-managed under this workspace's MCP policy."
                  )
            }
          >
            <Select
              options={offeredScopes.map((value) => ({ value, label: SCOPE_LABELS[value] }))}
            />
          </Form.Item>
        </Col>
        <Col span={12}>
          <Form.Item
            label={uiText('Enabled')}
            name="enabled"
            valuePropName="checked"
            initialValue={true}
            extra={
              mode === 'edit' && authType === 'oauth'
                ? uiText(
                    'Disabling removes the saved OAuth connection from Agor. Re-enabling requires a new sign-in.'
                  )
                : undefined
            }
          >
            <Switch />
          </Form.Item>
        </Col>
      </Row>
      <Form.Item label={uiText('Description')} name="description">
        <TextArea placeholder={uiText('Optional description...')} rows={2} />
      </Form.Item>
    </>
  );

  // ── Connection section ─────────────────────────────────────────────
  const connectionChildren = (
    <>
      <Alert
        title={
          <>
            {uiText('Use')} <Typography.Text code>{'{{ user.env.VAR }}'}</Typography.Text>{' '}
            {uiText('to inject your environment variables.')}
          </>
        }
        type="info"
        showIcon
        style={{ marginBottom: 16 }}
      />

      <Form.Item
        label={uiText('Transport')}
        name="transport"
        rules={mode === 'create' ? [{ required: true }] : []}
        initialValue={mode === 'create' ? offeredTransports[0] : undefined}
        tooltip={
          offeredTransports.includes('stdio')
            ? uiText('Connection method: stdio for local processes, HTTP/SSE for remote servers')
            : uiText(
                'Connection method. A stdio server runs a command on the executor host, which only admins can configure.'
              )
        }
      >
        <Select
          options={offeredTransports.map((value) => ({ value, label: TRANSPORT_LABELS[value] }))}
          onChange={(value) => onTransportChange?.(value as MCPTransport)}
        />
      </Form.Item>

      {transport === 'stdio' ? (
        <>
          <Form.Item
            label={uiText('Command')}
            name="command"
            // Required in both modes: a stdio server with no command is as
            // unusable after an edit as it would be on creation.
            rules={[{ required: true, message: uiText('Please enter a command') }]}
            tooltip={uiText('Command to execute (e.g., npx, node, python)')}
          >
            <Input placeholder="npx" />
          </Form.Item>
          <Form.Item
            label={uiText('Arguments')}
            name="args"
            tooltip={uiText(
              'Comma-separated arguments. Each argument will be passed separately to the command. Example: -y, @modelcontextprotocol/server-filesystem, /allowed/path'
            )}
          >
            <Input
              placeholder={uiText('-y, @modelcontextprotocol/server-filesystem, /allowed/path')}
            />
          </Form.Item>
        </>
      ) : (
        <>
          <Form.Item
            label="URL"
            name="url"
            rules={[{ required: true, message: uiText('Please enter a URL') }]}
            tooltip={uiText('Server URL. Supports templates like {{ user.env.MCP_URL }}')}
          >
            <Input placeholder="https://mcp.example.com" />
          </Form.Item>

          <Form.Item
            label={uiText('Auth Type')}
            name="auth_type"
            initialValue="none"
            tooltip={uiText('Authentication method for the MCP server')}
          >
            <Select
              onChange={(value) => {
                setOauthBrowserFlowAvailable(false);
                if (value !== 'jwt') {
                  form.setFieldsValue({
                    jwt_api_url: undefined,
                    jwt_api_token: undefined,
                    jwt_api_secret: undefined,
                  });
                }
                if (value !== 'bearer') {
                  form.setFieldsValue({ auth_token: undefined });
                }
                if (value !== 'oauth') {
                  form.setFieldsValue({
                    oauth_authorization_url: undefined,
                    oauth_token_url: undefined,
                    oauth_client_id: undefined,
                    oauth_client_secret: undefined,
                    oauth_scope: undefined,
                  });
                }
                clearOAuthFailure();
                onAuthTypeChange?.(value as 'none' | 'bearer' | 'jwt' | 'oauth');
              }}
            >
              <Select.Option value="none">{uiText('None')}</Select.Option>
              <Select.Option value="bearer">{uiText('Bearer Token')}</Select.Option>
              <Select.Option value="jwt">JWT</Select.Option>
              <Select.Option value="oauth">OAuth 2.1</Select.Option>
            </Select>
          </Form.Item>

          {authType === 'bearer' && (
            <Form.Item
              label={uiText('Token')}
              name="auth_token"
              rules={
                mode === 'create'
                  ? [{ required: true, message: uiText('Please enter a bearer token') }]
                  : []
              }
              tooltip={uiText('Bearer token. Supports templates like {{ user.env.API_TOKEN }}')}
              extra={savedSecretExtra('auth_token')}
            >
              <Input.Password
                placeholder={uiText('{{ user.env.API_TOKEN }} or raw token')}
                onChange={() => form.setFieldValue('auth_token_clear', false)}
              />
            </Form.Item>
          )}

          {authType === 'jwt' && (
            <>
              <Form.Item
                label={uiText('API URL')}
                name="jwt_api_url"
                rules={[{ required: true, message: uiText('Please enter the API URL') }]}
                tooltip={uiText('JWT auth API URL. Supports templates.')}
              >
                <Input placeholder="https://auth.example.com/token" />
              </Form.Item>
              <Form.Item
                label={uiText('API Token')}
                name="jwt_api_token"
                rules={
                  mode === 'create'
                    ? [{ required: true, message: uiText('Please enter the API token') }]
                    : []
                }
                tooltip={uiText('JWT API token. Supports templates like {{ user.env.JWT_TOKEN }}')}
                extra={savedSecretExtra('jwt_api_token')}
              >
                <Input.Password
                  placeholder={uiText('{{ user.env.JWT_TOKEN }} or raw token')}
                  onChange={() => form.setFieldValue('jwt_api_token_clear', false)}
                />
              </Form.Item>
              <Form.Item
                label={uiText('API Secret')}
                name="jwt_api_secret"
                rules={
                  mode === 'create'
                    ? [{ required: true, message: uiText('Please enter the API secret') }]
                    : []
                }
                tooltip={uiText(
                  'JWT API secret. Supports templates like {{ user.env.JWT_SECRET }}'
                )}
                extra={savedSecretExtra('jwt_api_secret')}
              >
                <Input.Password
                  placeholder={uiText('{{ user.env.JWT_SECRET }} or raw secret')}
                  onChange={() => form.setFieldValue('jwt_api_secret_clear', false)}
                />
              </Form.Item>
            </>
          )}
        </>
      )}

      {/* Connection action buttons — surfaced before secondary fields so they
          aren't buried under env vars or the OAuth advanced section. */}
      {isRemoteTransport && (
        <Form.Item label={uiText('Actions')} style={{ marginBottom: 16 }}>
          <Space wrap>
            {authType !== 'none' && !serverId && (
              <Button
                type="default"
                loading={testingAuth}
                disabled={!oauthStartAllowed || testing}
                onClick={handleTestAuth}
              >
                {uiText('Test Authentication')}
              </Button>
            )}
            {authType === 'oauth' &&
              (oauthBrowserFlowAvailable || !!serverId) &&
              (!oauthStartAllowed || missingRequiredFields.length > 0 ? (
                // Disabled rather than hidden: the user has already earned this
                // button with a successful auth test, so it has to say what is
                // still holding it back.
                <Tooltip
                  title={
                    !oauthStartAllowed
                      ? mutationBlockedReason
                      : describeMissingForOAuth(missingRequiredFields)
                  }
                >
                  <span>
                    <Button type="primary" disabled>
                      {oauthStartLabel}
                    </Button>
                  </span>
                </Tooltip>
              ) : (
                <Button
                  type="primary"
                  loading={startingOAuthFlow}
                  disabled={saving}
                  onClick={handleStartOAuthFlow}
                >
                  {oauthStartLabel}
                </Button>
              ))}
            {authType === 'oauth' && serverId && !oauthBrowserFlowAvailable && (
              <Popconfirm
                title={uiText('Disconnect this OAuth connection?')}
                description={uiText(
                  'This removes the saved connection from Agor. Provider-side access may remain until you revoke it with the provider.'
                )}
                okText={uiText('Disconnect')}
                okButtonProps={{ danger: true }}
                disabled={!mutationAllowed}
                onConfirm={handleDisconnectOAuth}
              >
                <Button
                  type="default"
                  danger
                  loading={disconnectingOAuth}
                  disabled={!mutationAllowed}
                >
                  {uiText('Disconnect OAuth')}
                </Button>
              </Popconfirm>
            )}
            {isRemoteTransport && (
              <Button
                type="default"
                icon={<ApiOutlined />}
                onClick={onTestConnection}
                loading={testing}
                disabled={
                  !oauthStartAllowed ||
                  !onTestConnection ||
                  saving ||
                  ((!!serverId || authType === 'oauth') && missingRequiredFields.length > 0)
                }
              >
                {testing
                  ? uiText('Testing...')
                  : serverId || authType === 'oauth'
                    ? uiText('Save & Test Connection')
                    : uiText('Test Connection')}
              </Button>
            )}
          </Space>
        </Form.Item>
      )}

      {authTestNotice && (
        <CompactNotice
          {...authTestNotice}
          role={authTestNotice.type === 'error' ? 'alert' : 'status'}
          style={{ marginBottom: 16 }}
        />
      )}

      {/* Test connection result alerts (shown directly under the action buttons) */}
      {testResult?.success && (
        <div style={{ marginBottom: 16 }}>
          <Alert
            type="success"
            title={uiText(
              'Connected: {0} tools, {1} resources, {2} prompts',
              testResult.capabilities.tools,
              testResult.capabilities.resources,
              testResult.capabilities.prompts
            )}
            showIcon
            style={{ marginBottom: 8 }}
          />
          {!!testResult.metadata?.descriptions_truncated && (
            <Alert
              type="info"
              showIcon
              title={uiText(
                "{0} provider description(s) shortened to Agor's safe metadata budget",
                testResult.metadata.descriptions_truncated
              )}
              style={{ marginBottom: 8 }}
            />
          )}
          {testResult.tools && testResult.tools.length > 0 && (
            <div style={{ marginTop: 8 }}>
              <Typography.Text
                type="secondary"
                style={{ fontSize: 12, display: 'block', marginBottom: 4 }}
              >
                {uiText('Tools:')}
              </Typography.Text>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>
                {testResult.tools.map((tool) => (
                  <Tooltip
                    key={tool.name}
                    title={tool.description || uiText('No description')}
                    placement="top"
                  >
                    <Tag color="blue" style={{ marginBottom: 4, cursor: 'help' }}>
                      {tool.name}
                    </Tag>
                  </Tooltip>
                ))}
              </div>
            </div>
          )}
          {testResult.resources && testResult.resources.length > 0 && (
            <div style={{ marginTop: 8 }}>
              <Typography.Text
                type="secondary"
                style={{ fontSize: 12, display: 'block', marginBottom: 4 }}
              >
                {uiText('Resources:')}
              </Typography.Text>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>
                {testResult.resources.map((resource) => (
                  <Tooltip
                    key={resource.uri}
                    title={
                      <div>
                        <div>{resource.uri}</div>
                        {resource.mimeType && (
                          <div style={{ opacity: 0.7, fontSize: 11 }}>{resource.mimeType}</div>
                        )}
                      </div>
                    }
                    placement="top"
                  >
                    <Tag color="cyan" style={{ marginBottom: 4, cursor: 'help' }}>
                      {resource.name}
                    </Tag>
                  </Tooltip>
                ))}
              </div>
            </div>
          )}
          {testResult.prompts && testResult.prompts.length > 0 && (
            <div style={{ marginTop: 8 }}>
              <Typography.Text
                type="secondary"
                style={{ fontSize: 12, display: 'block', marginBottom: 4 }}
              >
                {uiText('Prompts:')}
              </Typography.Text>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>
                {testResult.prompts.map((prompt) => (
                  <Tooltip
                    key={prompt.name}
                    title={prompt.description || uiText('No description')}
                    placement="top"
                  >
                    <Tag color="purple" style={{ marginBottom: 4, cursor: 'help' }}>
                      {prompt.name}
                    </Tag>
                  </Tooltip>
                ))}
              </div>
            </div>
          )}
        </div>
      )}

      {testResult && !testResult.success && (
        <Alert
          type="error"
          title={uiText('Connection failed')}
          description={testResult.error}
          showIcon
          style={{ marginBottom: 16 }}
        />
      )}

      {oauthFailure && <MCPOAuthRecoveryAlert failure={oauthFailure} />}

      {/* Advanced — long tail of OAuth endpoints that are normally
          auto-discovered. Collapsed by default; a dot on the header
          signals that one or more values have been customized. */}
      {showAdvancedSection && (
        <Collapse
          ghost
          activeKey={oauthAdvancedOpen ? ['advanced-oauth'] : []}
          onChange={(activeKey) => {
            setOauthAdvancedOpen(
              Array.isArray(activeKey)
                ? activeKey.includes('advanced-oauth')
                : activeKey === 'advanced-oauth'
            );
          }}
          // Keep panel children mounted when collapsed so Form.Items inside
          // don't lose their values (and Form.useWatch keeps reporting them).
          destroyOnHidden={false}
          expandIcon={({ isActive }) => <DownOutlined rotate={isActive ? 180 : 0} />}
          items={[
            {
              key: 'advanced-oauth',
              // Force-render the panel so Form.Items inside (e.g. oauth_mode
              // with initialValue="per_user") register and apply their
              // defaults even when the user never expands the section.
              forceRender: true,
              label: (
                <Space size={8}>
                  <Typography.Text strong>{uiText('Advanced — OAuth settings')}</Typography.Text>
                  <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                    {uiText('(auto-discovered when blank)')}
                  </Typography.Text>
                  {hasCustomizedAdvanced && (
                    <Tooltip title={uiText('Customized — one or more values overridden')}>
                      <Badge color="orange" />
                    </Tooltip>
                  )}
                </Space>
              ),
              children: (
                <>
                  <Alert
                    title={uiText('OAuth defaults are usually fine')}
                    description={
                      <ul style={{ margin: 0, paddingLeft: 20, fontSize: 12 }}>
                        <li>
                          {managedOAuthCompatibilityMode
                            ? uiText(
                                "The current Catalog entry manages this server's {0} discovery policy.",
                                managedOAuthCompatibilityMode === 'marketplace'
                                  ? 'interoperability'
                                  : 'strict'
                              )
                            : uiText('Strict MCP OAuth discovery is enabled by default.')}{' '}
                          {uiText(
                            'Protected-resource binding, PKCE S256, and issuer checks remain enabled.'
                          )}
                        </li>
                        <li>
                          {uiText(
                            'Set Client ID / Client Secret only for servers that require a pre-registered OAuth app.'
                          )}
                        </li>
                        <li>
                          {uiText(
                            "Override the URLs only if the server doesn't expose a discovery document or you need a non-default endpoint."
                          )}
                        </li>
                      </ul>
                    }
                    type="info"
                    showIcon
                    style={{ marginBottom: 16 }}
                  />
                  <Form.Item
                    label={uiText('Client ID')}
                    name="oauth_client_id"
                    tooltip={uiText(
                      'Register an OAuth app with the provider and paste its client ID. Otherwise Agor can use a registration endpoint advertised by the provider.'
                    )}
                  >
                    <Input
                      placeholder={uiText('Enter client ID or {{ user.env.OAUTH_CLIENT_ID }}')}
                      allowClear
                    />
                  </Form.Item>
                  <Form.Item
                    label={uiText('Dynamic Client Registration')}
                    name="oauth_dcr_mode"
                    initialValue="advertised"
                    tooltip={uiText(
                      'Advertised registration uses only validated provider metadata. Legacy fallback additionally guesses an issuer-relative /register endpoint.'
                    )}
                  >
                    <Select>
                      <Select.Option value="advertised">
                        {uiText('Advertised endpoint (recommended)')}
                      </Select.Option>
                      <Select.Option value="disabled">
                        {uiText('Disabled — pre-registered client')}
                      </Select.Option>
                      <Select.Option value="fallback">
                        {uiText('Legacy /register fallback')}
                      </Select.Option>
                    </Select>
                  </Form.Item>
                  <Form.Item
                    label={uiText('OAuth Compatibility')}
                    name="oauth_compatibility_mode"
                    initialValue="strict"
                    tooltip={
                      managedOAuthCompatibilityMode
                        ? uiText(
                            'This effective policy is managed by the current curated Catalog entry. Editing the endpoint or authentication configuration makes that catalog policy stop applying.'
                          )
                        : uiText(
                            'Legacy mode narrowly permits older discovery and metadata deviations. It never relaxes outbound network protections.'
                          )
                    }
                  >
                    <Select disabled={!!managedOAuthCompatibilityMode}>
                      {managedOAuthCompatibilityMode === 'marketplace' && (
                        <Select.Option value="marketplace">
                          {uiText('Catalog compatibility (managed)')}
                        </Select.Option>
                      )}
                      <Select.Option value="strict">
                        {uiText('Strict current MCP OAuth')}
                        {managedOAuthCompatibilityMode === 'strict'
                          ? uiText(' (catalog managed)')
                          : ''}
                      </Select.Option>
                      <Select.Option value="legacy">
                        {uiText('Legacy provider compatibility')}
                      </Select.Option>
                    </Select>
                  </Form.Item>
                  <Form.Item
                    label={uiText('Client Secret')}
                    name="oauth_client_secret"
                    tooltip={uiText(
                      'Required for servers that use confidential clients. The secret is sent via HTTP Basic Auth during token exchange.'
                    )}
                    extra={savedSecretExtra('oauth_client_secret')}
                  >
                    <Input.Password
                      placeholder={uiText(
                        'Enter client secret or {{ user.env.OAUTH_CLIENT_SECRET }}'
                      )}
                      allowClear
                      onChange={() => form.setFieldValue('oauth_client_secret_clear', false)}
                    />
                  </Form.Item>
                  <Form.Item
                    label={uiText('OAuth credential mode')}
                    name="oauth_mode"
                    initialValue="per_user"
                    tooltip={uiText(
                      'Separate from configuration ownership. Per User: each user signs in separately. Shared: one account is used by everyone with access to this server (admin-managed).'
                    )}
                    extra={uiText(
                      'This setting controls whose provider account is used, not who owns the server configuration.'
                    )}
                  >
                    <Select>
                      <Select.Option value="per_user">
                        {uiText('Per User (each user authenticates) - Recommended')}
                      </Select.Option>
                      <Select.Option value="shared">
                        {uiText('Shared (single token for all users)')}
                      </Select.Option>
                    </Select>
                  </Form.Item>
                  <Form.Item
                    label={uiText('Authorization URL')}
                    name="oauth_authorization_url"
                    tooltip={uiText(
                      'OAuth authorization endpoint for browser-based login. Leave empty for auto-discovery (RFC 8414).'
                    )}
                  >
                    <Input placeholder="https://auth.example.com/oauth/authorize" allowClear />
                  </Form.Item>
                  <Form.Item
                    label={uiText('Token URL')}
                    name="oauth_token_url"
                    tooltip={uiText(
                      'OAuth token endpoint. Leave empty for auto-discovery (OAuth 2.1 RFC 9728)'
                    )}
                  >
                    <Input
                      placeholder={uiText('Auto-detect or {{ user.env.OAUTH_TOKEN_URL }}')}
                      allowClear
                    />
                  </Form.Item>
                  <Form.Item
                    label={uiText('Scope')}
                    name="oauth_scope"
                    tooltip={uiText("Optional: OAuth scopes (space-separated, e.g., 'read write')")}
                  >
                    <Input placeholder={uiText('Leave empty or specify scopes')} allowClear />
                  </Form.Item>
                  <Form.Item
                    label={uiText('Grant Type')}
                    name="oauth_grant_type"
                    initialValue="client_credentials"
                    tooltip={uiText(
                      'OAuth grant type for Client Credentials flow. OAuth 2.1 auto-discovery uses Authorization Code with PKCE instead.'
                    )}
                  >
                    <Select disabled>
                      <Select.Option value="client_credentials">
                        {uiText('Client Credentials')}
                      </Select.Option>
                    </Select>
                  </Form.Item>
                </>
              ),
            },
          ]}
        />
      )}
    </>
  );

  const collapseItems = [
    {
      key: 'basic',
      label: <Typography.Text strong>{uiText('Basic Information')}</Typography.Text>,
      children: basicChildren,
    },
    {
      key: 'connection',
      label: <Typography.Text strong>{uiText('Connection')}</Typography.Text>,
      children: connectionChildren,
    },
    {
      key: 'advanced-config',
      forceRender: true,
      label: (
        <Space size={8}>
          <Typography.Text strong>{uiText('Advanced Configuration')}</Typography.Text>
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            {uiText('(headers and environment variables)')}
          </Typography.Text>
          {(hasHeadersConfigured || hasEnvConfigured) && (
            <Tooltip title={uiText('Advanced configuration set')}>
              <Badge color="orange" />
            </Tooltip>
          )}
        </Space>
      ),
      children: (
        <>
          {isRemoteTransport && (
            <Form.Item
              label={uiText('Custom HTTP Headers')}
              name="headers"
              tooltip={uiText(
                'JSON object of additional headers for HTTP/SSE transports. Values support templates like {{ user.env.DATADOG_API_KEY }}. Authorization is configured via Auth Type, not here.'
              )}
              rules={[
                {
                  validator: async (_, value) => {
                    const error = validateHeadersJSON(value);
                    if (error) throw new Error(error);
                  },
                },
              ]}
            >
              <TextArea
                placeholder='{"DD-API-KEY": "{{ user.env.DATADOG_API_KEY }}", "X-Datadog-Parent-Org-Id": "123"}'
                rows={3}
              />
            </Form.Item>
          )}

          <Form.Item
            label={uiText('Environment Variables')}
            name="env"
            rules={[
              {
                validator: async (_, value) => {
                  const error = validateEnvJSON(value);
                  if (error) throw new Error(error);
                },
              },
            ]}
            tooltip={uiText(
              'JSON object of environment variables. Values support templates like {{ user.env.VAR_NAME }}'
            )}
          >
            <TextArea
              placeholder='{"GITHUB_TOKEN": "{{ user.env.GITHUB_TOKEN }}", "ALLOWED_PATHS": "/path"}'
              rows={3}
            />
          </Form.Item>
        </>
      ),
    },
  ];

  return (
    <>
      <Collapse
        ghost
        // Keep panel children mounted when collapsed so Form.Items inside
        // don't lose their values (and Form.useWatch keeps reporting them).
        destroyOnHidden={false}
        defaultActiveKey={['basic', 'connection']}
        expandIcon={({ isActive }) => <DownOutlined rotate={isActive ? 180 : 0} />}
        items={collapseItems}
      />

      {/* OAuth waiting modal - closes automatically when daemon receives the callback */}
      <Modal
        title={uiText('OAuth Authentication')}
        open={oauthCallbackModalVisible}
        onCancel={cancelOAuthWait}
        footer={[
          <Button key="cancel" onClick={cancelOAuthWait}>
            {uiText('Cancel')}
          </Button>,
        ]}
      >
        <Space orientation="vertical" style={{ width: '100%' }}>
          <Typography.Paragraph>
            {uiText('Waiting for authentication to complete in the browser tab...')}
          </Typography.Paragraph>
          <Typography.Paragraph>
            {uiText('This dialog will close automatically once sign-in is complete.')}
          </Typography.Paragraph>
        </Space>
      </Modal>
    </>
  );
};
