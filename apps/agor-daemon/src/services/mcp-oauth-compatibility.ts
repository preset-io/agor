import { catalogRelayIssuer, findCatalogEntry, loadCatalog } from '@agor/core/mcp-catalog';
import type {
  MCPCatalogEntry,
  MCPOAuthDCRMode,
  MCPOAuthEffectivePolicy,
  MCPOAuthRuntimeCompatibilityMode,
  MCPOAuthTokenEndpointAuthMethod,
  MCPServer,
} from '@agor/core/types';
import {
  assertPublicMCPOAuthCompatibilityMode,
  catalogEntryDeclaresOAuth,
  MCP_OAUTH_DEFAULT_DCR_MODE,
} from '@agor/core/types';
import {
  catalogOAuthConfig,
  isCurrentCatalogInstall,
  sameCatalogEndpoint,
} from './mcp-catalog-install-policy.js';

export type MCPOAuthCompatibilityPolicyReason =
  | 'explicit_strict'
  | 'explicit_legacy'
  | 'current_catalog_strict'
  | 'current_catalog_marketplace'
  | 'catalog_entry_removed'
  | 'catalog_configuration_drift'
  | 'general_default_strict';

export interface MCPOAuthCompatibilityPolicy {
  mode: MCPOAuthRuntimeCompatibilityMode;
  reason: MCPOAuthCompatibilityPolicyReason;
  catalogEntryName?: string;
}

/** Public, non-persisted projection used by Settings to show effective policy. */
export function presentMCPOAuthCompatibilityPolicy(
  policy: MCPOAuthCompatibilityPolicy,
  dcrMode?: MCPOAuthDCRMode
): NonNullable<MCPServer['oauth_compatibility_policy']> {
  return {
    ...presentMCPOAuthEffectivePolicy(policy.mode, dcrMode),
    managed_by_catalog:
      policy.reason === 'current_catalog_marketplace' || policy.reason === 'current_catalog_strict',
  };
}

/** Uses the same omitted-DCR default as the runtime; no discovery or credential reads. */
export function presentMCPOAuthEffectivePolicy(
  mode: MCPOAuthRuntimeCompatibilityMode,
  dcrMode?: MCPOAuthDCRMode
): MCPOAuthEffectivePolicy {
  return {
    effective_mode: mode,
    effective_dcr_mode: dcrMode ?? MCP_OAUTH_DEFAULT_DCR_MODE,
    dcr_mode_source: dcrMode === undefined ? 'default' : 'explicit',
  };
}

/**
 * Resolve one saved server against the CURRENT curated catalog.
 *
 * Public/persisted input is validated before any derivation. An explicit
 * strict/legacy choice remains authoritative. Omission can become marketplace
 * only when the durable row is still a canonical install of a current OAuth
 * entry; a historical stamp, removed entry, edited endpoint/auth/header, or
 * imported row falls back to strict.
 */
export async function resolveMCPOAuthCompatibilityPolicy(
  server: Pick<
    MCPServer,
    'source' | 'catalog_entry_name' | 'transport' | 'url' | 'auth' | 'headers'
  >,
  catalogEntries?: readonly MCPCatalogEntry[]
): Promise<MCPOAuthCompatibilityPolicy> {
  assertPublicMCPOAuthCompatibilityMode(server.auth);
  const configured = server.auth?.oauth_compatibility_mode;
  if (configured) {
    return {
      mode: configured,
      reason: configured === 'strict' ? 'explicit_strict' : 'explicit_legacy',
      ...(server.catalog_entry_name ? { catalogEntryName: server.catalog_entry_name } : {}),
    };
  }

  if (server.source !== 'catalog' || !server.catalog_entry_name) {
    return { mode: 'strict', reason: 'general_default_strict' };
  }

  const entries = catalogEntries ?? (await loadCatalog());
  const entry = findCatalogEntry(entries, server.catalog_entry_name);
  if (!entry?.remote_url || entry.auth_type !== 'oauth') {
    return {
      mode: 'strict',
      reason: 'catalog_entry_removed',
      catalogEntryName: server.catalog_entry_name,
    };
  }

  if (
    !isCurrentCatalogInstall(
      server,
      entry as MCPCatalogEntry & { remote_url: string },
      catalogOAuthConfig(entry),
      {
        reconcileMissingCompatibilityMode: true,
      }
    )
  ) {
    return {
      mode: 'strict',
      reason: 'catalog_configuration_drift',
      catalogEntryName: server.catalog_entry_name,
    };
  }

  const mode = entry.oauth?.compatibility_mode ?? 'marketplace';
  return {
    mode,
    reason: mode === 'strict' ? 'current_catalog_strict' : 'current_catalog_marketplace',
    catalogEntryName: entry.name,
  };
}

