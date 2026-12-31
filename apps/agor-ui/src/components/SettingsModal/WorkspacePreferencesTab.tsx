import type { AgorClient, CapabilityPolicyWorkspacePreferences, User } from '@agor-live/client';
import { hasMinimumRole, ROLES } from '@agor-live/client';
import { Button, Card, Flex, Skeleton, Switch, Typography, theme } from 'antd';
import { useEffect, useState } from 'react';
import { uiText } from '../../i18n';
import {
  type ActionErrorCopy,
  describeActionError,
  formatActionError,
  notConnectedMessage,
} from '../../utils/connectionErrors';
import { useThemedMessage } from '../../utils/message';
import { ActionErrorNotice } from '../CompactNotice';

const DEFAULT_PREFERENCES: CapabilityPolicyWorkspacePreferences = {
  session_sharing_enabled: false,
};

export interface WorkspacePreferencesTabProps {
  client: AgorClient | null;
  currentUser?: User | null;
}

export const WorkspacePreferencesTab: React.FC<WorkspacePreferencesTabProps> = ({
  client,
  currentUser,
}) => {
  const { showSuccess, showError } = useThemedMessage();
  const { token } = theme.useToken();
  const [value, setValue] = useState(DEFAULT_PREFERENCES);
  const [saved, setSaved] = useState(DEFAULT_PREFERENCES);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<ActionErrorCopy | null>(null);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const isAdmin = hasMinimumRole(currentUser?.role, ROLES.ADMIN);

  // biome-ignore lint/correctness/useExhaustiveDependencies: loadAttempt re-runs the load on Try again
  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    if (!client) {
      setLoading(false);
      setError({ message: notConnectedMessage(uiText('load workspace preferences')), raw: null });
      return;
    }
    client
      .service('workspace-preferences')
      .find()
      .then((preferences) => {
        if (cancelled) return;
        setValue(preferences);
        setSaved(preferences);
      })
      .catch((reason: unknown) => {
        if (!cancelled) {
          setError(
            describeActionError(uiText('load workspace preferences'), reason, { idempotent: true })
          );
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [client, loadAttempt]);

  const dirty = value.session_sharing_enabled !== saved.session_sharing_enabled;

  const save = async () => {
    if (!client || !isAdmin) return;
    setSaving(true);
    try {
      const next = await client.service('workspace-preferences').patch(null, value);
      setValue(next);
      setSaved(next);
      showSuccess(uiText('Workspace preferences saved.'));
    } catch (reason) {
      showError(
        formatActionError(uiText('save workspace preferences'), reason, { idempotent: true })
      );
    } finally {
      setSaving(false);
    }
  };

  return (
    <Flex vertical gap={token.paddingLG} style={{ maxWidth: 720 }}>
      <div>
        <Typography.Title
          level={4}
          style={{ marginTop: 0, marginBottom: token.marginXXS, fontWeight: 500 }}
        >
          {uiText('Workspace Preferences')}
        </Typography.Title>
        <Typography.Text type="secondary">
          {uiText('Workspace-wide product settings.')}
        </Typography.Text>
      </div>

      {loading ? (
        <Skeleton active paragraph={{ rows: 3 }} />
      ) : error ? (
        <ActionErrorNotice
          error={error}
          action={
            client
              ? { label: uiText('Try again'), onClick: () => setLoadAttempt((n) => n + 1) }
              : undefined
          }
        />
      ) : (
        <Card size="small">
          <Flex justify="space-between" align="flex-start" gap={token.paddingLG} wrap>
            <Flex vertical gap={token.paddingXXS} style={{ flex: 1, minWidth: 240 }}>
              <Typography.Text strong>{uiText('Session sharing')}</Typography.Text>
              <Typography.Text type="secondary">
                {uiText(
                  'Let Board and Branch Managers allow collaborators to continue one another’s branch-home sessions. Off disables and clears every board and branch opt-in.'
                )}
              </Typography.Text>
            </Flex>
            <Switch
              checked={value.session_sharing_enabled}
              disabled={!isAdmin}
              aria-label={uiText('Allow session sharing in this workspace')}
              onChange={(session_sharing_enabled) => setValue({ session_sharing_enabled })}
            />
          </Flex>
          {!isAdmin && (
            <Typography.Text
              type="secondary"
              style={{ display: 'block', marginTop: token.marginSM }}
            >
              {uiText('Only administrators can change this setting.')}
            </Typography.Text>
          )}
        </Card>
      )}

      {isAdmin && !loading && !error && (
        <Flex justify="flex-end">
          <Button type="primary" disabled={!dirty} loading={saving} onClick={save}>
            {uiText('Save')}
          </Button>
        </Flex>
      )}
    </Flex>
  );
};
