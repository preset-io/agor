import type {
  AgenticToolConfigField,
  AgenticToolName,
  AgorClient,
  ProviderResolutionPolicy,
  TenantAgenticToolName,
  TenantAgenticToolSettings,
} from '@agor-live/client';
import { Alert, Select, Space, Spin, Switch, Tabs, Typography, theme } from 'antd';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useAuthorityOperationGuard } from '../../hooks/useAuthorityOperationGuard';
import { uiText } from '../../i18n';
import { agorStore } from '../../store/agorStore';
import {
  type AgenticToolFieldConfig,
  ApiKeyFields,
  type FieldStatus,
  TOOL_FIELD_CONFIGS,
} from '../ApiKeyFields';
import { ToolIcon } from '../ToolIcon';
import { ToolBetaBadge } from '../ToolIcon/ToolBetaBadge';
import { AgenticToolPresetsManager } from './AgenticToolPresetsManager';
import { useSettingsDrill } from './SettingsDrill';

export interface AgenticToolsSectionProps {
  client: AgorClient | null;
  identityKey: string | null;
  operationScope: readonly unknown[] | null;
}

const TOOL_LABELS: Record<TenantAgenticToolName, string> = {
  'claude-code': 'Claude Code',
  codex: 'Codex',
  gemini: 'Gemini',
  copilot: 'GitHub Copilot',
  cursor: 'Cursor SDK',
  opencode: 'OpenCode',
};

const TENANT_TOOL_FIELDS: Record<TenantAgenticToolName, AgenticToolFieldConfig[]> = {
  'claude-code': TOOL_FIELD_CONFIGS['claude-code'].filter(
    (field) => field.field !== 'CLAUDE_CODE_OAUTH_TOKEN'
  ),
  codex: TOOL_FIELD_CONFIGS.codex,
  gemini: TOOL_FIELD_CONFIGS.gemini,
  copilot: TOOL_FIELD_CONFIGS.copilot,
  cursor: TOOL_FIELD_CONFIGS.cursor,
  opencode: [],
};

const RESOLUTION_POLICIES: Array<{
  value: ProviderResolutionPolicy;
  label: string;
  description: string;
}> = [
  {
    value: 'user_required',
    label: uiText('Require personal'),
    description: uiText('Use personal configuration only.'),
  },
  {
    value: 'user_preferred',
    label: uiText('Prefer personal'),
    description: uiText('Use personal configuration, then workspace configuration.'),
  },
  {
    value: 'tenant_preferred',
    label: uiText('Prefer workspace'),
    description: uiText('Use workspace configuration, then personal configuration.'),
  },
  {
    value: 'tenant_required',
    label: uiText('Require workspace'),
    description: uiText('Use workspace configuration only.'),
  },
];