/** Secret-free, stable policy evidence at the flow boundary. */
export function logMCPOAuthCompatibilityPolicy(
  operation: string,
  serverId: string | undefined,
  policy: MCPOAuthCompatibilityPolicy
): void {
  console.info(
    `[MCP OAuth] compatibility operation=${operation} mode=${policy.mode} reason=${policy.reason} ` +
      `server=${serverId ?? '<unsaved>'} catalog_entry=${policy.catalogEntryName ?? '<none>'}`
  );
}

/**
 * The pinned issuer whose stable relay callback a current catalog install
 * uses (see `catalogRelayIssuer`). A reviewed BYO recipe pins its issuer as
 * well as its protected resource, so a drifted configured-app row fails closed;
 * a drifted allowlisted-DCR row is an ordinary server and keeps the direct callback.
 * Without the relay, `stable_callback` states nothing and the flow is unchanged.
 */
export async function catalogInstallRelayIssuer(
  server: MCPServer,
  relayEnabled: boolean,
  catalogEntries?: readonly MCPCatalogEntry[]
): Promise<string | undefined> {
  if (server.source !== 'catalog' || !server.catalog_entry_name) return undefined;
  const entry = findCatalogEntry(
    catalogEntries ?? (await loadCatalog()),
    server.catalog_entry_name
  );
  const issuer =
    entry && (relayEnabled ? catalogRelayIssuer(entry) : entry.oauth?.configured_client?.issuer);
  if (!entry?.remote_url || !issuer) return undefined;
  if (
    !isCurrentCatalogInstall(
      server,
      entry as MCPCatalogEntry & { remote_url: string },
      catalogOAuthConfig(entry),
      { reconcileMissingCompatibilityMode: true }
    )
  ) {
    if (!entry.oauth?.configured_client) return undefined;
    throw new Error('Configured catalog app no longer matches its reviewed recipe');
  }
  return issuer;
}

/**
 * Whether oauth-start may begin sign-in without a challenge: only a current
 * install of a catalog entry that declares OAuth up front (see
 * `catalogEntryDeclaresOAuth`). Manual and drifted rows keep the
 * challenge-driven contract.
 */
export async function catalogInstallDeclaresOAuth(
  server: MCPServer,
  catalogEntries?: readonly MCPCatalogEntry[]
): Promise<boolean> {
  if (server.source !== 'catalog' || !server.catalog_entry_name) return false;
  const entry = findCatalogEntry(
    catalogEntries ?? (await loadCatalog()),
    server.catalog_entry_name
  );
  if (!entry?.remote_url || !catalogEntryDeclaresOAuth(entry)) return false;
  return isCurrentCatalogInstall(
    server,
    entry as MCPCatalogEntry & { remote_url: string },
    catalogOAuthConfig(entry),
    { reconcileMissingCompatibilityMode: true }
  );
}

/**
 * The token endpoint client authentication a saved server's catalog recipe
 * declares (`oauth.token_endpoint_auth_method`), or `undefined` (HTTP Basic).
 *
 * Read from the shared catalog by the install's provenance rather than from
 * the grant, so the code exchange and every later refresh agree, and a recipe
 * change reaches existing grants. A row whose entry is gone, or one pointed
 * somewhere the entry does not name, keeps the pre-existing Basic behavior.
 * Non-catalog servers are resolved by {@link tokenEndpointAuthMethodForServer}.
 */
export async function catalogTokenEndpointAuthMethod(
  server: Pick<MCPServer, 'source' | 'catalog_entry_name' | 'url'> | null | undefined,
  catalogEntries?: readonly MCPCatalogEntry[]
): Promise<MCPOAuthTokenEndpointAuthMethod | undefined> {
  if (server?.source !== 'catalog' || !server.catalog_entry_name) return undefined;
  const entry = findCatalogEntry(
    catalogEntries ?? (await loadCatalog()),
    server.catalog_entry_name
  );
  const method = entry?.oauth?.token_endpoint_auth_method;
  if (!method || !entry?.remote_url || !sameCatalogEndpoint(server.url, entry.remote_url)) {
    return undefined;
  }
  return method;
}

/**
 * The token endpoint client authentication for a saved server's code exchange
 * or refresh. A catalog install's recipe alone decides
 * ({@link catalogTokenEndpointAuthMethod}). Any other server, such as a
 * manually configured HubSpot, uses `selected`: the method oauth-start picked
 * from the authorization server's advertised methods for the exchange, and
 * the method the grant recorded at that exchange for every refresh.
 * `undefined` means HTTP Basic.
 */
export async function tokenEndpointAuthMethodForServer(
  server: Pick<MCPServer, 'source' | 'catalog_entry_name' | 'url'> | null | undefined,
  selected: MCPOAuthTokenEndpointAuthMethod | undefined,
  catalogEntries?: readonly MCPCatalogEntry[]
): Promise<MCPOAuthTokenEndpointAuthMethod | undefined> {
  if (server?.source === 'catalog') return catalogTokenEndpointAuthMethod(server, catalogEntries);
  return selected;
}
