import {
  AGENTIC_TOOL_CAPABILITIES,
  agenticToolRequiresModelSelection,
  getAgenticToolModelSelectionError,
} from '@agor/agentic-tools';
import { GEMINI_MANUAL_MESSAGE, isGeminiManualMode } from '@agor/core/utils/permission-mode-mapper';
import type {
  AgenticToolName,
  AgorClient,
  DefaultAgenticToolConfig,
  EffortLevel,
  MCPServer,
  PermissionMode,
  User,
} from '@agor-live/client';
import {
  getClaudeAdvisorPairingIssue,
  getDefaultModelForTool,
  getDefaultPermissionMode,
} from '@agor-live/client';
import {
  ApiOutlined,
  DownOutlined,
  ExperimentOutlined,
  InfoCircleOutlined,
  RobotOutlined,
} from '@ant-design/icons';
import {
  Alert,
  Button,
  Checkbox,
  Collapse,
  Flex,
  Form,
  Popover,
  Select,
  Space,
  Typography,
  theme,
} from 'antd';
import { useEffect, useState } from 'react';
import { mapToArray } from '@/utils/mapHelpers';
import { uiCount, uiText } from '../../i18n';
import {
  INLINE_AGENTIC_CONFIGURATION,
  SAVE_AS_DEFAULT_FIELD,
} from '../AgenticToolConfigurationPicker';
import { useAgenticConfigurationSources } from '../AgenticToolConfigurationPicker/useAgenticConfigurationSources';
import { EffortSelector } from '../EffortSelector';
import { MCPServerSelect } from '../MCPServerSelect';
import {
  AdvisorModelSelect,
  getModelDisplayName,
  type ModelConfig,
  ModelSelector,
} from '../ModelSelector';
import {
  getPermissionModeColor,
  getPermissionModeLabel,
  getPermissionModeMeta,
  PermissionModeSelector,
} from '../PermissionModeSelector';

export interface AgenticConfigChipRowProps {
  tool: AgenticToolName;
  client: AgorClient | null;
  mcpServerById: Map<string, MCPServer>;
  currentUser?: User | null;
  branchId?: string;
  /** Display-only defaults. Undefined form value still means inherit on the server. */
  inheritedMcpServerIds?: string[];
  /**
   * The MCP selection is still loading (an existing session's links): the
   * chip is read-only until the form holds the complete selection.
   */
  mcpLoading?: boolean;
  mcpLoadFailed?: boolean;
  onMcpRetry?: () => void;
  catalogEnabled?: boolean;
  /** Require integration-owned exact model selection on direct create/edit surfaces. */
  validateModelSelection?: boolean;
  /** Form field holding the configuration source. */
  fieldName?: string;
  /** Offer "Save as my default" under the chips while Custom is active. */
  enableSaveAsDefault?: boolean;
  /** Hide effort where changes cannot affect the active runtime. */
  showEffort?: boolean;
  /**
   * Tuck the chip row into a disclosure that starts collapsed, showing a
   * single-line summary of the resolved values. Keeps the "Configuration"
   * select visible. Opt-in for tight surfaces like the navbar composer.
   */
  collapsibleChips?: boolean;
  /**
   * Reports the same source validity enforced by the registered form field so
   * callers can disable submission proactively. `reason` explains why.
   */
  onConfigValidityChange?: (valid: boolean, reason?: string) => void;
  /**
   * Optional field rendered left of the "Configuration" select, sharing a 50/50
   * row. Chips still render full-width below. Omit for the default stacked layout.
   */
  leadingField?: React.ReactNode;
}

const EFFORT_LABELS: Record<EffortLevel, string> = {
  low: uiText('Low'),
  medium: uiText('Medium'),
  high: uiText('High'),
  xhigh: uiText('X-High'),
  max: uiText('Max'),
};

const CLAUDE_TOOLS = new Set<AgenticToolName>(['claude-code']);

/**
 * Renders nothing but lets a `Form.Item` register a field so `Form.useWatch`
 * stays reactive to `setFieldValue` (the chips edit values imperatively rather
 * than through mounted controls).
 */
const HiddenField: React.FC<{ value?: unknown; onChange?: (value: unknown) => void }> = () => null;

/** Short model name for a chip ("Claude Opus 4.8" → "Opus 4.8"). */
function shortModelName(tool: AgenticToolName, modelId: string): string {
  return getModelDisplayName(tool, modelId).replace(/^Claude\s+/, '');
}

