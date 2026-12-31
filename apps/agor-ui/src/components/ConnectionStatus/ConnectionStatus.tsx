import {
  CheckCircleOutlined,
  CloseOutlined,
  LoadingOutlined,
  ReloadOutlined,
  WarningOutlined,
} from '@ant-design/icons';
import { Space, Tooltip } from 'antd';
import type { ReactNode } from 'react';
import { useEffect, useRef, useState } from 'react';
import {
  CONNECTION_LOST_MESSAGE,
  formatOutOfSyncMessage,
  useConnectionState,
} from '../../contexts/ConnectionContext';
import { uiText } from '../../i18n';
import { Tag, type TagProps } from '../Tag';

export interface ConnectionStatusProps {
  connected: boolean;
  connecting: boolean;
  onRetry?: () => void;
}

/** Offer a non-destructive retry after a prolonged reconnect. */
const STUCK_RECONNECT_MS = 20_000;

/**
 * Disconnect duration above which we surface the "Reconnected, sync now"
 * cue on the next successful reconnect. Below this, the user almost
 * certainly didn't miss anything material (real-time events that fire in a
 * 1–10s gap are rare enough not to warrant nagging). At 10s we start to
 * plausibly miss messages, comments, or session updates that the byId
 * caches won't notice are gone.
 */
const STALE_THRESHOLD_MS = 10_000;

/**
 * How long the "Reconnected, sync now" cue stays in the navbar before
 * auto-dismissing. The cue is a *suggestion*, not a requirement — the
 * around-hook + per-conversation resync listeners catch the common cases;
 * this nudges the user only when the gap was long enough that something
 * subtle might have slipped through. 60s is long enough to notice and
 * decide; short enough that a tab left open all day doesn't accumulate a
 * permanent yellow tag.
 */
const STALE_AUTO_DISMISS_MS = 60_000;

/** How long the green "Connected" flash lingers after a short reconnect. */
const CONNECTED_FLASH_MS = 3_000;

interface StatusTagProps {
  tooltip: ReactNode;
  icon: ReactNode;
  color: TagProps['color'];
  onClick?: () => void;
  children: ReactNode;
}

/**
 * Local helper that collapses the repeated Tooltip + Tag + Space scaffolding
 * across the seven branches below. Cursor flips to `pointer` whenever the
 * tag is actionable so a future variant can't silently lose the affordance.
 */
const StatusTag: React.FC<StatusTagProps> = ({ tooltip, icon, color, onClick, children }) => (
  <Tooltip title={tooltip} placement="bottom">
    <Tag
      icon={icon}
      color={color}
      onClick={onClick}
      style={{
        margin: 0,
        display: 'flex',
        alignItems: 'center',
        cursor: onClick ? 'pointer' : 'default',
      }}
    >
      <Space size={4}>{children}</Space>
    </Tag>
  </Tooltip>
);

/**
 * ConnectionStatus — navbar tag that communicates connection state and the
 * action the user can take. The component is intentionally honest about
 * what's recoverable on its own (transient reconnects) vs. what needs
 * user-driven intervention (terminal stuck-state, post-long-gap data
 * staleness).
 *
 * State machine, in priority order:
 *
 * 1. **New version, reload** (warning, click → reload) — daemon SHA changed under us.
 *    Reload is mandatory; UI bundle assumes a contract that's no longer there.
 * 2. **Still reconnecting** (warning, click → retry) — we've been `connecting`
 *    for > STUCK_RECONNECT_MS without succeeding. Honest "this isn't
 *    fixing itself" cue.
 * 3. **Disconnected** (error, click → retry) — `!connected && !connecting`,
 *    typically socket-server-disconnect after the manual-reconnect cap is
 *    hit.
 * 4. **Reconnecting…** (warning, click → retry) — the normal transient
 *    reconnect window, once the 1.5 s grace window has passed. Click is a manual escape hatch in case socket.io's
 *    own retry is on a slow cycle.
 * 5. **Reconnected, sync now** (warning, click → retry, × dismiss) —
 *    just reconnected after a gap ≥ STALE_THRESHOLD_MS. The byId caches
 *    and reactive sessions auto-resync for the common cases, but a long
 *    gap can drop subtle updates (sessions removed/added, comments,
 *    permission changes). Suggested-not-required.
 * 6. **Connected** (success, ephemeral) — brief flash after a short
 *    reconnect that didn't qualify as stale.
 * 7. **Nothing** — steady-state connected, no clutter.
 */
