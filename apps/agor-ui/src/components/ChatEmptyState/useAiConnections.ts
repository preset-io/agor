import type {
  AgenticToolName,
  AuthCheckResult,
  TenantAgenticToolName,
  TenantAgenticToolSettings,
  User,
} from '@agor-live/client';
import { useEffect, useState } from 'react';
import { hasConfiguredCredentialFor } from '../OnboardingBanners/bannerLogic';

export type AiConnection = 'connected' | 'not-connected' | 'unknown';

/**
 * Whether each tool can run for this person. Fail safe, as the credential
 * banner: a tool is "not connected" only when the server's auth check says so.
 * Stored credentials count as connected without a check.
 */
export function useAiConnections(
  tools: readonly AgenticToolName[],
  user: User | null | undefined,
  settings: ReadonlyMap<TenantAgenticToolName, TenantAgenticToolSettings>,
  onCheckAuth?: (tool: AgenticToolName) => Promise<AuthCheckResult>,
  /** Bump to check again, e.g. after a connect. */
  version = 0
): Record<string, AiConnection> {
  const stored = Object.fromEntries(
    tools.map((tool) => [
      tool,
      hasConfiguredCredentialFor(user, tool, settings.get(tool as TenantAgenticToolName)),
    ])
  );
  const unstored = tools.filter((tool) => !stored[tool]);
  const [checked, setChecked] = useState<Record<string, AiConnection>>({});
  const key = `${user?.user_id ?? ''}:${version}:${unstored.join(',')}`;

  // biome-ignore lint/correctness/useExhaustiveDependencies: `key` covers the user, version and tools to check.
  useEffect(() => {
    if (!onCheckAuth || unstored.length === 0) return;
    let cancelled = false;
    for (const tool of unstored) {
      onCheckAuth(tool)
        .then((result) =>
          result.status === 'authenticated'
            ? 'connected'
            : result.status === 'unauthenticated'
              ? 'not-connected'
              : 'unknown'
        )
        .catch((): AiConnection => 'unknown')
        .then((state) => {
          if (!cancelled) setChecked((current) => ({ ...current, [`${key}:${tool}`]: state }));
        });
    }
    return () => {
      cancelled = true;
    };
  }, [key, onCheckAuth]);

  return Object.fromEntries(
    tools.map((tool) => [
      tool,
      stored[tool] ? 'connected' : (checked[`${key}:${tool}`] ?? 'unknown'),
    ])
  );
}
