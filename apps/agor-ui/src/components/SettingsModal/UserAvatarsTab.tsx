import type {
  AgorClient,
  GatewayChannel,
  UserAvatarSettings,
  UserAvatarSyncResult,
} from '@agor-live/client';
import { Alert, Button, Card, Checkbox, Flex, Select, Space, Typography } from 'antd';
import { useEffect, useLayoutEffect, useMemo, useState } from 'react';
import { mapToSortedArray } from '@/utils/mapHelpers';
import {
  type AuthorityOperation,
  useAuthorityOperationGuard,
} from '../../hooks/useAuthorityOperationGuard';
import { uiLocale, uiText } from '../../i18n';
import {
  type ActionErrorCopy,
  describeActionError,
  formatActionError,
} from '../../utils/connectionErrors';
import { useThemedMessage } from '../../utils/message';
import { ActionErrorNotice } from '../CompactNotice';

interface UserAvatarsTabProps {
  client: AgorClient | null;
  gatewayChannelById: Map<string, GatewayChannel>;
  identityKey: string | null;
  operationScope: readonly unknown[] | null;
}

type UsersAvatarClient = {
  getAvatarSettings(data?: unknown): Promise<UserAvatarSettings>;
  updateAvatarSettings(data: Partial<UserAvatarSettings>): Promise<UserAvatarSettings>;
  syncAvatars(data: {
    gateway_channel_id?: string | null;
    user_id?: string;
  }): Promise<UserAvatarSyncResult>;
};

function usersAvatarClient(client: AgorClient): UsersAvatarClient {
  return client.service('users') as unknown as UsersAvatarClient;
}

const DEFAULT_SETTINGS: UserAvatarSettings = {
  enabled: false,
  provider: null,
  gateway_channel_id: null,
};

