/**
 * Modal for forking or spawning sessions
 *
 * Prompts user for initial prompt text and calls fork/spawn action
 * For spawn: includes configuration options (agent, callback, etc.)
 */

import type {
  AgenticToolName,
  AgorClient,
  DirectoryUser,
  MCPServer,
  Session,
  SpawnConfig,
  User,
} from '@agor-live/client';
import { getDefaultPermissionMode, isAgenticToolName } from '@agor-live/client';
import { Alert, Checkbox, Form, Modal, Radio, Typography, theme } from 'antd';
import { useCallback, useEffect, useState } from 'react';
import { useSessionMcpServerIds } from '../../hooks/useSessionMcpServerIds';
import { uiText } from '../../i18n';
import { AgenticConfigChipRow } from '../AgenticConfigChipRow';
import {
  buildModelConfigFromFormValues,
  getEffectiveCodexFormValues,
} from '../AgenticToolConfigForm/agenticConfigHelpers';
import { INLINE_AGENTIC_CONFIGURATION } from '../AgenticToolConfigurationPicker';
import {
  getUserAgenticToolDefault,
  USER_DEFAULT_AGENTIC_CONFIGURATION,
} from '../AgenticToolConfigurationPicker/useAgenticConfigurationSources';
import { AgentSelectionGrid } from '../AgentSelectionGrid/AgentSelectionGrid';
import { AVAILABLE_AGENTS } from '../AgentSelectionGrid/availableAgents';
import { AutocompleteTextarea } from '../AutocompleteTextarea';
import { CodexSettingsForm } from '../CodexSettingsForm';
import { SessionEnvVarsSelector } from '../SessionEnvVarsSelector';

export type ForkSpawnAction = 'fork' | 'spawn';

export interface ForkSpawnModalProps {
  open: boolean;
  action: ForkSpawnAction;
  session: Session | null;
  currentUser?: User | null;
  mcpServerById?: Map<string, MCPServer>;
  initialPrompt?: string;
  onConfirm: (config: string | Partial<SpawnConfig>) => Promise<void>;
  afterClose?: () => void;
  onCancel: () => void;
  client: AgorClient | null;
  userById: Map<string, DirectoryUser>;
}

