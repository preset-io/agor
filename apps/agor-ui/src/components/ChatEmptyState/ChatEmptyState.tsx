import type {
  AgenticToolName,
  AgorClient,
  AuthCheckResult,
  Branch,
  TenantAgenticToolName,
  User,
} from '@agor-live/client';
import { ArrowUpOutlined, DownOutlined, PlusOutlined } from '@ant-design/icons';
import {
  Button,
  Dropdown,
  Empty,
  Flex,
  Input,
  Select,
  Spin,
  Tooltip,
  Typography,
  theme,
} from 'antd';
import type { TextAreaRef } from 'antd/es/input/TextArea';
import { useRef, useState } from 'react';
import { useConnectionState } from '../../contexts/ConnectionContext';
import type { NewSessionConfig, SessionCreationResult } from '../../domain/sessionCreation';
import { useIsTouchInput } from '../../hooks/useCanHover';
import { useIsMobileViewport } from '../../hooks/useIsMobileViewport';
import { agorStore, useAgorStore } from '../../store/agorStore';
import { isComposerSendKey } from '../../utils/composerKeys';
import { TEAMMATE_INTRO_JOBS } from '../../utils/teammateIntro';
import { DEFAULT_TEAMMATE_EMOJI, teammateEmoji, teammateLabel } from '../../utils/teammateLabels';
import {
  buildNewSessionConfig,
  getNewSessionDefaultValues,
} from '../AgenticToolConfigurationPicker/newSessionConfig';
import { AVAILABLE_AGENTS } from '../AgentSelectionGrid';
import { resolveAvailableUserAgenticTool } from '../AgentSelectionGrid/availableAgents';
import { AiConnectPanel } from '../AiConnect/AiConnectPanel';
import { type ModelConfig, ModelSelector } from '../ModelSelector';
import { type ComposeSendMode, usePrimaryAssistantSend } from '../PrimaryAssistantCompose';
import { ComposerCard } from '../SessionPanel/ComposerCard';
import { ComposerMenu } from '../SessionPanel/ComposerMenu';
import { type AiConnection, useAiConnections } from './useAiConnections';

const CONTENT_MAX_WIDTH = 720;
const MODEL_SELECT_WIDTH = 180;
const CONNECTION_LABEL: Record<AiConnection, string | null> = {
  connected: 'Connected',
  'not-connected': 'Not connected',
  unknown: null,
};

interface ChatEmptyStateProps {
  client: AgorClient | null;
  currentUser?: User | null;
  /** The board's primary teammate, once loaded. */
  teammate: Branch | null;
  /** The board names a primary teammate that is still loading. */
  teammateLoading: boolean;
  /** The board names a primary teammate this person cannot see. */
  teammateInaccessible: boolean;
  /** Absent for people who cannot start sessions: the composer is disabled. */
  onCreateSession?: (
    config: NewSessionConfig,
    boardId: string
  ) => Promise<SessionCreationResult | null>;
  onOpenSession: (sessionId: string) => void;
  /** Editors on a board without a primary teammate. */
  onCreateTeammate?: () => void;
  /** The server's auth check, to mark each AI connected or not. */
  onCheckAuth?: (tool: AgenticToolName, apiKey?: string) => Promise<AuthCheckResult>;
  /** Saves an AI key or token on the person's account, from the picker's connect popover. */
  onSaveAiKey?: (tool: AgenticToolName, keyName: string, value: string) => Promise<void>;
}

