/**
 * Durable internal Task identities. Each keeps its source's UUIDv7 timestamp
 * prefix, so a callback or auto-resume Task's ID is not in turn order: it can
 * sort before turns that ran earlier in its Session.
 */
import { createHash } from 'node:crypto';
import type { GatewayInboundEventID, MessageID, SessionID, TaskID } from '../types';

function stableTaskId(sourceId: string, domain: string, discriminator = ''): TaskID {
  const digest = createHash('sha256')
    .update(`${domain}\0${sourceId}\0${discriminator}`)
    .digest('hex');
  const source = sourceId.replaceAll('-', '').toLowerCase();
  const timestampPrefix = /^[0-9a-f]{12}/.test(source) ? source.slice(0, 12) : digest.slice(0, 12);
  const compact = `${timestampPrefix}7${digest.slice(0, 19)}`.split('');
  compact[16] = ['8', '9', 'a', 'b'][Number.parseInt(digest[19] ?? '0', 16) % 4]!;
  const value = compact.join('');
  return `${value.slice(0, 8)}-${value.slice(8, 12)}-${value.slice(12, 16)}-${value.slice(16, 20)}-${value.slice(20)}` as TaskID;
}

/** One durable Task per source completion event and callback target. */
export function completionCallbackTaskId(sourceTaskId: TaskID, targetSessionId: SessionID): TaskID {
  return stableTaskId(sourceTaskId, 'session_completion', targetSessionId);
}

/** One durable auto-resume Task per widget message. */
export function widgetAutoResumeTaskId(widgetId: MessageID): TaskID {
  return stableTaskId(widgetId, 'widget_auto_resume');
}

/**
 * One re-admission Task per Task that failed to start on a transient database
 * error, so racing failure handlers converge on a single retry.
 */
export function taskStartRetryTaskId(failedTaskId: TaskID): TaskID {
  return stableTaskId(failedTaskId, 'task_start_retry');
}

/** One stable prompt Task for one durably admitted provider event. */
export function gatewayInboundTaskId(eventId: GatewayInboundEventID): TaskID {
  return stableTaskId(eventId, 'gateway_inbound_prompt');
}

/** Stable first-Session identity if listener recovery repeats initial admission. */
export function gatewayInboundSessionId(eventId: GatewayInboundEventID): SessionID {
  return stableTaskId(eventId, 'gateway_inbound_session') as unknown as SessionID;
}
