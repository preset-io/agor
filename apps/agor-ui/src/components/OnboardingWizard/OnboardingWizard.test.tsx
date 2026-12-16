import { trackProductEvent } from '../../utils/productAnalytics';
/**
 * Tests for the teammate-first OnboardingWizard: workspace ("Teammate": name +
 * look) → llm ("AI": connect and test a provider) → done ("Setting up", which
 * runs completion automatically on entry).
 *
 * The wizard never clones a repo or creates a branch/session itself: it only
 * ever calls onComplete with an empty branchId/sessionId and whatever boardId it
 * created or reused. Resource creation outside the board is deferred to the app
 * shell, so this file asserts those services are never requested.
 *
 * Note on query style: this file avoids `getByRole('button', ...)` for
 * interacting with buttons. The AI step can render antd `Tag` elements (the
 * BETA badge), and computing an accessible name for ANY button while one is
 * mounted walks into the Tag's stylesheet rule, which crashes jsdom's
 * `cssstyle` — an environment/library incompatibility, not a component bug.
 * Plain text queries (`getByText(...).closest('button')`) sidestep the
 * accessible-name computation entirely and are used throughout instead.
 */

import type { AgorClient, Board, User } from '@agor-live/client';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ComponentProps } from 'react';
import { EMPTY_MAPS } from '../../store/agorMaps';
import { agorStore } from '../../store/agorStore';
import { OnboardingWizard } from './OnboardingWizard';

vi.mock('../../utils/productAnalytics', () => ({ trackProductEvent: vi.fn() }));

const { TEST_BOARD_ID } = vi.hoisted(() => ({
  TEST_BOARD_ID: '01933e4a-7b89-7c35-a8f3-9d2e1c4b5a6f',
}));

vi.mock('@agor/core/ids/browser', () => ({
  generateId: () => TEST_BOARD_ID,
}));

const VALID_CLAUDE_KEY = `sk-ant-api03-${'x'.repeat(40)}`;
/** The success beat holds "Connected" for ~700ms before moving on. */
const AFTER_CONNECTED_BEAT = { timeout: 3000 };

function makeUser(overrides: Partial<User> = {}): User {
  return {
    user_id: 'user-1',
    email: 'new-user@example.com',
    name: 'New User',
    role: 'member',
    onboarding_completed: false,
    preferences: {},
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    ...overrides,
  } as unknown as User;
}

function makeBoard(
  overrides: Partial<Omit<Board, 'board_id'>> & { board_id?: string } = {}
): Board {
  return {
    board_id: 'board-existing',
    name: 'Existing board',
    ...overrides,
  } as Board;
}

// The wizard self-subscribes to boardById from the store (rather than receiving
// it as a prop), so the harness seeds that slice into the store.
function renderWizard(
  overrides: Partial<ComponentProps<typeof OnboardingWizard>> & {
    boardById?: Map<string, Board>;
  } = {}
) {
  const { boardById, ...componentOverrides } = overrides;
  agorStore.setState({
    ...EMPTY_MAPS,
    ...(boardById ? { boardById } : {}),
  });
  const effectiveUser = componentOverrides.user ?? makeUser();

  const boardsService = {
    create: vi.fn(async (data: Partial<Board>) => ({
      ...data,
      board_id: data.board_id,
      created_by: 'user-1',
    })),
    patch: vi.fn(async () => ({ board_id: 'board-1', created_by: 'user-1' })),
  };
  const usersService = {
    get: vi.fn(async () => effectiveUser),
  };
  const client = {
    io: { on: vi.fn(), off: vi.fn() },
    service: vi.fn((name: string) => {
      if (name === 'boards') return boardsService;
      if (name === 'users') return usersService;
      return {
        on: vi.fn(),
        off: vi.fn(),
        get: vi.fn(async () => ({ state: 'no_auth' })),
        find: vi.fn(async () => ({ data: [] })),
      };
    }),
  };
  const props = {
    open: true,
    onComplete: vi.fn(),
    user: effectiveUser,
    client: client as unknown as AgorClient,
    onUpdateUser: vi.fn(async () => undefined),
    ...componentOverrides,
  } satisfies ComponentProps<typeof OnboardingWizard>;

  return {
    ...render(<OnboardingWizard {...props} />),
    props,
    client,
    boardsService,
    usersService,
  };
}

/**
 * The one <button> whose text matches. Names can also appear in headings and
 * the example-job ticker (e.g. "Pip"), so only matches inside a button count.
 */
function buttonFor(text: string | RegExp) {
  const buttons = screen
    .getAllByText(text)
    .map((el) => el.closest('button'))
    .filter((button): button is HTMLButtonElement => !!button);
  if (buttons.length !== 1) {
    throw new Error(`Expected one <button> for text "${text}", found ${buttons.length}`);
  }
  return buttons[0];
}

/** The footer's primary action, whatever its current label. */
function primaryButton() {
  const button = document.querySelector<HTMLButtonElement>('.onb-footer .ant-btn-primary');
  if (!button) throw new Error('No primary footer button');
  return button;
}

function clickButton(text: string | RegExp) {
  fireEvent.click(buttonFor(text));
}

async function findAndClickButton(text: string | RegExp) {
  const el = await screen.findByText(text);
  const button = el.closest('button');
  if (!button) throw new Error(`No ancestor <button> found for text "${text}"`);
  fireEvent.click(button);
}

/** The `<label>` item behind an antd Segmented option (provider or connection method). */
function segmentItem(text: string) {
  const item = screen.getByText(text).closest('label');
  if (!item) throw new Error(`No Segmented option found for text "${text}"`);
  return item;
}

/**
 * Selection is read from antd's item class, not `input.checked`: in the test
 * environment every Segmented gets the same radio `name`, so jsdom treats the
 * provider and connection-method pickers as one radio group.
 */
function isSegmentSelected(text: string) {
  return segmentItem(text).classList.contains('ant-segmented-item-selected');
}

function pickSegment(text: string) {
  const input = segmentItem(text).querySelector('input');
  if (!input) throw new Error(`No Segmented input for text "${text}"`);
  fireEvent.click(input);
}

