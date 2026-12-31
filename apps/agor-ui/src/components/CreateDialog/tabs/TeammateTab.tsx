import type {
  AgenticToolName,
  AgorClient,
  CodexApprovalPolicy,
  CodexSandboxMode,
  CreateRepoRequest,
  EffortLevel,
  MCPServer,
  PermissionMode,
  Repo,
  User,
} from '@agor-live/client';
import { getDefaultPermissionMode, mapToCodexPermissionConfig } from '@agor-live/client';
import { DownOutlined } from '@ant-design/icons';
import { Collapse, Form, Typography } from 'antd';
import { useEffect, useState } from 'react';
import { slugify } from '@/utils/repoSlug';
import { useEnsureFrameworkRepo } from '../../../hooks/useEnsureFrameworkRepo';
import { useTeammateForm } from '../../../hooks/useTeammateForm';
import { uiText } from '../../../i18n';
import type { AgenticToolOption } from '../../../types';
import { buildConfigFromFormValues, getFormValuesFromConfig } from '../../AgenticToolConfigForm';
import {
  AgenticToolConfigurationPicker,
  INLINE_AGENTIC_CONFIGURATION,
} from '../../AgenticToolConfigurationPicker';
import { AgentSelectionGrid } from '../../AgentSelectionGrid';
import { TeammateFormFields } from '../../forms/TeammateFormFields';
import type { ModelConfig } from '../../ModelSelector';

export interface TeammateTabResult {
  displayName: string;
  description?: string;
  emoji?: string;
  repoId?: string;
  branchName?: string;
  sourceBranch?: string;
  sourceRemoteUrl?: string;
  templateId?: string | null;
  agent: AgenticToolName;
  agenticToolPresetId?: string;
  modelConfig?: ModelConfig;
  effort?: EffortLevel;
  mcpServerIds?: string[];
  permissionMode?: PermissionMode;
  codexSandboxMode?: CodexSandboxMode;
  codexApprovalPolicy?: CodexApprovalPolicy;
  codexNetworkAccess?: boolean;
  codexIncludePlugins?: boolean;
}

export interface TeammateTabProps {
  repoById: Map<string, Repo>;
  onValidityChange: (valid: boolean) => void;
  formRef: React.MutableRefObject<(() => Promise<TeammateTabResult | null>) | null>;
  onCreateRepo?: (data: CreateRepoRequest) => unknown;
  availableAgents: AgenticToolOption[];
  mcpServerById?: Map<string, MCPServer>;
  currentUser?: User | null;
  client?: AgorClient | null;
  /** Board the teammate joins as primary; undefined creates a fresh board. */
  targetBoardName?: string;
}

