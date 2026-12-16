import type {
  AgenticToolName,
  AgorClient,
  Branch,
  Session,
  TenantAgenticToolName,
  User,
} from '@agor-live/client';
import { PlusOutlined } from '@ant-design/icons';
import { Button, Empty, Flex, Input, Select, Spin, Typography, theme } from 'antd';
import type { TextAreaRef } from 'antd/es/input/TextArea';
import { useRef, useState } from 'react';
import { useConnectionState } from '../../contexts/ConnectionContext';
import type { NewSessionConfig, SessionCreationResult } from '../../domain/sessionCreation';
import { useIsTouchInput } from '../../hooks/useCanHover';
import { agorStore, useAgorStore } from '../../store/agorStore';
import { isComposerSendKey } from '../../utils/composerKeys';
import {
  isTeammateIntroSession,
  readPendingTeammateSetup,
  TEAMMATE_INTRO_JOBS,
} from '../../utils/teammateIntro';
import { DEFAULT_TEAMMATE_EMOJI, teammateEmoji, teammateLabel } from '../../utils/teammateLabels';
import {
  buildNewSessionConfig,
  getNewSessionDefaultValues,
} from '../AgenticToolConfigurationPicker/newSessionConfig';
import { AVAILABLE_AGENTS } from '../AgentSelectionGrid';
import { resolveAvailableUserAgenticTool } from '../AgentSelectionGrid/availableAgents';
import { type ModelConfig, ModelSelector } from '../ModelSelector';
import {
  ComposeSendButtons,
  type ComposeSendMode,
  usePrimaryAssistantSend,
} from '../PrimaryAssistantCompose';
import { TeammateNeedsAiBanner } from '../TeammateIntro';

const CONTENT_MAX_WIDTH = 640;
const MODEL_SELECT_WIDTH = 180;
const NO_SESSIONS: Session[] = [];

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
  /** Opens the setup wizard's AI step for a teammate set up without an AI. */
  onConnectAi?: (sessionId: string) => void;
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
  onConnectAi,
}) => {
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
  const [pickedTool, setPickedTool] = useState<AgenticToolName | null>(null);
  const tool =
    pickedTool && enabledAgents.some((agent) => agent.id === pickedTool) ? pickedTool : defaultTool;
  // The model, per tool: the person's saved one until they pick another.
  const [pickedModels, setPickedModels] = useState<Partial<Record<AgenticToolName, ModelConfig>>>(
    {}
  );
  const savedValues = tool ? getNewSessionDefaultValues(currentUser, tool) : undefined;
  const model =
    (tool && pickedModels[tool]) ?? (savedValues?.modelConfig as ModelConfig | undefined);
  // A teammate set up without an AI: its intro session still holds the setup
  // prompt, and nothing here can run until an AI is connected.
  const teammateSessions = useAgorStore((s) =>
    teammate ? (s.sessionsByBranch.get(teammate.branch_id) ?? NO_SESSIONS) : NO_SESSIONS
  );
  const waitingIntro = currentUser
    ? teammateSessions.find(
        (session) =>
          isTeammateIntroSession(session) &&
          (session.tasks?.length ?? 0) === 0 &&
          !!readPendingTeammateSetup(currentUser.user_id, session.session_id)
      )
    : undefined;
  const needsAi = !!waitingIntro;
  const connectAi = waitingIntro && onConnectAi && (() => onConnectAi(waitingIntro.session_id));
  const sentPromptRef = useRef<string | null>(null);
  const disabled = !onCreateSession || needsAi;

  const compose = usePrimaryAssistantSend({
    client,
    currentUser,
    authenticationGeneration: authGeneration,
    onCreateSession,
    onOpenSession,
    canSend: () =>
      !disabled && agorStore.getState().agenticToolSettingsHydrated && prompt.trim().length > 0,
    buildConfig: (branch) => {
      sentPromptRef.current = prompt;
      return buildNewSessionConfig({
        user: currentUser,
        tool,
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
      style={{ height: '100%', padding: token.paddingLG, background: token.colorBgContainer }}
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
  const focusInput = () => requestAnimationFrame(() => inputRef.current?.focus({ cursor: 'end' }));
  const send = (mode: ComposeSendMode) => {
    if (busy) return;
    if (!prompt.trim()) focusInput();
    else void compose.send(mode, teammate);
  };

  const content = centered(
    <Flex vertical gap={token.marginLG} style={{ width: '100%', maxWidth: CONTENT_MAX_WIDTH }}>
      <Flex vertical align="center" gap={token.marginSM}>
        <span aria-hidden style={{ fontSize: 40, lineHeight: 1 }}>
          {teammateEmoji(teammate) ?? DEFAULT_TEAMMATE_EMOJI}
        </span>
        <Typography.Title level={3} style={{ margin: 0, textAlign: 'center' }}>
          What should {name} do?
        </Typography.Title>
      </Flex>
      <Flex
        vertical
        gap={token.marginXS}
        style={{
          padding: token.paddingSM,
          border: `1px solid ${token.colorBorder}`,
          borderRadius: token.borderRadiusLG,
          background: token.colorBgContainer,
        }}
      >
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
          placeholder={needsAi ? 'Connect an AI to start' : `Message ${name}…`}
          aria-label={`Message ${name}`}
          style={{ fontSize: token.fontSizeLG }}
        />
        <Flex justify="space-between" align="center" gap={token.marginXS}>
          {needsAi ? (
            <Button size="small" type="text" onClick={connectAi} disabled={!connectAi}>
              Connect AI
            </Button>
          ) : (
            // Small borderless selects: the AI and model this first conversation runs on.
            <Flex align="center" style={{ minWidth: 0 }}>
              <Select
                size="small"
                variant="borderless"
                aria-label="AI to use"
                value={tool}
                onChange={(value) => setPickedTool(value as AgenticToolName)}
                options={enabledAgents.map((agent) => ({ value: agent.id, label: agent.name }))}
                disabled={disabled || enabledAgents.length < 2}
                popupMatchSelectWidth={false}
                style={{ minWidth: 0 }}
              />
              {tool && (
                <div style={{ width: MODEL_SELECT_WIDTH, minWidth: 0 }}>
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
            </Flex>
          )}
          <Flex gap={token.marginXS}>
            <ComposeSendButtons
              branch={teammate}
              submitting={compose.submitting}
              disabled={busy}
              onSend={send}
            />
          </Flex>
        </Flex>
      </Flex>
      {!needsAi && (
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
      )}
    </Flex>
  );

  if (!needsAi) return content;
  return (
    <Flex vertical style={{ height: '100%' }}>
      <TeammateNeedsAiBanner name={name} onConnect={connectAi} />
      <div style={{ flex: 1, minHeight: 0 }}>{content}</div>
    </Flex>
  );
};
