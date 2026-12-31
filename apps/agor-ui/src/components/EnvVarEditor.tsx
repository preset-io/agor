import { ENV_VAR_SCOPES_V05, type EnvVarMetadata, type EnvVarScope } from '@agor-live/client';
import { DeleteOutlined, PlusOutlined } from '@ant-design/icons';
import { Button, Input, Select, Space, Table, Tooltip, Typography } from 'antd';
import { useLayoutEffect, useMemo, useState } from 'react';
import { useAuthorityOperationGuard } from '@/hooks/useAuthorityOperationGuard';
import { type ActionErrorCopy, describeActionError } from '@/utils/connectionErrors';
import { uiText } from '../i18n';
import { ActionErrorNotice } from './CompactNotice';
import { Tag } from './Tag';

const { Text } = Typography;

/**
 * Row-level metadata as shown to the editor. Accepts the canonical
 * `EnvVarMetadata` shape (server v0.5+) but is tolerant of legacy callers that
 * still pass a plain boolean flag (implicit `scope: 'global'`).
 */
export type EnvVarEntry = EnvVarMetadata | boolean;

export interface EnvVarEditorProps {
  /** Current env vars — metadata per key (scope-aware). */
  envVars: Record<string, EnvVarEntry>;
  /** Callback when user adds/updates a variable (scope is included). */
  onSave: (key: string, value: string, scope: EnvVarScope) => Promise<void>;
  /** Callback when user changes scope for an existing variable. */
  onScopeChange?: (key: string, scope: EnvVarScope) => Promise<void>;
  /** Callback when user deletes a variable */
  onDelete: (key: string) => Promise<void>;
  /** Loading state for operations */
  loading?: Record<string, boolean>;
  /** Disable all fields */
  disabled?: boolean;
  identityKey: string | null;
  operationScope: readonly unknown[] | null;
}

function entryToMetadata(entry: EnvVarEntry): { set: boolean; scope: EnvVarScope } {
  if (typeof entry === 'boolean') {
    return { set: entry, scope: 'global' };
  }
  return { set: !!entry.set, scope: entry.scope };
}

const SCOPE_LABEL: Record<EnvVarScope, string> = {
  global: uiText('Global'),
  session: uiText('Session'),
  repo: uiText('Repo'),
  mcp_server: uiText('MCP server'),
  artifact_feature: uiText('Artifact feature'),
  executor: uiText('Executor'),
};

const SCOPE_COLOR: Record<EnvVarScope, string> = {
  global: 'blue',
  session: 'purple',
  repo: 'default',
  mcp_server: 'default',
  artifact_feature: 'default',
  executor: 'default',
};

const SCOPE_OPTIONS = ENV_VAR_SCOPES_V05.map((s) => ({
  value: s,
  label: SCOPE_LABEL[s],
}));

