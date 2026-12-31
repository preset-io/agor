import type {
  MCPMarketplaceAttachment,
  MCPMarketplaceCredential,
  MCPMarketplaceCredentialMethod,
  MCPMarketplaceServer,
} from '@agor/core/types';
import { shortId } from '@agor-live/client';
import { uiLocale, uiText } from '../../i18n';

export type MarketplaceBadgeStatus = 'default' | 'success' | 'error' | 'warning' | 'processing';

export interface MarketplaceCredentialPresentation {
  label: string;
  badge: MarketplaceBadgeStatus;
  detail: string;
}

function credentialDetailStatus(credential: MCPMarketplaceCredential) {
  if (credential.detail_status) return credential.detail_status;
  if (credential.status === 'expired' || credential.status === 'attention') {
    return 'reauthentication_required';
  }
  return credential.status;
}

/** One production vocabulary for every caller-scoped Marketplace surface. */
export function marketplaceCredentialPresentation(
  credential?: MCPMarketplaceCredential,
  serverEnabled = true
): MarketplaceCredentialPresentation {
  if (!serverEnabled) {
    return {
      label: uiText('Disabled'),
      badge: 'default',
      detail:
        credential?.method === 'oauth'
          ? uiText(
              'This server is disabled. Disabling removes its saved OAuth connection from Agor, so re-enabling requires a new sign-in.'
            )
          : uiText('This server is disabled.'),
    };
  }

  if (!credential) {
    return {
      label: uiText('No account needed'),
      badge: 'success',
      detail: uiText('This server is connected without a per-user account.'),
    };
  }

  switch (credentialDetailStatus(credential)) {
    case 'active':
      if (credential.expires_at && Date.parse(credential.expires_at) <= Date.now()) {
        return {
          label: uiText('Access expired'),
          badge: 'warning',
          detail: uiText(
            'Access has expired. Refresh status to check whether the saved grant can be renewed.'
          ),
        };
      }
      return {
        label: uiText('Connected'),
        badge: 'success',
        detail: uiText('Your OAuth connection is active.'),
      };
    case 'configured':
      return {
        label: uiText('Credential stored'),
        badge: 'default',
        detail: uiText(
          'Your credential is stored securely. The remote provider verifies it when this server is used.'
        ),
      };
    case 'refreshable':
      return {
        label: uiText('Refresh needed'),
        badge: 'warning',
        detail: uiText(
          'Access has expired. Agor will try the saved refresh grant when this server is used.'
        ),
      };
    case 'refreshing':
      return {
        label: uiText('Refreshing'),
        badge: 'processing',
        detail: uiText('Agor is refreshing this connection. Wait for the result.'),
      };
    case 'reauthentication_required':
      return {
        label: uiText('Reconnect required'),
        badge: 'error',
        detail: uiText('This saved grant cannot be used or refreshed. Sign in again.'),
      };
    case 'not_connected':
      return {
        label: uiText('Sign-in required'),
        badge: 'warning',
        detail: uiText('No active connection is recorded.'),
      };
    default:
      // The daemon contract is exhaustive. A defensive runtime fallback avoids
      // ever leaking a newly-added database enum directly into user-facing UI.
      return {
        label: uiText('Needs attention'),
        badge: 'warning',
        detail: uiText('This connection has a status this version of Agor cannot interpret.'),
      };
  }
}

export function marketplaceCredentialMethodLabel(method: MCPMarketplaceCredentialMethod): string {
  switch (method) {
    case 'oauth':
      return 'OAuth';
    case 'bearer':
      return uiText('API key');
    case 'jwt':
      return 'JWT';
    default:
      return uiText('Credential');
  }
}

export function marketplaceCredentialActionLabel(
  credential: MCPMarketplaceCredential,
  serverEnabled = true
): string {
  if (!serverEnabled) return uiText('Settings');
  if (credential.method === 'oauth') {
    if (credentialDetailStatus(credential) === 'reauthentication_required')
      return uiText('Reconnect');
    if (credentialDetailStatus(credential) === 'not_connected') return uiText('Connect');
    return uiText('Settings');
  }
  // Marketplace settings owns the existing secure editor. Do not promise a
  // one-click rotation when the action opens a form that can edit or clear it.
  return credentialDetailStatus(credential) === 'configured'
    ? uiText('Settings')
    : uiText('Connect');
}

export function marketplaceCredentialNeedsRecovery(
  credential: MCPMarketplaceCredential,
  serverEnabled = true
): boolean {
  return (
    serverEnabled &&
    credential.method === 'oauth' &&
    (credentialDetailStatus(credential) === 'not_connected' ||
      credentialDetailStatus(credential) === 'reauthentication_required')
  );
}

export function marketplaceCredentialIsUsable(credential: MCPMarketplaceCredential): boolean {
  return (
    credentialDetailStatus(credential) === 'active' ||
    credentialDetailStatus(credential) === 'refreshable' ||
    credentialDetailStatus(credential) === 'refreshing' ||
    credentialDetailStatus(credential) === 'configured'
  );
}

export function marketplaceServerTitle(server: MCPMarketplaceServer): string {
  return server.display_name ?? server.name;
}

export function marketplaceCredentialServerTitle(credential: MCPMarketplaceCredential): string {
  return credential.server_display_name ?? credential.server_name;
}

export function marketplaceSessionTitle(attachment: MCPMarketplaceAttachment): string {
  return attachment.session_title || shortId(attachment.session_id);
}

export function formatMarketplaceDate(value?: string, includeTime = false): string {
  if (!value) return '—';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '—';
  return includeTime ? date.toLocaleString(uiLocale) : date.toLocaleDateString(uiLocale);
}
