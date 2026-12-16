import type { AgenticToolName, AgorClient, AuthCheckResult, Branch, User } from '@agor-live/client';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { App as AntApp } from 'antd';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { NewSessionConfig, SessionCreationResult } from '../../domain/sessionCreation';
import { agorStore } from '../../store/agorStore';
import { TEAMMATE_INTRO_JOBS } from '../../utils/teammateIntro';
import type { AiConnectOptions } from '../AiConnect/AiConnectPanel';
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
  agentic_tools: { codex: { OPENAI_API_KEY: true } },
  default_agentic_config: { codex: { modelConfig: { mode: 'alias', model: 'gpt-5.5' } } },
} as unknown as User;

const noKeys = { ...user, agentic_tools: {} } as unknown as User;

const client = {
  service: () => ({ find: async () => [], getPrimaryTeammate: async () => null }),
} as unknown as AgorClient;

const connect = (
  onCheckAuth: AiConnectOptions['onCheckAuth'],
  onSaveKey: AiConnectOptions['onSaveKey'] = vi.fn(async () => undefined)
): AiConnectOptions => ({ onCheckAuth, onSaveKey, allowClaudeOAuthSignIn: false });

const checks =
  (connected: AgenticToolName[] = []) =>
  async (tool: AgenticToolName): Promise<AuthCheckResult> =>
    ({
      status: connected.includes(tool) ? 'authenticated' : 'unauthenticated',
      authenticated: connected.includes(tool),
      method: 'none',
    }) as AuthCheckResult;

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

const picker = () => screen.getByRole('combobox', { name: 'AI to use' }).closest('.ant-select');

