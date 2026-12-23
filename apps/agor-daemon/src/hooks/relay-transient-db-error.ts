import { isTransientDbConnectionError, TRANSIENT_DB_CONNECTION_ERROR_REASON } from '@agor/core/db';
import { Unavailable } from '@agor/core/feathers';
import type { HookContext } from '@agor/core/types';

/** Preserve the live DB verdict across Feathers serialization, without SQL or parameters. */
export async function relayTransientDbError(
  _context: HookContext,
  next: () => Promise<void>
): Promise<void> {
  try {
    await next();
  } catch (error) {
    if (!isTransientDbConnectionError(error)) throw error;
    throw new Unavailable('The database connection was interrupted. Retry the operation.', {
      reason: TRANSIENT_DB_CONNECTION_ERROR_REASON,
    });
  }
}