/** The board's Chat tab with no conversation open. */
export const ChatEmptyState: React.FC<ChatEmptyStateProps> = ({
  client,
  currentUser,
  teammate,
  teammateLoading,
  teammateInaccessible,
  onCreateSession,
  onOpenSession,
  onCreateTeammate,
  onCheckAuth,
  onSaveAiKey,
}) => {
  const isMobile = useIsMobileViewport();
  const cardRef = useRef<HTMLDivElement>(null);
  // The AI being connected in the picker's popover, and the ones connected here since.
  const [connectTool, setConnectTool] = useState<AgenticToolName | null>(null);
  const [connectedHere, setConnectedHere] = useState<string[]>([]);
  const { token } = theme.useToken();
  const touchInput = useIsTouchInput();
  const { authGeneration } = useConnectionState();
  const settingsHydrated = useAgorStore((s) => s.agenticToolSettingsHydrated);
  const inputRef = useRef<TextAreaRef>(null);
  const [prompt, setPrompt] = useState('');
  // The tool this conversation starts on: the person's saved default until they pick one.
  const toolSettings = useAgorStore((s) => s.agenticToolSettingsByName);
  const enabledAgents = AVAILABLE_AGENTS.filter(
    (agent) => toolSettings.get(agent.id as TenantAgenticToolName)?.enabled !== false
  );
  const defaultTool = resolveAvailableUserAgenticTool(currentUser, toolSettings, AVAILABLE_AGENTS);
  const connections = useAiConnections(
    enabledAgents.map((agent) => agent.id as AgenticToolName),
    currentUser,
    toolSettings,
    onCheckAuth
  );
  const [pickedTool, setPickedTool] = useState<AgenticToolName | null>(null);
  // Picked, else the saved tool unless it is known not to work, else the first that does.
  const usable = (id: string) => connectedHere.includes(id) || connections[id] !== 'not-connected';
  const tool: AgenticToolName | undefined =
    pickedTool && enabledAgents.some((agent) => agent.id === pickedTool)
      ? pickedTool
      : usable(defaultTool)
        ? defaultTool
        : (enabledAgents.find((agent) => connections[agent.id] === 'connected')?.id as
            | AgenticToolName
            | undefined);
  const toolConnected = !!tool && usable(tool);
  // The model, per tool: the person's saved one until they pick another.
  const [pickedModels, setPickedModels] = useState<Partial<Record<AgenticToolName, ModelConfig>>>(
    {}
  );
  const savedValues = tool ? getNewSessionDefaultValues(currentUser, tool) : undefined;
  const model =
    (tool && pickedModels[tool]) ?? (savedValues?.modelConfig as ModelConfig | undefined);
  const sentPromptRef = useRef<string | null>(null);
  const disabled = !onCreateSession;

  const compose = usePrimaryAssistantSend({
    client,
    currentUser,
    authenticationGeneration: authGeneration,
    onCreateSession,
    onOpenSession,
    canSend: () =>
      !disabled &&
      toolConnected &&
      agorStore.getState().agenticToolSettingsHydrated &&
      prompt.trim().length > 0,
    buildConfig: (branch) => {
      sentPromptRef.current = prompt;
      return buildNewSessionConfig({
        user: currentUser,
        tool: tool ?? defaultTool,
        branch,
        values: savedValues && { ...savedValues, modelConfig: model },
        initialPrompt: prompt.trim(),
      });
    },
    onSent: () => {
      const sent = sentPromptRef.current;
      sentPromptRef.current = null;
      setPrompt((current) => (current === sent ? '' : current));
    },
  });

  const centered = (children: React.ReactNode) => (
    <Flex
      vertical
      align="center"
      justify="center"
      style={{
        height: '100%',
        // 16px at a narrow chat, 24px from about 480px wide.
        paddingBlock: token.paddingLG,
        paddingInline: `clamp(${token.padding}px, 5%, ${token.paddingLG}px)`,
        background: token.colorBgContainer,
      }}
    >
      {children}
    </Flex>
  );

  if (!teammate) {
    if (teammateLoading) return centered(<Spin />);
    return centered(
      <Empty
        image={Empty.PRESENTED_IMAGE_SIMPLE}
        description={
          <Typography.Text type="secondary">
            {teammateInaccessible
              ? "This board's teammate isn't available. It may have been deleted, or you may not have access."
              : 'What can I help with? This board needs a teammate first.'}
          </Typography.Text>
        }
      >
        {onCreateTeammate && !teammateInaccessible && (
          <Button type="primary" icon={<PlusOutlined />} onClick={onCreateTeammate}>
            Create AI teammate
          </Button>
        )}
      </Empty>
    );
  }

  const name = teammateLabel(teammate);
  const busy = disabled || !settingsHydrated || compose.submitting !== null;
  const sendBlocked = busy || !toolConnected;
  const sendTooltip = !toolConnected
    ? 'Connect an AI to send'
    : disabled
      ? "You can't start conversations on this board"
      : 'Send';
  const focusInput = () => requestAnimationFrame(() => inputRef.current?.focus({ cursor: 'end' }));
  const send = (mode: ComposeSendMode) => {
    if (sendBlocked) return;
    if (!prompt.trim()) focusInput();
    else void compose.send(mode, teammate);
  };

  return centered(
    <Flex vertical gap={token.marginLG} style={{ width: '100%', maxWidth: CONTENT_MAX_WIDTH }}>
      <Flex vertical align="center" gap={token.marginSM}>
        <span aria-hidden style={{ fontSize: 40, lineHeight: 1 }}>
          {teammateEmoji(teammate) ?? DEFAULT_TEAMMATE_EMOJI}
        </span>
        <Typography.Title level={3} style={{ margin: 0, textAlign: 'center' }}>
          What should {name} do?
        </Typography.Title>
      </Flex>
      <ComposerCard
        ref={cardRef}
        input={
          <Input.TextArea
            ref={inputRef}
            variant="borderless"
            autoSize={{ minRows: 2, maxRows: 8 }}
            value={prompt}
            disabled={disabled}
            onChange={(event) => setPrompt(event.target.value)}
            onKeyDown={(event) => {
              if (!isComposerSendKey(event, touchInput)) return;
              event.preventDefault();
              send('open');
            }}
            placeholder={`Message ${name}…`}
            aria-label={`Message ${name}`}
            style={{ fontSize: token.fontSize, paddingInline: 0 }}
          />
        }
        row={
          <>
            {/* The AI this conversation runs on, always shown; each says whether it can run. */}
            <ComposerMenu
              open={!!connectTool}
              onOpenChange={(open) => {
                if (!open) setConnectTool(null);
              }}
              title="Connect AI"
              sheet={isMobile}
              above={cardRef}
              content={
                connectTool && onCheckAuth && onSaveAiKey ? (
                  <AiConnectPanel
                    key={connectTool}
                    tool={connectTool}
                    toolName={
                      enabledAgents.find((agent) => agent.id === connectTool)?.name ?? connectTool
                    }
                    onCheckAuth={onCheckAuth}
                    onSave={onSaveAiKey}
                    onConnected={(connected) => {
                      setConnectedHere((current) => [...current, connected]);
                      setPickedTool(connected);
                      setConnectTool(null);
                      focusInput();
                    }}
                  />
                ) : null
              }
            >
              <Select
                size="small"
                variant="borderless"
                aria-label="AI to use"
                placeholder="Choose AI"
                value={tool}
                onChange={(value) => {
                  const picked = value as AgenticToolName;
                  // A not-connected AI opens its connect popover; it becomes the pick once connected.
                  if (!usable(picked) && onCheckAuth && onSaveAiKey) setConnectTool(picked);
                  else setPickedTool(picked);
                }}
                options={enabledAgents.map((agent) => ({ value: agent.id, label: agent.name }))}
                optionRender={(option) => {
                  const id = String(option.value);
                  const label =
                    CONNECTION_LABEL[
                      connectedHere.includes(id) ? 'connected' : (connections[id] ?? 'unknown')
                    ];
                  return (
                    <Flex justify="space-between" gap={token.marginSM}>
                      <span>{option.label}</span>
                      {label && (
                        <Typography.Text type="secondary" style={{ fontSize: token.fontSizeSM }}>
                          {label}
                        </Typography.Text>
                      )}
                    </Flex>
                  );
                }}
                disabled={disabled}
                popupMatchSelectWidth={false}
                style={{ flex: '0 1 auto', minWidth: 0 }}
              />
            </ComposerMenu>
            {tool && toolConnected && (
              <div style={{ flex: `0 1 ${MODEL_SELECT_WIDTH}px`, minWidth: 0 }}>
                <ModelSelector
                  compact
                  variant="borderless"
                  agentic_tool={tool}
                  client={client}
                  branchId={teammate.branch_id}
                  showAdvisor={false}
                  value={model}
                  onChange={(config) =>
                    setPickedModels((current) => ({ ...current, [tool]: config }))
                  }
                />
              </div>
            )}
            <span style={{ flex: 1 }} />
            {/* One send control: the round button opens the conversation; the chevron sends in the background. */}
            <Tooltip title={sendTooltip}>
              <Button
                type="primary"
                shape="circle"
                aria-label="Send"
                aria-disabled={sendBlocked || undefined}
                loading={compose.submitting === 'open'}
                icon={<ArrowUpOutlined />}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => send('open')}
                style={{
                  flexShrink: 0,
                  boxShadow: 'none',
                  ...(sendBlocked && {
                    backgroundColor: token.colorFillSecondary,
                    color: token.colorTextDisabled,
                    cursor: 'not-allowed',
                  }),
                }}
              />
            </Tooltip>
            <Dropdown
              trigger={['click']}
              disabled={sendBlocked}
              menu={{
                items: [{ key: 'background', label: 'Send in background' }],
                onClick: () => send('background'),
              }}
            >
              <Button
                type="text"
                size="small"
                aria-label="More send options"
                icon={<DownOutlined />}
                style={{ flexShrink: 0 }}
              />
            </Dropdown>
          </>
        }
      />
      <Flex justify="center" gap={token.marginXS} wrap>
        {/* The landing's first jobs: a pick fills the message, ready to send or edit. */}
        {TEAMMATE_INTRO_JOBS.map((job) => (
          <Button
            key={job.key}
            shape="round"
            size="small"
            disabled={disabled}
            onClick={() => {
              setPrompt(job.prompt);
              focusInput();
            }}
          >
            {job.label}
          </Button>
        ))}
      </Flex>
    </Flex>
  );
};
