import { uiText } from '../../i18n';
import { ToolBetaBadge } from '../ToolIcon/ToolBetaBadge';
/**
 * Detail view for one catalog entry, and the only place a connect starts.
 *
 * Consent is implied: a one-line access summary sits directly above Connect,
 * so pressing it is informed, and the full statement stays one click away
 * under "What this can access" (collapsed by default).
 */

import type {
  AgenticToolName,
  Branch,
  BranchID,
  MCPCatalogCredentialRequirement,
  MCPCatalogEntry,
  MCPCatalogReadiness,
  MCPCatalogSharing,
} from '@agor/core/types';
import { getTeammateConfig } from '@agor-live/client';
import {
  CheckCircleFilled,
  ClockCircleOutlined,
  SafetyCertificateOutlined,
  ThunderboltOutlined,
} from '@ant-design/icons';
import {
  Alert,
  Button,
  Descriptions,
  Flex,
  Form,
  Input,
  Radio,
  Select,
  Space,
  Tag,
  Typography,
  theme,
} from 'antd';
import { type ReactNode, useEffect, useId, useMemo, useRef, useState } from 'react';
import { VISUALLY_HIDDEN_STYLE } from '../../utils/accessibility';
import type { ActionErrorCopy } from '../../utils/connectionErrors';
import { AVAILABLE_AGENTS } from '../AgentSelectionGrid/availableAgents';
import { ActionErrorNotice } from '../CompactNotice';
import {
  canAddMcpServer,
  canAddSharedMcpServer,
  canUseExistingMcpServer,
  explainAddRestriction,
  type MCPServerCapabilityContext,
} from '../MCPServer/memberPolicy';
import { CatalogDetailSection } from './CatalogDetailSection';
import { CatalogDrawer } from './CatalogDrawer';
import { CatalogEntryAvatar } from './CatalogEntryAvatar';
import {
  accessSummary,
  capabilityLabel,
  catalogAuthenticationDetail,
  connectStatus,
  entryTitle,
} from './catalogPresentation';
import { type MarketplaceOAuthPopup, openMarketplaceOAuthPopup } from './marketplaceOAuthPopup';

const { Title, Paragraph, Text, Link } = Typography;

const DEFAULT_AGENT: AgenticToolName = 'claude-code';

const AGENT_OPTIONS = AVAILABLE_AGENTS.map((agent) => ({
  label: (
    <Space>
      <span>{agent.name}</span>
      <ToolBetaBadge tool={agent.id as AgenticToolName} />
    </Space>
  ),
  value: agent.id,
}));

const FALLBACK_DISCLOSURE = uiText(
  'This server has published no access statement. Anything it exposes becomes available to the agent in the session you connect it to.'
);

export interface CatalogDetailDrawerProps {
  /** Same auth presentation, different terminal action; never inferred from routing. */
  mode?: 'catalog' | 'handoff';
  /** Where a `handoff`-mode drawer returns to, as read in its copy. */
  returnTarget?: string;
  onRetryConnection?: () => void;
  /** Authenticated identity that owns consent, selections, and pasted credentials. */
  identityKey: string | null;
  entry: MCPCatalogEntry | null;
  open: boolean;
  /** In-place loading/error content before an entry resolves; the drawer stays mounted. */
  emptyContent?: ReactNode;
  onClose: () => void;
  /** Restore focus to the catalog trigger after the drawer has actually closed. */
  onAfterOpenChange?: (open: boolean) => void;
  teammates: Branch[];
  teammatesLoading: boolean;
  teammatesError: string | null;
  defaultTeammateId: BranchID | null;
  connecting: boolean;
  startingSession: boolean;
  startSessionError: string | null;
  connectError: ActionErrorCopy | null;
  /**
   * What the live endpoint said it wanted, if a previous connect was refused
   * over the bearer access token. Overrides the entry's `auth_type` for deciding whether
   * the field is shown and required.
   *
   * The entry is a record of what was true when `curated.yaml` was last edited;
   * this is what the endpoint answered seconds ago. Where they disagree the
   * endpoint is right, and the form has to follow it — otherwise a stale entry
   * leaves the user holding a button that submits something the daemon will
   * refuse every time.
   */
  credentialRequirement?: MCPCatalogCredentialRequirement | null;
  /**
   * Connecting installs an MCP server, so the same server-provided capability
   * that gates Settings must gate this action too. Catalog browsing itself
   * remains available to every authenticated role.
   */
  connectCapability: MCPServerCapabilityContext;
  /** The policy read has not landed; fail closed without claiming a policy value. */
  policyPending: boolean;
  policyPendingHint: string;
  sharing?: MCPCatalogSharing;
  onSharingChange?: (sharing: MCPCatalogSharing) => void;
  readiness?: MCPCatalogReadiness | null;
  readinessLoading?: boolean;
  readinessError?: string | null;
  success?: {
    catalogKey: string;
    serverId: string;
    starterPrompt?: string;
    authentication: 'ready' | 'action_required' | 'pending' | 'failed' | 'unknown';
    reusedExistingServer: boolean;
  } | null;
  onKeepBrowsing?: () => void;
  onBeginSessionSetup?: () => void;
  onStartSession?: (input: { teammateBranchId: BranchID; agenticTool: AgenticToolName }) => void;
  /** Continue surprise OAuth from a fresh direct user gesture. */
  onContinueOAuth?: (popup: MarketplaceOAuthPopup) => void;
  /**
   * `bearerToken` is present only for an entry that asks for one, and is the only
   * thing this drawer sends that the user typed. Everything else about the
   * server — where it is, how it is reached, what kind of credential it takes —
   * is the catalog's, resolved on the daemon from `catalog_key`.
   */
  onConnect: (input: {
    bearerToken?: string;
    /** Values for the entry's declared `credentials.fields`, keyed by field key. */
    credentialFields?: Record<string, string>;
    oauthClient?: { client_id: string; client_secret?: string };
    oauthPopup?: MarketplaceOAuthPopup;
  }) => void;
}