describe('ChatEmptyState', () => {
  beforeEach(() => {
    agorStore.setState({ agenticToolSettingsHydrated: true, agenticToolSettingsByName: new Map() });
  });

  it("asks what the teammate should do, on the person's saved AI and model", () => {
    renderEmpty();
    expect(screen.getByRole('heading', { name: 'What should Pip do?' })).toBeTruthy();
    expect(picker()?.textContent).toBe('Codex');
    expect(screen.getByTitle(/gpt-5\.5/i)).toBeTruthy();
    expect(screen.getByPlaceholderText('Message Pip…')).toBeTruthy();
    // One send control: the round button, plus a chevron for the background send.
    expect(screen.getByRole('button', { name: 'Send' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Send & open|Send in background/ })).toBeNull();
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

  it('sends in the background from the chevron menu', async () => {
    const { onCreateSession, onOpenSession, input } = renderEmpty();
    fireEvent.change(input, { target: { value: 'Brief me' } });
    fireEvent.click(screen.getByRole('button', { name: 'More send options' }));
    await act(async () => {
      fireEvent.click(await screen.findByText('Send in background'));
    });
    await waitFor(() => expect(onCreateSession).toHaveBeenCalledTimes(1));
    expect(onOpenSession).not.toHaveBeenCalled();
  });

  it('fills the message box with a picked job', () => {
    const { input, onCreateSession } = renderEmpty();
    const job = TEAMMATE_INTRO_JOBS[1];
    fireEvent.click(screen.getByRole('button', { name: job.label }));
    expect((input as HTMLTextAreaElement).value).toBe(job.prompt);
    expect(onCreateSession).not.toHaveBeenCalled();
  });

  it('with no AI connected: Choose AI, typing works, Send waits for an AI', async () => {
    const { input, onCreateSession } = renderEmpty({
      currentUser: noKeys,
      aiConnect: connect(checks()),
    });
    await waitFor(() => expect(picker()?.textContent).toBe('Choose AI'));
    expect(screen.queryByText(/No AI connected yet/)).toBeNull();
    expect((input as HTMLTextAreaElement).disabled).toBe(false);
    fireEvent.change(input, { target: { value: 'Draft before connecting' } });
    await act(async () => {
      fireEvent.keyDown(input, { key: 'Enter' });
    });
    expect(onCreateSession).not.toHaveBeenCalled();
    expect((input as HTMLTextAreaElement).value).toBe('Draft before connecting');
    expect(screen.getByLabelText('Send').getAttribute('aria-disabled')).toBe('true');
    expect(screen.queryByTitle(/gpt-5\.5/i)).toBeNull();
  });

  it('falls back to an AI that works, and marks each one connected or not', async () => {
    renderEmpty({ currentUser: noKeys, aiConnect: connect(checks(['claude-code'])) });
    await waitFor(() => expect(picker()?.textContent).toBe('Claude Code'));
    fireEvent.mouseDown(screen.getByRole('combobox', { name: 'AI to use' }));
    const option = async (name: string) =>
      (await screen.findAllByTitle(name)).find((el) =>
        el.classList.contains('ant-select-item-option')
      ) as HTMLElement;
    expect(within(await option('Claude Code')).getByText('Connected')).toBeTruthy();
    expect(within(await option('Codex')).getByText('Not connected')).toBeTruthy();
  });

  it('connects a not-connected AI in place, then sends the kept draft', async () => {
    const onCheckAuth = vi.fn(checks(['claude-code']));
    const onSaveAiKey = vi.fn(async () => undefined);
    const { input, onCreateSession } = renderEmpty({
      currentUser: noKeys,
      aiConnect: connect(onCheckAuth, onSaveAiKey),
    });
    fireEvent.change(input, { target: { value: 'Draft first' } });
    await waitFor(() => expect(picker()?.textContent).toBe('Claude Code'));
    fireEvent.mouseDown(screen.getByRole('combobox', { name: 'AI to use' }));
    const codex = (await screen.findAllByTitle('Codex')).find((el) =>
      el.classList.contains('ant-select-item-option')
    ) as HTMLElement;
    await waitFor(() => expect(within(codex).getByText('Not connected')).toBeTruthy());
    fireEvent.click(codex);

    // Codex opens on Sign in, as in the wizard; this connects with a key.
    fireEvent.click(await screen.findByText('API key'));
    const key = await screen.findByLabelText('OpenAI API key');
    fireEvent.change(key, { target: { value: 'sk-proj-abcdefghijklmnopqrstuvwxyz0123' } });
    onCheckAuth.mockImplementation(
      async () =>
        ({
          status: 'authenticated',
          authenticated: true,
          method: 'none',
        }) as AuthCheckResult
    );
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Connect and test' }));
    });
    await waitFor(() =>
      expect(onSaveAiKey).toHaveBeenCalledWith(
        'codex',
        'OPENAI_API_KEY',
        'sk-proj-abcdefghijklmnopqrstuvwxyz0123'
      )
    );
    await waitFor(() => expect(picker()?.textContent).toBe('Codex'));
    expect((input as HTMLTextAreaElement).value).toBe('Draft first');
    await act(async () => {
      fireEvent.keyDown(input, { key: 'Enter' });
    });
    await waitFor(() => expect(onCreateSession).toHaveBeenCalledTimes(1));
    expect(onCreateSession.mock.calls[0][0]).toMatchObject({
      agent: 'codex',
      initialPrompt: 'Draft first',
    });
  });

  it('says plainly when the key is rejected, and saves nothing', async () => {
    const onSaveAiKey = vi.fn(async () => undefined);
    renderEmpty({ currentUser: noKeys, aiConnect: connect(checks(), onSaveAiKey) });
    await waitFor(() => expect(picker()?.textContent).toBe('Choose AI'));
    fireEvent.mouseDown(screen.getByRole('combobox', { name: 'AI to use' }));
    const gemini = (await screen.findAllByTitle('Gemini')).find((el) =>
      el.classList.contains('ant-select-item-option')
    ) as HTMLElement;
    await waitFor(() => expect(within(gemini).getByText('Not connected')).toBeTruthy());
    fireEvent.click(gemini);
    fireEvent.change(await screen.findByLabelText('Google API key'), {
      target: { value: 'AIzaSyabcdefghijklmnopqrstuvwxyz' },
    });
    await act(async () => {
      fireEvent.click(screen.getByText('Connect and test'));
    });
    expect(
      await screen.findByText("That key didn't work. Check it was copied in full and try again.")
    ).toBeTruthy();
    expect(onSaveAiKey).not.toHaveBeenCalled();
  });
});