export const ConnectionStatus: React.FC<ConnectionStatusProps> = ({
  connected,
  connecting,
  onRetry,
}) => {
  const { outOfSync, capturedSha, currentSha } = useConnectionState();

  // Timestamp the user lost connection (entered `connecting` for any reason).
  // We track on raw `connecting` rather than `connecting && !connected`
  // because useAgorClient keeps `connected=true` for a 1.5s grace window
  // (DISCONNECT_GRACE_MS in apps/agor-ui/src/hooks/useAgorClient.ts) to
  // avoid flickering disabled-button states on quick reconnects. If we only
  // started the timer once `connected` flipped, sub-grace reconnects would
  // never get the green flash, and longer reconnects would understate
  // downtime by the grace duration (worse for a backgrounded tab where the
  // grace setTimeout is throttled). Ref + state in lockstep — ref so the
  // timing survives a tear-down between effect runs, state so renders see
  // the up-to-date value for the stuck-too-long derivation below.
  const disconnectStartedAtRef = useRef<number | null>(null);
  const [disconnectStartedAt, setDisconnectStartedAt] = useState<number | null>(null);

  // Reflects the most recent reconnect we judged "stale enough to surface a
  // refresh cue for." Set when connection comes back after ≥ STALE_THRESHOLD_MS;
  // cleared on user action (click reload or click ×) or after auto-dismiss.
  const [staleSince, setStaleSince] = useState<number | null>(null);

  // Brief green "Connected" flash after a short reconnect (< stale threshold)
  // so the user gets a quick "we noticed and fixed it" confirmation when
  // there's no other cue to render. Long reconnects show the actionable
  // "Reconnected, sync now" cue instead, so the two never compete.
  const [showConnected, setShowConnected] = useState(false);

  // Forces re-render every second while `connecting`, so the stuck-reconnect
  // escalation fires without us having to push timing state up into
  // useAgorClient. Cheap (the navbar is the only consumer); only ticks when
  // we're actually waiting.
  const [, setTick] = useState(0);
  useEffect(() => {
    if (!connecting) return;
    const id = setInterval(() => setTick((n) => n + 1), 1000);
    return () => clearInterval(id);
  }, [connecting]);

  // Track the disconnect → reconnect transition. Record on raw `connecting`
  // (see disconnectStartedAtRef comment for why), and resolve only when the
  // socket is *actually* back (`connected && !connecting`) — we don't want a
  // transient `connecting=false, connected=false` (e.g. the manual-reconnect
  // cap-hit branch in useAgorClient) to be mistaken for recovery and clear
  // the timer. That branch leaves the user in "Disconnected"; if they later
  // recover by clicking retry, we should still count the full elapsed time.
  useEffect(() => {
    if (connecting) {
      if (disconnectStartedAtRef.current === null) {
        const now = Date.now();
        disconnectStartedAtRef.current = now;
        setDisconnectStartedAt(now);
      }
      return;
    }
    if (connected && disconnectStartedAtRef.current !== null) {
      const downFor = Date.now() - disconnectStartedAtRef.current;
      disconnectStartedAtRef.current = null;
      setDisconnectStartedAt(null);
      if (downFor >= STALE_THRESHOLD_MS) {
        setStaleSince(Date.now());
      } else {
        setShowConnected(true);
      }
    }
  }, [connecting, connected]);

  // Hide the green flash after a short delay. Long enough to register,
  // short enough not to clutter.
  useEffect(() => {
    if (!showConnected) return;
    const id = setTimeout(() => setShowConnected(false), CONNECTED_FLASH_MS);
    return () => clearTimeout(id);
  }, [showConnected]);

  // Auto-dismiss the stale cue after STALE_AUTO_DISMISS_MS — a long-open
  // tab shouldn't accumulate a yellow nag forever. User action (reload or
  // dismiss) also clears it.
  useEffect(() => {
    if (staleSince === null) return;
    const id = setTimeout(() => setStaleSince(null), STALE_AUTO_DISMISS_MS);
    return () => clearTimeout(id);
  }, [staleSince]);

  // --- 1. Out of sync (highest priority) ---
  // Backend redeployed under us. Reload is mandatory because the bundled UI
  // may reference removed services. No auto-reload, since it would nuke a
  // half-typed message or open modal.
  if (outOfSync) {
    return (
      <StatusTag
        tooltip={formatOutOfSyncMessage(capturedSha, currentSha)}
        icon={<ReloadOutlined />}
        color="warning"
        onClick={() => window.location.reload()}
      >
        <span>{uiText('New version, reload')}</span>
      </StatusTag>
    );
  }

  const stuckTooLong =
    connecting &&
    disconnectStartedAt !== null &&
    Date.now() - disconnectStartedAt >= STUCK_RECONNECT_MS;

  // --- 2. Still reconnecting (escalated stuck state) ---
  // Retry the existing client; routine network recovery must not discard drafts.
  if (stuckTooLong) {
    return (
      <StatusTag
        tooltip={uiText(
          "Agor hasn't answered for 20 seconds. Click to try again without losing unsaved work."
        )}
        icon={<ReloadOutlined />}
        color="warning"
        onClick={onRetry}
      >
        <span>{uiText('Still reconnecting')}</span>
      </StatusTag>
    );
  }

  // --- 3. Disconnected (transient, before escalation) ---
  // Matches the previous behavior. The retry button kicks `client.io.connect()`
  // via useAgorClient's `retryConnection`.
  if (!connected && !connecting) {
    return (
      <StatusTag
        tooltip={uiText('{0} Click to reconnect.', CONNECTION_LOST_MESSAGE)}
        icon={<WarningOutlined />}
        color="error"
        onClick={onRetry}
      >
        <span>{uiText('Disconnected')}</span>
      </StatusTag>
    );
  }

  // --- 4. Reconnecting (now clickable for manual retry) ---
  // Used to be passive. The click handler gives the user an escape hatch
  // when socket.io's exponential backoff is on a 5s sleep — instead of
  // sitting and waiting, they can force a retry attempt right now.
  // Inside the 1.5 s grace window (`connected` still true) show nothing, as mobile does.
  if (connecting) {
    if (connected) return null;
    return (
      <StatusTag
        tooltip={uiText('Reconnecting to Agor. Click to try now.')}
        icon={<LoadingOutlined spin />}
        color="warning"
        onClick={onRetry}
      >
        <span>{uiText('Reconnecting…')}</span>
      </StatusTag>
    );
  }

  // --- 5. Reconnected, sync now (post-long-gap cue) ---
  // Suggested, not required. The around-hook + per-conversation resync
  // listeners already pick up the common cases; this nudges the user only
  // when the gap was long enough that something subtle (a removed session,
  // a comment, a permission change) might have slipped through. Reload is
  // no longer necessary here: retry the authenticated client and its resync
  // listeners without losing unsaved state.
  if (staleSince !== null) {
    return (
      <StatusTag
        tooltip={uiText(
          'You were disconnected for a while, so some data may be out of date. Click to sync without losing unsaved work.'
        )}
        icon={<ReloadOutlined />}
        color="warning"
        onClick={() => {
          setStaleSince(null);
          onRetry?.();
        }}
      >
        <span>{uiText('Reconnected, sync now')}</span>
        <CloseOutlined
          aria-label={uiText('Dismiss')}
          onClick={(e) => {
            e.stopPropagation();
            setStaleSince(null);
          }}
          style={{ fontSize: 10, opacity: 0.7 }}
        />
      </StatusTag>
    );
  }

  // --- 6. Connected (ephemeral success flash for short reconnects) ---
  // Only set when the gap was below STALE_THRESHOLD_MS — long-gap
  // reconnects route to "Reconnected, sync now" above instead, so the
  // two cues never compete.
  if (showConnected) {
    return (
      <StatusTag
        tooltip={uiText('Connected to Agor.')}
        icon={<CheckCircleOutlined />}
        color="success"
      >
        <span>{uiText('Connected')}</span>
      </StatusTag>
    );
  }

  // --- 7. Nothing (steady state) ---
  return null;
};
