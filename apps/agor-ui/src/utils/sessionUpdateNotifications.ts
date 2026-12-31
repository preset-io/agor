import type { Session, SessionID } from '@agor-live/client';
import type { AuthorityOperation } from '../hooks/useAuthorityOperationGuard';
import { uiText } from '../i18n';
import { formatActionError } from './connectionErrors';

export type LatestSessionUpdateRequests = Map<SessionID, symbol>;

interface RunSessionUpdateWithLatestNotificationOptions {
  sessionId: SessionID;
  updates: Partial<Session>;
  latestRequests: LatestSessionUpdateRequests;
  authority: Pick<AuthorityOperation, 'isCurrent'>;
  updateSession: (sessionId: SessionID, updates: Partial<Session>) => Promise<Session>;
  showSuccess: (message: string) => void;
  showError: (message: string) => void;
}

/**
 * Persist a session update while keeping completion feedback latest-only.
 *
 * Requests for different sessions are independent. If requests for one session
 * overlap, only the newest request may notify; an authority change or unmount
 * suppresses every completion from the obsolete UI lifetime.
 */
export async function runSessionUpdateWithLatestNotification({
  sessionId,
  updates,
  latestRequests,
  authority,
  updateSession,
  showSuccess,
  showError,
}: RunSessionUpdateWithLatestNotificationOptions): Promise<void> {
  if (!authority.isCurrent()) return;

  const request = Symbol(sessionId);
  latestRequests.set(sessionId, request);
  let errorMessage: string | undefined;
  try {
    await updateSession(sessionId, updates);
  } catch (error) {
    errorMessage = formatActionError(uiText('update the session'), error, { idempotent: true });
  }

  if (!authority.isCurrent() || latestRequests.get(sessionId) !== request) return;
  latestRequests.delete(sessionId);

  if (errorMessage) showError(errorMessage);
  else showSuccess(uiText('Session updated.'));
}
