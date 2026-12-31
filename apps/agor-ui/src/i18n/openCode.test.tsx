import { getAgenticToolUIIntegration } from '@agor/agentic-tools/ui';
import type { AgorClient } from '@agor/core/client';
import type { OpenCodeProviderSettings } from '@agor/core/types';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { formatMessage } from './index';

const integration = getAgenticToolUIIntegration('opencode');
const Providers = integration.ProviderSettings!;
const Models = integration.ModelSelector!;
const provider = {
  id: 'example',
  name: 'Board',
  runtimeAvailable: true,
  credentialPresence: 'absent' as const,
  authMethods: [],
  models: [],
};

afterEach(cleanup);

describe.each(['pl', 'en'] as const)('OpenCode settings (%s)', (language) => {
  const pl = language === 'pl';
  const text = formatMessage.bind(null, language);
  function show(settings: OpenCodeProviderSettings) {
    const client = { service: () => ({ find: async () => settings }) } as unknown as AgorClient;
    render(<Providers client={client} copyText={vi.fn()} text={text} />);
  }

  it('distinguishes runtime availability from saved credentials and leaves names intact', async () => {
    show({
      runtime: 'available',
      runtimeVersion: 'test',
      isolation: { mode: 'managed-projection', boundary: 'executor-run' },
      providers: [
        provider,
        {
          ...provider,
          id: 'saved',
          name: 'Saved',
          credentialPresence: 'present',
          runtimeAvailable: false,
        },
      ],
    });
    expect(
      await screen.findByText(pl ? /^Zapisz klucz API/ : /^Save an API key/)
    ).toBeInTheDocument();
    expect(
      screen.getByText(pl ? 'Dostępny w środowisku wykonawczym' : 'Available in runtime')
    ).toBeInTheDocument();
    expect(
      screen.getByText(pl ? /bez zapisanych danych/ : /without a saved credential/)
    ).toBeInTheDocument();
    expect(
      screen.getByText(pl ? 'Zapisane dane uwierzytelniające' : 'Saved credential')
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: pl ? 'Usuń' : 'Remove' })).toBeInTheDocument();
    expect(await screen.findByLabelText(pl ? 'Klucz API Board' : 'Board API key')).toHaveAttribute(
      'placeholder',
      pl ? 'Klucz API' : 'API key'
    );
    expect(screen.getByRole('button', { name: pl ? 'Połącz' : 'Connect' })).toBeDisabled();
  });

  it('localizes native authorization but not method labels or prompts', async () => {
    show({
      runtime: 'available',
      runtimeVersion: 'test',
      isolation: { mode: 'simple', boundary: 'logical' },
      providers: [
        {
          ...provider,
          credentialPresence: 'unknown',
          authMethods: [
            {
              type: 'oauth',
              index: 0,
              label: 'Board',
              prompts: [{ key: 'test', type: 'text', message: 'Remove' }],
            },
          ],
        },
      ],
    });
    expect(
      await screen.findByText(
        pl ? 'Nieznany stan danych uwierzytelniających' : 'Credential state unknown'
      )
    ).toBeInTheDocument();
    expect(
      await screen.findByRole('button', { name: pl ? 'Połącz z Board' : 'Connect with Board' })
    ).toBeDisabled();
    expect(screen.getByLabelText('Remove')).toBeInTheDocument();
  });

  it('preserves server-provided deployment details', async () => {
    show({
      runtime: 'unsupported',
      runtimeVersion: 'test',
      providers: [],
      unsupported: { code: 'hosted_tenancy', message: 'Board' },
    });
    expect(
      await screen.findByText(
        pl
          ? 'OpenCode jest niedostępny w tym obszarze roboczym'
          : 'OpenCode is not available in this workspace'
      )
    ).toBeInTheDocument();
    expect(screen.getByText('Board')).toBeInTheDocument();
  });

  it('shows a local load error and retry action', async () => {
    const client = {
      service: () => ({ find: vi.fn().mockRejectedValue(new Error('synthetic failure')) }),
    } as unknown as AgorClient;
    render(<Providers client={client} copyText={vi.fn()} text={text} />);
    expect(
      await screen.findByText(
        pl
          ? 'Nie udało się wczytać ustawień dostawców OpenCode.'
          : 'OpenCode provider settings could not be loaded.'
      )
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: pl ? 'Ponów próbę' : 'Retry' })).toBeEnabled();
  });

  it('labels compact controls without a catalog', () => {
    render(<Models text={text} compact catalogEnabled={false} />);
    expect(screen.getByLabelText(pl ? 'Model OpenCode' : 'OpenCode model')).toBeInTheDocument();
    expect(
      screen.getByRole('button', {
        name: pl ? 'Wprowadź dokładne identyfikatory OpenCode' : 'Enter exact OpenCode IDs',
      })
    ).toBeEnabled();
  });

  it('preserves exact IDs in session defaults', () => {
    render(
      <Models text={text} catalogEnabled={false} value={{ provider: 'Board', model: 'Remove' }} />
    );
    expect(
      screen.getByLabelText(pl ? 'Identyfikator dostawcy OpenCode' : 'OpenCode provider ID')
    ).toHaveValue('Board');
    expect(
      screen.getByLabelText(pl ? 'Identyfikator modelu OpenCode' : 'OpenCode model ID')
    ).toHaveValue('Remove');
    expect(
      screen.getByRole('button', { name: pl ? 'Użyj dokładnych identyfikatorów' : 'Use exact IDs' })
    ).toBeEnabled();
  });
});