export const UserAvatarsTab: React.FC<UserAvatarsTabProps> = ({
  client,
  gatewayChannelById,
  identityKey,
  operationScope,
}) => {
  const { showSuccess, showError } = useThemedMessage();
  const [settings, setSettings] = useState<UserAvatarSettings>(DEFAULT_SETTINGS);
  const [enabled, setEnabled] = useState(false);
  const [gatewayId, setGatewayId] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [lastResult, setLastResult] = useState<UserAvatarSyncResult | null>(null);
  const [loadError, setLoadError] = useState<ActionErrorCopy | null>(null);
  const [loadAttempt, setLoadAttempt] = useState(0);
  // Until the saved settings load, the form holds defaults that must not be saved over them.
  const [loaded, setLoaded] = useState(false);
  const operationGuard = useAuthorityOperationGuard(operationScope);

  // biome-ignore lint/correctness/useExhaustiveDependencies: authorityKey intentionally erases caller-specific status
  useLayoutEffect(() => {
    setSettings(DEFAULT_SETTINGS);
    setEnabled(false);
    setGatewayId(null);
    setLoading(false);
    setSyncing(false);
    setLastResult(null);
    setLoadError(null);
    setLoaded(false);
  }, [identityKey]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: operationScope intentionally releases stale generation-owned UI locks
  useLayoutEffect(() => {
    setLoading(false);
    setSyncing(false);
  }, [operationScope]);

  const slackGateways = useMemo(
    () =>
      mapToSortedArray(gatewayChannelById, (a, b) => a.name.localeCompare(b.name)).filter(
        (channel) => channel.channel_type === 'slack'
      ),
    [gatewayChannelById]
  );

  // biome-ignore lint/correctness/useExhaustiveDependencies: loadAttempt re-runs the load on Try again
  useEffect(() => {
    const operation = operationGuard.begin();
    if (!client || !operation.isCurrent()) return;
    setLoading(true);
    setLoadError(null);
    usersAvatarClient(client)
      .getAvatarSettings({})
      .then((value) => {
        if (!operation.isCurrent()) return;
        const next = value as unknown as UserAvatarSettings;
        setSettings(next);
        setEnabled(next.enabled);
        setGatewayId(next.gateway_channel_id);
        setLastResult(next.last_sync_result ?? null);
        setLoaded(true);
      })
      .catch((error) => {
        if (operation.isCurrent()) {
          setLoadError(
            describeActionError(uiText('load avatar settings'), error, { idempotent: true })
          );
        }
      })
      .finally(() => {
        if (operation.isCurrent()) setLoading(false);
      });
    return () => operation.cancel();
  }, [client, operationGuard, loadAttempt]);

  const save = async (
    operation: AuthorityOperation,
    nextEnabled = enabled,
    nextGatewayId = gatewayId
  ) => {
    if (!client || !loaded || !operation.isCurrent()) return;
    const saved = (await usersAvatarClient(client).updateAvatarSettings({
      enabled: nextEnabled,
      provider: nextEnabled ? 'slack' : null,
      gateway_channel_id: nextEnabled ? nextGatewayId : null,
    } as Partial<UserAvatarSettings>)) as UserAvatarSettings;
    if (!operation.isCurrent()) return;
    setSettings(saved);
    setEnabled(saved.enabled);
    setGatewayId(saved.gateway_channel_id);
  };

  const enableWithCurrentGateway = async (nextEnabled: boolean) => {
    const operation = operationGuard.begin();
    if (!operation.isCurrent()) return;
    const previousEnabled = enabled;
    setEnabled(nextEnabled);
    if (nextEnabled && !gatewayId) {
      return;
    }
    try {
      await save(operation, nextEnabled, gatewayId);
    } catch (error) {
      if (!operation.isCurrent()) return;
      setEnabled(previousEnabled);
      showError(formatActionError(uiText('save avatar settings'), error, { idempotent: true }));
    }
  };

  const selectGateway = async (nextGatewayId: string) => {
    const operation = operationGuard.begin();
    if (!operation.isCurrent()) return;
    const previousGatewayId = gatewayId;
    setGatewayId(nextGatewayId);
    if (!enabled) {
      return;
    }
    try {
      await save(operation, true, nextGatewayId);
    } catch (error) {
      if (!operation.isCurrent()) return;
      setGatewayId(previousGatewayId);
      showError(formatActionError(uiText('save avatar settings'), error, { idempotent: true }));
    }
  };

  const runSync = async () => {
    const operation = operationGuard.begin();
    if (!client || !gatewayId || !operation.isCurrent()) return;
    setSyncing(true);
    try {
      try {
        await save(operation, true, gatewayId);
      } catch (error) {
        if (operation.isCurrent()) {
          showError(formatActionError(uiText('save avatar settings'), error, { idempotent: true }));
        }
        return;
      }
      if (!operation.isCurrent()) return;
      const result = (await usersAvatarClient(client).syncAvatars({
        gateway_channel_id: gatewayId,
      })) as UserAvatarSyncResult;
      if (!operation.isCurrent()) return;
      setLastResult(result);
      showSuccess(
        uiText(
          'Synced Slack avatars: {0} updated, {1} skipped, {2} failed',
          result.updated,
          result.skipped,
          result.failed
        )
      );
    } catch (error) {
      if (!operation.isCurrent()) return;
      showError(formatActionError(uiText('sync Slack avatars'), error, { idempotent: true }));
    } finally {
      if (operation.isCurrent()) setSyncing(false);
    }
  };

  return (
    <Space direction="vertical" size="large" style={{ width: '100%' }}>
      <div>
        <Typography.Title level={4} style={{ margin: 0, fontWeight: 500 }}>
          {uiText('User Slack avatars')}
        </Typography.Title>
        <Typography.Text type="secondary">
          {uiText(
            'Use a Slack gateway bot token to sync Slack profile image URLs onto Agor users by email. Agor prefers avatar_url when present and falls back to each user’s emoji tile.'
          )}
        </Typography.Text>
      </div>

      {loadError && (
        <ActionErrorNotice
          error={loadError}
          action={{ label: uiText('Try again'), onClick: () => setLoadAttempt((n) => n + 1) }}
        />
      )}

      {!loadError && (
        <Card loading={loading} size="small">
          <Space direction="vertical" size="middle" style={{ width: '100%' }}>
            <Checkbox
              checked={enabled}
              onChange={(event) => enableWithCurrentGateway(event.target.checked)}
            >
              {uiText('Enable Slack-synced avatars')}
            </Checkbox>

            <Typography.Text type="secondary">
              {uiText(
                'Disabling this stops Slack avatar refreshes and removes only Slack-synced avatar URLs. Manually/provider-set avatar URLs are preserved.'
              )}
            </Typography.Text>

            <Flex gap={12} align="center" wrap="wrap">
              <Select
                style={{ minWidth: 320 }}
                placeholder={uiText('Select Slack gateway')}
                value={gatewayId ?? undefined}
                onChange={selectGateway}
                options={slackGateways.map((channel) => ({
                  value: channel.id,
                  label: `${channel.name}${channel.enabled ? '' : ' (disabled)'}`,
                }))}
              />
              <Button
                type="primary"
                disabled={!enabled || !gatewayId}
                loading={syncing}
                onClick={runSync}
              >
                {uiText('Sync now')}
              </Button>
            </Flex>

            {lastResult && (
              <Typography.Text type={lastResult.failed ? 'warning' : 'secondary'}>
                {uiText(
                  'Last sync: {0} updated, {1} skipped, {2} failed at {3}.',
                  lastResult.updated,
                  lastResult.skipped,
                  lastResult.failed,
                  new Date(lastResult.finished_at).toLocaleString(uiLocale)
                )}
              </Typography.Text>
            )}

            {lastResult?.failures?.length ? (
              <Alert
                type="warning"
                showIcon
                message={uiText('Avatar sync failures')}
                description={
                  <Space direction="vertical" size={4}>
                    {lastResult.failures.slice(0, 5).map((failure) => (
                      <Typography.Text
                        key={`${failure.user_id}-${failure.reason}`}
                        type="secondary"
                      >
                        {failure.email || failure.user_id}: {failure.reason}
                      </Typography.Text>
                    ))}
                    {lastResult.failures.length > 5 && (
                      <Typography.Text type="secondary">
                        {uiText('…and')} {lastResult.failures.length - 5} {uiText('more.')}
                      </Typography.Text>
                    )}
                  </Space>
                }
              />
            ) : null}

            {settings.last_sync_at && !lastResult && (
              <Typography.Text type="secondary">
                {uiText('Last sync:')} {new Date(settings.last_sync_at).toLocaleString(uiLocale)}.
              </Typography.Text>
            )}
          </Space>
        </Card>
      )}
    </Space>
  );
};
