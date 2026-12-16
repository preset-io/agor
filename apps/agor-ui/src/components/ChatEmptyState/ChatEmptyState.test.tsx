import type { AgorClient, Branch, Session, User } from '@agor-live/client';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { App as AntApp } from 'antd';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NewSessionConfig, SessionCreationResult } from '../../domain/sessionCreation';
import { agorStore } from '../../store/agorStore';
import {
  clearPendingTeammateSetup,
  stagePendingTeammateSetup,
  TEAMMATE_INTRO_JOBS,
  teammateIntroContext,
} from '../../utils/teammateIntro';
import { ChatEmptyState } from './ChatEmptyState';

vi.mock('../../hooks/useAppNavigation', () => ({
  useAppNavigation: () => ({ goToSession: vi.fn() }),
}));

const pip = {
  branch_id: 'branch-pip',
  name: 'pip',
  board_id: 'board-1',
  custom_context: { teammate: { kind: 'teammate', displayName: 'Pip', emoji: '🦊' } },
} as unknown as Branch;

const user = {
  user_id: 'user-1',
  primary_agentic_tool: 'codex',
  default_agentic_config: { codex: { modelConfig: { mode: 'alias', model: 'gpt-5.5' } } },
} as unknown as User;

const client = {
  service: () => ({ find: async () => [], getPrimaryTeammate: async () => null }),
} as unknown as AgorClient;

const introSession = {
  session_id: 'session-intro',
  branch_id: pip.branch_id,
  custom_context: teammateIntroContext(),
  tasks: [],
} as unknown as Session;

function renderEmpty(props: Partial<React.ComponentProps<typeof ChatEmptyState>> = {}) {
  const onCreateSession = vi.fn<
    (config: NewSessionConfig, boardId: string) => Promise<SessionCreationResult | null>
  >(async () => ({ sessionId: 'session-new' }));
  const onOpenSession = vi.fn();
  render(
    <AntApp>
      <ChatEmptyState
        client={client}
        currentUser={user}
        teammate={pip}
        teammateLoading={false}
        teammateInaccessible={false}
        onCreateSession={onCreateSession}
        onOpenSession={onOpenSession}
        {...props}
      />
    </AntApp>
  );
  return { onCreateSession, onOpenSession, input: screen.getByRole('textbox') };
}

describe('ChatEmptyState', () => {
  beforeEach(() => {
    agorStore.setState({ agenticToolSettingsHydrated: true, sessionsByBranch: new Map() });
  });
  afterEach(() => clearPendingTeammateSetup(user.user_id, introSession.session_id));

  it("asks what the teammate should do, on the person's saved AI and model", () => {
    renderEmpty();
    expect(screen.getByRole('heading', { name: 'What should Pip do?' })).toBeTruthy();
    expect(
      screen.getByRole('combobox', { name: 'AI to use' }).closest('.ant-select')?.textContent
    ).toBe('Codex');
    expect(screen.getByTitle(/gpt-5\.5/i)).toBeTruthy();
    expect(screen.getByPlaceholderText('Message Pip…')).toBeTruthy();
  });

  it('creates the session on Enter and sends the message', async () => {
    const { onCreateSession, onOpenSession, input } = renderEmpty();
    fireEvent.change(input, { target: { value: 'Write my Monday update' } });
    await act(async () => {
      fireEvent.keyDown(input, { key: 'Enter' });
    });
    await waitFor(() => expect(onCreateSession).toHaveBeenCalledTimes(1));
    const [config, boardId] = onCreateSession.mock.calls[0];
    expect(boardId).toBe('board-1');
    expect(config).toMatchObject({
      branch_id: 'branch-pip',
      agent: 'codex',
      initialPrompt: 'Write my Monday update',
      modelConfig: { model: 'gpt-5.5' },
    });
    await waitFor(() => expect(onOpenSession).toHaveBeenCalledWith('session-new'));
    expect((input as HTMLTextAreaElement).value).toBe('');
  });

  it('fills the message box with a picked job', () => {
    const { input, onCreateSession } = renderEmpty();
    const job = TEAMMATE_INTRO_JOBS[1];
    fireEvent.click(screen.getByRole('button', { name: job.label }));
    expect((input as HTMLTextAreaElement).value).toBe(job.prompt);
    expect(onCreateSession).not.toHaveBeenCalled();
  });

  it('waits for an AI when the teammate was set up without one', () => {
    stagePendingTeammateSetup(user.user_id, introSession.session_id, 'setup prompt');
    agorStore.setState({ sessionsByBranch: new Map([[pip.branch_id, [introSession]]]) });
    const onConnectAi = vi.fn();
    const { input } = renderEmpty({ onConnectAi });

    expect(
      screen.getByText("No AI connected yet. Pip can't start work until you connect one.")
    ).toBeTruthy();
    expect((input as HTMLTextAreaElement).disabled).toBe(true);
    expect(screen.getByPlaceholderText('Connect an AI to start')).toBeTruthy();
    expect(screen.queryByRole('combobox', { name: 'AI to use' })).toBeNull();
    expect(screen.queryByRole('button', { name: TEAMMATE_INTRO_JOBS[0].label })).toBeNull();

    const connect = screen.getAllByRole('button', { name: 'Connect AI' });
    expect(connect).toHaveLength(2);
    for (const button of connect) fireEvent.click(button);
    expect(onConnectAi).toHaveBeenCalledTimes(2);
    expect(onConnectAi).toHaveBeenCalledWith('session-intro');
  });
});