/**
 * Preset-plus-overrides configuration control: a full-width Select picks the
 * source (My default / workspace default / preset / Custom); a row of chips
 * below always renders the RESOLVED values. Editing any chip flips the Select
 * to "Custom" (inline config seeded from the resolved values) — the same submit
 * payload as choosing "Custom" outright. Form state is the single source of
 * truth via `Form.useWatch`.
 */
export const AgenticConfigChipRow: React.FC<AgenticConfigChipRowProps> = ({
  tool,
  client,
  mcpServerById,
  currentUser,
  branchId,
  inheritedMcpServerIds,
  mcpLoading = false,
  mcpLoadFailed = false,
  onMcpRetry,
  catalogEnabled = true,
  validateModelSelection = false,
  fieldName = 'agenticToolPresetId',
  enableSaveAsDefault = false,
  showEffort = true,
  collapsibleChips = false,
  onConfigValidityChange,
  leadingField,
}) => {
  const { token } = theme.useToken();
  const form = Form.useFormInstance();
  const isClaude = CLAUDE_TOOLS.has(tool);
  const toolCapabilities = AGENTIC_TOOL_CAPABILITIES[tool];
  const effortLevels = toolCapabilities.reasoningEffortLevels;
  const supportsEffort = showEffort && Boolean(effortLevels?.length);
  const {
    inlineAllowed,
    loading,
    loaded,
    loadError,
    retry,
    resolveConfiguration,
    isValidSource,
    preferredSource,
    sourceOptions,
    getSourceError,
  } = useAgenticConfigurationSources({ tool, client, currentUser });

  const source = Form.useWatch(fieldName, form) as string | undefined;
  const formModelConfig = Form.useWatch('modelConfig', form) as ModelConfig | undefined;
  const formEffort = Form.useWatch('effort', form) as EffortLevel | undefined;
  const formPermission = Form.useWatch('permissionMode', form) as PermissionMode | undefined;
  const selectedMcp = Form.useWatch('mcpServerIds', form) as string[] | undefined;
  const formMcp = selectedMcp ?? inheritedMcpServerIds;

  const isInline = source === INLINE_AGENTIC_CONFIGURATION;

  // Normalize only after a successful load. A transient service failure must
  // never rewrite a stored preset/default while an unrelated setting is saved.
  useEffect(() => {
    if (!loaded || isValidSource(source)) return;
    form.setFieldValue(fieldName, preferredSource);
  }, [fieldName, form, isValidSource, loaded, preferredSource, source]);

  const configForSource = (src: string | undefined): DefaultAgenticToolConfig => {
    return resolveConfiguration(src, {
      modelConfig: formModelConfig,
      permissionMode: formPermission,
    });
  };

  const resolved = configForSource(source);
  const resolvedModelConfig = resolved.modelConfig as ModelConfig | undefined;
  const modelSelectionError = validateModelSelection
    ? getAgenticToolModelSelectionError(tool, resolvedModelConfig)
    : undefined;
  const configError = getSourceError(source) ?? modelSelectionError;
  const configResolvable = !configError;
  const [chipsExpanded, setChipsExpanded] = useState(false);
  const disclosureExpanded = Boolean(modelSelectionError) || chipsExpanded;

  // Invalid required model configuration forces the corrective controls open.
  // Latch that open state so an automatic suggestion or user correction does
  // not make the controls disappear as soon as the error clears.
  useEffect(() => {
    if (modelSelectionError) setChipsExpanded(true);
  }, [modelSelectionError]);

  useEffect(() => {
    onConfigValidityChange?.(configResolvable, configError);
  }, [configError, configResolvable, onConfigValidityChange]);

  const resolvedModel = resolved.modelConfig?.model || getDefaultModelForTool(tool) || '';
  const resolvedPermission = resolved.permissionMode || getDefaultPermissionMode(tool);
  const explicitEffort = isInline ? formEffort : resolved.modelConfig?.effort;
  const resolvedEffort = explicitEffort ?? toolCapabilities.defaultReasoningEffort;
  const advisorModel = resolved.modelConfig?.advisorModel;
  const mcpCount = formMcp?.length ?? 0;
  const requiresModelSelection = agenticToolRequiresModelSelection(tool);

  // Chip labels, also composed into the collapsed one-line summary so the two
  // can never drift apart.
  const showModelChip = Boolean(resolvedModel) || requiresModelSelection;
  const modelLabel = requiresModelSelection
    ? resolvedModelConfig?.provider && resolvedModel
      ? `${resolvedModelConfig.provider}/${resolvedModel}`
      : uiText('Select provider/model')
    : shortModelName(tool, resolvedModel);
  const permissionLabel = getPermissionModeLabel(tool, resolvedPermission);
  const effortLabel = uiText(
    'Effort: {0}',
    resolvedEffort ? EFFORT_LABELS[resolvedEffort] : uiText('Inherited')
  );
  const mcpLabel = mcpLoadFailed
    ? uiText('MCP servers unavailable')
    : mcpLoading
      ? uiText('Loading MCP servers…')
      : mcpCount > 0
        ? uiCount('MCP server', mcpCount)
        : uiText('No MCP servers');
  const advisorInactive = Boolean(getClaudeAdvisorPairingIssue(resolvedModel, advisorModel));
  const advisorLabel = advisorModel
    ? uiText(
        'Advisor: {0}{1}',
        shortModelName(tool, advisorModel),
        advisorInactive ? ' (inactive)' : ''
      )
    : uiText('Advisor: Off');

  const chipSummary = [
    showModelChip ? modelLabel : null,
    permissionLabel,
    supportsEffort ? effortLabel : null,
    mcpLabel,
    isClaude ? advisorLabel : null,
  ]
    .filter(Boolean)
    .join(' · ');

  // Seed inline fields from the currently-resolved config, then flip to Custom.
  const seedCustom = () => {
    const current = configForSource(source);
    form.setFieldsValue({
      [fieldName]: INLINE_AGENTIC_CONFIGURATION,
      modelConfig: current.modelConfig ?? {
        mode: 'alias',
        model: getDefaultModelForTool(tool) || '',
      },
      effort: current.modelConfig?.effort,
      permissionMode: current.permissionMode ?? getDefaultPermissionMode(tool),
      codexSandboxMode: current.codexSandboxMode,
      codexApprovalPolicy: current.codexApprovalPolicy,
      codexNetworkAccess: current.codexNetworkAccess,
      codexIncludePlugins: current.codexIncludePlugins ?? false,
    });
  };
  const ensureCustom = () => {
    if (!isInline) seedCustom();
  };

  const onModelChange = (next: ModelConfig) => {
    ensureCustom();
    form.setFieldValue('modelConfig', next);
  };
  const onPermissionChange = (mode: PermissionMode) => {
    ensureCustom();
    form.setFieldValue('permissionMode', mode);
  };
  const onEffortChange = (effort: EffortLevel | undefined) => {
    ensureCustom();
    form.setFieldValue('effort', effort);
  };
  const onAdvisorChange = (advisor: string | undefined) => {
    ensureCustom();
    const current = (form.getFieldValue('modelConfig') as ModelConfig | undefined) ?? {
      mode: 'alias',
      model: resolvedModel,
    };
    form.setFieldValue('modelConfig', { ...current, advisorModel: advisor });
  };
  const onMcpChange = (ids: string[]) => form.setFieldValue('mcpServerIds', ids);
  const onSelectSource = (value: string) => {
    if (value === INLINE_AGENTIC_CONFIGURATION) seedCustom();
    else form.setFieldValue(fieldName, value);
  };

  const permissionMeta = getPermissionModeMeta(tool, resolvedPermission);
  const permissionColor =
    permissionMeta?.tone === 'warning' ? getPermissionModeColor('warning', token) : undefined;

  const managedNote = (
    <Typography.Text type="secondary">
      {uiText('Managed by preset — switch presets to change.')}
    </Typography.Text>
  );

  const configField = (
    <Form.Item
      name={fieldName}
      label={uiText('Configuration')}
      tooltip={uiText(
        'Presets are admin-managed configs; “My default” is your personal setup. Edit any chip below to override just this session.'
      )}
      style={{ marginBottom: token.marginSM }}
      rules={[
        {
          validator: () =>
            configError ? Promise.reject(new Error(configError)) : Promise.resolve(),
        },
      ]}
    >
      <Select
        onChange={onSelectSource}
        loading={loading}
        options={sourceOptions.map((option) => ({
          value: option.value,
          disabled: option.disabled,
          label:
            option.value === INLINE_AGENTIC_CONFIGURATION
              ? uiText('Custom')
              : option.summary
                ? `${option.title} · ${option.summary}`
                : option.title,
        }))}
        style={{ width: '100%' }}
      />
    </Form.Item>
  );

  const chipRow = (
    <Flex gap={token.marginXS} align="center" wrap="wrap">
      {showModelChip && (
        <EditableChip
          icon={<RobotOutlined />}
          label={modelLabel}
          title={uiText('Model')}
          editable={inlineAllowed}
          managedNote={managedNote}
          width={440}
          testid="model-chip"
          renderContent={(close) => (
            <ModelSelector
              value={resolved.modelConfig as ModelConfig | undefined}
              onChange={onModelChange}
              onCommit={close}
              agentic_tool={tool}
              client={client}
              branchId={branchId}
              catalogEnabled={catalogEnabled}
              showAdvisor={false}
            />
          )}
        />
      )}

      <EditableChip
        icon={permissionMeta?.icon}
        label={permissionLabel}
        title={uiText('Permission mode')}
        editable={inlineAllowed}
        managedNote={
          tool === 'gemini' && isGeminiManualMode(resolvedPermission) ? (
            <Typography.Text type="warning">
              {GEMINI_MANUAL_MESSAGE} {uiText('Ask a workspace admin to update the preset.')}
            </Typography.Text>
          ) : (
            managedNote
          )
        }
        color={permissionColor}
        width={340}
        testid="permission-chip"
        renderContent={(close) => (
          <PermissionModeSelector
            value={resolvedPermission}
            onChange={(mode) => {
              onPermissionChange(mode);
              close();
            }}
            agentic_tool={tool}
            fullWidth
          />
        )}
      />

      {supportsEffort && (
        <EditableChip
          icon={<ExperimentOutlined />}
          label={effortLabel}
          title={uiText('Reasoning effort')}
          editable={inlineAllowed}
          managedNote={managedNote}
          width={300}
          testid="effort-chip"
          renderContent={(close) => (
            <EffortSelector
              value={resolvedEffort}
              levels={effortLevels}
              fallbackValue={toolCapabilities.defaultReasoningEffort}
              allowInherited={!toolCapabilities.defaultReasoningEffort}
              onChange={(effort) => {
                onEffortChange(effort);
                close();
              }}
              fullWidth
            />
          )}
        />
      )}

      {/* MCP servers — orthogonal to preset config, always editable; multi-select stays open */}
      <EditableChip
        icon={<ApiOutlined />}
        label={mcpLabel}
        title={uiText('MCP servers')}
        editable={!mcpLoading && !mcpLoadFailed}
        managedNote={
          mcpLoadFailed ? (
            <Space orientation="vertical">
              <Typography.Text type="secondary">
                {uiText('Could not load attached MCP servers.')}
              </Typography.Text>
              <Button onClick={onMcpRetry}>{uiText('Retry')}</Button>
            </Space>
          ) : (
            <Typography.Text type="secondary">
              {uiText('Loading attached MCP servers…')}
            </Typography.Text>
          )
        }
        width={360}
        testid="mcp-chip"
        renderContent={() => (
          <Space orientation="vertical" style={{ width: '100%' }}>
            <MCPServerSelect
              mcpServers={mapToArray(mcpServerById)}
              value={formMcp}
              onChange={onMcpChange}
              placeholder={uiText('No MCP servers attached')}
              style={{ width: '100%' }}
            />
            <Typography.Text type="secondary">
              {selectedMcp === undefined && inheritedMcpServerIds !== undefined
                ? uiText('Using defaults. Missing defaults will be skipped with a warning.')
                : uiText('Custom selection. Remove unavailable servers before saving or creating.')}
            </Typography.Text>
          </Space>
        )}
      />

      {/* Advisor — applied from any source, so it must stay clearable from any source */}
      {isClaude && (
        <EditableChip
          icon={<InfoCircleOutlined />}
          label={advisorLabel}
          title={uiText('Advisor model')}
          editable={inlineAllowed}
          managedNote={managedNote}
          width={340}
          testid="advisor-chip"
          renderContent={(close) => (
            <AdvisorModelSelect
              value={advisorModel}
              model={resolvedModel}
              onChange={(next) => {
                onAdvisorChange(next);
                close();
              }}
              client={client}
            />
          )}
        />
      )}
    </Flex>
  );

  return (
    <div style={{ marginBottom: collapsibleChips ? token.marginSM : token.marginLG }}>
      {/* Register the fields the chips edit imperatively so useWatch stays reactive. */}
      {['modelConfig', 'permissionMode', 'effort', 'mcpServerIds'].map((name) => (
        <Form.Item key={name} name={name} noStyle>
          <HiddenField />
        </Form.Item>
      ))}

      {leadingField ? (
        <Flex gap={token.marginSM} align="flex-start">
          <div style={{ flex: '1 1 0', minWidth: 0 }}>{leadingField}</div>
          <div style={{ flex: '1 1 0', minWidth: 0 }}>{configField}</div>
        </Flex>
      ) : (
        configField
      )}

      {loadError && (
        <Alert
          type="error"
          showIcon
          title={uiText('Unable to load configuration presets')}
          action={
            <Button size="small" onClick={retry}>
              {uiText('Retry')}
            </Button>
          }
          style={{ marginBottom: token.marginSM }}
        />
      )}

      {collapsibleChips ? (
        <Collapse
          ghost
          destroyOnHidden={false}
          activeKey={disclosureExpanded ? ['chips'] : []}
          onChange={(activeKeys) => {
            // AntD may still report a requested key change for a disabled
            // header. Keep the forced-open latch intact until the required
            // model selection is valid.
            if (modelSelectionError) return;
            const keys = Array.isArray(activeKeys) ? activeKeys : [activeKeys];
            setChipsExpanded(keys.includes('chips'));
          }}
          expandIcon={({ isActive }) => <DownOutlined rotate={isActive ? 180 : 0} />}
          // Flush the caret to the column's left edge, center it against the
          // single-line summary, and tighten the header's block padding so the
          // collapsed summary sits close to the textarea.
          styles={{
            header: {
              alignItems: 'center',
              paddingInlineStart: 0,
              paddingBlock: token.paddingXXS,
            },
            title: { flex: 1, minWidth: 0 },
          }}
          items={[
            {
              key: 'chips',
              collapsible: modelSelectionError ? 'disabled' : 'header',
              label: (
                <Typography.Text
                  aria-label={uiText(
                    'Session configuration: {0}{1}',
                    chipSummary,
                    modelSelectionError
                      ? uiText('. Complete the required model selection before collapsing.')
                      : ''
                  )}
                  type="secondary"
                  ellipsis={{ tooltip: chipSummary }}
                  style={{ display: 'block', fontSize: token.fontSizeSM, minWidth: 0 }}
                >
                  {chipSummary}
                </Typography.Text>
              ),
              children: chipRow,
            },
          ]}
        />
      ) : (
        chipRow
      )}

      {enableSaveAsDefault && isInline && currentUser && client && (
        <div style={{ marginTop: token.marginSM }}>
          <Form.Item name={SAVE_AS_DEFAULT_FIELD} valuePropName="checked" noStyle>
            <Checkbox>
              {uiText('Save as my default for')} {tool}
            </Checkbox>
          </Form.Item>
        </div>
      )}
    </div>
  );
};

