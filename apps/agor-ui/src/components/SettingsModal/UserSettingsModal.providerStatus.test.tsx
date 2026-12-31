import type { User } from '@agor-live/client';
import { cleanup, render, screen } from '@testing-library/react';
import { App as AntApp, ConfigProvider, Grid, theme } from 'antd';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { __resetAuthConfigForTests, __setAuthConfigForTests } from '../../hooks/useAuthConfig';
import { agorStore } from '../../store/agorStore';
import { UserSettingsModal } from './UserSettingsModal';

const locale = vi.hoisted(() => ({ language: 'en' as 'en' | 'pl' }));
vi.mock('../../i18n', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../i18n')>();
  return {
    ...actual,
    get uiLanguage() {
      return locale.language;
    },
    uiText: (source: string, ...args: unknown[]) =>
      actual.formatMessage(locale.language, source, ...args),
  };
});

beforeEach(() => {
  __setAuthConfigForTests({ requireAuth: true });
  agorStore.getState().setAgenticToolSettings([]);
  vi.spyOn(Grid, 'useBreakpoint').mockReturnValue({ md: true });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  __resetAuthConfigForTests();
});

describe.each(['en', 'pl'] as const)('provider status (%s)', { timeout: 60_000 }, (language) => {
  it.each([false, true])('reflects configured credentials: %s', (configured) => {
    locale.language = language;
    const user = {
      user_id: 'test-user',
      email: 'user@example.test',
      name: 'Test',
      role: 'member',
      default_agentic_config: {},
      agentic_tools: configured
        ? {
            'claude-code': { ANTHROPIC_API_KEY: true },
            codex: { OPENAI_API_KEY: true },
            gemini: { GEMINI_API_KEY: true },
            copilot: { COPILOT_GITHUB_TOKEN: true },
            cursor: { CURSOR_API_KEY: true },
          }
        : {},
    } as User;
    const { colorSuccess, colorTextQuaternary } = theme.getDesignToken();
    render(
      <ConfigProvider theme={{ hashed: false }}>
        <AntApp>
          <UserSettingsModal
            open
            initialTab="codex"
            onClose={vi.fn()}
            user={user}
            currentUser={user}
            client={null}
            onUpdate={vi.fn()}
          />
        </AntApp>
      </ConfigProvider>
    );

    const pl = language === 'pl';
    const connected = pl ? 'Połączone' : 'Connected';
    const disconnected = pl ? 'Brak połączenia' : 'Not connected';
    const items = screen.getAllByRole('menuitem', { hidden: true });
    const checkStatus = (provider: string, label: string, color: string) => {
      const item = items.find((entry) => entry.textContent?.includes(provider));
      expect(item).toHaveAccessibleName(new RegExp(`${label}$`));
      expect(item?.querySelector('.ant-badge-status-dot')).toHaveStyle({ backgroundColor: color });
    };
    for (const provider of ['Codex', 'Claude Code', 'Gemini', 'GitHub Copilot', 'Cursor SDK']) {
      checkStatus(
        provider,
        configured ? connected : disconnected,
        configured ? colorSuccess : colorTextQuaternary
      );
    }
    // OpenCode uses catalog readiness rather than credential resolution.
    checkStatus('OpenCode', pl ? 'Stan niedostępny' : 'Status unavailable', colorTextQuaternary);
    const warning = pl
      ? 'Nie skonfigurowano jeszcze danych uwierzytelniających'
      : 'No credentials configured yet';
    const caption = pl
      ? /Używane źródło: Konfiguracja osobista/
      : /Effective source: Personal configuration/;
    expect(screen.getByText(configured ? caption : warning)).toBeInTheDocument();
    expect(screen.queryByText(configured ? warning : caption)).not.toBeInTheDocument();
  });
});