/** Secret inputs by aria-label; Segmented `<label>`s can share the visible words. */
function secretInput(label: string) {
  const input = document.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`);
  if (!input) throw new Error(`No input labelled "${label}"`);
  return input;
}

function lookButton(emoji: string) {
  // Compare attributes directly: jsdom's selector engine mismatches some
  // astral-plane emoji inside attribute selectors.
  const button = Array.from(
    document.querySelectorAll<HTMLElement>('[aria-label="Teammate look"] [role="radio"]')
  ).find((el) => el.getAttribute('aria-label') === `Look ${emoji}`);
  if (!button) throw new Error(`No look button for ${emoji}`);
  return button;
}

async function connectClaudeKey(key = VALID_CLAUDE_KEY) {
  await screen.findByText('Connect your AI');
  fireEvent.change(secretInput('Anthropic API key'), { target: { value: key } });
  clickButton('Connect and test');
}

describe('OnboardingWizard', () => {
  it.each([
    ['API key', 'Anthropic API key', 'ANTHROPIC_API_KEY'],
    ['Subscription token', 'Subscription token', 'CLAUDE_CODE_OAUTH_TOKEN'],
  ] as const)(
    'replaces an unavailable backend grant through explicit %s input',
    async (method, inputLabel, keyName) => {
      const onUpdateUser = vi.fn(async () => undefined);
      renderWizard({
        initialStep: 'llm',
        user: makeUser({
          agentic_auth_methods: { 'claude-code': 'subscription' },
          agentic_credential_sources: { 'claude-code': 'managed_oauth' },
        }),
        allowClaudeOAuthSignIn: false,
        claudeOAuthCapability: { available: false, storage: null, reason: 'operator_disabled' },
        onUpdateUser,
      });
      await screen.findByText('Connect your AI');
      pickSegment(method);
      const key = method === 'API key' ? VALID_CLAUDE_KEY : 'synthetic-pasted-subscription';
      expect(buttonFor('Connect and test')).toBeDisabled();
      fireEvent.change(secretInput(inputLabel), { target: { value: key } });
      clickButton('Connect and test');
      await waitFor(() =>
        expect(onUpdateUser).toHaveBeenCalledWith('user-1', {
          agentic_tools: { 'claude-code': { [keyName]: key } },
        })
      );
    }
  );

  it('uses the shared animated glass highlights behind its content', () => {
    const { baseElement } = renderWizard();

    expect(baseElement.querySelector('[data-glass-highlights="strong"]')).toHaveAttribute(
      'aria-hidden',
      'true'
    );
    expect(baseElement.querySelectorAll('[data-glass-highlight]')).toHaveLength(2);
    expect(
      Array.from(baseElement.querySelectorAll('style'))
        .map((style) => style.textContent)
        .join('\n')
    ).toContain('@media (prefers-reduced-motion: reduce)');
  });

  it('starts on the teammate step with a default name and look, and no Back or Set up later', () => {
    renderWizard();

    expect(screen.getByText('Hi New, meet Pip')).toBeInTheDocument();
    expect(screen.getByLabelText('Teammate name')).toHaveValue('Pip');
    expect(buttonFor('Pip')).toHaveAttribute('aria-pressed', 'true');
    expect(lookButton('🦊')).toHaveAttribute('aria-checked', 'true');
    expect(document.querySelectorAll('[aria-label="Teammate look"] [role="radio"]')).toHaveLength(
      6
    );
    expect(screen.getByRole('list', { name: 'Setup progress' })).toHaveTextContent(
      'Step 1 of 2: Teammate. Current step.'
    );
    expect(screen.queryByText('Back')).not.toBeInTheDocument();
    expect(screen.queryByText('Set up later')).not.toBeInTheDocument();
    expect(screen.queryByText(/template/i)).not.toBeInTheDocument();
    expect(buttonFor('Continue')).toBeEnabled();
  });

  it('centers the modal so the footer stays on-screen on shorter viewports', () => {
    renderWizard();
    expect(document.querySelector('.ant-modal-centered')).toBeInTheDocument();
  });

  it('name chips set the name and look buttons pick exactly one look', () => {
    renderWizard();

    clickButton('Juniper');
    expect(screen.getByLabelText('Teammate name')).toHaveValue('Juniper');
    expect(screen.getByText('Hi New, meet Juniper')).toBeInTheDocument();
    expect(buttonFor('Juniper')).toHaveAttribute('aria-pressed', 'true');
    expect(buttonFor('Pip')).toHaveAttribute('aria-pressed', 'false');

    fireEvent.click(lookButton('🐧'));
    expect(lookButton('🐧')).toHaveAttribute('aria-checked', 'true');
    expect(lookButton('🦊')).toHaveAttribute('aria-checked', 'false');
    expect(
      document.querySelectorAll('[aria-label="Teammate look"] [aria-checked="true"]')
    ).toHaveLength(1);

    // A typed name that matches no chip leaves every chip unpressed.
    fireEvent.change(screen.getByLabelText('Teammate name'), { target: { value: 'Ada' } });
    for (const pick of ['Pip', 'Juniper', 'Nova']) {
      expect(buttonFor(pick)).toHaveAttribute('aria-pressed', 'false');
    }
    expect(screen.getByText('Hi New, meet Ada')).toBeInTheDocument();
  });

  it('an empty name blocks Continue', () => {
    renderWizard();

    fireEvent.change(screen.getByLabelText('Teammate name'), { target: { value: '   ' } });
    expect(buttonFor('Continue')).toBeDisabled();
    // The heading falls back to the default rather than "meet ".
    expect(screen.getByText('Hi New, meet Pip')).toBeInTheDocument();
    clickButton('Continue');
    expect(screen.queryByText('Connect your AI')).not.toBeInTheDocument();

    fireEvent.change(screen.getByLabelText('Teammate name'), { target: { value: 'Ada' } });
    expect(buttonFor('Continue')).toBeEnabled();
  });

  it('connect-only: Set up later and Back close without setting anything up', () => {
    const onClose = vi.fn();
    const onConnected = vi.fn();
    const onComplete = vi.fn();
    renderWizard({ initialStep: 'llm', onComplete, connectOnly: { onClose, onConnected } });
    fireEvent.click(screen.getByText('Set up later'));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onConnected).not.toHaveBeenCalled();
    expect(onComplete).not.toHaveBeenCalled();
  });

  it('connect-only: a finished AI step reports the provider instead of setting up', async () => {
    const onConnected = vi.fn();
    const onComplete = vi.fn();
    renderWizard({
      initialStep: 'done',
      onComplete,
      connectOnly: { onClose: vi.fn(), onConnected },
    });
    await waitFor(() => expect(onConnected).toHaveBeenCalledTimes(1));
    expect(onComplete).not.toHaveBeenCalled();
  });

  it('AI step offers the four providers as a segmented picker with Claude preselected', async () => {
    renderWizard({ initialStep: 'llm' });

    expect(screen.getByText('Connect your AI')).toBeInTheDocument();
    expect(document.querySelector('[aria-label="AI provider"]')).toBeInTheDocument();
    for (const title of ['Claude', 'GPT', 'Gemini', 'OpenCode']) {
      expect(segmentItem(title)).toBeInTheDocument();
    }
    await waitFor(() => expect(isSegmentSelected('Claude')).toBe(true));
    expect(
      screen.getByText('Recommended. Use your Claude Pro or Max plan, or an API key.')
    ).toBeInTheDocument();
    expect(secretInput('Anthropic API key')).toBeInTheDocument();
    expect(buttonFor('Connect and test')).toBeDisabled();
    expect(screen.getByText('Set up later')).toBeInTheDocument();

    pickSegment('Gemini');
    expect(isSegmentSelected('Gemini')).toBe(true);
    expect(secretInput('Google API key')).toBeInTheDocument();
    expect(screen.getByPlaceholderText('AIzaSy…')).toBeInTheDocument();
    // Single-method providers render no "Connect with" picker.
    expect(screen.queryByText('Connect with')).not.toBeInTheDocument();

    pickSegment('GPT');
    expect(screen.getByText('Connect with')).toBeInTheDocument();
    pickSegment('API key');
    expect(secretInput('OpenAI API key')).toBeInTheDocument();
    expect(screen.getByPlaceholderText('sk-proj-…')).toBeInTheDocument();
  });

  it('validates the API key format for the selected provider before enabling Connect and test', async () => {
    renderWizard({ initialStep: 'llm' });
    await screen.findByText('Connect your AI');

    fireEvent.change(secretInput('Anthropic API key'), { target: { value: 'not-a-real-key' } });

    expect(await screen.findByText(/Claude keys start with sk-ant-/i)).toBeInTheDocument();
    expect(primaryButton()).toBeDisabled();
  });

  it('tests and saves a valid Claude key, shows Connected, then moves on to setup by itself', async () => {
    const onUpdateUser = vi.fn(async () => undefined);
    const onCheckAuth = vi.fn(async () => ({
      status: 'authenticated' as const,
      authenticated: true,
      method: 'api-key' as const,
    }));
    const onComplete = vi.fn();
    renderWizard({ initialStep: 'llm', onUpdateUser, onCheckAuth, onComplete });

    await connectClaudeKey();

    await waitFor(() => expect(onCheckAuth).toHaveBeenCalledWith('claude-code', VALID_CLAUDE_KEY));
    await waitFor(() =>
      expect(onUpdateUser).toHaveBeenCalledWith('user-1', {
        agentic_tools: { 'claude-code': { ANTHROPIC_API_KEY: VALID_CLAUDE_KEY } },
      })
    );
    // The success beat stays on the AI step before moving on.
    expect(await screen.findByText('Connected. Pip is ready to work.')).toBeInTheDocument();
    expect(screen.getByText('Connect your AI')).toBeInTheDocument();

    expect(
      await screen.findByText('Setting up Pip…', {}, AFTER_CONNECTED_BEAT)
    ).toBeInTheDocument();
    await waitFor(() =>
      expect(onComplete).toHaveBeenCalledWith(
        expect.objectContaining({ agent: 'claude-code' }),
        expect.objectContaining({ isCurrent: expect.any(Function) })
      )
    );
  });

  it('proceeds to save on an unknown auth result (transient) rather than rejecting the key', async () => {
    const onUpdateUser = vi.fn(async () => undefined);
    const onCheckAuth = vi.fn(async () => ({
      status: 'unknown' as const,
      authenticated: false,
      method: 'none' as const,
    }));
    renderWizard({ initialStep: 'llm', onUpdateUser, onCheckAuth });

    await connectClaudeKey();

    await waitFor(() =>
      expect(onUpdateUser).toHaveBeenCalledWith(
        'user-1',
        expect.objectContaining({
          agentic_tools: { 'claude-code': { ANTHROPIC_API_KEY: VALID_CLAUDE_KEY } },
        })
      )
    );
    expect(
      await screen.findByText('Setting up Pip…', {}, AFTER_CONNECTED_BEAT)
    ).toBeInTheDocument();
  });

  it('shows a failed key save without the raw error, which can echo the key', async () => {
    const onUpdateUser = vi.fn(async () => {
      throw new Error(`Invalid value ${VALID_CLAUDE_KEY}`);
    });
    const onCheckAuth = vi.fn(async () => ({
      status: 'unknown' as const,
      authenticated: false,
      method: 'none' as const,
    }));
    renderWizard({ initialStep: 'llm', onUpdateUser, onCheckAuth });

    await connectClaudeKey();

    expect(await screen.findByText("Couldn't save the API key.")).toBeInTheDocument();
    expect(screen.queryByText('Details')).toBeNull();
    expect(screen.queryByText(new RegExp(VALID_CLAUDE_KEY))).toBeNull();
    expect(buttonFor('Try again')).toBeEnabled();
    expect(screen.queryByText('Connected. Pip is ready to work.')).not.toBeInTheDocument();
  });

  it('shows plain failure copy (never the provider hint) on a rejected key, then Try again re-tests', async () => {
    const onUpdateUser = vi.fn(async () => undefined);
    const onCheckAuth = vi
      .fn()
      .mockResolvedValueOnce({
        status: 'unauthenticated' as const,
        authenticated: false,
        method: 'api-key' as const,
        hint: 'Key rejected by provider: 401 invalid x-api-key',
      })
      .mockResolvedValueOnce({
        status: 'authenticated' as const,
        authenticated: true,
        method: 'api-key' as const,
      });
    renderWizard({ initialStep: 'llm', onUpdateUser, onCheckAuth });

    await connectClaudeKey();

    expect(
      await screen.findByText("That key didn't work. Check it was copied in full and try again.")
    ).toBeInTheDocument();
    expect(screen.queryByText(/Key rejected by provider/)).not.toBeInTheDocument();
    expect(screen.queryByText(/401/)).not.toBeInTheDocument();
    expect(onUpdateUser).not.toHaveBeenCalled();
    expect(screen.queryByText('Connect and test')).not.toBeInTheDocument();

    clickButton('Try again');
    await waitFor(() => expect(onCheckAuth).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(onUpdateUser).toHaveBeenCalledTimes(1));
    expect(await screen.findByText('Connected. Pip is ready to work.')).toBeInTheDocument();
  });

  it.each([
    [
      'Claude with sign-in available',
      'Claude',
      true,
      "That key didn't work. Check it was copied in full, or sign in with Claude instead.",
    ],
    [
      'GPT',
      'GPT',
      false,
      "That key didn't work. Check it was copied in full, or sign in with ChatGPT instead.",
    ],
  ] as const)(
    'points a rejected %s key at the sign-in alternative',
    async (_label, provider, allowOAuth, copy) => {
      const onCheckAuth = vi.fn(async () => ({
        status: 'unauthenticated' as const,
        authenticated: false,
        method: 'api-key' as const,
      }));
      renderWizard({ initialStep: 'llm', onCheckAuth, allowClaudeOAuthSignIn: allowOAuth });
      await screen.findByText('Connect your AI');
      if (provider === 'GPT') pickSegment('GPT');
      pickSegment('API key');
      const [label, key] =
        provider === 'GPT'
          ? ['OpenAI API key', `sk-proj-${'x'.repeat(40)}`]
          : ['Anthropic API key', VALID_CLAUDE_KEY];
      fireEvent.change(secretInput(label), { target: { value: key } });
      clickButton('Connect and test');

      expect(await screen.findByText(copy)).toBeInTheDocument();
    }
  );

  it('describes a rejected subscription token in token terms', async () => {
    const onCheckAuth = vi.fn(async () => ({
      status: 'unauthenticated' as const,
      authenticated: false,
      method: 'api-key' as const,
    }));
    renderWizard({ initialStep: 'llm', onCheckAuth });
    await screen.findByText('Connect your AI');
    pickSegment('Subscription token');
    fireEvent.change(secretInput('Subscription token'), { target: { value: 'sk-ant-oat01-x' } });
    clickButton('Connect and test');

    expect(
      await screen.findByText(
        "That token didn't work. Run claude setup-token again and paste the new token."
      )
    ).toBeInTheDocument();
  });

  it('does not save credentials after the authentication owner changes during verification', async () => {
    let current = true;
    let resolveCheck!: (result: {
      status: 'authenticated';
      authenticated: true;
      method: 'api-key';
    }) => void;
    const onCheckAuth = vi.fn(
      () =>
        new Promise<{ status: 'authenticated'; authenticated: true; method: 'api-key' }>(
          (resolve) => {
            resolveCheck = resolve;
          }
        )
    );
    const onUpdateUser = vi.fn(async () => undefined);
    renderWizard({
      initialStep: 'llm',
      isCurrent: () => current,
      onCheckAuth,
      onUpdateUser,
    });

    await connectClaudeKey();
    await waitFor(() => expect(onCheckAuth).toHaveBeenCalledWith('claude-code', VALID_CLAUDE_KEY));
    expect(await screen.findByText('Checking that Pip can think…')).toBeInTheDocument();

    current = false;
    resolveCheck({ status: 'authenticated', authenticated: true, method: 'api-key' });
    await Promise.resolve();

    expect(onUpdateUser).not.toHaveBeenCalled();
  });

  it('can save a Claude subscription token instead of an API key', async () => {
    const onUpdateUser = vi.fn(async () => undefined);
    renderWizard({ initialStep: 'llm', onUpdateUser });
    await screen.findByText('Connect your AI');

    pickSegment('Subscription token');
    expect(screen.getByText(/claude setup-token/)).toBeInTheDocument();

    fireEvent.change(secretInput('Subscription token'), { target: { value: 'token-from-cli' } });
    clickButton('Connect and test');

    await waitFor(() =>
      expect(onUpdateUser).toHaveBeenCalledWith(
        'user-1',
        expect.objectContaining({
          agentic_tools: { 'claude-code': { CLAUDE_CODE_OAUTH_TOKEN: 'token-from-cli' } },
        })
      )
    );
  });

  it('hides Claude sign-in unless the daemon capability is explicitly enabled', async () => {
    const { client } = renderWizard({ initialStep: 'llm' });
    await screen.findByText('Connect your AI');

    expect(screen.queryByText('Sign in')).not.toBeInTheDocument();
    expect(isSegmentSelected('API key')).toBe(true);
    expect(segmentItem('Subscription token')).toBeInTheDocument();
    expect(client.service).not.toHaveBeenCalledWith('claude-auth/oauth');
  });

  it('offers the capability-gated Claude sign-in first, alongside both existing alternatives', async () => {
    const create = vi.fn(async () => ({
      phase: 'awaiting_code',
      attemptId: 'attempt-1',
      verificationUrl: 'https://claude.example/authorize',
    }));
    const find = vi.fn(async () => ({ phase: 'idle' }));
    const client = {
      io: { on: vi.fn(), off: vi.fn() },
      service: vi.fn((name: string) =>
        name === 'claude-auth/oauth' ? { create, find } : { create: vi.fn(), find: vi.fn() }
      ),
    };
    renderWizard({
      initialStep: 'llm',
      client: client as never,
      allowClaudeOAuthSignIn: true,
    });

    await screen.findByText('Connect your AI');
    const methods = document.querySelector('[aria-label="Claude connection method"]');
    expect(methods).toBeInTheDocument();
    expect(
      Array.from(methods?.querySelectorAll('.ant-segmented-item-label') ?? []).map(
        (item) => item.textContent
      )
    ).toEqual(['Sign in', 'API key', 'Subscription token']);
    // Sign-in is the default way in when the deployment supports it.
    expect(isSegmentSelected('Sign in')).toBe(true);

    await waitFor(() => expect(create).toHaveBeenCalledWith({}));
    expect(
      screen.getByText(
        /stores the resulting refreshable login in your private per-user execution home/i
      )
    ).toBeInTheDocument();
    expect(screen.queryByText(/Stored encrypted/)).not.toBeInTheDocument();
    expect((await screen.findByText('Open the Claude sign-in page')).closest('a')).toHaveAttribute(
      'href',
      'https://claude.example/authorize'
    );
    expect(screen.getByLabelText('Claude authorization code')).toBeInTheDocument();
    expect(buttonFor('Continue')).toBeDisabled();

    pickSegment('API key');
    expect(
      screen.getByText(/Stored encrypted\. Never added to transcripts or logs\./)
    ).toBeInTheDocument();
  });

  it('enables continuation only after Claude sign-in succeeds', async () => {
    const create = vi
      .fn()
      .mockResolvedValueOnce({
        phase: 'awaiting_code',
        attemptId: 'attempt-1',
        verificationUrl: 'https://claude.example/authorize',
      })
      .mockResolvedValueOnce({
        phase: 'success',
        attemptId: 'attempt-1',
        hint: 'Signed in with Claude.',
      });
    const find = vi.fn(async () => ({ phase: 'idle' }));
    const client = {
      io: { on: vi.fn(), off: vi.fn() },
      service: vi.fn((name: string) =>
        name === 'claude-auth/oauth'
          ? { create, find }
          : { create: vi.fn(), find: vi.fn(async () => ({ data: [] })), on: vi.fn(), off: vi.fn() }
      ),
    };
    const onComplete = vi.fn(() => new Promise<void>(() => {}));
    renderWizard({
      initialStep: 'llm',
      client: client as never,
      allowClaudeOAuthSignIn: true,
      onComplete,
    });

    const codeInput = await screen.findByLabelText('Claude authorization code');
    expect(buttonFor('Continue')).toBeDisabled();
    fireEvent.change(codeInput, { target: { value: 'CODE#STATE' } });
    fireEvent.keyDown(codeInput, { key: 'Enter', code: 'Enter' });

    await waitFor(() =>
      expect(create).toHaveBeenLastCalledWith({ code: 'CODE#STATE', attemptId: 'attempt-1' })
    );
    await waitFor(() => expect(buttonFor('Continue')).toBeEnabled());
    clickButton('Continue');
    expect(await screen.findByText('Setting up Pip…')).toBeInTheDocument();
    for (const service of ['repos', 'branches', 'sessions']) {
      expect(client.service).not.toHaveBeenCalledWith(service);
    }
  });

  it('strips whitespace picked up from a wrapped terminal paste before saving a subscription token', async () => {
    // `claude setup-token` prints a long token that a narrow terminal soft-wraps
    // across lines; copying the wrapped output can carry an embedded newline.
    const onUpdateUser = vi.fn(async () => undefined);
    renderWizard({ initialStep: 'llm', onUpdateUser });
    await screen.findByText('Connect your AI');

    pickSegment('Subscription token');
    fireEvent.change(secretInput('Subscription token'), {
      target: { value: 'sk-ant-oat01-abc\n123-def456' },
    });
    clickButton('Connect and test');

    await waitFor(() =>
      expect(onUpdateUser).toHaveBeenCalledWith(
        'user-1',
        expect.objectContaining({
          agentic_tools: {
            'claude-code': { CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-abc123-def456' },
          },
        })
      )
    );
  });

  it('shows a previously connected provider as connected and continues without re-entering a key', async () => {
    const onCheckAuth = vi.fn(async () => ({
      status: 'authenticated' as const,
      authenticated: true,
      method: 'api-key' as const,
    }));
    const onUpdateUser = vi.fn(async () => undefined);
    const onComplete = vi.fn();
    renderWizard({
      initialStep: 'llm',
      onCheckAuth,
      onUpdateUser,
      onComplete,
      user: makeUser({
        agentic_tools: { 'claude-code': { ANTHROPIC_API_KEY: true } },
      } as Partial<User>),
    });

    // A stored key auto-selects the provider and kicks off a background check.
    await waitFor(() => expect(onCheckAuth).toHaveBeenCalledWith('claude-code'));
    expect(await screen.findByText('Connected. Pip is ready to work.')).toBeInTheDocument();
    expect(screen.queryByLabelText('Anthropic API key')).not.toBeInTheDocument();

    clickButton('Continue');

    expect(await screen.findByText('Setting up Pip…')).toBeInTheDocument();
    await waitFor(() => expect(onComplete).toHaveBeenCalledTimes(1));
    expect(onComplete.mock.calls[0][0]).toMatchObject({ agent: 'claude-code' });
    // Continuing with an already-verified key does not re-save it; the only
    // user write is the completion progress record.
    expect(onUpdateUser).not.toHaveBeenCalledWith(
      'user-1',
      expect.objectContaining({ agentic_tools: expect.anything() })
    );
  });

  it.each([
    ['missing', undefined],
    ['false', false],
  ] as const)(
    'fails closed for a managed Claude login when the runtime capability is %s',
    async (_label, allowClaudeOAuthSignIn) => {
      const onCheckAuth = vi.fn(async () => ({
        status: 'unknown' as const,
        authenticated: false,
        method: 'none' as const,
      }));
      renderWizard({
        initialStep: 'llm',
        user: makeUser({
          agentic_auth_methods: { 'claude-code': 'subscription' },
          agentic_credential_sources: { 'claude-code': 'managed_file' },
        } as Partial<User>),
        onCheckAuth,
        ...(allowClaudeOAuthSignIn === undefined ? {} : { allowClaudeOAuthSignIn }),
      });

      // Let the mount effects and one deferred task settle before checking the
      // negative path; an immediate waitFor assertion can pass before the
      // capability-gated auth check would have had a chance to run.
      await act(async () => {
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
      });
      expect(onCheckAuth).not.toHaveBeenCalled();
      expect(screen.queryByText('Connected. Pip is ready to work.')).not.toBeInTheDocument();
      expect(screen.queryByText('Sign in')).not.toBeInTheDocument();
      expect(secretInput('Anthropic API key')).toBeInTheDocument();
      expect(segmentItem('Subscription token')).toBeInTheDocument();
      expect(buttonFor('Connect and test')).toBeDisabled();
    }
  );

  it('keeps a managed Claude login usable after a wizard remount when its cheap probe is inconclusive and the runtime capability is available', async () => {
    const onCheckAuth = vi.fn(async () => ({
      status: 'unknown' as const,
      authenticated: false,
      method: 'none' as const,
    }));
    renderWizard({
      initialStep: 'llm',
      user: makeUser({
        agentic_auth_methods: { 'claude-code': 'subscription' },
        agentic_credential_sources: { 'claude-code': 'managed_file' },
      } as Partial<User>),
      onCheckAuth,
      allowClaudeOAuthSignIn: true,
    });

    await waitFor(() => expect(onCheckAuth).toHaveBeenCalledWith('claude-code'));
    expect(await screen.findByText('Connected. Pip is ready to work.')).toBeInTheDocument();
    expect(buttonFor('Continue')).toBeEnabled();
  });

  it('Set up later on the AI step goes to setup and completes without an agent', async () => {
    const onComplete = vi.fn();
    const onUpdateUser = vi.fn(async () => undefined);
    const { boardsService, client } = renderWizard({ onComplete, onUpdateUser });

    clickButton('Continue'); // teammate → AI
    expect(await screen.findByText('Connect your AI')).toBeInTheDocument();
    // A highlighted provider with a half-typed key is not a connected agent.
    fireEvent.change(secretInput('Anthropic API key'), { target: { value: 'sk-ant-' } });
    clickButton('Set up later');

    expect(await screen.findByText('Setting up Pip…')).toBeInTheDocument();
    await waitFor(() =>
      expect(onComplete).toHaveBeenCalledWith(
        {
          branchId: '',
          sessionId: '',
          boardId: TEST_BOARD_ID,
          path: 'teammate',
          teammateName: 'Pip',
          teammateEmoji: '🦊',
          agent: null,
        },
        expect.objectContaining({ isCurrent: expect.any(Function) })
      )
    );
    expect(boardsService.create).toHaveBeenCalledWith({
      board_id: TEST_BOARD_ID,
      name: 'Pip',
      icon: '🦊',
      tab_order: ['chat', 'board', 'files'],
    });
    expect(onUpdateUser).not.toHaveBeenCalledWith(
      'user-1',
      expect.objectContaining({ agentic_tools: expect.anything() })
    );
    for (const service of ['repos', 'branches', 'sessions']) {
      expect(client.service).not.toHaveBeenCalledWith(service);
    }
  });

  it('keeps a configured provider as the agent when the user picks Set up later', async () => {
    const onComplete = vi.fn();
    renderWizard({
      initialStep: 'llm',
      onComplete,
      user: makeUser({
        agentic_tools: { gemini: { GEMINI_API_KEY: true } },
      } as Partial<User>),
    });

    await screen.findByText('Connect your AI');
    await waitFor(() => expect(isSegmentSelected('Gemini')).toBe(true));
    clickButton('Set up later');
    await waitFor(() => expect(onComplete).toHaveBeenCalledTimes(1));
    expect(onComplete.mock.calls[0][0]).toMatchObject({ agent: 'gemini' });
  });

  it('starts completion automatically on entering setup, with no footer while it runs', async () => {
    const onComplete = vi.fn(() => new Promise<void>(() => {}));
    const { boardsService } = renderWizard({ onComplete, initialStep: 'done' });

    expect(screen.getByText('Setting up Pip…')).toBeInTheDocument();
    expect(screen.getByText('Primary teammate')).toBeInTheDocument();
    await waitFor(() => expect(onComplete).toHaveBeenCalledTimes(1));
    expect(boardsService.create).toHaveBeenCalledTimes(1);
    // No click is needed or offered: no Meet/Open/Back/Try again/Set up later.
    expect(document.querySelector('.onb-footer')).toBeNull();
    for (const text of [/^meet /i, /open my board/i, 'Back', 'Try again', 'Set up later']) {
      expect(screen.queryByText(text)).not.toBeInTheDocument();
    }
    expect(screen.getByRole('list', { name: 'Setup progress' })).toHaveTextContent(
      'Step 2 of 2: AI. Completed.'
    );
  });

  it('workspace step advances to the AI step WITHOUT creating a board (creation deferred to completion)', async () => {
    const onUpdateUser = vi.fn(async () => undefined);
    const { boardsService } = renderWizard({ initialStep: 'workspace', onUpdateUser });

    fireEvent.change(screen.getByLabelText('Teammate name'), { target: { value: 'Rusty' } });
    clickButton('Continue');

    // Naming never creates a board (an abandoned run must not leave an orphan).
    expect(await screen.findByText('Connect your AI')).toBeInTheDocument();
    expect(
      screen.getByText('Rusty needs an AI to think with. We check it works before you go on.')
    ).toBeInTheDocument();
    expect(boardsService.create).not.toHaveBeenCalled();
    expect(onUpdateUser).not.toHaveBeenCalled();
  });

  it('surfaces a board-creation failure at completion in plain words with Back and Try again', async () => {
    const user = makeUser();
    const boardsService = {
      create: vi
        .fn()
        .mockRejectedValueOnce(new Error('slug already exists'))
        .mockImplementation(async (data: { board_id: string }) => ({
          ...data,
          created_by: user.user_id,
        })),
    };
    const client = {
      io: { on: vi.fn(), off: vi.fn() },
      service: vi.fn((name: string) => {
        if (name === 'boards') return boardsService;
        if (name === 'users') return { get: vi.fn(async () => user) };
        return {
          on: vi.fn(),
          off: vi.fn(),
          get: vi.fn(async () => ({ state: 'no_auth' })),
          find: vi.fn(async () => ({ data: [] })),
        };
      }),
    };
    const onComplete = vi.fn();

    renderWizard({ initialStep: 'workspace', client: client as never, onComplete });

    fireEvent.change(screen.getByLabelText('Teammate name'), { target: { value: 'Rusty' } });
    clickButton('Continue'); // teammate → AI (no board yet)
    await findAndClickButton('Set up later'); // AI → setting up (auto-completes)

    expect(await screen.findByText('Rusty needs one more try')).toBeInTheDocument();
    expect(screen.getByText('slug already exists')).toBeInTheDocument();
    expect(
      screen.getByText('Nothing was lost. Try again, or close this and finish later.')
    ).toBeInTheDocument();
    expect(screen.queryByText('Chat in Slack')).not.toBeInTheDocument();
    expect(buttonFor('Back')).toBeEnabled();
    expect(onComplete).not.toHaveBeenCalled();

    clickButton('Try again');
    await waitFor(() => expect(onComplete).toHaveBeenCalledTimes(1));
    expect(onComplete.mock.calls[0][0]).toMatchObject({ teammateName: 'Rusty' });
  });

  it('Back from a failed setup returns to the AI step, and re-entering setup runs again', async () => {
    const onComplete = vi
      .fn<NonNullable<ComponentProps<typeof OnboardingWizard>['onComplete']>>()
      .mockRejectedValueOnce(new Error('Preference write failed'))
      .mockResolvedValueOnce(undefined);
    const { boardsService } = renderWizard({ onComplete });

    clickButton('Continue');
    await findAndClickButton('Set up later');
    expect(await screen.findByText('Pip needs one more try')).toBeInTheDocument();

    clickButton('Back');
    expect(await screen.findByText('Connect your AI')).toBeInTheDocument();
    clickButton('Set up later');

    await waitFor(() => expect(onComplete).toHaveBeenCalledTimes(2));
    expect(boardsService.create).toHaveBeenCalledTimes(1);
    expect(onComplete.mock.calls[1][0].boardId).toBe(TEST_BOARD_ID);
  });

  it('discovers a board committed before an ambiguous create response failed', async () => {
    const user = makeUser();
    const boardsService = {
      create: vi.fn(async () => {
        throw new Error('response disconnected');
      }),
      get: vi.fn(async (boardId: string) => ({ board_id: boardId, created_by: user.user_id })),
    };
    const usersService = { get: vi.fn(async () => user) };
    const client = {
      io: { on: vi.fn(), off: vi.fn() },
      service: vi.fn((name: string) => {
        if (name === 'boards') return boardsService;
        if (name === 'users') return usersService;
        return {
          on: vi.fn(),
          off: vi.fn(),
          get: vi.fn(async () => ({ state: 'no_auth' })),
          find: vi.fn(async () => ({ data: [] })),
        };
      }),
    };
    const onComplete = vi.fn();

    renderWizard({ client: client as never, initialStep: 'done', onComplete });

    await waitFor(() => expect(onComplete).toHaveBeenCalledTimes(1));
    expect(boardsService.create).toHaveBeenCalledTimes(1);
    expect(boardsService.get).toHaveBeenCalledWith(TEST_BOARD_ID);
    expect(onComplete).toHaveBeenCalledWith(
      expect.objectContaining({ boardId: TEST_BOARD_ID }),
      expect.objectContaining({ isCurrent: expect.any(Function) })
    );
  });

  it('does not persist progress or complete after an identity switch during the latest-user read', async () => {
    let current = true;
    let resolveUser!: (user: User) => void;
    const usersService = {
      get: vi.fn(
        () =>
          new Promise<User>((resolve) => {
            resolveUser = resolve;
          })
      ),
    };
    const boardsService = {
      create: vi.fn(async () => ({ board_id: TEST_BOARD_ID, created_by: 'user-1' })),
    };
    const client = {
      io: { on: vi.fn(), off: vi.fn() },
      service: vi.fn((name: string) => {
        if (name === 'boards') return boardsService;
        if (name === 'users') return usersService;
        return {
          on: vi.fn(),
          off: vi.fn(),
          get: vi.fn(async () => ({ state: 'no_auth' })),
          find: vi.fn(async () => ({ data: [] })),
        };
      }),
    };
    const onUpdateUser = vi.fn(async () => undefined);
    const onComplete = vi.fn();
    renderWizard({
      initialStep: 'done',
      client: client as never,
      isCurrent: () => current,
      onUpdateUser,
      onComplete,
    });

    await waitFor(() => expect(usersService.get).toHaveBeenCalledTimes(1));
    current = false;
    resolveUser(makeUser());
    await Promise.resolve();

    expect(onUpdateUser).not.toHaveBeenCalled();
    expect(onComplete).not.toHaveBeenCalled();
  });

  it('does not complete an old wizard after a same-user remount during progress persistence', async () => {
    let current = true;
    let resolveUpdate!: () => void;
    const onUpdateUser = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveUpdate = resolve;
        })
    );
    const onComplete = vi.fn();
    renderWizard({
      initialStep: 'done',
      isCurrent: () => current,
      onUpdateUser,
      onComplete,
    });

    await waitFor(() => expect(onUpdateUser).toHaveBeenCalledTimes(1));
    current = false;
    resolveUpdate();
    await Promise.resolve();

    expect(onComplete).not.toHaveBeenCalled();
  });

  it('does not revive an invalidated operation after reopening for the same auth owner', async () => {
    const oldOwner = { userId: 'user-1', authenticationGeneration: 4, activationGeneration: 1 };
    let currentOwner: typeof oldOwner | null = oldOwner;
    const userReads: ((user: User) => void)[] = [];
    const usersService = {
      get: vi.fn(
        () =>
          new Promise<User>((resolve) => {
            userReads.push(resolve);
          })
      ),
    };
    const boardsService = {
      create: vi.fn(async () => ({ board_id: TEST_BOARD_ID, created_by: 'user-1' })),
    };
    const client = {
      io: { on: vi.fn(), off: vi.fn() },
      service: vi.fn((name: string) => {
        if (name === 'boards') return boardsService;
        if (name === 'users') return usersService;
        return {
          on: vi.fn(),
          off: vi.fn(),
          get: vi.fn(async () => ({ state: 'no_auth' })),
          find: vi.fn(async () => ({ data: [] })),
        };
      }),
    };
    const onUpdateUser = vi.fn(async () => undefined);
    const onComplete = vi.fn();
    const rendered = renderWizard({
      initialStep: 'done',
      client: client as never,
      isCurrent: () => currentOwner === oldOwner,
      onUpdateUser,
      onComplete,
    });

    await waitFor(() => expect(usersService.get).toHaveBeenCalledTimes(1));

    // Eligibility loss invalidates the old operation. Reopening without a new
    // login still receives a fresh activation generation, so the old retained
    // promise must never become current again. (The remounted wizard starts its
    // own attempt, whose read is left pending here.)
    currentOwner = null;
    const reopenedOwner = { ...oldOwner, activationGeneration: 2 };
    currentOwner = reopenedOwner;
    rendered.rerender(
      <OnboardingWizard
        {...rendered.props}
        key={reopenedOwner.activationGeneration}
        isCurrent={() => currentOwner === reopenedOwner}
      />
    );

    userReads[0](makeUser());
    await Promise.resolve();

    expect(onUpdateUser).not.toHaveBeenCalled();
    expect(onComplete).not.toHaveBeenCalled();
  });

  it('creates a NEW board only at completion, even when the user already has one (never reuses it)', async () => {
    // Per the 1:1 teammate↔board convention, onboarding must STILL create a
    // fresh board named after the teammate and never reuse the existing one —
    // and only at the end.
    const boardById = new Map<string, Board>([['board-existing', makeBoard()]]);
    const { boardsService } = renderWizard({
      initialStep: 'workspace',
      boardById,
      user: makeUser({ preferences: { mainBoardId: 'board-existing' } } as Partial<User>),
    });

    fireEvent.change(screen.getByLabelText('Teammate name'), { target: { value: 'Rusty' } });
    fireEvent.click(lookButton('🦉'));
    clickButton('Continue'); // teammate → AI: still NO board created
    expect(await screen.findByText('Connect your AI')).toBeInTheDocument();
    expect(boardsService.create).not.toHaveBeenCalled();

    clickButton('Set up later'); // AI → setting up: create the brand-new board now

    await waitFor(() =>
      expect(boardsService.create).toHaveBeenCalledWith({
        board_id: TEST_BOARD_ID,
        name: 'Rusty',
        icon: '🦉',
        // The teammate's board opens with the conversation alone.
        tab_order: ['chat', 'board', 'files'],
      })
    );
  });

  it('completes the full flow and calls onComplete with exactly the teammate fields', async () => {
    const onComplete = vi.fn();
    const { client } = renderWizard({ onComplete });

    // Teammate — name + look (the board is created later, at completion).
    fireEvent.change(screen.getByLabelText('Teammate name'), { target: { value: 'Rusty' } });
    fireEvent.click(lookButton('🐙'));
    clickButton('Continue');

    // AI — connect and test Claude.
    await connectClaudeKey();
    expect(await screen.findByText('Connected. Rusty is ready to work.')).toBeInTheDocument();

    // Setting up — runs by itself.
    expect(
      await screen.findByText('Setting up Rusty…', {}, AFTER_CONNECTED_BEAT)
    ).toBeInTheDocument();
    await waitFor(() =>
      expect(onComplete).toHaveBeenCalledWith(
        {
          branchId: '',
          sessionId: '',
          boardId: TEST_BOARD_ID,
          path: 'teammate',
          teammateName: 'Rusty',
          teammateEmoji: '🐙',
          agent: 'claude-code',
        },
        expect.objectContaining({ isCurrent: expect.any(Function) })
      )
    );
    const result = onComplete.mock.calls[0][0];
    for (const removed of ['templateId', 'requestedTools', 'sourceBranch', 'sourceRemoteUrl']) {
      expect(result).not.toHaveProperty(removed);
    }
    for (const service of ['repos', 'branches', 'sessions']) {
      expect(client.service).not.toHaveBeenCalledWith(service);
    }
  });

  it('shows setup tips outside any live region while onComplete is in flight', async () => {
    // onComplete stays pending until we resolve it — mirrors the app shell
    // creating the teammate + navigating before the modal closes.
    let resolveComplete: () => void = () => {};
    const onComplete = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveComplete = resolve;
        })
    );
    renderWizard({ onComplete, initialStep: 'done' });

    expect(await screen.findByText('Setting up Pip…')).toBeInTheDocument();
    await waitFor(() => expect(onComplete).toHaveBeenCalledTimes(1));
    const tip = screen.getByText('Chat in Slack');
    expect(tip.closest('[aria-live]')).toBeNull();
    expect(
      screen.getByText('Add Pip to a Slack channel so your team can ask there.')
    ).toBeInTheDocument();

    resolveComplete();
    await waitFor(() => expect(onComplete).toHaveBeenCalledTimes(1));
  });

  it('names the teammate while setting up and hides the tips on error', async () => {
    let rejectComplete: (error: Error) => void = () => {};
    const onComplete = vi.fn(
      () =>
        new Promise<void>((_, reject) => {
          rejectComplete = reject;
        })
    );
    renderWizard({
      onComplete,
      user: makeUser({ preferences: { onboarding: { teammateDisplayName: 'Ada' } } }),
    });
    expect(screen.getByLabelText('Teammate name')).toHaveValue('Ada');
    clickButton('Continue');
    await findAndClickButton('Set up later');

    expect(await screen.findByText('Setting up Ada…')).toBeInTheDocument();
    expect(
      screen.getByText('Ada saves notes and decisions and picks up where you left off.')
    ).toBeInTheDocument();
    await waitFor(() => expect(onComplete).toHaveBeenCalledTimes(1));

    rejectComplete(new Error('workspace failed'));
    expect(await screen.findByText('workspace failed')).toBeInTheDocument();
    expect(screen.getByText('Ada needs one more try')).toBeInTheDocument();
    expect(screen.queryByText('Chat in Slack')).not.toBeInTheDocument();
  });

  it('welcomes the user by first name, with a fallback when there is none', () => {
    const named = renderWizard({ user: makeUser({ name: 'Kasia Kowalska' }) });
    expect(screen.getByText('Hi Kasia, meet Pip')).toBeInTheDocument();
    expect(
      screen.getByText('Name and look are just for you and your team. You can change both later.')
    ).toBeInTheDocument();
    named.unmount();

    renderWizard({ user: makeUser({ name: '' }) });
    expect(screen.getByText('Hi there, meet Pip')).toBeInTheDocument();
  });

  it('single-flights automatic completion and a double Try again, writing each resource once', async () => {
    const onComplete = vi
      .fn<NonNullable<ComponentProps<typeof OnboardingWizard>['onComplete']>>()
      .mockRejectedValueOnce(new Error('first attempt failed'))
      .mockResolvedValue(undefined);
    const { boardsService, usersService, props, rerender } = renderWizard({
      onComplete,
      initialStep: 'done',
    });
    // Rerenders while the automatic attempt runs must not start another one.
    rerender(<OnboardingWizard {...props} />);

    expect(await screen.findByText('first attempt failed')).toBeInTheDocument();
    expect(onComplete).toHaveBeenCalledTimes(1);
    expect(boardsService.create).toHaveBeenCalledTimes(1);
    expect(usersService.get).toHaveBeenCalledTimes(1);
    expect(props.onUpdateUser).toHaveBeenCalledTimes(1);
    expect(vi.mocked(props.onUpdateUser).mock.invocationCallOrder[0]).toBeLessThan(
      boardsService.create.mock.invocationCallOrder[0]
    );

    // Same-turn duplicate delivery bypasses a React disabled-state-only guard.
    const retry = buttonFor('Try again');
    fireEvent.click(retry);
    fireEvent.click(retry);

    await waitFor(() => expect(onComplete).toHaveBeenCalledTimes(2));
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    });
    expect(onComplete).toHaveBeenCalledTimes(2);
    // The board was confirmed on the first attempt; a retry never recreates it.
    expect(boardsService.create).toHaveBeenCalledTimes(1);
  });

  it('does not offer retry after the slow warning until provisioning settles', async () => {
    let rejectFirst!: (error: Error) => void;
    const firstCompletion = new Promise<void>((_resolve, reject) => {
      rejectFirst = reject;
    });
    const onComplete = vi
      .fn<NonNullable<ComponentProps<typeof OnboardingWizard>['onComplete']>>()
      .mockReturnValueOnce(firstCompletion)
      .mockResolvedValueOnce(undefined);
    const { boardsService } = renderWizard({
      onComplete,
      initialStep: 'done',
      completionSlowThresholdMs: 20,
    });

    await waitFor(() =>
      expect(screen.getByText(/This is taking longer than usual/i)).toBeInTheDocument()
    );
    expect(onComplete).toHaveBeenCalledTimes(1);
    expect(onComplete.mock.calls[0][1].isCurrent()).toBe(true);
    expect(screen.queryByText('Try again')).not.toBeInTheDocument();
    expect(screen.queryByText('Back')).not.toBeInTheDocument();

    rejectFirst(new Error('Provisioning eventually failed'));
    expect(await screen.findByText('Provisioning eventually failed')).toBeInTheDocument();
    expect(screen.queryByText(/This is taking longer than usual/i)).not.toBeInTheDocument();

    clickButton('Try again');
    await waitFor(() => expect(onComplete).toHaveBeenCalledTimes(2));
    expect(boardsService.create).toHaveBeenCalledTimes(1);
    expect(onComplete.mock.calls[1][1].isCurrent()).toBe(true);
  });

  it('persists the candidate id before create and retries a failed progress write without an orphan', async () => {
    const onComplete = vi.fn(async () => undefined);
    const onUpdateUser = vi
      .fn<ComponentProps<typeof OnboardingWizard>['onUpdateUser']>()
      .mockRejectedValueOnce(new Error('Progress write failed'))
      .mockResolvedValue(undefined);
    const { boardsService } = renderWizard({ onComplete, onUpdateUser, initialStep: 'done' });

    expect(await screen.findByText('Progress write failed')).toBeInTheDocument();
    expect(boardsService.create).not.toHaveBeenCalled();

    clickButton('Try again');
    await waitFor(() => expect(onComplete).toHaveBeenCalledOnce());
    expect(boardsService.create).toHaveBeenCalledOnce();
    expect(boardsService.create).toHaveBeenCalledWith(
      expect.objectContaining({ board_id: TEST_BOARD_ID })
    );
    expect(onUpdateUser).toHaveBeenLastCalledWith('user-1', {
      preferences: {
        onboarding: expect.objectContaining({ path: 'teammate', boardId: TEST_BOARD_ID }),
      },
    });
  });

  it('reuses the board when completion fails and the user retries', async () => {
    const onComplete = vi
      .fn<NonNullable<ComponentProps<typeof OnboardingWizard>['onComplete']>>()
      .mockRejectedValueOnce(new Error('Preference write failed'))
      .mockResolvedValueOnce(undefined);
    const { boardsService } = renderWizard({ onComplete, initialStep: 'done' });

    expect(await screen.findByText('Pip needs one more try')).toBeInTheDocument();
    expect(screen.getByText('Preference write failed')).toBeInTheDocument();

    clickButton('Try again');
    await waitFor(() => expect(onComplete).toHaveBeenCalledTimes(2));
    expect(boardsService.create).toHaveBeenCalledTimes(1);
    expect(onComplete.mock.calls[1][0].boardId).toBe(TEST_BOARD_ID);
  });

  it('reuses a persisted candidate after dismiss and remount before board creation', async () => {
    const onComplete = vi.fn(async () => undefined);
    const user = makeUser({
      preferences: {
        onboarding: {
          boardId: TEST_BOARD_ID,
          deferredAt: '2026-08-29T12:00:00.000Z',
          teammateDisplayName: 'Rusty',
          teammateEmoji: '🐝',
        },
      },
    });
    const { boardsService } = renderWizard({ onComplete, user });

    // A saved candidate board resumes straight into setup, which runs by itself.
    expect(await screen.findByText('Setting up Rusty…')).toBeInTheDocument();
    await waitFor(() => expect(onComplete).toHaveBeenCalledOnce());
    expect(boardsService.create).toHaveBeenCalledOnce();
    expect(boardsService.create).toHaveBeenCalledWith({
      board_id: TEST_BOARD_ID,
      name: 'Rusty',
      icon: '🐝',
      tab_order: ['chat', 'board', 'files'],
    });
    expect(onComplete).toHaveBeenCalledWith(
      expect.objectContaining({ teammateName: 'Rusty', teammateEmoji: '🐝' }),
      expect.anything()
    );
  });

  it('restores saved selections before a board has been allocated', async () => {
    const onComplete = vi.fn();
    const { boardsService } = renderWizard({
      onComplete,
      user: makeUser({
        preferences: {
          onboarding: {
            teammateDisplayName: 'Rusty',
            teammateEmoji: '🐝',
          },
        },
      }),
    });
    expect(screen.getByLabelText('Teammate name')).toHaveValue('Rusty');
    expect(lookButton('🐝')).toHaveAttribute('aria-checked', 'true');
    expect(boardsService.create).not.toHaveBeenCalled();

    clickButton('Continue');
    await findAndClickButton('Set up later');
    await waitFor(() => expect(onComplete).toHaveBeenCalledOnce());
    expect(onComplete).toHaveBeenCalledWith(
      expect.objectContaining({ teammateName: 'Rusty', teammateEmoji: '🐝' }),
      expect.anything()
    );
  });

  it('resumes an incomplete setup from its saved, still-visible board', async () => {
    const onComplete = vi.fn();
    const resumedBoard = makeBoard({ board_id: 'board-resume', name: 'Rusty', icon: '🐝' });
    const user = makeUser({
      preferences: {
        onboarding: {
          boardId: 'board-resume',
          teammateDisplayName: 'Rusty',
          teammateEmoji: '🐝',
          // A legacy template id from the old gallery is ignored, not an error.
          teammateTemplateId: 'removed-template',
        },
      },
    });
    const { boardsService } = renderWizard({
      onComplete,
      user,
      boardById: new Map([[resumedBoard.board_id, resumedBoard]]),
    });

    expect(await screen.findByText('Setting up Rusty…')).toBeInTheDocument();
    await waitFor(() => expect(onComplete).toHaveBeenCalledTimes(1));
    expect(boardsService.create).not.toHaveBeenCalled();
    expect(onComplete).toHaveBeenCalledWith(
      {
        branchId: '',
        sessionId: '',
        boardId: 'board-resume',
        path: 'teammate',
        teammateName: 'Rusty',
        teammateEmoji: '🐝',
        // Resuming skips the AI step; with no credential there is no agent.
        agent: null,
      },
      expect.objectContaining({ isCurrent: expect.any(Function) })
    );
  });

  it('falls back to the saved board icon when a resumed setup has no saved look', async () => {
    const onComplete = vi.fn();
    const resumedBoard = makeBoard({ board_id: 'board-resume', name: 'Rusty', icon: '🐧' });
    renderWizard({
      onComplete,
      user: makeUser({
        preferences: { onboarding: { boardId: 'board-resume', teammateDisplayName: 'Rusty' } },
      }),
      boardById: new Map([[resumedBoard.board_id, resumedBoard]]),
    });

    await waitFor(() => expect(onComplete).toHaveBeenCalledTimes(1));
    expect(onComplete.mock.calls[0][0]).toMatchObject({ teammateEmoji: '🐧' });
  });

  it('exposes progress semantics and moves focus to the new step heading', async () => {
    renderWizard({ initialStep: 'llm' });

    const progress = screen.getByRole('list', { name: 'Setup progress' });
    expect(progress).toHaveTextContent('Step 1 of 2: Teammate. Completed.');
    expect(progress).toHaveTextContent('Step 2 of 2: AI. Current step.');
    expect(progress.querySelector('[aria-current="step"]')).toBeInTheDocument();
    await waitFor(() => expect(screen.getByText('Connect your AI')).toHaveFocus());

    clickButton('Back');
    const heading = await screen.findByText('Hi New, meet Pip');
    await waitFor(() => expect(heading).toHaveFocus());

    clickButton('Continue');
    const aiHeading = await screen.findByText('Connect your AI');
    await waitFor(() => expect(aiHeading).toHaveFocus());

    clickButton('Set up later');
    const setupHeading = await screen.findByText('Setting up Pip…');
    await waitFor(() => expect(setupHeading).toHaveFocus());
  });

  it('Back navigates to the previous step and preserves prior selections', async () => {
    renderWizard();

    fireEvent.change(screen.getByLabelText('Teammate name'), { target: { value: 'Rusty' } });
    fireEvent.click(lookButton('🌿'));
    clickButton('Continue');
    expect(await screen.findByText('Connect your AI')).toBeInTheDocument();

    clickButton('Back');
    expect(await screen.findByText('Hi New, meet Rusty')).toBeInTheDocument();
    expect(screen.getByLabelText('Teammate name')).toHaveValue('Rusty');
    expect(lookButton('🌿')).toHaveAttribute('aria-checked', 'true');
  });

  it('lets the user dismiss with X or Escape, including from the final step', async () => {
    const onDismiss = vi.fn();
    const final = renderWizard({ onDismiss, initialStep: 'done' });

    const finalClose = document.querySelector('button[aria-label="Close"]');
    expect(finalClose).toBeEnabled();
    fireEvent.click(finalClose as HTMLButtonElement);
    expect(onDismiss).toHaveBeenCalledTimes(1);

    final.unmount();
    renderWizard({ onDismiss });
    fireEvent.change(screen.getByLabelText('Teammate name'), { target: { value: 'Rusty' } });
    fireEvent.click(lookButton('🐙'));
    fireEvent.keyDown(document, { key: 'Escape', code: 'Escape' });
    await waitFor(() => expect(onDismiss).toHaveBeenCalledTimes(2));
    // Dismissal keeps the name and look so a later resume restores them.
    expect(onDismiss).toHaveBeenLastCalledWith({
      teammateDisplayName: 'Rusty',
      teammateEmoji: '🐙',
    });
  });

  it('lets the user dismiss a hung final provisioning attempt and retires it', async () => {
    const onDismiss = vi.fn();
    const onComplete = vi.fn(() => new Promise<void>(() => {})) as NonNullable<
      ComponentProps<typeof OnboardingWizard>['onComplete']
    >;
    renderWizard({ onDismiss, onComplete, initialStep: 'done' });

    await waitFor(() => expect(onComplete).toHaveBeenCalledTimes(1));
    const attempt = vi.mocked(onComplete).mock.calls[0][1];
    const close = document.querySelector('button[aria-label="Close"]');
    await waitFor(() => expect(close).toBeEnabled());

    fireEvent.click(close as HTMLButtonElement);

    expect(onDismiss).toHaveBeenCalledWith(expect.objectContaining({ boardId: TEST_BOARD_ID }));
    expect(attempt.isCurrent()).toBe(false);
  });
});

describe('Codex ChatGPT login import', () => {
  // Client harness whose codex-auth/import service is controllable per test.
  function renderWithCodexImport(create: ReturnType<typeof vi.fn>, onComplete = vi.fn()) {
    const boardsService = {
      create: vi.fn(async () => ({ board_id: TEST_BOARD_ID, created_by: 'user-1' })),
    };
    const client = {
      io: { on: vi.fn(), off: vi.fn() },
      service: vi.fn((name: string) =>
        name === 'boards'
          ? boardsService
          : name === 'users'
            ? { get: vi.fn(async () => makeUser()) }
            : name === 'codex-auth/import'
              ? { create }
              : {
                  on: vi.fn(),
                  off: vi.fn(),
                  get: vi.fn(async () => ({ state: 'no_auth' })),
                  find: vi.fn(async () => ({ phase: 'idle' })),
                  create: vi.fn(async () => ({ phase: 'idle' })),
                }
      ),
    };
    const rendered = renderWizard({ initialStep: 'llm', client: client as never, onComplete });
    return { ...rendered, importCreate: create };
  }

  function openImportPane() {
    pickSegment('GPT');
    pickSegment('auth.json');
  }

  it('offers a connection-method toggle for GPT and reveals the paste flow with inline help', async () => {
    renderWithCodexImport(vi.fn());
    await screen.findByText('Connect your AI');

    pickSegment('GPT');
    expect(isSegmentSelected('Sign in')).toBe(true);
    expect(segmentItem('API key')).toBeInTheDocument();
    expect(segmentItem('auth.json')).toBeInTheDocument();

    pickSegment('auth.json');
    expect(screen.getByLabelText('Codex auth.json contents')).toBeInTheDocument();
    // Inline help: where the file lives, how to print it, and the overwrite caveat.
    expect(screen.getByText(/cat ~\/\.codex\/auth\.json/)).toBeInTheDocument();
    expect(
      screen.getByText(/replaces the Codex login already stored on this server/i)
    ).toBeInTheDocument();
    expect(screen.getByText(/one login for the whole server/i)).toBeInTheDocument();
    // No API-key format validation applies to a pasted file.
    expect(screen.queryByText(/OpenAI keys start with/i)).not.toBeInTheDocument();
    expect(buttonFor('Continue')).toBeDisabled();
  });

  it('submits the pasted auth.json to the daemon and moves straight to setup on success', async () => {
    const create = vi.fn(async () => ({ status: 'authenticated', authMode: 'chatgpt' }));
    const onComplete = vi.fn();
    const { importCreate } = renderWithCodexImport(create, onComplete);
    await screen.findByText('Connect your AI');

    openImportPane();
    const pasted = JSON.stringify({ OPENAI_API_KEY: null, tokens: { refresh_token: 'r' } });
    fireEvent.change(screen.getByLabelText('Codex auth.json contents'), {
      target: { value: pasted },
    });
    // The import pane owns its own submit; success self-advances the wizard.
    clickButton('Import login');

    await waitFor(() => expect(importCreate).toHaveBeenCalledWith({ authJson: pasted }));
    expect(await screen.findByText('Setting up Pip…')).toBeInTheDocument();
    await waitFor(() => expect(onComplete).toHaveBeenCalledTimes(1));
    expect(onComplete.mock.calls[0][0]).toMatchObject({ agent: 'codex' });
  });

  it('shows the daemon rejection message and stays on the AI step', async () => {
    const create = vi.fn(async () => {
      throw new Error('This file has no ChatGPT login tokens and no API key.');
    });
    renderWithCodexImport(create);
    await screen.findByText('Connect your AI');

    openImportPane();
    fireEvent.change(screen.getByLabelText('Codex auth.json contents'), {
      target: { value: '{"tokens":{}}' },
    });
    clickButton('Import login');

    expect(
      await screen.findByText(/This file has no ChatGPT login tokens and no API key\./)
    ).toBeInTheDocument();
    expect(screen.getByText('Connect your AI')).toBeInTheDocument();
    expect(screen.queryByText(/^Setting up/)).not.toBeInTheDocument();
  });

  it('switching connection methods clears the pasted value and error state', async () => {
    const create = vi.fn(async () => {
      throw new Error('This file has no ChatGPT login tokens and no API key.');
    });
    renderWithCodexImport(create);
    await screen.findByText('Connect your AI');

    openImportPane();
    fireEvent.change(screen.getByLabelText('Codex auth.json contents'), {
      target: { value: '{"a":1}' },
    });
    clickButton('Import login');
    expect(
      await screen.findByText(/This file has no ChatGPT login tokens and no API key\./)
    ).toBeInTheDocument();

    pickSegment('API key');
    expect(secretInput('OpenAI API key').value).toBe('');
    // A stale rejection from the paste attempt must not linger on the API-key pane.
    expect(
      screen.queryByText(/This file has no ChatGPT login tokens and no API key\./)
    ).not.toBeInTheDocument();
  });

  it('describes a broken ChatGPT login in sign-in terms, not API-key terms', async () => {
    // Stored method is subscription but the server-side auth.json is gone
    // (wipe / `codex logout`) — the probe reports unauthenticated.
    const onCheckAuth = vi.fn(async () => ({
      status: 'unauthenticated' as const,
      authenticated: false,
      method: 'none' as const,
    }));
    renderWizard({
      initialStep: 'llm',
      user: makeUser({ agentic_auth_methods: { codex: 'subscription' } } as never),
      onCheckAuth,
    });

    expect(
      await screen.findByText(
        "We can't find your ChatGPT sign-in on this server. Sign in again or use another way."
      )
    ).toBeInTheDocument();
    expect(isSegmentSelected('GPT')).toBe(true);
    expect(
      screen.queryByText('Your saved key stopped working. Connect again below.')
    ).not.toBeInTheDocument();
  });

  it('keeps a successfully registered subscription usable when later verification is unknown', async () => {
    const onCheckAuth = vi.fn(async () => ({
      status: 'unknown' as const,
      authenticated: false,
      method: 'none' as const,
    }));
    renderWizard({
      initialStep: 'llm',
      user: makeUser({ agentic_auth_methods: { codex: 'subscription' } } as never),
      onCheckAuth,
    });

    expect(await screen.findByText('Connected. Pip is ready to work.')).toBeInTheDocument();
    expect(buttonFor('Continue')).toBeEnabled();
    expect(screen.queryByText('Checking…')).not.toBeInTheDocument();
  });
});

describe('Codex ChatGPT device sign-in', () => {
  // Client harness with a controllable codex-auth/device service.
  function renderWithDeviceService(overrides: {
    create?: ReturnType<typeof vi.fn>;
    find?: ReturnType<typeof vi.fn>;
    onComplete?: ComponentProps<typeof OnboardingWizard>['onComplete'];
  }) {
    const create =
      overrides.create ??
      vi.fn(async () => ({
        phase: 'pending',
        userCode: 'ABCD-1234',
        verificationUrl: 'https://auth.openai.com/codex/device',
        expiresAt: new Date(Date.now() + 15 * 60 * 1000).toISOString(),
      }));
    const find = overrides.find ?? vi.fn(async () => ({ phase: 'idle' }));
    const boardsService = {
      create: vi.fn(async () => ({ board_id: TEST_BOARD_ID, created_by: 'user-1' })),
    };
    const client = {
      io: { on: vi.fn(), off: vi.fn() },
      service: vi.fn((name: string) =>
        name === 'codex-auth/device'
          ? { create, find }
          : name === 'boards'
            ? boardsService
            : name === 'users'
              ? { get: vi.fn(async () => makeUser()) }
              : {
                  create: vi.fn(),
                  find: vi.fn(async () => ({ data: [] })),
                  on: vi.fn(),
                  off: vi.fn(),
                  get: vi.fn(async () => ({ state: 'no_auth' })),
                }
      ),
    };
    const rendered = renderWizard({
      initialStep: 'llm',
      client: client as never,
      onComplete: overrides.onComplete ?? vi.fn(),
    });
    return { ...rendered, deviceCreate: create, deviceFind: find };
  }

  /** Sign-in is GPT's default connection method, so picking GPT opens it. */
  async function openDevicePane() {
    await screen.findByText('Connect your AI');
    pickSegment('GPT');
    expect(isSegmentSelected('Sign in')).toBe(true);
  }

  it('requests a code on selection and shows it with the verification link and expiry', async () => {
    const { deviceCreate } = renderWithDeviceService({});
    await openDevicePane();

    await waitFor(() => expect(deviceCreate).toHaveBeenCalledTimes(1));
    expect(await screen.findByText('ABCD-1234')).toBeInTheDocument();
    expect(screen.getByText(/auth\.openai\.com\/codex\/device/)).toBeInTheDocument();
    expect(screen.getByText(/waiting for approval/i)).toBeInTheDocument();
    expect(screen.getByText(/code expires in/i)).toBeInTheDocument();
    // Approval has not happened — Continue stays disabled.
    expect(buttonFor('Continue')).toBeDisabled();
  });

  it('advances once the daemon reports success', async () => {
    const find = vi.fn().mockResolvedValueOnce({ phase: 'idle' }).mockResolvedValue({
      phase: 'success',
      planType: 'pro',
      hint: 'Signed in with ChatGPT (pro plan).',
    });
    const onComplete = vi.fn();
    renderWithDeviceService({ find, onComplete });
    await openDevicePane();

    // The 2s status poll flips the pane to success.
    expect(
      await screen.findByText(/signed in with chatgpt \(pro plan\)/i, {}, { timeout: 5000 })
    ).toBeInTheDocument();

    // The pane reports success to the parent via effect — enablement lands a tick later.
    await waitFor(() => expect(buttonFor('Continue')).toBeEnabled());
    clickButton('Continue');
    expect(await screen.findByText('Setting up Pip…')).toBeInTheDocument();
    await waitFor(() => expect(onComplete).toHaveBeenCalledTimes(1));
    expect(onComplete.mock.calls[0][0]).toMatchObject({ agent: 'codex' });
  });

  it('treats a gated account as a first-class state with working fallbacks', async () => {
    const create = vi.fn(async () => ({
      phase: 'unavailable',
      hint: 'Your ChatGPT account does not allow device-code sign-in.',
    }));
    renderWithDeviceService({ create });
    await openDevicePane();

    expect(
      await screen.findByText(/device sign-in is turned off for this chatgpt account/i)
    ).toBeInTheDocument();
    expect(screen.getByText(/device code authorization for codex/i)).toBeInTheDocument();

    clickButton('Paste a login file');
    expect(screen.getByLabelText('Codex auth.json contents')).toBeInTheDocument();
    expect(isSegmentSelected('auth.json')).toBe(true);
  });

  it('offers a fresh code after expiry', async () => {
    const create = vi
      .fn()
      .mockResolvedValueOnce({
        phase: 'expired',
        hint: 'The sign-in code expired — get a new one and try again.',
      })
      .mockResolvedValue({
        phase: 'pending',
        userCode: 'WXYZ-9876',
        verificationUrl: 'https://auth.openai.com/codex/device',
        expiresAt: new Date(Date.now() + 15 * 60 * 1000).toISOString(),
      });
    renderWithDeviceService({ create });
    await openDevicePane();

    expect(await screen.findByText(/code expired/i)).toBeInTheDocument();
    await findAndClickButton(/get a new code/i);
    expect(await screen.findByText('WXYZ-9876')).toBeInTheDocument();
  });

  it('adopts a still-pending attempt instead of burning a fresh code', async () => {
    const find = vi.fn(async () => ({
      phase: 'pending',
      userCode: 'KEEP-0001',
      verificationUrl: 'https://auth.openai.com/codex/device',
      expiresAt: new Date(Date.now() + 10 * 60 * 1000).toISOString(),
    }));
    const create = vi.fn();
    renderWithDeviceService({ create, find });
    await openDevicePane();

    expect(await screen.findByText('KEEP-0001')).toBeInTheDocument();
    // The adopted attempt's expiry drives the countdown just like a fresh one.
    expect(await screen.findByText(/code expires in/i)).toBeInTheDocument();
    expect(create).not.toHaveBeenCalled();
  });
});

describe('onboarding analytics boundaries', () => {
  beforeEach(() => vi.mocked(trackProductEvent).mockClear());

  it('records the AI skip and settled steps, not rerenders or selection content', async () => {
    const { props, rerender } = renderWizard();
    await waitFor(() =>
      expect(trackProductEvent).toHaveBeenCalledWith('user-1', {
        event: 'onboarding.step',
        step: 'workspace',
        action: 'started',
      })
    );
    rerender(<OnboardingWizard {...props} />);
    fireEvent.change(screen.getByLabelText('Teammate name'), { target: { value: 'Secret Name' } });
    clickButton('Continue');
    await waitFor(() =>
      expect(trackProductEvent).toHaveBeenCalledWith('user-1', {
        event: 'onboarding.step',
        step: 'llm',
        action: 'viewed',
      })
    );
    await findAndClickButton('Set up later');
    expect(trackProductEvent).toHaveBeenCalledWith('user-1', {
      event: 'onboarding.step',
      step: 'llm',
      action: 'skipped',
    });
    await waitFor(() =>
      expect(trackProductEvent).toHaveBeenCalledWith('user-1', {
        event: 'onboarding.step',
        step: 'done',
        action: 'viewed',
      })
    );
    await waitFor(() =>
      expect(trackProductEvent).toHaveBeenCalledWith('user-1', {
        event: 'onboarding.step',
        step: 'done',
        action: 'completion_started',
      })
    );
    const events = vi.mocked(trackProductEvent).mock.calls.map(([, event]) => event);
    expect(events.filter((event) => 'action' in event && event.action === 'started')).toHaveLength(
      1
    );
    // Continue on the teammate step is not a skip.
    expect(events.filter((event) => 'action' in event && event.action === 'skipped')).toHaveLength(
      1
    );
    expect(events.some((event) => 'action' in event && event.action === 'completed')).toBe(false);
    expect(JSON.stringify(events)).not.toContain('Secret Name');
    for (const event of events)
      expect(Object.keys(event).sort()).toEqual(['action', 'event', 'step']);
  });

  it('records final failure and retry without false completion or raw error text', async () => {
    const onComplete = vi
      .fn()
      .mockRejectedValueOnce(new Error('private provider details'))
      .mockResolvedValueOnce(undefined);
    renderWizard({ initialStep: 'done', onComplete });
    await waitFor(() =>
      expect(trackProductEvent).toHaveBeenCalledWith('user-1', {
        event: 'onboarding.step',
        step: 'done',
        action: 'completion_failed',
      })
    );
    await findAndClickButton('Try again');
    await waitFor(() => expect(onComplete).toHaveBeenCalledTimes(2));
    const events = vi.mocked(trackProductEvent).mock.calls.map(([, event]) => event);
    expect(
      events.filter((event) => 'action' in event && event.action === 'completion_started')
    ).toHaveLength(2);
    expect(
      events.filter((event) => 'action' in event && event.action === 'completion_failed')
    ).toHaveLength(1);
    expect(events.some((event) => 'action' in event && event.action === 'completed')).toBe(false);
    expect(JSON.stringify(events)).not.toContain('private provider details');
  });
});