export const EnvVarEditor: React.FC<EnvVarEditorProps> = ({
  envVars,
  onSave,
  onScopeChange,
  onDelete,
  loading = {},
  disabled = false,
  identityKey,
  operationScope,
}) => {
  const [newKey, setNewKey] = useState('');
  const [newValue, setNewValue] = useState('');
  const [newScope, setNewScope] = useState<EnvVarScope>('global');
  const [editingKey, setEditingKey] = useState<string | null>(null);
  const [editingValue, setEditingValue] = useState('');
  const [error, setError] = useState<ActionErrorCopy | null>(null);
  const operationGuard = useAuthorityOperationGuard(operationScope);

  // biome-ignore lint/correctness/useExhaustiveDependencies: identityKey is the caller-private draft lifecycle key
  useLayoutEffect(() => {
    setNewKey('');
    setNewValue('');
    setNewScope('global');
    setEditingKey(null);
    setEditingValue('');
    setError(null);
  }, [identityKey]);

  const handleAdd = async () => {
    const operation = operationGuard.begin();
    if (!newKey.trim() || !newValue.trim() || !operation.isCurrent()) return;

    try {
      setError(null);
      await onSave(newKey.trim(), newValue.trim(), newScope);
      if (!operation.isCurrent()) return;
      setNewKey('');
      setNewValue('');
      setNewScope('global');
    } catch (err) {
      if (!operation.isCurrent()) return;
      setError(describeActionError(uiText('save the variable'), err, { idempotent: true }));
    }
  };

  const handleUpdate = async (key: string, scope: EnvVarScope) => {
    const operation = operationGuard.begin();
    if (!editingValue.trim() || !operation.isCurrent()) return;

    try {
      setError(null);
      await onSave(key, editingValue.trim(), scope);
      if (!operation.isCurrent()) return;
      setEditingKey(null);
      setEditingValue('');
    } catch (err) {
      if (!operation.isCurrent()) return;
      setError(describeActionError(uiText('save the variable'), err, { idempotent: true }));
    }
  };

  const handleScopeChange = async (key: string, scope: EnvVarScope) => {
    const operation = operationGuard.begin();
    if (!onScopeChange || !operation.isCurrent()) return;
    try {
      setError(null);
      await onScopeChange(key, scope);
      if (!operation.isCurrent()) return;
    } catch (err) {
      if (!operation.isCurrent()) return;
      setError(describeActionError(uiText('change the scope'), err, { idempotent: true }));
    }
  };

  const handleDeleteClick = async (key: string) => {
    const operation = operationGuard.begin();
    if (!operation.isCurrent()) return;
    try {
      setError(null);
      await onDelete(key);
      if (!operation.isCurrent()) return;
    } catch (err) {
      if (!operation.isCurrent()) return;
      setError(describeActionError(uiText('delete the variable'), err, { idempotent: true }));
    }
  };

  type Row = { key: string; isSet: boolean; scope: EnvVarScope };

  const columns = [
    {
      title: uiText('Variable Name'),
      dataIndex: 'key',
      key: 'key',
      width: '30%',
      ellipsis: true,
      render: (key: string) => <code>{key}</code>,
    },
    {
      title: uiText('Scope'),
      dataIndex: 'scope',
      key: 'scope',
      width: 140,
      render: (scope: EnvVarScope, record: Row) => {
        if (onScopeChange) {
          return (
            <Select
              value={scope}
              size="small"
              style={{ width: '100%', minWidth: 0 }}
              popupMatchSelectWidth={false}
              disabled={disabled || loading[record.key]}
              onChange={(next) => handleScopeChange(record.key, next)}
              options={SCOPE_OPTIONS}
            />
          );
        }
        return <Tag color={SCOPE_COLOR[scope]}>{SCOPE_LABEL[scope]}</Tag>;
      },
    },
    {
      title: uiText('Value'),
      dataIndex: 'isSet',
      key: 'value',
      render: (isSet: boolean, record: Row) => {
        const isEditing = editingKey === record.key;

        if (isEditing) {
          return (
            <Space.Compact style={{ width: '100%' }}>
              <Input.Password
                placeholder={uiText('Enter new value')}
                value={editingValue}
                onChange={(e) => setEditingValue(e.target.value)}
                onPressEnter={() => handleUpdate(record.key, record.scope)}
                autoFocus
                disabled={disabled}
                style={{ flex: 1, minWidth: 180 }}
              />
              <Button
                type="primary"
                onClick={() => handleUpdate(record.key, record.scope)}
                loading={loading[record.key]}
                disabled={disabled || !editingValue.trim()}
              >
                {uiText('Save')}
              </Button>
              <Button onClick={() => setEditingKey(null)} disabled={disabled}>
                {uiText('Cancel')}
              </Button>
            </Space.Compact>
          );
        }

        return (
          <Space>
            <Tag color={isSet ? 'success' : 'default'}>
              {isSet ? uiText('Set (encrypted)') : uiText('Not Set')}
            </Tag>
            {isSet && (
              <Button
                type="link"
                size="small"
                onClick={() => {
                  setEditingKey(record.key);
                  setEditingValue('');
                }}
                disabled={disabled}
              >
                {uiText('Update')}
              </Button>
            )}
          </Space>
        );
      },
    },
    {
      title: uiText('Actions'),
      key: 'actions',
      width: 72,
      align: 'center' as const,
      render: (_: unknown, record: Row) => (
        <Tooltip title={uiText('Delete')}>
          <Button
            danger
            type="text"
            size="small"
            icon={<DeleteOutlined />}
            onClick={() => handleDeleteClick(record.key)}
            loading={loading[record.key]}
            disabled={disabled}
            aria-label={uiText('Delete {0}', record.key)}
          />
        </Tooltip>
      ),
    },
  ];

  const dataSource: Row[] = useMemo(
    () =>
      Object.entries(envVars)
        .map(([key, entry]) => {
          const meta = entryToMetadata(entry);
          return {
            key,
            isSet: meta.set,
            scope: meta.scope,
          };
        })
        .sort((a, b) => a.key.localeCompare(b.key, undefined, { sensitivity: 'base' })),
    [envVars]
  );

  return (
    <Space orientation="vertical" size="middle" style={{ width: '100%' }}>
      <Text type="secondary">
        {uiText('Environment variables are encrypted at rest.')} <b>{uiText('Global')}</b>{' '}
        {uiText('vars are exported to every session you own.')} <b>{uiText('Session')}</b>{' '}
        {uiText(
          'vars are only exported to sessions where you explicitly select them (configure per-session under Session → Settings → Env vars).'
        )}
      </Text>

      {error && <ActionErrorNotice error={error} />}

      {/* Existing Variables Table */}
      <Table
        columns={columns}
        dataSource={dataSource}
        pagination={false}
        size="small"
        locale={{ emptyText: uiText('No environment variables configured') }}
        style={{ width: '100%' }}
      />

      {/* Add New Variable Form */}
      <Space orientation="vertical" size="small" style={{ width: '100%' }}>
        <Text strong>{uiText('Add New Variable')}</Text>
        <Space.Compact style={{ width: '100%' }}>
          <Input
            placeholder={uiText('Variable name (e.g., GITHUB_TOKEN)')}
            value={newKey}
            onChange={(e) => setNewKey(e.target.value)}
            onPressEnter={handleAdd}
            style={{ width: '30%' }}
            disabled={disabled}
          />
          <Select<EnvVarScope>
            value={newScope}
            onChange={setNewScope}
            style={{ width: 140 }}
            disabled={disabled}
            options={SCOPE_OPTIONS}
          />
          <Input.Password
            placeholder={uiText('Value')}
            value={newValue}
            onChange={(e) => setNewValue(e.target.value)}
            onPressEnter={handleAdd}
            style={{ flex: 1 }}
            disabled={disabled}
          />
          <Button
            type="primary"
            icon={<PlusOutlined />}
            onClick={handleAdd}
            disabled={disabled || !newKey.trim() || !newValue.trim()}
          >
            {uiText('Add')}
          </Button>
        </Space.Compact>
      </Space>
    </Space>
  );
};