export const AgenticToolsSection: React.FC<AgenticToolsSectionProps> = ({
  client,
  identityKey,
  operationScope,
}) => {
  const { token } = theme.useToken();
  const [settings, setSettings] = useState<
    Partial<Record<TenantAgenticToolName, TenantAgenticToolSettings>>
  >({});
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState<Partial<Record<AgenticToolConfigField, boolean>>>({});
  const operationGuard = useAuthorityOperationGuard(operationScope);
  // One preset editor at a time across tools: leaving its tab goes through the
  // Settings discard guard and closes it, so the shell tracks the only draft.
  const { confirmLeaveIfDirty } = useSettingsDrill();
  const [presetEditor, setPresetEditor] = useState<{
    tool: TenantAgenticToolName;
    token: number;
  } | null>(null);
  const presetOpenCount = useRef(0);
  const [activeTool, setActiveTool] = useState<string | null>(null);
  const [toolTabs, setToolTabs] = useState<Partial<Record<TenantAgenticToolName, string>>>({});
  const leavePresetEditor = (go: () => void) =>
    presetEditor
      ? confirmLeaveIfDirty(() => {
          setPresetEditor(null);
          go();
        })
      : go();

  // biome-ignore lint/correctness/useExhaustiveDependencies: authorityKey intentionally erases caller-private state
  useLayoutEffect(() => {
    setSettings({});
    setError(null);
    setSaving({});
    setPresetEditor(null);
  }, [identityKey]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: operationScope intentionally releases stale generation-owned UI locks
  useLayoutEffect(() => {
    setLoading(false);
    setSaving({});
  }, [operationScope]);

  const load = useCallback(async () => {
    const operation = operationGuard.begin();
    if (!client || !operation.isCurrent()) return;
    setLoading(true);
    setError(null);
    try {
      const result = await client.service('agentic-tool-settings').find();
      if (!operation.isCurrent()) return;
      const rows = Array.isArray(result) ? result : result.data;
      setSettings(
        Object.fromEntries(rows.map((row) => [row.tool, row])) as Partial<
          Record<TenantAgenticToolName, TenantAgenticToolSettings>
        >
      );
    } catch (loadError) {
      if (!operation.isCurrent()) return;
      setError(
        loadError instanceof Error ? loadError.message : uiText('Failed to load agentic tools')
      );
    } finally {
      if (operation.isCurrent()) setLoading(false);
    }
  }, [client, operationGuard]);

  useEffect(() => {
    void load();
  }, [load]);

  const patch = async (
    tool: TenantAgenticToolName,
    data: {
      enabled?: boolean;
      resolution_policy?: ProviderResolutionPolicy;
      inline_configuration_allowed?: boolean;
      connection?: Partial<Record<AgenticToolConfigField, string | null>>;
    }
  ) => {
    const operation = operationGuard.begin();
    if (!client || !operation.isCurrent()) return;
    try {
      setError(null);
      const updated = await client.service('agentic-tool-settings').patch(tool, data);
      if (!operation.isCurrent()) return;
      setSettings((current) => ({ ...current, [tool]: updated }));
      // Single-row admin edit: merge without touching the hydration gate.
      agorStore.getState().upsertAgenticToolSetting(updated);
    } catch (saveError) {
      if (!operation.isCurrent()) return;
      setError(
        saveError instanceof Error ? saveError.message : uiText('Failed to save agentic tool')
      );
    }
  };

  if (loading) {
    return (
      <div style={{ textAlign: 'center', padding: token.paddingLG }}>
        <Spin size="large" />
      </div>
    );
  }

  return (
    <div style={{ padding: token.paddingMD }}>
      {error && (
        <Alert
          title={error}
          type="error"
          closable
          onClose={() => setError(null)}
          style={{ marginBottom: token.marginLG }}
        />
      )}
      <Alert
        title={uiText('Workspace agentic tools')}
        description={uiText(
          'Control tool availability, choose explicit personal/workspace credential precedence, and manage workspace connections.'
        )}
        type="info"
        showIcon
        style={{ marginBottom: token.marginLG }}
      />
      <Tabs
        activeKey={
          activeTool ??
          (Object.keys(TOOL_LABELS) as TenantAgenticToolName[]).find(
            (tool) => settings[tool]?.enabled !== false
          ) ??
          'claude-code'
        }
        onChange={(key) => leavePresetEditor(() => setActiveTool(key))}
        items={(Object.keys(TOOL_LABELS) as TenantAgenticToolName[]).map((tool) => {
          const current = settings[tool] ?? {
            tool,
            deployment_available: true,
            enabled: true,
            resolution_policy: 'user_preferred' as const,
            inline_configuration_allowed: true,
            connection: {},
          };
          const fieldStatus: FieldStatus = Object.fromEntries(
            Object.entries(current.connection).map(([field, status]) => [field, status?.configured])
          );
          return {
            key: tool,
            label: (
              <Space size={6}>
                <ToolIcon tool={tool} size={18} />
                <span>{TOOL_LABELS[tool]}</span>
                <ToolBetaBadge tool={tool} />
              </Space>
            ),
            children: (
              <Space direction="vertical" size="large" style={{ width: '100%' }}>
                <Space>
                  <Switch
                    checked={current.enabled}
                    disabled={!current.deployment_available}
                    onChange={(enabled) => void patch(tool, { enabled })}
                  />
                  <Typography.Text>
                    {!current.deployment_available
                      ? uiText('Not installed by this deployment')
                      : current.enabled
                        ? uiText('Installed and available in this workspace')
                        : uiText('Installed, but disabled in this workspace')}
                  </Typography.Text>
                </Space>
                {!current.deployment_available && (
                  <Alert
                    type="warning"
                    showIcon
                    title={uiText('This deployment did not install this agentic tool')}
                    description={
                      <>
                        {uiText(
                          'Workspace settings cannot install deployment packages. A deployment operator must add the tool to'
                        )}{' '}
                        <code>agentic_tools.installed</code> {uiText('in')} <code>config.yaml</code>
                        {uiText(', run')} <code>agor install --sync</code>
                        {uiText(', and restart the daemon.')}
                      </>
                    }
                  />
                )}
                {current.deployment_available && (
                  <Tabs
                    activeKey={toolTabs[tool] ?? 'authentication'}
                    onChange={(key) =>
                      leavePresetEditor(() => setToolTabs((tabs) => ({ ...tabs, [tool]: key })))
                    }
                    items={[
                      {
                        key: 'authentication',
                        label: uiText('Authentication'),
                        children:
                          TENANT_TOOL_FIELDS[tool].length > 0 ? (
                            <Space direction="vertical" size="large" style={{ width: '100%' }}>
                              <Space direction="vertical" size="small" style={{ width: '100%' }}>
                                <Typography.Text strong>
                                  {uiText('Credential resolution')}
                                </Typography.Text>
                                <Select
                                  value={current.resolution_policy}
                                  style={{ width: '100%', maxWidth: 420 }}
                                  options={RESOLUTION_POLICIES.map((policy) => ({
                                    value: policy.value,
                                    label: policy.label,
                                    title: policy.description,
                                  }))}
                                  onChange={(resolution_policy) =>
                                    void patch(tool, { resolution_policy })
                                  }
                                />
                                <Typography.Text type="secondary">
                                  {
                                    RESOLUTION_POLICIES.find(
                                      (policy) => policy.value === current.resolution_policy
                                    )?.description
                                  }
                                </Typography.Text>
                              </Space>
                              <ApiKeyFields
                                identityKey={identityKey}
                                operationScope={operationScope}
                                tool={tool as AgenticToolName}
                                fields={TENANT_TOOL_FIELDS[tool]}
                                fieldStatus={fieldStatus}
                                onSave={async (field, value) => {
                                  const operation = operationGuard.begin();
                                  if (!operation.isCurrent()) return;
                                  setSaving((state) => ({ ...state, [field]: true }));
                                  try {
                                    await patch(tool, { connection: { [field]: value } });
                                  } finally {
                                    if (operation.isCurrent()) {
                                      setSaving((state) => ({ ...state, [field]: false }));
                                    }
                                  }
                                }}
                                onClear={async (field) => {
                                  const operation = operationGuard.begin();
                                  if (!operation.isCurrent()) return;
                                  setSaving((state) => ({ ...state, [field]: true }));
                                  try {
                                    await patch(tool, { connection: { [field]: null } });
                                  } finally {
                                    if (operation.isCurrent()) {
                                      setSaving((state) => ({ ...state, [field]: false }));
                                    }
                                  }
                                }}
                                saving={saving}
                              />
                            </Space>
                          ) : (
                            <Alert
                              type="info"
                              showIcon
                              title={uiText('No workspace authentication settings')}
                              description={uiText(
                                '{0} does not currently expose a centrally managed connection.',
                                TOOL_LABELS[tool]
                              )}
                            />
                          ),
                      },
                      {
                        key: 'presets',
                        label: uiText('Presets'),
                        children: (
                          <Space direction="vertical" size="large" style={{ width: '100%' }}>
                            <Space direction="vertical" size="small">
                              <Space>
                                <Switch
                                  checked={current.inline_configuration_allowed}
                                  onChange={(inline_configuration_allowed) =>
                                    void patch(tool, { inline_configuration_allowed })
                                  }
                                />
                                <Typography.Text strong>
                                  {uiText('Allow inline configuration')}
                                </Typography.Text>
                              </Space>
                              <Typography.Text type="secondary">
                                {current.inline_configuration_allowed
                                  ? uiText(
                                      'Members may choose a preset or define configuration directly.'
                                    )
                                  : uiText('Members must choose an administrator-managed preset.')}
                              </Typography.Text>
                            </Space>
                            {client && (
                              <AgenticToolPresetsManager
                                client={client}
                                tool={tool}
                                onError={setError}
                                identityKey={identityKey}
                                operationScope={operationScope}
                                editorToken={
                                  presetEditor?.tool === tool ? presetEditor.token : null
                                }
                                onEditorOpen={() => {
                                  presetOpenCount.current += 1;
                                  setPresetEditor({ tool, token: presetOpenCount.current });
                                }}
                                onEditorClose={(token) =>
                                  setPresetEditor((open) => (open?.token === token ? null : open))
                                }
                              />
                            )}
                          </Space>
                        ),
                      },
                    ]}
                  />
                )}
              </Space>
            ),
          };
        })}
      />
    </div>
  );
};
