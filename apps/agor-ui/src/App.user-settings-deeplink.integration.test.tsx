import type { AgorClient, User } from '@agor-live/client';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { Grid } from 'antd';
import type { ReactNode } from 'react';
import { useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import App from './App';
import { __resetAuthConfigForTests, __setAuthConfigForTests } from './hooks/useAuthConfig';
import { agorStore } from './store/agorStore';

const launchCreate = vi.fn();
const routerLocation = vi.fn();
const mobileViewport = vi.hoisted(() => ({ value: false }));

vi.mock('@agor-live/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@agor-live/client')>();
  return {
    ...actual,
    createRestClient: vi.fn(async () => ({
      authenticate: vi.fn(),
      service: (path: string) => {
        if (path !== 'auth/launch') throw new Error(`Unexpected service: ${path}`);
        return { create: launchCreate };
      },
    })),
  };
});

// A connected client whose services answer every read with an empty result.
const emptyService = new Proxy(
  {},
  {
    get: (_target, prop) => {
      if (prop === 'then') return undefined;
      if (prop === 'on' || prop === 'removeListener' || prop === 'off') return () => undefined;
      return vi.fn(async () => ({ data: [], total: 0 }));
    },
  }
);
const fakeClient = {
  service: () => emptyService,
  io: { on: () => undefined, off: () => undefined, connected: true },
} as unknown as AgorClient;

vi.mock('./hooks/useAgorClient', () => ({
  useAgorClient: () => ({
    client: fakeClient,
    connected: true,
    connecting: false,
    authGeneration: 1,
    error: null,
    retryConnection: vi.fn(),
  }),
}));
vi.mock('./hooks/useAgorData', () => ({
  useAgorData: () => ({
    initialLoadItems: [],
    initialLoadComplete: true,
    loadingStage: 'complete',
    loading: false,
    error: null,
    refetch: vi.fn(),
  }),
}));
vi.mock('./hooks/useServerVersion', () => ({
  useServerVersion: () => ({ capturedSha: null, currentSha: null, outOfSync: false }),
}));
vi.mock('./hooks/useAuthenticatedInstanceConfig', () => ({
  useAuthenticatedInstanceConfig: () => null,
}));
vi.mock('./hooks/useIsMobileViewport', () => ({
  useIsMobileViewport: () => mobileViewport.value,
}));
vi.mock('./components/OnboardingWizard', () => ({
  OnboardingWizard: ({ open }: { open: boolean }) =>
    open ? <div data-testid="onboarding-wizard" /> : null,
}));
vi.mock('./components/OnboardingBanners', () => ({ OnboardingBanners: () => null }));

// The workspace shell, reduced to its URL sync and its User Settings owner.
vi.mock('./components/App', async () => {
  const { useUrlState } = await import('./hooks/useUrlState');
  const { SharedUserSettingsModal } = await import('./surfaces/SharedUserSettingsModal');
  const { useLocation } = await import('react-router-dom');
  return {
    App: (props: {
      client: AgorClient | null;
      user?: User | null;
      openUserSettings?: boolean;
      initialUserSettingsTab?: string;
      onUserSettingsClose?: () => void;
    }) => {
      routerLocation(useLocation());
      useUrlState({
        currentBoardId: null as unknown as string,
        currentSessionId: null,
        boardById: new Map(),
        sessionById: new Map(),
        branchById: new Map(),
        artifactById: new Map(),
        onBoardChange: () => undefined,
        onSessionChange: () => undefined,
        onActiveUrlTargetChange: () => undefined,
      });
      return (
        <SharedUserSettingsModal
          open={!!props.openUserSettings}
          initialTab={props.initialUserSettingsTab}
          onClose={() => props.onUserSettingsClose?.()}
          user={props.user ?? null}
          client={props.client}
        />
      );
    },
  };
});
vi.mock('./components/mobile/MobileApp', () => ({
  MobileApp: () => {
    routerLocation(useLocation());
    return <div data-testid="mobile-shell" />;
  },
}));

vi.mock('./components/SettingsModal/groupMembershipSync', () => ({
  syncGroupsForUser: vi.fn(),
}));
vi.mock('./components/ApiKeyFields', () => ({
  ApiKeyFields: () => null,
  TOOL_FIELD_CONFIGS: {
    'claude-code': [],
    codex: [{ field: 'OPENAI_API_KEY', label: 'OpenAI API Key' }],
    gemini: [],
    opencode: [],
    copilot: [],
    cursor: [],
  },
}));
vi.mock('./components/AgenticToolConfigForm', () => ({
  modelLabelForTool: () => 'Model',
  AgenticToolConfigForm: () => null,
  buildConfigFromFormValues: () => ({}),
  getClearedFormValues: () => ({}),
  getFormValuesFromConfig: () => ({}),
}));
vi.mock('./components/MCPServerSelect', () => ({ SessionMcpServersField: () => null }));
vi.mock('./components/SettingsModal/AudioSettingsTab', () => ({ AudioSettingsTab: () => null }));