const CatalogDetailDrawerForIdentity: React.FC<CatalogDetailDrawerProps> = ({
  identityKey: _identityKey,
  mode = 'catalog',
  returnTarget = uiText('the conversation'),
  onRetryConnection,
  entry,
  open,
  onClose,
  emptyContent,
  onAfterOpenChange,
  teammates,
  teammatesLoading,
  teammatesError,
  defaultTeammateId,
  connecting,
  startingSession,
  startSessionError,
  connectError,
  credentialRequirement,
  connectCapability,
  policyPending,
  policyPendingHint,
  sharing = 'private',
  onSharingChange,
  readiness,
  readinessLoading = false,
  readinessError = null,
  success = null,
  onKeepBrowsing,
  onBeginSessionSetup,
  onStartSession,
  onContinueOAuth,
  onConnect,
}) => {
  const { token } = theme.useToken();
  const handoff = mode === 'handoff';
  const titleId = useId();
  const successActionRef = useRef<HTMLButtonElement | null>(null);
  const [teammateId, setTeammateId] = useState<BranchID | undefined>();
  const [agenticTool, setAgenticTool] = useState<AgenticToolName>(DEFAULT_AGENT);
  const [showSessionSetup, setShowSessionSetup] = useState(false);

  const entryId = entry?.name;

  const teammateOptions = useMemo(
    () =>
      teammates.map((teammate) => ({
        label: getTeammateConfig(teammate)?.displayName ?? teammate.name,
        value: teammate.branch_id,
      })),
    [teammates]
  );

  useEffect(() => {
    if (teammateId && teammateOptions.some((option) => option.value === teammateId)) return;
    const preferred =
      defaultTeammateId && teammateOptions.some((option) => option.value === defaultTeammateId)
        ? (defaultTeammateId as BranchID)
        : teammateOptions[0]?.value;
    setTeammateId(preferred);
  }, [teammateOptions, defaultTeammateId, teammateId]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: switching entry/install resets staged setup
  useEffect(() => setShowSessionSetup(false), [entryId, success?.serverId]);

  useEffect(() => {
    if (!open || !success) return;
    // The Connect button is removed when the success panel replaces the form.
    // Defer until that commit and rc-drawer's own focus bookkeeping settle, so
    // focus lands on the truthful next step instead of falling back to body.
    const timer = window.setTimeout(() => successActionRef.current?.focus(), 0);
    return () => window.clearTimeout(timer);
  }, [open, success]);

  const title = entry ? entryTitle(entry) : '';
  const connect = entry ? connectStatus(entry) : undefined;
  const oauthPresentation = {
    readiness: 'sign-in' as const,
    label: uiText('Connect with {0}', title || 'provider'),
    detail: uiText('Sign in with your own account in a separate secure window.'),
  };
  const readinessPresentation = (() => {
    switch (readiness?.state) {
      case 'no_auth':
        return {
          readiness: 'unchecked' as const,
          label: uiText('No account expected'),
          detail: uiText(
            'Catalog and saved connection data indicate no account is needed. Agor checks the endpoint when you connect.'
          ),
        };
      case 'bearer_required': {
        const credentialName =
          entry?.credentials?.label?.trim().toLocaleLowerCase() ?? uiText('bearer access token');
        return {
          readiness: 'api-key' as const,
          label: uiText('Use your {0}', credentialName),
          detail: uiText(
            'Verify the {0} from your own account before the server is added.',
            credentialName
          ),
        };
      }
      case 'oauth_required':
        return oauthPresentation;
      case 'installed_ready':
        return {
          readiness: 'ready' as const,
          label: uiText('Ready to use'),
          detail: handoff
            ? uiText('Your existing connection is ready for {0}.', returnTarget)
            : uiText('Your existing connection can be used in a new session.'),
        };
      case 'reusable_oauth':
        return {
          readiness: 'ready' as const,
          label: uiText('Existing sign-in available'),
          detail: handoff
            ? uiText('Reuse your existing connection without signing in again.')
            : uiText('Reuse your existing connection in a new session without signing in again.'),
        };
      default:
        // Sharing refreshes must clear readiness, not the current entry's
        // provider copy. Derive it afresh; never retain a previous reuse grant.
        return connect?.readiness === 'sign-in' ? oauthPresentation : connect;
    }
  })();
  const advisoryStatus = connect?.readiness === 'blocked' ? connect : readinessPresentation;
  const runtimeStatus = (() => {
    switch (credentialRequirement) {
      case 'required':
        return {
          readiness: 'api-key',
          label: uiText('Needs a bearer access token'),
          detail: uiText('This endpoint requires the reviewed bearer-token scheme.'),
        } as const;
      case 'oauth':
        return {
          readiness: 'sign-in',
          label: uiText('Connect with {0}', title || 'provider'),
          detail: uiText(
            'The endpoint now requires OAuth. Connecting opens the provider sign-in automatically in a secure popup.'
          ),
        } as const;
      case 'not_accepted':
        return {
          readiness: 'ready',
          label: uiText('No account needed'),
          detail: uiText('The endpoint is currently open and will not accept a pasted token.'),
        } as const;
      case 'unsupported':
        return {
          readiness: 'blocked',
          label: uiText('Credential scheme not supported'),
          detail: uiText(
            'This endpoint requires credentials, but Catalog has no reviewed prescription for how to send them.'
          ),
        } as const;
      default:
        return advisoryStatus;
    }
  })();
  const blockedReason = runtimeStatus?.readiness === 'blocked' ? runtimeStatus.detail : undefined;
  const disclosure = entry?.permission_disclosure ?? FALLBACK_DISCLOSURE;

  // Keyed by entry: a bare string would survive switching entries in an open drawer, leaving one
  // vendor's key sitting in the field for a connect to another vendor's
  // endpoint. Pairing it with the entry it was typed for means the field is
  // empty for any entry it was not.
  // The token and any extra credential fields the entry declares are one
  // credential, held and discarded together.
  const [pastedKey, setPastedKey] = useState<{
    entryId: string;
    value: string;
    fields?: Record<string, string>;
  } | null>(null);
  const [popupBlocked, setPopupBlocked] = useState(false);
  const [appCredentials, setAppCredentials] = useState<{
    entryId: string;
    client_id: string;
    client_secret: string;
  } | null>(null);
  const configuredApp = entry?.oauth?.configured_client;
  const appFields = appCredentials?.entryId === entryId ? appCredentials : null;
  useEffect(() => {
    setAppCredentials((held) =>
      open && !success && configuredApp && held?.entryId === entryId ? held : null
    );
  }, [open, success, configuredApp, entryId]);

  // The endpoint's answer beats the catalog file's claim. `auth_type` decides
  // what the card promises before anything is dialled, which is all it can do;
  // once a connect has actually been refused, the daemon has told us what the
  // server asked for at that moment, and that is the thing to build the form
  // from. Absent — the ordinary case, including every first attempt — the entry
  // decides as before.
  const needsApiKey = runtimeStatus?.readiness === 'api-key';
  const keyField = pastedKey !== null && pastedKey.entryId === entryId ? pastedKey.value : '';
  const bearerToken = keyField.trim();
  const credentialFieldDefs = entry?.credentials?.fields ?? [];
  // "Bearer" is only accurate for the default recipe; a vendor scheme
  // (`Authorization: Token`, `api-key:`) is named by its own label.
  const tokenNoun =
    entry?.credentials?.header || entry?.credentials?.prefix
      ? (entry.credentials.label?.trim() ?? uiText('API key'))
      : uiText('bearer access token');
  const heldFields =
    pastedKey !== null && pastedKey.entryId === entryId ? pastedKey.fields : undefined;
  const credentialFields = Object.fromEntries(
    credentialFieldDefs.map((field) => [field.key, heldFields?.[field.key]?.trim() ?? ''])
  );
  const credentialFieldsComplete = Object.values(credentialFields).every(Boolean);

  // Discard the key when the interaction that needed it ends — the drawer
  // closing, or a different entry being shown.
  //
  // The keying above decides what renders; this decides what is held. They are
  // not the same question, and answering only the first left a secret in React
  // state for the rest of the page's life. `destroyOnHidden` does not cover it:
  // it unmounts the drawer's *contents* — the `Input.Password` and its reveal
  // toggle — while this component stays mounted for as long as the Marketplace
  // is open, so a key pasted and then abandoned came back, visible, on
  // reopening the same entry.
  //
  // A successful connect now keeps the drawer open to show the next step, so it
  // must clear the key explicitly. A failed one deliberately does not: a user
  // who mistyped one character should not have to find the key again to correct
  // it — unless the endpoint has just said it wants no key at all, which ends
  // the need for that particular secret as surely as closing the drawer does.
  // Hiding the field while still holding what was typed in it would be the
  // retention bug again, one state further along.
  useEffect(() => {
    setPastedKey((held) =>
      open && !success && needsApiKey && held !== null && held.entryId === entryId ? held : null
    );
  }, [open, entryId, needsApiKey, success]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: both interaction boundaries clear a prior popup refusal
  useEffect(() => setPopupBlocked(false), [open, entryId]);

  const canShare = canAddSharedMcpServer(connectCapability);
  const canUseShared =
    !policyPending &&
    !readinessLoading &&
    !readinessError &&
    readiness?.shared_configuration_available === true &&
    canUseExistingMcpServer(connectCapability);
  const reusable =
    !readinessLoading &&
    !readinessError &&
    (readiness?.state === 'installed_ready' ||
      readiness?.state === 'reusable_oauth' ||
      readiness?.reusable_configuration === true);
  const policyRefusal = policyPending
    ? policyPendingHint
    : (
          sharing === 'shared'
            ? canShare || canUseShared
            : canAddMcpServer(connectCapability) ||
              (reusable && canUseExistingMcpServer(connectCapability))
        )
      ? undefined
      : sharing === 'shared' && canUseExistingMcpServer(connectCapability)
        ? readinessLoading
          ? uiText('Checking whether an existing shared installation is available…')
          : readinessError
            ? uiText(
                'Existing shared availability could not be verified. Reopen Catalog to try again.'
              )
            : uiText(
                'No eligible shared installation is available. You cannot publish or repair shared configuration under the current policy. Choose Private if allowed, or ask an admin.'
              )
        : canUseShared
          ? uiText('Choose Use existing shared to connect without adding a private server.')
          : explainAddRestriction(connectCapability);
  // An existing shared install already carries its OAuth app; only whoever
  // creates an install enters the app credentials.
  const reusesSharedApp = Boolean(
    configuredApp && sharing === 'shared' && readiness?.shared_configuration_available
  );
  const appForm = configuredApp && !reusesSharedApp ? configuredApp : undefined;
  const canConnect = Boolean(
    entryId !== undefined &&
      !(sharing === 'shared' && needsApiKey) &&
      !blockedReason &&
      !policyRefusal &&
      !connecting &&
      (!needsApiKey || (bearerToken && credentialFieldsComplete)) &&
      (!appForm ||
        (readiness?.catalog_key === entryId &&
          readiness.redirect_uri &&
          appFields?.client_id.trim() &&
          (!appForm.secret_required || appFields?.client_secret)))
  );
  const connectDisabledReason = connecting
    ? uiText('Connection in progress.')
    : needsApiKey && !bearerToken
      ? uiText('Enter your {0} {1} to continue.', title, tokenNoun)
      : needsApiKey && !credentialFieldsComplete
        ? uiText('Enter every {0} credential field to continue.', title)
        : undefined;

  return (
    <CatalogDrawer
      aria-labelledby={titleId}
      open={open}
      onClose={onClose}
      afterOpenChange={onAfterOpenChange}
      title={
        entry ? (
          <Space id={titleId} align="center" size={token.marginSM}>
            <CatalogEntryAvatar iconUrl={entry.icon_url} title={title} />
            <Flex vertical style={{ minWidth: 0 }}>
              <Text strong ellipsis>
                {title}
              </Text>
              <Text type="secondary" style={{ fontSize: token.fontSizeSM }} ellipsis>
                {entry.name}
              </Text>
            </Flex>
          </Space>
        ) : (
          <span id={titleId}>{uiText('Catalog')}</span>
        )
      }
    >
      {entry ? (
        <>
          <span role="status" aria-live="polite" aria-atomic="true" style={VISUALLY_HIDDEN_STYLE}>
            {success?.authentication === 'ready'
              ? uiText('Connection status: Connected and ready.')
              : success?.authentication === 'action_required'
                ? uiText('Connection status: Continue to the provider to sign in.')
                : success?.authentication === 'failed'
                  ? uiText('Connection status: Sign-in not completed.')
                  : success?.authentication === 'unknown'
                    ? uiText('Connection status: Sign-in needs verification.')
                    : success?.authentication === 'pending'
                      ? uiText('Connection status: Sign-in pending.')
                      : ''}
          </span>
          <div>
            <Title level={4} style={{ marginTop: 0, marginBottom: token.marginXXS }}>
              {entry.benefit}
            </Title>
            {entry.description && (
              <Paragraph type="secondary" style={{ marginBottom: 0 }}>
                {entry.description}
              </Paragraph>
            )}
          </div>

          {entry.website_url && (
            <Link href={entry.website_url} target="_blank" rel="noopener noreferrer">
              {uiText('Website')}
            </Link>
          )}

          {entry.capabilities.length > 0 && (
            <div>
              <Text strong>{uiText('What you can do')}</Text>
              <Space
                size={[token.marginXXS, token.marginXXS]}
                wrap
                style={{ marginTop: token.marginXS }}
              >
                {entry.capabilities.map((capability) => (
                  <Tag key={capability} color="processing" style={{ marginInlineEnd: 0 }}>
                    {capabilityLabel(capability)}
                  </Tag>
                ))}
              </Space>
            </div>
          )}

          {success ? (
            <Flex
              vertical
              align="center"
              gap={token.marginSM}
              style={{
                padding: `${token.paddingLG}px ${token.padding}px`,
                borderRadius: token.borderRadiusLG,
                background: token.colorFillQuaternary,
                textAlign: 'center',
              }}
            >
              {handoff && success.authentication !== 'ready' ? (
                <ClockCircleOutlined
                  aria-hidden
                  style={{ color: token.colorWarning, fontSize: token.fontSizeHeading2 }}
                />
              ) : (
                <CheckCircleFilled
                  aria-hidden
                  style={{ color: token.colorSuccess, fontSize: token.fontSizeHeading2 }}
                />
              )}
              <div>
                <Title level={4} style={{ margin: 0 }}>
                  {handoff
                    ? success.authentication === 'ready'
                      ? uiText('Connected and ready')
                      : success.authentication === 'pending'
                        ? uiText('Sign-in pending')
                        : success.authentication === 'failed'
                          ? uiText('Sign-in not completed')
                          : success.authentication === 'unknown'
                            ? uiText('Sign-in needs verification')
                            : uiText('Continue sign-in')
                    : uiText('Added to My Servers')}
                </Title>
                <Paragraph type="secondary" style={{ margin: `${token.marginXXS}px 0 0` }}>
                  {handoff
                    ? success.authentication === 'ready'
                      ? uiText('{0} is connected. Return to {1} to continue.', title, returnTarget)
                      : success.authentication === 'pending'
                        ? uiText(
                            'Finish sign-in in the provider window. This drawer will confirm your connection.'
                          )
                        : success.authentication === 'action_required'
                          ? uiText('Continue to the provider to complete sign-in.')
                          : uiText(
                              'Sign-in was not confirmed. Retry here or return to {0} and connect later.',
                              returnTarget
                            )
                    : success.authentication === 'ready'
                      ? uiText(
                          '{0} is ready. Start a session now or keep browsing the MCP Catalog.',
                          title
                        )
                      : success.authentication === 'action_required'
                        ? uiText(
                            '{0} was added. Continue sign-in now, or start a session and finish connecting later.',
                            title
                          )
                        : success.authentication === 'pending'
                          ? uiText(
                              '{0} was added. Finish sign-in in the provider window while you choose what to do next.',
                              title
                            )
                          : success.authentication === 'failed'
                            ? uiText(
                                '{0} was added, but sign-in did not finish. You can retry from My Servers.',
                                title
                              )
                            : uiText(
                                '{0} was added. Agor could not verify the final sign-in result; check My Servers when ready.',
                                title
                              )}
                </Paragraph>
              </div>

              {success.authentication === 'action_required' && (
                <Button
                  loading={connecting}
                  disabled={!onContinueOAuth}
                  onClick={() => {
                    if (!onContinueOAuth) return;
                    const opened = openMarketplaceOAuthPopup();
                    if (!opened) {
                      setPopupBlocked(true);
                      return;
                    }
                    setPopupBlocked(false);
                    onContinueOAuth(opened);
                  }}
                >
                  {uiText('Continue sign-in')}
                </Button>
              )}

              {success.reusedExistingServer && (
                <Text type="secondary" style={{ fontSize: token.fontSizeSM }}>
                  {uiText('Your existing connection was reused; no duplicate server was added.')}
                </Text>
              )}

              {handoff ? (
                <Flex gap={token.marginXS} wrap justify="center">
                  {['failed', 'unknown'].includes(success.authentication) && (
                    <Button onClick={onRetryConnection} disabled={connecting}>
                      {uiText('Retry sign-in')}
                    </Button>
                  )}
                  <Button ref={successActionRef} type="primary" onClick={onKeepBrowsing}>
                    {uiText('Return to')} {returnTarget}
                  </Button>
                </Flex>
              ) : showSessionSetup ? (
                <Flex vertical gap={token.marginSM} style={{ width: '100%', textAlign: 'start' }}>
                  <Form layout="vertical" component="div">
                    <Form.Item label={uiText('Teammate')} style={{ marginBottom: token.marginSM }}>
                      <Select<BranchID>
                        aria-label={uiText('Teammate')}
                        showSearch
                        optionFilterProp="label"
                        loading={teammatesLoading}
                        value={teammateId}
                        onChange={setTeammateId}
                        options={teammateOptions}
                        placeholder={
                          teammatesLoading
                            ? uiText('Loading teammates…')
                            : uiText('Select a teammate')
                        }
                        notFoundContent={
                          teammatesLoading
                            ? uiText('Loading teammates…')
                            : uiText('No eligible teammates')
                        }
                      />
                    </Form.Item>
                    <Form.Item label={uiText('Agent tool')} style={{ marginBottom: 0 }}>
                      <Select<AgenticToolName>
                        aria-label={uiText('Agent tool')}
                        value={agenticTool}
                        onChange={setAgenticTool}
                        options={AGENT_OPTIONS}
                      />
                    </Form.Item>
                  </Form>
                  {teammatesError && <Alert type="error" showIcon title={teammatesError} />}
                  {startSessionError && <Alert type="error" showIcon title={startSessionError} />}
                  {!teammatesLoading && !teammatesError && teammates.length === 0 && (
                    <Text type="secondary">
                      {uiText('No active teammate is available for a new session.')}
                    </Text>
                  )}
                  <Flex gap={token.marginXS} wrap justify="center">
                    <Button onClick={() => setShowSessionSetup(false)}>{uiText('Back')}</Button>
                    <Button
                      type="primary"
                      icon={<ThunderboltOutlined aria-hidden />}
                      loading={startingSession}
                      disabled={!teammateId || teammatesLoading || Boolean(teammatesError)}
                      onClick={() =>
                        teammateId &&
                        onStartSession?.({ teammateBranchId: teammateId, agenticTool })
                      }
                    >
                      {uiText('Start session')}
                    </Button>
                  </Flex>
                </Flex>
              ) : (
                <Flex gap={token.marginXS} wrap justify="center">
                  <Button type="text" onClick={onKeepBrowsing}>
                    {uiText('Keep browsing')}
                  </Button>
                  <Button
                    ref={successActionRef}
                    type="primary"
                    onClick={() => {
                      onBeginSessionSetup?.();
                      setShowSessionSetup(true);
                    }}
                  >
                    {uiText('Start new session')}
                  </Button>
                </Flex>
              )}
            </Flex>
          ) : runtimeStatus && runtimeStatus.readiness !== 'blocked' ? (
            <Alert
              type={runtimeStatus.readiness === 'ready' ? 'success' : 'info'}
              showIcon
              title={runtimeStatus.label}
              description={runtimeStatus.detail}
            />
          ) : null}
          {popupBlocked && (
            <Alert
              type="error"
              showIcon
              title={uiText('Allow popups to connect this account')}
              description={
                success?.authentication === 'action_required'
                  ? uiText(
                      'Sign-in has not started. Allow popups, then continue to the provider again.'
                    )
                  : uiText('Nothing was connected because the sign-in window could not be opened.')
              }
            />
          )}
          {!success && readinessError && (
            <Alert
              type="warning"
              showIcon
              title={uiText('Saved connection status is unavailable')}
              description={uiText(
                'Connect will recheck safely before it uses or creates anything.'
              )}
            />
          )}

          <Flex vertical gap={token.marginXS}>
            <CatalogDetailSection
              key={`${entryId}:access`}
              label={
                <Space size={token.marginXS}>
                  <SafetyCertificateOutlined aria-hidden />
                  <Text strong>{uiText('What this can access')}</Text>
                </Space>
              }
            >
              <Text>{disclosure}</Text>
            </CatalogDetailSection>
            <CatalogDetailSection
              key={`${entryId}:technical`}
              label={<Text strong>{uiText('Technical details')}</Text>}
            >
              <Descriptions
                size="small"
                column={1}
                items={[
                  {
                    key: 'identity',
                    label: uiText('Catalog ID'),
                    children: <Text copyable>{entry.name}</Text>,
                  },
                  {
                    key: 'transport',
                    label: uiText('Transport'),
                    children: entry.transport ?? uiText('Not stated'),
                  },
                  {
                    key: 'authentication',
                    label: uiText('Authentication'),
                    children: catalogAuthenticationDetail(entry.auth_type, credentialRequirement),
                  },
                  {
                    key: 'tools',
                    label: uiText('Tools'),
                    children: uiText('Discovered from the server after connection'),
                  },
                ]}
              />
            </CatalogDetailSection>
          </Flex>

          {success ? null : blockedReason ? (
            <Alert type="info" showIcon title={blockedReason} />
          ) : (
            <Flex vertical gap={token.marginXS}>
              {needsApiKey && (
                <Form layout="vertical" size="middle" component="div">
                  <Form.Item
                    label={entry.credentials?.label ?? uiText('Bearer access token')}
                    required
                    style={{ marginBottom: 0 }}
                    // The two things a user needs and the entry can supply:
                    // whose key this is, and where to go and get one. Without
                    // the first, "bearer access token" is ambiguous on a page that also
                    // mentions Agor; without the second, the answer is a search
                    // engine. `website_url` is the vendor's own page, so it is
                    // the honest place to send someone — the marketplace does
                    // not know each vendor's settings URL and guessing one
                    // would rot silently.
                    extra={
                      <Text type="secondary" style={{ fontSize: token.fontSizeSM }}>
                        {uiText(
                          'Your own {0} {1}. It is stored for you alone and never shown again.',
                          title,
                          tokenNoun
                        )}
                        {entry.credentials?.acquisition_url && (
                          <>
                            {' '}
                            <Link
                              href={entry.credentials.acquisition_url}
                              target="_blank"
                              rel="noopener noreferrer"
                            >
                              {uiText('Where to find it')}
                            </Link>
                          </>
                        )}
                      </Text>
                    }
                  >
                    <Input.Password
                      value={keyField}
                      onChange={(event) =>
                        setPastedKey(
                          entryId === undefined
                            ? null
                            : { entryId, value: event.target.value, fields: heldFields }
                        )
                      }
                      placeholder={uiText('Paste your {0} {1}', title, tokenNoun)}
                      autoComplete="off"
                      // The browser is the one place this drawer cannot promise
                      // anything about: an autofilled or remembered value here
                      // is a credential kept somewhere Agor does not manage.
                      spellCheck={false}
                    />
                  </Form.Item>
                  {credentialFieldDefs.map((field) => {
                    const FieldInput = field.secret ? Input.Password : Input;
                    return (
                      <Form.Item
                        key={field.key}
                        label={field.label}
                        required
                        style={{ marginTop: token.marginSM, marginBottom: 0 }}
                      >
                        <FieldInput
                          value={heldFields?.[field.key] ?? ''}
                          onChange={(event) =>
                            setPastedKey(
                              entryId === undefined
                                ? null
                                : {
                                    entryId,
                                    value: keyField,
                                    fields: { ...heldFields, [field.key]: event.target.value },
                                  }
                            )
                          }
                          placeholder={uiText('Enter your {0} {1}', title, field.label)}
                          autoComplete="off"
                          spellCheck={false}
                        />
                      </Form.Item>
                    );
                  })}
                </Form>
              )}

              <Form layout="vertical">
                <Form.Item
                  label={uiText('Installation ownership')}
                  extra={
                    sharing === 'shared'
                      ? uiText(
                          'Shared configuration only. Each user signs in separately. Available to attach; not enabled globally.'
                        )
                      : uiText(
                          'Only you can use this configuration. Available to attach to your sessions.'
                        )
                  }
                >
                  <Radio.Group
                    value={sharing}
                    onChange={(event) => onSharingChange?.(event.target.value)}
                    disabled={connecting}
                  >
                    <Radio value="private">{uiText('Private')}</Radio>
                    {(canShare || canUseShared || sharing === 'shared') && (
                      <Radio
                        value="shared"
                        disabled={needsApiKey || policyPending || (!canShare && !canUseShared)}
                      >
                        {canShare ? uiText('Shared') : uiText('Use existing shared')}
                      </Radio>
                    )}
                  </Radio.Group>
                </Form.Item>
                {needsApiKey && (
                  <Text type="secondary">
                    {uiText(
                      'Bearer/API-key installations stay private because the credential is stored with the configuration.'
                    )}
                  </Text>
                )}
                {reusesSharedApp && (
                  <Text type="secondary">
                    {uiText('Uses the OAuth app already configured for this shared installation.')}
                  </Text>
                )}
              </Form>

              {appForm && (
                <Form layout="vertical">
                  <Alert
                    type="info"
                    showIcon
                    title={uiText('Use your own OAuth app')}
                    description={
                      <>
                        <Link href={appForm.setup_url} target="_blank" rel="noopener noreferrer">
                          {uiText('Create an app in the provider console')}
                        </Link>{' '}
                        {uiText(
                          'and configure the callback shown by Agor. Provider distribution and approval rules still apply. These are app credentials, not a personal access token. Each user signs in separately. Enter the secret only here, never in agent chat.'
                        )}
                        {appForm.credentials_hint && (
                          <Paragraph style={{ marginTop: token.marginXS, marginBottom: 0 }}>
                            {appForm.credentials_hint}
                          </Paragraph>
                        )}
                      </>
                    }
                  />
                  <Form.Item label={uiText('Register this exact callback URL')}>
                    {readiness?.redirect_uri ? (
                      <Text code copyable>
                        {readiness.redirect_uri}
                      </Text>
                    ) : (
                      <Text type="secondary">
                        {uiText(
                          'Callback unavailable. Ask the deployment operator to configure the public callback before connecting.'
                        )}
                      </Text>
                    )}
                  </Form.Item>
                  <Form.Item label={uiText('OAuth app Client ID')} required>
                    <Input
                      aria-label={uiText('OAuth app Client ID')}
                      value={appFields?.client_id ?? ''}
                      autoComplete="off"
                      onChange={(event) =>
                        setAppCredentials({
                          entryId: entryId!,
                          client_id: event.target.value,
                          client_secret: appFields?.client_secret ?? '',
                        })
                      }
                    />
                  </Form.Item>
                  <Form.Item
                    label={uiText('OAuth app Client secret')}
                    required={appForm.secret_required}
                  >
                    <Input.Password
                      aria-label={uiText('OAuth app Client secret')}
                      value={appFields?.client_secret ?? ''}
                      autoComplete="off"
                      spellCheck={false}
                      onChange={(event) =>
                        setAppCredentials({
                          entryId: entryId!,
                          client_id: appFields?.client_id ?? '',
                          client_secret: event.target.value,
                        })
                      }
                    />
                  </Form.Item>
                </Form>
              )}
              {entry.setup_hint && (
                <Paragraph style={{ marginBottom: 0 }}>{entry.setup_hint}</Paragraph>
              )}
              {!appForm &&
                (entry.oauth?.stable_callback || entry.oauth?.redirect_allowlist) &&
                readiness?.redirect_uri &&
                readiness.catalog_key === entryId && (
                  <Form layout="vertical">
                    <Form.Item
                      label={uiText('Callback URL')}
                      extra={uiText('This provider accepts only callback URLs it has approved.')}
                    >
                      <Text code copyable>
                        {readiness.redirect_uri}
                      </Text>
                    </Form.Item>
                  </Form>
                )}
              {connectError && <ActionErrorNotice error={connectError} />}
              {policyRefusal && <Alert type="info" showIcon title={policyRefusal} />}

              <Flex gap={token.marginXS} align="baseline" data-testid="catalog-access-summary">
                <SafetyCertificateOutlined
                  aria-hidden
                  style={{ color: token.colorTextSecondary }}
                />
                <Text type="secondary">{accessSummary(disclosure)}</Text>
              </Flex>
              <Button
                type="primary"
                block
                icon={<ThunderboltOutlined aria-hidden />}
                aria-label={uiText('Connect')}
                loading={connecting}
                disabled={!canConnect}
                onClick={() => {
                  let oauthPopup: MarketplaceOAuthPopup | undefined;
                  const hasLiveCredentialRequirement = credentialRequirement != null;
                  const needsOAuthWindow =
                    credentialRequirement === 'oauth' ||
                    (!hasLiveCredentialRequirement &&
                      (readinessLoading ||
                        !readiness ||
                        Boolean(readinessError) ||
                        entry.auth_type === 'oauth' ||
                        readiness?.state === 'oauth_required' ||
                        readiness?.state === 'reusable_oauth'));
                  if (needsOAuthWindow) {
                    const opened = openMarketplaceOAuthPopup();
                    if (!opened) {
                      setPopupBlocked(true);
                      return;
                    }
                    oauthPopup = opened;
                  }
                  setPopupBlocked(false);
                  onConnect({
                    // Only for an entry that asks. Sending a key to an endpoint
                    // that never wanted one is refused by the daemon, and the
                    // field it would have come from is not rendered anyway.
                    ...(needsApiKey ? { bearerToken } : {}),
                    ...(needsApiKey && credentialFieldDefs.length > 0 ? { credentialFields } : {}),
                    ...(appForm && appFields
                      ? {
                          oauthClient: {
                            client_id: appFields.client_id.trim(),
                            ...(appFields.client_secret
                              ? { client_secret: appFields.client_secret }
                              : {}),
                          },
                        }
                      : {}),
                    ...(oauthPopup ? { oauthPopup } : {}),
                  });
                }}
              >
                {uiText('Connect')}
              </Button>
              <Text
                type="secondary"
                role="status"
                aria-live="polite"
                style={{ fontSize: token.fontSizeSM }}
              >
                {connectDisabledReason ??
                  (runtimeStatus?.readiness === 'sign-in'
                    ? uiText('Adds {0} to My Servers and opens its sign-in popup.', title)
                    : runtimeStatus?.readiness === 'unchecked'
                      ? uiText(
                          "Checks {0}'s live authentication requirement before adding it.",
                          title
                        )
                      : uiText('Adds {0} to My Servers. No session is created yet.', title))}
              </Text>
            </Flex>
          )}
        </>
      ) : (
        emptyContent
      )}
    </CatalogDrawer>
  );
};

/**
 * Consent and bearer credentials are caller-entered authority. A keyed state
 * owner destroys both during the A -> B render,
 * including the same-role/same-entry case that entry-keying alone cannot see.
 * Connection/auth-generation churn for one identity deliberately keeps them.
 */
export const CatalogDetailDrawer: React.FC<CatalogDetailDrawerProps> = (props) => (
  <CatalogDetailDrawerForIdentity
    key={props.identityKey ?? '__no-authenticated-user__'}
    {...props}
  />
);
