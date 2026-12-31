import type {
  AgorClient,
  DirectoryUser,
  Message,
  Session,
  StreamingMessageState,
} from '@agor-live/client';
import { TaskStatus } from '@agor-live/client';
import { Button, Empty, Input, Spin, theme } from 'antd';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useAppActions } from '../../contexts/AppActionsContext';
import { useConnectionDisabled } from '../../contexts/ConnectionContext';
import { useSharedReactiveSession } from '../../hooks/useSharedReactiveSession';
import { useStreamingMessagesByTask } from '../../hooks/useStreamingMessagesByTask';
import { uiText } from '../../i18n';
import { REACT_FLOW_NO_WHEEL_CLASS } from '../../utils/reactFlowDragClasses';
import { canSessionStartTurn } from '../../utils/sessionTurn';
import { CompactNotice } from '../CompactNotice';
import { TaskBlock } from '../TaskBlock';
import { chooseLatestSessionTask } from './latestSessionTask';

interface SessionLatestTaskPeekProps {
  client: AgorClient | null;
  session: Session;
  userById: Map<string, DirectoryUser>;
  currentUserId?: string;
  branchName?: string;
  enabled: boolean;
}

const EMPTY_MESSAGES: Message[] = [];
const EMPTY_STREAMING_MESSAGES: Map<string, StreamingMessageState> = new Map();

/** Set by ReactiveSession when a `removed` event arrives for the session. */
const SESSION_REMOVED_ERROR = 'Session was removed';

function describePeekError(error: string, terminal: boolean) {
  if (error === SESSION_REMOVED_ERROR) {
    return {
      type: 'neutral',
      message: uiText('This session was deleted.'),
      canRetry: false,
    } as const;
  }
  if (terminal) {
    return {
      type: 'neutral',
      message: uiText(
        "This session isn't available. It may have been deleted, or you may not have access."
      ),
      canRetry: false,
    } as const;
  }
  return {
    type: 'error',
    message: uiText("Couldn't load the latest activity."),
    canRetry: true,
  } as const;
}

function isDisposedReactiveSessionError(error: unknown): boolean {
  return error instanceof Error && error.message.includes(' is disposed');
}

