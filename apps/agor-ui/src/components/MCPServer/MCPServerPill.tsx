import type { AgorClient, MCPServer } from '@agor-live/client';
import {
  ApiOutlined,
  EditOutlined,
  LoginOutlined,
  ReloadOutlined,
  SettingOutlined,
} from '@ant-design/icons';
import { Tooltip } from 'antd';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useAuthorityOperationGuard } from '@/hooks/useAuthorityOperationGuard';
import { useIsTouchInput } from '@/hooks/useCanHover';
import { VISUALLY_HIDDEN_STYLE } from '@/utils/accessibility';
import { formatActionError } from '@/utils/connectionErrors';
import { uiText } from '../../i18n';
import { refreshAndRefetchMCPOAuthGrant } from '../../utils/mcpOAuthAttempt';
import { useThemedMessage } from '../../utils/message';
import { formatAbsoluteTime } from '../../utils/time';
import { ENTITY_PILL_COLORS } from '../Pill';
import { Tag } from '../Tag';
import { MCPOAuthRecoveryAlert } from './MCPOAuthRecoveryAlert';
import { useMCPServerOAuthStart } from './useMCPServerOAuthStart';

interface MCPServerPillProps {
  server: MCPServer;
  needsAuth: boolean;
  client: AgorClient | null;
  /** Opaque identity + role + successful-auth generation, null while disconnected. */
  authorityKey: string | null;
  /** Current server-side role/connection floor for OAuth mutations. */
  actionAllowed: boolean;
  actionBlockedReason: string;
  /** Same authoritative gate used by the owning editor's mutation service. */
  configureAllowed: boolean;
  configureBlockedReason: string;
  onOAuthAttemptStarted?: (attemptId: string, serverId: string) => void;
  /** Lets an overlay owner open an editor without nesting its lifecycle in this pill. */
  onEdit?: (server: MCPServer) => void;
}

/**
 * Format a (future or past) timestamp into the verb + phrase used in expiry
 * tooltips: `{ verb: 'Expires', phrase: 'in 3m' }` for future,
 * `{ verb: 'Expired', phrase: '5m ago' }` for past. Returning both from one
 * `Date.now()` read makes mismatched output ("Expires 0s ago" or
 * "Expired in 0s") impossible by construction at the expiry boundary.
 */
function formatExpiresIn(expiresAtMs: number): { verb: 'Expires' | 'Expired'; phrase: string } {
  const diffMs = expiresAtMs - Date.now();
  const abs = Math.abs(diffMs);
  const sec = Math.floor(abs / 1000);
  const min = Math.floor(sec / 60);
  const hr = Math.floor(min / 60);
  const day = Math.floor(hr / 24);

  const value = sec < 60 ? `${sec}s` : min < 60 ? `${min}m` : hr < 24 ? `${hr}h` : `${day}d`;

  return diffMs >= 0
    ? { verb: 'Expires', phrase: uiText('in {0}', value) }
    : { verb: 'Expired', phrase: uiText('{0} ago', value) };
}

const REFRESH_ACTION = uiText('refresh the sign-in');

/** Copy for a refresh the server refused; `needs_reauth` and `missing_client_id` start a new sign-in. */
export function formatRefreshError(error?: string): string {
  switch (error) {
    case 'needs_reauth':
      return uiText('Your sign-in to this server expired. Sign in again.');
    case 'missing_client_id':
      return uiText(
        "This sign-in has no OAuth client ID. Sign in again, or ask an administrator to check the server's OAuth settings."
      );
    case 'missing_token_endpoint':
      return uiText(
        "Couldn't {0}. This server has no token URL, so sign in again or ask an administrator to add it.",
        REFRESH_ACTION
      );
    case 'token_refresh_failed':
      return uiText(
        "Couldn't {0}. The provider refused it, so try again or sign in again if it keeps happening.",
        REFRESH_ACTION
      );
    case 'refresh_in_progress':
      return uiText(
        "Couldn't {0}. A refresh is already running, so try again in a moment.",
        REFRESH_ACTION
      );
    case 'not_oauth_server':
      return uiText("Couldn't {0}. This server doesn't use OAuth sign-in.", REFRESH_ACTION);
    case 'server_not_found':
      return uiText(
        "Couldn't {0}. This server may have been deleted, or you may not have access.",
        REFRESH_ACTION
      );
    default:
      // Other codes (such as `unknown_error`) mean nothing to a reader; only readable text goes in brackets.
      return error && !/^[a-z_]+$/.test(error)
        ? uiText("Couldn't {0}. ({1})", REFRESH_ACTION, error)
        : uiText("Couldn't {0}.", REFRESH_ACTION);
  }
}

