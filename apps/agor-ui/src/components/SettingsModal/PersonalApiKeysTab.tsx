import { USER_API_KEYS_SERVICE_PATH, type UserApiKeySource } from '@agor/core/types';
import type { AgorClient } from '@agor-live/client';
import { CopyOutlined, DeleteOutlined, KeyOutlined, PlusOutlined } from '@ant-design/icons';
import {
  Alert,
  Button,
  Input,
  Popconfirm,
  Space,
  Table,
  Tag,
  Tooltip,
  Typography,
  theme,
} from 'antd';
import { useCallback, useEffect, useLayoutEffect, useMemo, useState } from 'react';
import { getDaemonUrl } from '@/config/daemon';
import {
  type AuthorityOperation,
  useAuthorityOperationGuard,
} from '../../hooks/useAuthorityOperationGuard';
import { uiLocale, uiText } from '../../i18n';
import { copyToClipboard } from '../../utils/clipboard';
import {
  type ActionErrorCopy,
  describeActionError,
  formatActionError,
  isInFlightConnectionLossError,
} from '../../utils/connectionErrors';
import { useThemedMessage } from '../../utils/message';
import { filterBySettingsSearch } from '../../utils/settingsSearch';
import { ActionErrorNotice } from '../CompactNotice';
import { HighlightMatch } from '../HighlightMatch';
import { ResponsiveSettingsHeader } from './ResponsiveSettingsHeader';

const API_KEY_CREATE_UNCONFIRMED = uiText(
  "The connection to Agor dropped before this was confirmed. If a new key appears in the list, revoke it and create another. Its secret can't be shown again."
);

interface ApiKeyEntry {
  id: string;
  name: string;
  prefix: string;
  /** `cli_login` keys are minted per machine by `agor login`. */
  source?: UserApiKeySource;
  created_at: string;
  last_used_at?: string;
}

interface PersonalApiKeysTabProps {
  client: AgorClient | null;
  identityKey: string | null;
  operationScope: readonly unknown[] | null;
}