export const SessionLatestTaskPeek = React.memo<SessionLatestTaskPeekProps>(
  ({ client, session, userById, currentUserId, branchName, enabled }) => {
    const { token } = theme.useToken();
    const { onPermissionDecision, onSendPrompt } = useAppActions();
    const connectionDisabled = useConnectionDisabled();
    const containerRef = useRef<HTMLDivElement>(null);
    const pendingScrollFrameRef = useRef<number | null>(null);
    const userScrolledUpRef = useRef(false);
    const userScrollIntentRef = useRef(false);
    const initialMessagesScrollDoneForTaskRef = useRef<string | null>(null);
    const [isReloading, setIsReloading] = useState(false);
    const [prompt, setPrompt] = useState('');

    const sessionId = session.session_id;
    const { handle: reactiveSession, state: reactiveState } = useSharedReactiveSession(
      client,
      sessionId,
      {
        enabled,
        reactiveOptions: { taskHydration: 'lean', cacheScope: 'preview' },
      }
    );
    const currentReactiveState = reactiveState?.sessionId === sessionId ? reactiveState : null;
    const currentSession = currentReactiveState?.session || session;

    const task = useMemo(() => {
      if (!currentReactiveState) return null;
      return chooseLatestSessionTask([
        ...currentReactiveState.tasks,
        ...currentReactiveState.queuedTasks,
      ]);
    }, [currentReactiveState]);

    const allStreamingMessages =
      currentReactiveState?.streamingMessages || EMPTY_STREAMING_MESSAGES;
    const streamingMessagesByTask = useStreamingMessagesByTask(allStreamingMessages);
    const taskId = task?.task_id ?? null;
    const taskMessagesLoaded = !!taskId && !!currentReactiveState?.loadedTaskIds.has(taskId);

    const isNearBottom = useCallback(() => {
      if (!containerRef.current) return true;
      const { scrollTop, scrollHeight, clientHeight } = containerRef.current;
      return scrollHeight - scrollTop - clientHeight < 24;
    }, []);

    const scrollToBottom = useCallback(() => {
      if (!containerRef.current) return;
      containerRef.current.scrollTop = containerRef.current.scrollHeight;
    }, []);

    const cancelAutoScroll = useCallback(() => {
      if (pendingScrollFrameRef.current === null) return;
      cancelAnimationFrame(pendingScrollFrameRef.current);
      pendingScrollFrameRef.current = null;
    }, []);

    const scheduleAutoScroll = useCallback(() => {
      if (!enabled || document.hidden || pendingScrollFrameRef.current !== null) return;
      pendingScrollFrameRef.current = requestAnimationFrame(() => {
        pendingScrollFrameRef.current = null;
        if (!document.hidden && !userScrolledUpRef.current) scrollToBottom();
      });
    }, [enabled, scrollToBottom]);

    useEffect(() => {
      const onVisibilityChange = () => {
        if (document.hidden) cancelAutoScroll();
        else if (!userScrolledUpRef.current) scheduleAutoScroll();
      };
      document.addEventListener('visibilitychange', onVisibilityChange);
      return () => {
        document.removeEventListener('visibilitychange', onVisibilityChange);
        cancelAutoScroll();
      };
    }, [cancelAutoScroll, scheduleAutoScroll]);

    // biome-ignore lint/correctness/useExhaustiveDependencies: reset the scroll lock when the displayed task changes
    useEffect(() => {
      userScrolledUpRef.current = false;
      userScrollIntentRef.current = false;
      initialMessagesScrollDoneForTaskRef.current = null;
      scheduleAutoScroll();
    }, [scheduleAutoScroll, taskId]);

    // biome-ignore lint/correctness/useExhaustiveDependencies: follow streaming/task status changes unless the user scrolls away
    useEffect(() => {
      if (!enabled || userScrolledUpRef.current) return;
      scheduleAutoScroll();
    }, [allStreamingMessages, enabled, scheduleAutoScroll, task?.status]);

    useEffect(() => {
      if (!enabled || !taskId || !taskMessagesLoaded) return;
      if (initialMessagesScrollDoneForTaskRef.current === taskId) return;

      initialMessagesScrollDoneForTaskRef.current = taskId;
      if (!userScrolledUpRef.current) {
        scheduleAutoScroll();
      }
    }, [enabled, scheduleAutoScroll, taskId, taskMessagesLoaded]);

    useEffect(() => {
      const container = containerRef.current;
      if (!container || !enabled) return;

      const markUserScrollIntent = () => {
        userScrollIntentRef.current = true;
      };
      const handleScroll = () => {
        if (isNearBottom()) {
          userScrolledUpRef.current = false;
          userScrollIntentRef.current = false;
          return;
        }
        if (userScrollIntentRef.current) {
          userScrolledUpRef.current = true;
        }
      };

      container.addEventListener('wheel', markUserScrollIntent, { passive: true });
      container.addEventListener('touchstart', markUserScrollIntent, { passive: true });
      container.addEventListener('pointerdown', markUserScrollIntent);
      container.addEventListener('scroll', handleScroll, { passive: true });

      return () => {
        container.removeEventListener('wheel', markUserScrollIntent);
        container.removeEventListener('touchstart', markUserScrollIntent);
        container.removeEventListener('pointerdown', markUserScrollIntent);
        container.removeEventListener('scroll', handleScroll);
      };
    }, [enabled, isNearBottom]);

    const handleLoadTaskMessages = useCallback(
      (taskId: string) => {
        if (!reactiveSession) return;
        return reactiveSession
          .loadTaskMessages(taskId)
          .then(() => undefined)
          .catch((error) => {
            if (isDisposedReactiveSessionError(error)) return;
            throw error;
          });
      },
      [reactiveSession]
    );

    const loading = enabled && (!currentReactiveState || (currentReactiveState.loading && !task));
    const error = currentReactiveState?.error || null;
    const errorNotice = error ? describePeekError(error, !!currentReactiveState?.terminal) : null;
    const trimmedPrompt = prompt.trim();
    const canPrompt = !!onSendPrompt && !connectionDisabled;
    const promptPermissionMode = currentSession.permission_config?.mode;
    const promptPlaceholder =
      currentSession.status === 'running'
        ? uiText('Queue a prompt for this session…')
        : uiText('Prompt this session…');

    const handlePromptSubmit = useCallback(async () => {
      if (!onSendPrompt || !trimmedPrompt || connectionDisabled) return;
      try {
        const sendResult = await onSendPrompt(
          currentSession.session_id,
          trimmedPrompt,
          promptPermissionMode
        );
        if (sendResult !== false) setPrompt('');
      } catch (error) {
        console.error('Failed to send prompt from task peek:', error);
      }
    }, [
      connectionDisabled,
      currentSession.session_id,
      onSendPrompt,
      promptPermissionMode,
      trimmedPrompt,
    ]);

    return (
      <div className="nodrag">
        <div
          ref={containerRef}
          className={REACT_FLOW_NO_WHEEL_CLASS}
          style={{
            height: 360,
            overflowY: 'auto',
          }}
        >
          {error && errorNotice ? (
            <CompactNotice
              type={errorNotice.type}
              role={errorNotice.type === 'error' ? 'alert' : 'status'}
              message={errorNotice.message}
              details={
                error === SESSION_REMOVED_ERROR
                  ? undefined
                  : [{ label: uiText('Error'), value: error, code: true }]
              }
              actions={
                errorNotice.canRetry && reactiveSession
                  ? [
                      {
                        label: uiText('Try again'),
                        loading: isReloading,
                        onClick: async () => {
                          setIsReloading(true);
                          try {
                            await reactiveSession.resync();
                          } finally {
                            setIsReloading(false);
                          }
                        },
                      },
                    ]
                  : undefined
              }
            />
          ) : loading ? (
            <div style={{ display: 'flex', justifyContent: 'center', padding: token.sizeXL }}>
              <Spin />
            </div>
          ) : !task ? (
            <Empty
              image={Empty.PRESENTED_IMAGE_SIMPLE}
              description={uiText('No task output yet for this session')}
              style={{ marginTop: token.sizeXL }}
            />
          ) : task.status === TaskStatus.QUEUED ? (
            <CompactNotice
              type="info"
              message={uiText('This message is waiting in the queue.')}
              details={
                task.full_prompt
                  ? [{ label: uiText('Message'), value: task.full_prompt }]
                  : undefined
              }
            />
          ) : (
            <TaskBlock
              task={task}
              agentic_tool={currentSession.agentic_tool}
              sessionModel={currentSession.model_config?.model}
              userById={userById}
              currentUserId={currentUserId}
              latestActivity={currentReactiveState?.toolsByTask.get(task.task_id)?.at(-1)}
              sessionId={currentSession.session_id}
              onPermissionDecision={onPermissionDecision}
              branchName={branchName}
              scheduledFromBranch={currentSession.scheduled_from_branch}
              scheduledRunAt={currentSession.scheduled_run_at}
              streamingMessages={streamingMessagesByTask.get(task.task_id)}
              taskMessages={
                currentReactiveState?.messagesByTask.get(task.task_id) || EMPTY_MESSAGES
              }
              taskMessagesLoaded={!!currentReactiveState?.loadedTaskIds.has(task.task_id)}
              onLoadTaskMessages={handleLoadTaskMessages}
              teammateEmoji={undefined}
              isLatestTask={true}
              canStartTurn={canSessionStartTurn(
                currentSession,
                currentReactiveState?.queuedTasks.length ?? 0
              )}
              client={client}
            />
          )}
        </div>
        <div
          className="nodrag nopan nowheel"
          style={{
            display: 'flex',
            gap: token.sizeUnit,
            alignItems: 'flex-end',
            marginTop: token.sizeUnit,
          }}
        >
          <div style={{ flex: 1, minWidth: 0 }}>
            <Input.TextArea
              value={prompt}
              onChange={(event) => setPrompt(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && !event.shiftKey) {
                  event.preventDefault();
                  handlePromptSubmit();
                }
              }}
              disabled={!canPrompt}
              placeholder={
                canPrompt ? promptPlaceholder : uiText('Session prompting is unavailable…')
              }
              autoSize={{ minRows: 1, maxRows: 4 }}
            />
          </div>
          <Button
            type="primary"
            onClick={handlePromptSubmit}
            disabled={!canPrompt || !trimmedPrompt}
          >
            {uiText('Prompt')}
          </Button>
        </div>
      </div>
    );
  }
);

SessionLatestTaskPeek.displayName = 'SessionLatestTaskPeek';