const firstTimeMember = {
  user_id: '0193abcd-0000-7000-8000-000000000001',
  email: 'member@example.test',
  name: 'Member',
  role: 'member',
  onboarding_completed: false,
  default_agentic_config: {},
} as unknown as User;

function lastRouterLocation(): { pathname: string; search: string; hash: string } {
  return routerLocation.mock.calls.at(-1)?.[0];
}

async function openedOn(panel: string): Promise<ReactNode> {
  return screen.findByRole('heading', { name: panel }, { timeout: 15_000 });
}

describe('User Settings deep link in the App shell', { timeout: 60_000 }, () => {
  beforeEach(() => {
    localStorage.clear();
    mobileViewport.value = false;
    routerLocation.mockClear();
    __setAuthConfigForTests({ requireAuth: true });
    vi.spyOn(Grid, 'useBreakpoint').mockReturnValue({ md: true });
    agorStore.getState().setAgenticToolSettings([]);
    launchCreate.mockReset().mockResolvedValue({
      accessToken: 'access',
      refreshToken: 'refresh',
      user: firstTimeMember,
    });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    __resetAuthConfigForTests();
    agorStore.getState().setAgenticToolSettings([]);
    localStorage.clear();
    window.history.replaceState({}, '', '/ui/');
  });

  it('opens Codex for a first-time member before onboarding, without either one-shot parameter', async () => {
    window.history.replaceState({}, '', '/ui/?user_settings=codex&launch_code=one-time');
    render(<App />);

    expect(await openedOn('Codex')).toBeInTheDocument();
    expect(launchCreate).toHaveBeenCalledWith({ launchCode: 'one-time' });
    await waitFor(() => expect(window.location.search).toBe(''));
    expect(window.location.pathname).toMatch(/^\/ui\/?$/);
    expect(lastRouterLocation()).toMatchObject({ pathname: '/', search: '' });
    expect(screen.queryByTestId('onboarding-wizard')).not.toBeInTheDocument();

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    });
    expect(await screen.findByTestId('onboarding-wizard')).toBeInTheDocument();
    expect(window.location.search).toBe('');
  });

  it('keeps a branch link, its other parameters, and its hash in the address and the router', async () => {
    window.history.replaceState(
      {},
      '',
      '/ui/w/0193abcd/?user_settings=codex&launch_code=one-time&keep=1#frag'
    );
    render(<App />);

    expect(await openedOn('Codex')).toBeInTheDocument();
    await waitFor(() => expect(window.location.search).toBe('?keep=1'));
    expect(window.location.pathname).toBe('/ui/w/0193abcd/');
    expect(window.location.hash).toBe('#frag');
    await waitFor(() =>
      expect(lastRouterLocation()).toMatchObject({
        pathname: '/w/0193abcd/',
        search: '?keep=1',
        hash: '#frag',
      })
    );
  });

  it.each(['not-a-panel', 'constructor', '__proto__'])(
    'falls back to Profile for the unknown panel %s',
    async (panel) => {
      window.history.replaceState({}, '', `/ui/?user_settings=${panel}&launch_code=one-time`);
      render(<App />);

      expect(await openedOn('Profile')).toBeInTheDocument();
      await waitFor(() => expect(window.location.search).toBe(''));
      expect(screen.queryByTestId('onboarding-wizard')).not.toBeInTheDocument();
    }
  );

  it('still opens the panel when the mobile shell takes over the address', async () => {
    mobileViewport.value = true;
    window.history.replaceState({}, '', '/ui/?user_settings=codex&launch_code=one-time');
    render(<App />);

    expect(await openedOn('Codex')).toBeInTheDocument();
    expect(await screen.findByTestId('mobile-shell')).toBeInTheDocument();
    await waitFor(() => expect(window.location.search).toBe(''));
    expect(lastRouterLocation().pathname).toMatch(/^\/m(\/|$)/);
    expect(lastRouterLocation().search).toBe('');
    expect(screen.queryByTestId('onboarding-wizard')).not.toBeInTheDocument();
  });
});