interface EditableChipProps {
  icon?: React.ReactNode;
  label: string;
  title: string;
  editable: boolean;
  managedNote?: React.ReactNode;
  color?: string;
  width: number;
  testid: string;
  /** Receives a `close` callback so single-value pickers can dismiss on select. */
  renderContent: (close: () => void) => React.ReactNode;
}

/** A Tag chip that opens a popover editor on click (or shows a managed note). */
const EditableChip: React.FC<EditableChipProps> = ({
  icon,
  label,
  title,
  editable,
  managedNote,
  color,
  width,
  testid,
  renderContent,
}) => {
  const { token } = theme.useToken();
  const [open, setOpen] = useState(false);

  const chip = (
    <Button
      htmlType="button"
      size="small"
      icon={icon}
      style={{
        color,
      }}
      data-testid={testid}
      aria-label={`${title}: ${label}`}
      aria-expanded={open}
    >
      {label}
    </Button>
  );

  return (
    <Popover
      open={open}
      onOpenChange={setOpen}
      trigger="click"
      placement="bottomLeft"
      align={editable ? undefined : { overflow: { adjustX: true, adjustY: true, shiftX: true } }}
      title={title}
      content={
        <div style={{ width, maxWidth: `calc(100vw - ${token.marginLG * 2}px)` }}>
          {editable ? renderContent(() => setOpen(false)) : managedNote}
        </div>
      }
    >
      {chip}
    </Popover>
  );
};