export const TeammateTab: React.FC<TeammateTabProps> = ({
  repoById,
  onValidityChange,
  formRef,
  onCreateRepo,
  availableAgents,
  mcpServerById = new Map(),
  currentUser,
  client,
  targetBoardName,
}) => {
  const repos = Array.from(repoById.values());
  const { frameworkRepo, isCloning } = useEnsureFrameworkRepo(repos, onCreateRepo);
  const [selectedAgent, setSelectedAgent] = useState<AgenticToolName>('claude-code');

  const {
    form,
    isFormValid,
    customRepoSelected,
    setCustomRepoSelected,
    validateForm,
    handleDisplayNameChange,
    handleTemplateChange,
  } = useTeammateForm(frameworkRepo);

  useEffect(() => {
    if (!availableAgents.some((agent) => agent.id === selectedAgent) && availableAgents[0]?.id) {
      setSelectedAgent(availableAgents[0].id as AgenticToolName);
    }
  }, [availableAgents, selectedAgent]);

  useEffect(() => {
    const agentDefaults = currentUser?.default_agentic_config?.[selectedAgent];
    form.setFieldsValue({
      ...getFormValuesFromConfig(selectedAgent, agentDefaults),
      ...(selectedAgent !== 'codex' && {
        codexSandboxMode: undefined,
        codexApprovalPolicy: undefined,
        codexNetworkAccess: undefined,
        codexIncludePlugins: undefined,
      }),
    });
  }, [selectedAgent, currentUser, form]);

  // Sync form validity to parent
  useEffect(() => {
    onValidityChange(isFormValid);
  }, [isFormValid, onValidityChange]);

  formRef.current = async () => {
    try {
      const values = await form.validateFields();
      const agentDefaults = currentUser?.default_agentic_config?.[selectedAgent];
      const permissionMode: PermissionMode =
        (values.permissionMode as PermissionMode | undefined) ??
        agentDefaults?.permissionMode ??
        getDefaultPermissionMode(selectedAgent);

      const isInline = values.agenticToolPresetId === INLINE_AGENTIC_CONFIGURATION;
      const inlineAgentConfig = isInline
        ? buildConfigFromFormValues(selectedAgent, {
            modelConfig: values.modelConfig,
            effort: values.effort,
            permissionMode: values.permissionMode,
            codexSandboxMode: values.codexSandboxMode,
            codexApprovalPolicy: values.codexApprovalPolicy,
            codexNetworkAccess: values.codexNetworkAccess,
            codexIncludePlugins: values.codexIncludePlugins,
          })
        : undefined;

      const result: TeammateTabResult = {
        displayName: values.displayName.trim(),
        description: values.description || undefined,
        emoji: values.emoji || undefined,
        repoId: values.repoId || frameworkRepo?.repo_id,
        branchName: values.name || `private-${slugify(values.displayName)}`,
        sourceBranch: values.sourceBranch || undefined,
        sourceRemoteUrl: values.sourceRemoteUrl || undefined,
        templateId: values.templateId,
        agent: selectedAgent,
        agenticToolPresetId: isInline ? undefined : values.agenticToolPresetId,
        modelConfig: isInline
          ? inlineAgentConfig?.modelConfig
          : (values.modelConfig ?? agentDefaults?.modelConfig),
        effort: isInline
          ? undefined
          : ((values.effort as EffortLevel | undefined) ?? agentDefaults?.modelConfig?.effort),
        mcpServerIds: values.mcpServerIds,
        permissionMode,
      };

      if (selectedAgent === 'codex') {
        const codexDefaults = mapToCodexPermissionConfig(permissionMode);
        result.codexSandboxMode =
          (values.codexSandboxMode as CodexSandboxMode | undefined) ??
          agentDefaults?.codexSandboxMode ??
          codexDefaults.sandboxMode;
        result.codexApprovalPolicy =
          (values.codexApprovalPolicy as CodexApprovalPolicy | undefined) ??
          agentDefaults?.codexApprovalPolicy ??
          codexDefaults.approvalPolicy;
        result.codexIncludePlugins =
          values.codexIncludePlugins ??
          (isInline ? false : (agentDefaults?.codexIncludePlugins ?? false));
        result.codexNetworkAccess =
          values.codexNetworkAccess ??
          agentDefaults?.codexNetworkAccess ??
          codexDefaults.networkAccess;
      }

      return result;
    } catch {
      return null;
    }
  };

  return (
    <Form form={form} layout="vertical" onFieldsChange={validateForm}>
      <TeammateFormFields
        form={form}
        onTemplateChange={handleTemplateChange}
        repos={repos}
        frameworkRepo={frameworkRepo}
        isCloning={isCloning}
        onDisplayNameChange={handleDisplayNameChange}
        customRepoSelected={customRepoSelected}
        onCustomRepoChange={setCustomRepoSelected}
        targetBoardName={targetBoardName}
        extraBeforeAdvanced={
          <Collapse
            ghost
            size="small"
            defaultActiveKey={['first-session']}
            destroyOnHidden={false}
            expandIcon={({ isActive }) => <DownOutlined rotate={isActive ? 180 : 0} />}
            items={[
              {
                key: 'first-session',
                label: (
                  <Typography.Text strong>{uiText('First Session Configuration')}</Typography.Text>
                ),
                children: (
                  <>
                    <Form.Item label={uiText('Agentic Tool')} required>
                      <AgentSelectionGrid
                        agents={availableAgents}
                        selectedAgentId={selectedAgent}
                        onSelect={(agentId) => setSelectedAgent(agentId as AgenticToolName)}
                        variant="select"
                        showComparisonLink
                        fallbackToFirstVisibleAgent
                      />
                    </Form.Item>

                    <Collapse
                      ghost
                      size="small"
                      destroyOnHidden={false}
                      expandIcon={({ isActive }) => <DownOutlined rotate={isActive ? 180 : 0} />}
                      items={[
                        {
                          key: 'session-config',
                          label: (
                            <Typography.Text type="secondary">
                              {uiText('Session Configuration')}
                            </Typography.Text>
                          ),
                          children: (
                            <AgenticToolConfigurationPicker
                              tool={selectedAgent}
                              mcpServerById={mcpServerById}
                              inheritedMcpServerIds={currentUser?.default_mcp_server_ids}
                              showHelpText={false}
                              client={client ?? null}
                              currentUser={currentUser}
                            />
                          ),
                        },
                      ]}
                    />
                  </>
                ),
              },
            ]}
            style={{ marginBottom: 8 }}
          />
        }
      />
    </Form>
  );
};