/**
 * Clickable MCP server pill.
 *
 *   - OAuth unauthenticated: warning + login icon, activation starts OAuth.
 *   - Bearer/JWT incomplete: warning + settings icon, activation opens config.
 *   - Authenticated:   purple + API icon, tooltip shows human-readable expiry,
 *                      activation force-refreshes the token (even before it's due)
 *                      so operators can probe per-provider refresh policy.
 *   - Admin only: when the overlay owner supplies `onEdit`, a small pencil icon
 *                 requests the MCP editor so operators can fix config without
 *                 leaving the session view.
 */
export const MCPServerPill: React.FC<MCPServerPillProps> = ({
  server,
  needsAuth,
  client,
  authorityKey,
  actionAllowed,
  actionBlockedReason,
  configureAllowed,
  configureBlockedReason,
  onOAuthAttemptStarted,
  onEdit,
}) => {
  const { showSuccess, showInfo, showWarning, showError } = useThemedMessage();
  const touchInput = useIsTouchInput();
  const [refreshing, setRefreshing] = useState(false);
  // Local override so the tooltip reflects a just-refreshed expiry without
  // waiting for a full MCPServer re-fetch from the parent.
  const [expiresAtOverride, setExpiresAtOverride] = useState<number | undefined>(undefined);
  const operationGuard = useAuthorityOperationGuard(
    authorityKey && actionAllowed ? [authorityKey, client, actionAllowed] : null
  );

  // Local status/expiry is caller-shaped too. Clear it immediately when the
  // identity, role, auth generation, or connection authority changes.
  // biome-ignore lint/correctness/useExhaustiveDependencies: these props are the transition key
  useLayoutEffect(() => {
    setRefreshing(false);
    setExpiresAtOverride(undefined);
  }, [actionAllowed, authorityKey]);

  const showPersistentWarning = useCallback(
    (warning: string) => showWarning(warning, { duration: 0 }),
    [showWarning]
  );
  const isOAuthServer = server.auth?.type === 'oauth';
  const needsConfiguration = needsAuth && !isOAuthServer;
  const expiresAt = expiresAtOverride ?? server.auth?.oauth_token_expires_at;

  const { handleStartOAuthFlow, oauthFailure, startingOAuthFlow } = useMCPServerOAuthStart({
    client,
    authorityKey,
    onPrepareOAuthStart: async () => server.mcp_server_id,
    onOAuthAttemptStarted,
    onOAuthSucceeded: () =>
      showSuccess(uiText('Signed in to {0}.', server.display_name || server.name)),
    showError,
    showInfo,
    showSuccess,
    showWarning: showPersistentWarning,
    errorShownInline: true,
    startAllowed: actionAllowed,
  });

  const handleRefreshClick = async () => {
    const operation = operationGuard.begin();
    if (!client || !actionAllowed || !authorityKey || refreshing || !operation.isCurrent()) return;
    const shouldApply = operation.isCurrent;
    setRefreshing(true);
    try {
      const result = await refreshAndRefetchMCPOAuthGrant(
        client,
        server.mcp_server_id,
        shouldApply
      );
      if (!shouldApply()) return;

      if (result.success) {
        setExpiresAtOverride(result.expires_at);
        showSuccess(
          result.expires_at
            ? uiText(
                '{0} refreshed. It expires {1}.',
                server.display_name || server.name,
                formatExpiresIn(result.expires_at).phrase
              )
            : uiText('{0} refreshed.', server.display_name || server.name)
        );
      } else if (result.error === 'needs_reauth' || result.error === 'missing_client_id') {
        setExpiresAtOverride(undefined);
        showWarning(formatRefreshError(result.error));
        // Fall through to full OAuth flow so the user can re-auth in one click.
        await handleStartOAuthFlow();
      } else {
        showError(formatRefreshError(result.error));
      }
    } catch (error) {
      if (!shouldApply()) return;
      showError(formatActionError(REFRESH_ACTION, error, { idempotent: true }));
    } finally {
      if (shouldApply()) setRefreshing(false);
    }
  };

  // Build a multi-line tooltip for the authenticated case so operators can
  // see both the relative countdown and the absolute wall-clock time — handy
  // for spotting providers with suspiciously short or long TTLs.
  let authedTooltip: React.ReactNode;
  if (!isOAuthServer) {
    authedTooltip = uiText('{0} MCP server', server.transport.toUpperCase());
  } else if (expiresAt) {
    const date = new Date(expiresAt);
    const { verb, phrase } = formatExpiresIn(expiresAt);
    authedTooltip = (
      <>
        <div>
          {verb} {phrase}
        </div>
        <div style={{ opacity: 0.75, fontSize: 12 }}>{formatAbsoluteTime(date)}</div>
        <div style={{ opacity: 0.75, fontSize: 12, marginTop: 4 }}>
          {uiText('Activate to refresh now')}
        </div>
      </>
    );
  } else {
    // No expiry surfaced. With the resolveTokenExpiry cascade in place, this
    // is now an honest "we couldn't determine a TTL from anything the
    // provider returned" — Notion is the canonical example (omits expires_in
    // on both initial grant and refresh). The token is still usable; the
    // operator can force a refresh from this pill if it stops working.
    authedTooltip = (
      <>
        <div>{uiText('Expires in: unknown')}</div>
        <div style={{ opacity: 0.75, fontSize: 12 }}>
          {uiText('Provider returned no expiry. Token is used until it stops working.')}
        </div>
        <div style={{ opacity: 0.75, fontSize: 12, marginTop: 4 }}>
          {uiText('Activate to refresh now')}
        </div>
      </>
    );
  }

  const label = server.display_name || server.name;
  const needsAuthTooltip = isOAuthServer
    ? actionAllowed
      ? uiText('{0} isn’t connected. Activate to sign in.', label)
      : actionBlockedReason
    : configureAllowed && onEdit
      ? uiText('{0} needs configuration. Activate to configure saved credentials.', label)
      : uiText('{0} needs configuration. {1}', label, configureBlockedReason);

  // OAuth and static credential recovery are deliberately separate actions:
  // only OAuth may enter the browser-flow hook; bearer/JWT opens the editor.
  const primaryAction = needsConfiguration
    ? configureAllowed && onEdit
      ? () => onEdit(server)
      : undefined
    : actionAllowed && isOAuthServer
      ? needsAuth
        ? () => void handleStartOAuthFlow()
        : handleRefreshClick
      : undefined;
  const [announcedState, setAnnouncedState] = useState('');
  const previousStatus = useRef({ needsAuth, startingOAuthFlow, refreshing });
  useEffect(() => {
    const previous = previousStatus.current;
    let announcement = '';
    if (!previous.startingOAuthFlow && startingOAuthFlow) {
      announcement = uiText('{0} sign-in is starting.', label);
    } else if (!previous.refreshing && refreshing) {
      announcement = uiText('{0} credentials are refreshing.', label);
    } else if (previous.needsAuth !== needsAuth) {
      announcement = needsAuth
        ? isOAuthServer
          ? uiText('{0} requires authentication.', label)
          : uiText('{0} needs configuration.', label)
        : uiText('{0} is ready.', label);
    }
    previousStatus.current = { needsAuth, startingOAuthFlow, refreshing };
    if (announcement) setAnnouncedState(announcement);
  }, [isOAuthServer, label, needsAuth, refreshing, startingOAuthFlow]);

  return (
    <>
      <span aria-live="polite" aria-atomic="true" style={VISUALLY_HIDDEN_STYLE}>
        {announcedState}
      </span>
      <Tooltip
        // The label is a button for actionable pills, so the same explanation
        // keyboard users receive on focus is available to pointer users on hover.
        // On touch a tap runs the primary action; without one, the tap toggles
        // this status instead (a tap emulates hover, so hover/focus is off).
        trigger={touchInput ? (primaryAction ? undefined : 'click') : ['hover', 'focus']}
        title={
          needsConfiguration && !configureAllowed
            ? configureBlockedReason
            : !actionAllowed && isOAuthServer
              ? actionBlockedReason
              : needsAuth
                ? startingOAuthFlow
                  ? uiText('Starting OAuth authentication')
                  : needsAuthTooltip
                : authedTooltip
        }
      >
        <Tag
          color={needsAuth ? 'warning' : ENTITY_PILL_COLORS.mcp}
          icon={
            needsConfiguration ? (
              <SettingOutlined aria-hidden />
            ) : needsAuth ? (
              <LoginOutlined aria-hidden />
            ) : refreshing ? (
              <ReloadOutlined spin aria-hidden />
            ) : (
              <ApiOutlined aria-hidden />
            )
          }
          style={{
            cursor:
              refreshing || startingOAuthFlow ? 'wait' : primaryAction ? 'pointer' : 'default',
          }}
          onClick={primaryAction}
        >
          {primaryAction ? (
            // Tag is a span. Keep the whole visual pill as the pointer target,
            // but give its primary action a native keyboard/focus target. Stop
            // propagation so activating the button does not also fire Tag's
            // pointer handler.
            <button
              type="button"
              aria-label={
                needsConfiguration
                  ? uiText('Needs configuration: {0}', label)
                  : needsAuth
                    ? uiText('Sign in to {0}', label)
                    : uiText('Refresh OAuth credentials for {0}', label)
              }
              aria-busy={startingOAuthFlow || refreshing}
              onClick={(event) => {
                event.stopPropagation();
                void primaryAction();
              }}
              style={{
                margin: 0,
                padding: 0,
                background: 'transparent',
                border: 'none',
                color: 'inherit',
                font: 'inherit',
                cursor: 'inherit',
              }}
            >
              {label}
            </button>
          ) : (
            <button
              type="button"
              aria-disabled="true"
              aria-label={uiText(
                '{0} MCP server. {1}',
                label,
                needsConfiguration
                  ? uiText('Needs configuration. {0}', configureBlockedReason)
                  : needsAuth
                    ? uiText('Authentication required.')
                    : uiText('Ready.')
              )}
              style={{
                margin: 0,
                padding: 0,
                background: 'transparent',
                border: 'none',
                color: 'inherit',
                font: 'inherit',
              }}
            >
              {label}
            </button>
          )}
          {configureAllowed && onEdit && (
            // Real <button> for keyboard focus + screen-reader semantics.
            // Native `title` (not <Tooltip>) so we don't stack a second
            // AntD tooltip on top of the parent expiry/auth tooltip.
            <button
              type="button"
              aria-label={uiText('Edit {0} MCP server', label)}
              title={uiText('Edit {0} MCP server', label)}
              onClick={(e) => {
                e.stopPropagation();
                onEdit(server);
              }}
              style={{
                // Touch pads the 11px icon to a finger-sized hit area; the
                // negative margin keeps the pill's layout unchanged.
                ...(touchInput
                  ? { padding: 8, margin: '-8px -8px -8px 0' }
                  : { marginLeft: 8, padding: 0 }),
                background: 'transparent',
                border: 'none',
                color: 'inherit',
                fontSize: 11,
                lineHeight: 1,
                opacity: 0.55,
                cursor: 'pointer',
              }}
              onMouseEnter={(e) => {
                (e.currentTarget as HTMLElement).style.opacity = '1';
              }}
              onMouseLeave={(e) => {
                (e.currentTarget as HTMLElement).style.opacity = '0.55';
              }}
              onFocus={(e) => {
                e.stopPropagation();
                (e.currentTarget as HTMLElement).style.opacity = '1';
              }}
              onBlur={(e) => {
                e.stopPropagation();
                (e.currentTarget as HTMLElement).style.opacity = '0.55';
              }}
            >
              <EditOutlined aria-hidden />
            </button>
          )}
        </Tag>
      </Tooltip>
      {oauthFailure && (
        <MCPOAuthRecoveryAlert
          failure={oauthFailure}
          onRetry={actionAllowed ? () => void handleStartOAuthFlow() : undefined}
          onConfigure={configureAllowed && onEdit ? () => onEdit(server) : undefined}
        />
      )}
    </>
  );
};