export const ForkSpawnModal: React.FC<ForkSpawnModalProps> = ({
  open,
  action,
  session,
  currentUser = null,
  mcpServerById = new Map(),
  initialPrompt = '',
  onConfirm,
  afterClose,
  onCancel,
  client,
  userById,
}) => {
  const [form] = Form.useForm();
  const { token } = theme.useToken();
  const [loading, setLoading] = useState(false);
  const [configPreset, setConfigPreset] = useState<'parent' | 'custom'>('parent');
  const [selectedAgent, setSelectedAgent] = useState<AgenticToolName>(
    isAgenticToolName(session?.agentic_tool) ? session.agentic_tool : 'claude-code'
  );
  const hasActiveParentTool = isAgenticToolName(session?.agentic_tool);

  const watchedPresetId = Form.useWatch('agenticToolPresetId', form) as string | undefined;
  const isInlineConfig = watchedPresetId === INLINE_AGENTIC_CONFIGURATION;

  const [envVarNames, setEnvVarNames] = useState<string[]>([]);
  // An unedited spawn copies the parent's links (and keeps global servers);
  // preview them without turning the preview into an explicit selection.
  const {
    ids: parentMcpServerIds,
    loaded: parentMcpLoaded,
    failed: mcpLoadFailed,
    retry: retryMcpLoad,
  } = useSessionMcpServerIds(client, open && action === 'spawn' ? session?.session_id : undefined);

  const getCustomConfigDefaults = useCallback(
    (agentTool: AgenticToolName) => {
      const { selection: userSelection, configuration: userDefaults } = getUserAgenticToolDefault(
        currentUser,
        agentTool
      );
      const sameToolAsParent = agentTool === session?.agentic_tool;
      const modelConfig =
        userDefaults?.modelConfig ?? (sameToolAsParent ? session?.model_config : undefined);
      const permissionMode =
        userDefaults?.permissionMode ??
        (sameToolAsParent ? session?.permission_config?.mode : undefined) ??
        getDefaultPermissionMode(agentTool);
      const parentCodex = sameToolAsParent ? session?.permission_config?.codex : undefined;
      return {
        agent: agentTool,
        // Seed the config source from the parent (same tool): the parent's preset
        // if it used one, else inline — so the chip row's Select reflects the
        // parent's actual config, mirroring SessionSettingsModal.
        agenticToolPresetId: sameToolAsParent
          ? (session?.agentic_tool_preset_id ?? INLINE_AGENTIC_CONFIGURATION)
          : userSelection || userDefaults
            ? USER_DEFAULT_AGENTIC_CONFIGURATION
            : undefined,
        permissionMode,
        // Existing user defaults are sent as explicit form values. If the user
        // has no saved model default and the child keeps the same tool, leaving
        // this undefined would inherit the parent model in resolveChildSessionConfig;
        // initialize that effective value so the chips don't imply a different default.
        modelConfig,
        // Surfaced as its own field (the effort chip binds to it), folded back
        // into model_config on submit.
        effort: modelConfig?.effort,
        // Seed only genuinely configured values (user → same-tool parent).
        // Missing values stay derived from the current mode, not frozen at the
        // opening mode. Display and submit complete them without mutating state.
        codexSandboxMode: userDefaults?.codexSandboxMode ?? parentCodex?.sandboxMode,
        codexApprovalPolicy: userDefaults?.codexApprovalPolicy ?? parentCodex?.approvalPolicy,
        codexNetworkAccess: userDefaults?.codexNetworkAccess ?? parentCodex?.networkAccess,
        codexIncludePlugins: userDefaults?.codexIncludePlugins ?? parentCodex?.includePlugins,
      };
    },
    [currentUser, session]
  );

  // Reset form and preset when modal opens
  useEffect(() => {
    if (open && session) {
      setConfigPreset('parent');
      setEnvVarNames([]);
      const agentTool = isAgenticToolName(session.agentic_tool)
        ? session.agentic_tool
        : 'claude-code';
      form.setFieldsValue({
        prompt: initialPrompt,
        enableCallback: session.callback_config?.enabled,
        includeLastMessage: session.callback_config?.include_last_message,
        includeOriginalPrompt: session.callback_config?.include_original_prompt,
      });
      setSelectedAgent(agentTool);
    }
  }, [open, session, form, initialPrompt]);

  // When switching to "Custom config", load the values that will be
  // effective if the user submits without touching individual fields.
  useEffect(() => {
    if (!open || !session || configPreset !== 'custom') return;
    if (!isAgenticToolName(session.agentic_tool)) return;
    const agentTool = session.agentic_tool;
    form.setFieldsValue({
      ...getCustomConfigDefaults(agentTool),
      // Undefined inherits on the server; only an edit becomes a selection.
      mcpServerIds: undefined,
    });
    setSelectedAgent(agentTool);
  }, [open, session, configPreset, form, getCustomConfigDefaults]);

  const handleOk = async () => {
    if (!hasActiveParentTool) return;

    // Validate fields first. If validation fails, bail out WITHOUT clearing
    // the form — the user's prompt text must be preserved.
    try {
      await form.validateFields();
    } catch (error) {
      console.error('Form validation failed:', error);
      return;
    }

    // Use getFieldsValue(true) to include values from collapsed panels
    const values = form.getFieldsValue(true);
    const prompt = values.prompt?.trim();

    if (!prompt) {
      return;
    }

    setLoading(true);

    try {
      if (action === 'fork') {
        await onConfirm(prompt);
      } else {
        // Build spawn config based on preset
        const spawnConfig: Partial<SpawnConfig> = { prompt };

        if (configPreset === 'custom') {
          spawnConfig.agent = values.agent || selectedAgent;
          if (
            values.agenticToolPresetId &&
            values.agenticToolPresetId !== INLINE_AGENTIC_CONFIGURATION
          ) {
            spawnConfig.presetId = values.agenticToolPresetId;
          } else {
            spawnConfig.permissionMode = values.permissionMode;
            spawnConfig.modelConfig = buildModelConfigFromFormValues({
              modelConfig: values.modelConfig,
              effort: values.effort,
            });
            if (spawnConfig.agent === 'codex') {
              // Explicitly send what the controls show, including derived false:
              // omission would let the child resolver inherit unrelated parent values.
              Object.assign(spawnConfig, getEffectiveCodexFormValues(values));
            }
          }
          // MCP attachments are session-scoped and remain editable regardless
          // of whether the agent configuration comes from a preset or inline.
          // Send them only when edited: a sent list (even []) is a complete
          // selection that excludes global servers.
          if (values.mcpServerIds !== undefined) {
            spawnConfig.mcpServerIds = values.mcpServerIds;
          }
          spawnConfig.extraInstructions = values.extraInstructions;
          // Always send envVarNames in custom preset so the user can
          // explicitly clear inherited selections (empty array = explicit
          // clear; `undefined` = "copy parent", which is only the
          // `parent` preset's intent).
          spawnConfig.envVarNames = envVarNames;
        }

        // Callback fields are always included when explicitly set
        if (values.enableCallback !== undefined) {
          spawnConfig.enableCallback = values.enableCallback;
        }
        if (values.includeLastMessage !== undefined) {
          spawnConfig.includeLastMessage = values.includeLastMessage;
        }
        if (values.includeOriginalPrompt !== undefined) {
          spawnConfig.includeOriginalPrompt = values.includeOriginalPrompt;
        }

        await onConfirm(spawnConfig);
      }

      // Only reset + close on success. If onConfirm rejects, the modal stays
      // open so the user's typed prompt is not lost.
      form.resetFields();
      onCancel();
    } catch (error) {
      console.error(
        `Failed to ${action} session — keeping modal open so prompt is preserved:`,
        error
      );
    } finally {
      setLoading(false);
    }
  };

  const handleCancel = () => {
    form.resetFields();
    onCancel();
  };

  const actionLabel = action === 'fork' ? uiText('Fork Session') : uiText('Spawn Session');
  const actionDescription =
    action === 'fork'
      ? uiText('Create a sibling session to explore an alternative approach')
      : uiText('Create a child session to work on a focused subsession');

  return (
    <Modal
      title={
        <div>
          <Typography.Text strong>
            {actionLabel}: {session?.title || session?.description || uiText('Untitled')}
          </Typography.Text>
        </div>
      }
      open={open}
      onOk={handleOk}
      onCancel={handleCancel}
      afterClose={afterClose}
      okText={actionLabel}
      confirmLoading={loading}
      okButtonProps={{ disabled: !hasActiveParentTool }}
      width={700}
      // A successful submit closes while the loading icon is animating out.
      // Retaining that hidden button can strand its exit motion (and its
      // "loading" accessible name) on the next open. Dispose after close;
      // rejected submits stay mounted and retain their draft.
      destroyOnHidden
    >
      <div style={{ marginBottom: 16 }}>
        <Typography.Text type="secondary" style={{ fontSize: 13 }}>
          {actionDescription}
        </Typography.Text>
      </div>

      {!hasActiveParentTool && (
        <Alert
          type="warning"
          showIcon
          title={uiText('This historical session cannot be continued')}
          description={uiText(
            'The session uses a removed agentic tool. Its transcript remains readable, but fork and spawn are disabled.'
          )}
          style={{ marginBottom: 16 }}
        />
      )}

      <Form
        form={form}
        layout="vertical"
        // Suffix-style required mark ("Label *"), matching NewSessionModal.
        requiredMark={(label, { required }) => (
          <>
            {label}
            {required && (
              <span style={{ color: token.colorError, marginInlineStart: token.marginXXS }}>*</span>
            )}
          </>
        )}
      >
        {/* Prompt */}
        <Form.Item
          name="prompt"
          label={uiText(
            action === 'fork' ? 'Prompt for forked session' : 'Prompt for spawned session'
          )}
          rules={[{ required: true, message: uiText('Please enter a prompt') }]}
        >
          <AutocompleteTextarea
            value={form.getFieldValue('prompt') || ''}
            onChange={(value) => form.setFieldValue('prompt', value)}
            placeholder={
              action === 'fork'
                ? uiText('Try a different approach by... (type @ for autocomplete)')
                : uiText('Work on this subsession... (type @ for autocomplete)')
            }
            autoSize={{ minRows: 3, maxRows: 8 }}
            client={client}
            sessionId={session?.session_id || null}
            userById={userById}
            enableKnowledgeMentions
            kbLinkTarget="absolute-route"
          />
        </Form.Item>

        {/* Spawn-only options */}
        {action === 'spawn' && (
          <>
            {/* Start-from preset vs a custom configuration */}
            <Form.Item label={uiText('Start from')}>
              <Radio.Group
                value={configPreset}
                onChange={(e) => setConfigPreset(e.target.value)}
                buttonStyle="solid"
              >
                <Radio.Button value="parent">{uiText('Same as parent')}</Radio.Button>
                <Radio.Button value="custom">{uiText('Custom config')}</Radio.Button>
              </Radio.Group>
            </Form.Item>

            {/* Custom config: agent selection + config chip row + extra instructions */}
            {configPreset === 'custom' && (
              <>
                {/* Agent Selection */}
                <Form.Item name="agent" label={uiText('Agent')}>
                  <AgentSelectionGrid
                    agents={AVAILABLE_AGENTS}
                    selectedAgentId={selectedAgent}
                    onSelect={(agentId) => {
                      const agentTool = agentId as AgenticToolName;
                      setSelectedAgent(agentTool);
                      form.setFieldsValue(getCustomConfigDefaults(agentTool));
                    }}
                    columns={2}
                    fallbackToFirstVisibleAgent
                  />
                </Form.Item>

                {/* Configuration source Select + resolved chips — parity with NewSessionModal */}
                <AgenticConfigChipRow
                  tool={selectedAgent}
                  mcpServerById={mcpServerById}
                  currentUser={currentUser}
                  client={client}
                  branchId={session?.branch_id}
                  inheritedMcpServerIds={parentMcpServerIds}
                  mcpLoading={!parentMcpLoaded}
                  mcpLoadFailed={mcpLoadFailed}
                  onMcpRetry={retryMcpLoad}
                />

                {selectedAgent === 'codex' && isInlineConfig && (
                  <CodexSettingsForm showHelpText={false} showEffectiveDefaults />
                )}

                {/* Session-scope env var selections (only the creator / admin
                    can actually persist these; backend silently ignores for others). */}
                {currentUser && client && (
                  <Form.Item
                    label={uiText('Environment Variables')}
                    tooltip={uiText("Exported into the spawned session's executor process.")}
                  >
                    <SessionEnvVarsSelector
                      ownerUserId={currentUser.user_id}
                      client={client}
                      value={envVarNames}
                      onChange={setEnvVarNames}
                      hideEmptyMessage
                    />
                  </Form.Item>
                )}

                {/* Extra Instructions */}
                <Form.Item
                  name="extraInstructions"
                  label={uiText('Extra Instructions')}
                  tooltip={uiText(
                    'Appended as additional context or constraints to the spawn prompt.'
                  )}
                >
                  <AutocompleteTextarea
                    value={form.getFieldValue('extraInstructions') || ''}
                    onChange={(value) => form.setFieldValue('extraInstructions', value)}
                    placeholder={uiText(
                      'e.g., "Only use safe operations", "Prioritize performance" (type @ for autocomplete)'
                    )}
                    autoSize={{ minRows: 2, maxRows: 4 }}
                    client={client}
                    sessionId={session?.session_id || null}
                    userById={userById}
                    enableKnowledgeMentions
                    kbLinkTarget="absolute-route"
                  />
                </Form.Item>
              </>
            )}

            {/* Callback Options — always visible */}
            <div style={{ marginTop: 16, marginBottom: 16 }}>
              <Typography.Text strong>{uiText('Callback Options')}</Typography.Text>
              <Form.Item name="enableCallback" valuePropName="checked" style={{ marginTop: 8 }}>
                <Checkbox>{uiText('Notify parent on completion')}</Checkbox>
              </Form.Item>

              <Form.Item
                noStyle
                shouldUpdate={(prev, curr) => prev.enableCallback !== curr.enableCallback}
              >
                {({ getFieldValue }) =>
                  getFieldValue('enableCallback') && (
                    <>
                      <Form.Item
                        name="includeLastMessage"
                        valuePropName="checked"
                        style={{ marginLeft: 24 }}
                      >
                        <Checkbox>{uiText("Include child's final result")}</Checkbox>
                      </Form.Item>

                      <Form.Item
                        name="includeOriginalPrompt"
                        valuePropName="checked"
                        style={{ marginLeft: 24 }}
                      >
                        <Checkbox>{uiText('Include original prompt')}</Checkbox>
                      </Form.Item>
                    </>
                  )
                }
              </Form.Item>
            </div>
          </>
        )}
      </Form>
    </Modal>
  );
};