export const PersonalApiKeysTab: React.FC<PersonalApiKeysTabProps> = ({
  client,
  identityKey,
  operationScope,
}) => {
  const [keys, setKeys] = useState<ApiKeyEntry[]>([]);
  const [loading, setLoading] = useState(false);
  const [creating, setCreating] = useState(false);
  const [newKeyName, setNewKeyName] = useState('');
  const [showCreateModal, setShowCreateModal] = useState(false);
  const [newlyCreatedKey, setNewlyCreatedKey] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [searchTerm, setSearchTerm] = useState('');
  const [loadError, setLoadError] = useState<ActionErrorCopy | null>(null);
  const [createError, setCreateError] = useState<ActionErrorCopy | null>(null);
  // A create whose reply was lost may have minted a key; block a second click until the name changes.
  const [createUnconfirmed, setCreateUnconfirmed] = useState(false);
  const { token } = theme.useToken();
  const { showSuccess, showError } = useThemedMessage();
  const operationGuard = useAuthorityOperationGuard(operationScope);

  // A full key is caller-private and is intentionally erased in layout, rather
  // than waiting for passive cleanup, when Settings changes identity in place.
  // biome-ignore lint/correctness/useExhaustiveDependencies: authorityKey intentionally erases the displayed raw key
  useLayoutEffect(() => {
    setKeys([]);
    setNewKeyName('');
    setShowCreateModal(false);
    setNewlyCreatedKey(null);
    setDeletingId(null);
    setLoadError(null);
    setCreateError(null);
    setCreateUnconfirmed(false);
  }, [identityKey]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: operationScope intentionally releases stale generation-owned UI locks
  useLayoutEffect(() => {
    setLoading(false);
    setCreating(false);
    setDeletingId(null);
  }, [operationScope]);

  const fetchKeys = useCallback(
    async (operation?: AuthorityOperation) => {
      const request = operation ?? operationGuard.begin();
      if (!client || !request.isCurrent()) return;
      setLoading(true);
      try {
        const result = await client.service(USER_API_KEYS_SERVICE_PATH).findAll({});
        if (!request.isCurrent()) return;
        setKeys(result as ApiKeyEntry[]);
        setLoadError(null);
      } catch (err) {
        if (!request.isCurrent()) return;
        setLoadError(describeActionError(uiText('load your API keys'), err, { idempotent: true }));
      } finally {
        if (request.isCurrent()) setLoading(false);
      }
    },
    [client, operationGuard]
  );

  useEffect(() => {
    fetchKeys();
  }, [fetchKeys]);

  const handleCreate = async () => {
    const operation = operationGuard.begin();
    if (!client || !newKeyName.trim() || creating || createUnconfirmed || !operation.isCurrent())
      return;
    const name = newKeyName.trim();
    setCreating(true);
    setCreateError(null);
    try {
      const result = (await client.service(USER_API_KEYS_SERVICE_PATH).create({ name })) as {
        rawKey: string;
        key: ApiKeyEntry;
      };
      if (!operation.isCurrent()) return;
      setNewlyCreatedKey(result.rawKey);
      setNewKeyName('');
      await fetchKeys(operation);
    } catch (err: unknown) {
      if (!operation.isCurrent()) return;
      if (isInFlightConnectionLossError(err)) {
        setCreateError({ message: API_KEY_CREATE_UNCONFIRMED, raw: null });
        setCreateUnconfirmed(true);
        return;
      }
      setCreateError(describeActionError(uiText('create the API key'), err, { idempotent: false }));
    } finally {
      if (operation.isCurrent()) setCreating(false);
    }
  };

  const handleDelete = async (id: string) => {
    const operation = operationGuard.begin();
    if (!client || !operation.isCurrent()) return;
    setDeletingId(id);
    try {
      await client.service(USER_API_KEYS_SERVICE_PATH).remove(id);
      if (!operation.isCurrent()) return;
      showSuccess(uiText('API key revoked.'));
      await fetchKeys(operation);
    } catch (err: unknown) {
      if (!operation.isCurrent()) return;
      showError(formatActionError(uiText('revoke the API key'), err, { idempotent: true }));
    } finally {
      if (operation.isCurrent()) setDeletingId(null);
    }
  };

  const handleCopy = async (text: string) => {
    const operation = operationGuard.begin();
    if (!operation.isCurrent()) return;
    const ok = await copyToClipboard(text);
    if (!operation.isCurrent()) return;
    if (ok) {
      showSuccess(uiText('API key copied.'));
    } else {
      showError(uiText("Couldn't copy. Select the key and copy it manually."));
    }
  };

  const columns = [
    {
      title: uiText('Name'),
      dataIndex: 'name',
      key: 'name',
      render: (name: string, record: ApiKeyEntry) => (
        <Space size={6} wrap>
          <HighlightMatch text={name} query={searchTerm} />
          {record.source === 'cli_login' && (
            <Tooltip
              title={uiText(
                "Created by agor login for one machine. Delete it to sign that machine's CLI out."
              )}
            >
              <Tag style={{ marginInlineEnd: 0 }}>CLI</Tag>
            </Tooltip>
          )}
        </Space>
      ),
    },
    {
      title: uiText('Key'),
      dataIndex: 'prefix',
      key: 'prefix',
      render: (prefix: string) => (
        <Typography.Text code style={{ fontSize: 12 }}>
          <HighlightMatch text={prefix} query={searchTerm} />
          ...
        </Typography.Text>
      ),
    },
    {
      title: uiText('Created'),
      dataIndex: 'created_at',
      key: 'created_at',
      render: (date: string) => new Date(date).toLocaleDateString(uiLocale),
    },
    {
      title: uiText('Last Used'),
      dataIndex: 'last_used_at',
      key: 'last_used_at',
      render: (date?: string) =>
        date ? new Date(date).toLocaleDateString(uiLocale) : uiText('Never'),
    },
    {
      title: '',
      key: 'actions',
      width: 80,
      render: (_: unknown, record: ApiKeyEntry) => (
        <Popconfirm
          title={uiText('Revoke this API key?')}
          description={uiText('Any applications using this key will lose access.')}
          onConfirm={() => handleDelete(record.id)}
          okText={uiText('Revoke')}
          okType="danger"
        >
          <Button
            type="text"
            danger
            size="small"
            icon={<DeleteOutlined />}
            loading={deletingId === record.id}
          />
        </Popconfirm>
      ),
    },
  ];

  const filteredKeys = useMemo(
    () =>
      filterBySettingsSearch(keys, searchTerm, [
        (key) => key.name,
        (key) => key.prefix,
        (key) => key.id,
        (key) => key.created_at,
        (key) => key.last_used_at,
      ]),
    [keys, searchTerm]
  );

  // Create/reveal render in place of the key list (this tab lives inside the
  // User Settings editor, so a modal here would stack on the Settings modal).
  if (showCreateModal && !newlyCreatedKey) {
    return (
      <div>
        <Typography.Title level={5} style={{ marginTop: 0 }}>
          {uiText('Create API Key')}
        </Typography.Title>
        {createError && <ActionErrorNotice error={createError} style={{ marginBottom: 8 }} />}
        <Typography.Paragraph type="secondary">
          {uiText('Give your key a descriptive name so you can identify it later.')}
        </Typography.Paragraph>
        <Input
          placeholder={uiText('e.g., CI Pipeline, Local Development')}
          value={newKeyName}
          onChange={(e) => {
            setNewKeyName(e.target.value);
            setCreateUnconfirmed(false);
          }}
          onPressEnter={handleCreate}
          maxLength={100}
          autoFocus
        />
        <Space style={{ marginTop: 16, width: '100%', justifyContent: 'flex-end' }}>
          <Button
            onClick={() => {
              setShowCreateModal(false);
              setNewKeyName('');
              setCreateError(null);
              setCreateUnconfirmed(false);
            }}
          >
            {uiText('Cancel')}
          </Button>
          <Button
            type="primary"
            onClick={handleCreate}
            disabled={!newKeyName.trim() || createUnconfirmed}
            loading={creating}
          >
            {uiText('Create')}
          </Button>
        </Space>
      </div>
    );
  }

  if (newlyCreatedKey) {
    return (
      <div>
        <Typography.Title level={5} style={{ marginTop: 0 }}>
          <Space>
            <KeyOutlined />
            {uiText('API Key Created')}
          </Space>
        </Typography.Title>
        <Alert
          type="warning"
          showIcon
          title={uiText('Copy your API key now')}
          description={uiText(
            'This is the only time the full key will be shown. Store it securely.'
          )}
          style={{ marginBottom: 16 }}
        />
        <Input.TextArea
          value={newlyCreatedKey || ''}
          readOnly
          autoSize={{ minRows: 2 }}
          style={{
            fontFamily: 'monospace',
            fontSize: 13,
            marginBottom: 8,
            background: token.colorBgContainer,
          }}
        />
        <Button
          icon={<CopyOutlined />}
          onClick={() => newlyCreatedKey && handleCopy(newlyCreatedKey)}
          block
        >
          {uiText('Copy to Clipboard')}
        </Button>
        <Typography.Paragraph type="secondary" style={{ marginTop: 16, marginBottom: 0 }}>
          {uiText('To use it with the Agor CLI, run this and paste the key when prompted:')}
        </Typography.Paragraph>
        <Typography.Text code copyable style={{ fontSize: 12 }}>
          {`agor login --url ${getDaemonUrl()} --api-key`}
        </Typography.Text>
        <Space style={{ marginTop: 16, width: '100%', justifyContent: 'flex-end' }}>
          <Button
            type="primary"
            onClick={() => {
              setNewlyCreatedKey(null);
              setShowCreateModal(false);
            }}
          >
            {uiText('Done')}
          </Button>
        </Space>
      </div>
    );
  }

  return (
    <div>
      <ResponsiveSettingsHeader
        description={uiText('Manage personal API keys.')}
        search={
          <Input
            allowClear
            placeholder={uiText('Search name, prefix, or dates')}
            value={searchTerm}
            onChange={(event) => setSearchTerm(event.target.value)}
          />
        }
        count={`${filteredKeys.length} ${filteredKeys.length === 1 ? 'key' : 'keys'}`}
        primaryActions={
          <Button type="primary" icon={<PlusOutlined />} onClick={() => setShowCreateModal(true)}>
            {uiText('Create New Key')}
          </Button>
        }
      />

      {loadError && (
        <ActionErrorNotice
          error={loadError}
          action={{ label: uiText('Try again'), onClick: () => void fetchKeys() }}
          style={{ marginBottom: 8 }}
        />
      )}

      <Table
        dataSource={filteredKeys}
        columns={columns}
        scroll={{ x: 560 }}
        rowKey="id"
        loading={loading}
        pagination={false}
        size="small"
        locale={{ emptyText: loadError ? ' ' : uiText('No API keys yet') }}
      />
    </div>
  );
};
