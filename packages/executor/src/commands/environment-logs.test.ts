import { tmpdir } from 'node:os';
import { afterEach, expect, it, vi } from 'vitest';
import type { EnvironmentLogsPayload } from '../payload-types';
import { createExecutorClient } from '../services/feathers-client.js';
import { handleEnvironmentLogs } from './environment.js';
import * as environmentShell from './environment-shell';

vi.mock('../services/feathers-client.js', () => ({ createExecutorClient: vi.fn() }));

const payload: EnvironmentLogsPayload = {
  command: 'environment.logs',
  sessionToken: 'test',
  params: {
    branchId: '019f0000-0000-7000-8000-00000000e002',
    branchPath: tmpdir(),
    logsCommand: "printf 'mkfs fixture'",
  },
};

afterEach(() => {
  vi.restoreAllMocks();
  vi.resetAllMocks();
});

it('reports confirmed absence when branch lookup fails before Logs can launch', async () => {
  vi.mocked(createExecutorClient).mockResolvedValue({
    service: () => ({ get: vi.fn().mockRejectedValue(new Error('Branch fixture missing')) }),
  } as never);

  expect(await handleEnvironmentLogs(payload, {})).toMatchObject({
    success: false,
    error: { message: 'Branch fixture missing', details: { workspaceQuiescent: true } },
  });
});

it('distinguishes a blocked Logs shell from an uncertain shell invocation', async () => {
  vi.mocked(createExecutorClient).mockResolvedValue({
    service: () => ({ get: vi.fn().mockResolvedValue({ path: tmpdir() }) }),
  } as never);

  expect(await handleEnvironmentLogs(payload, {})).toMatchObject({
    success: false,
    error: { message: expect.stringContaining('policy'), details: { workspaceQuiescent: true } },
  });
  vi.spyOn(environmentShell, 'runBoundedEnvironmentShell').mockRejectedValueOnce(
    new Error('Uncertain shell invocation')
  );
  expect(await handleEnvironmentLogs(payload, {})).toMatchObject({
    success: false,
    error: { details: { workspaceQuiescent: false } },
  });
});

it('reports absence after Node rejects a Logs command argument', async () => {
  vi.mocked(createExecutorClient).mockResolvedValue({
    service: () => ({ get: vi.fn().mockResolvedValue({ path: tmpdir() }) }),
  } as never);
  expect(
    await handleEnvironmentLogs(
      { ...payload, params: { ...payload.params, logsCommand: 'printf fixture\0' } },
      {}
    )
  ).toMatchObject({ success: false, error: { details: { workspaceQuiescent: true } } });
});

it('reports the Logs output with unresolved workspace state if the OS probe still sees the group', async () => {
  vi.mocked(createExecutorClient).mockResolvedValue({
    service: () => ({ get: vi.fn().mockResolvedValue({ path: tmpdir() }) }),
  } as never);
  const realKill = process.kill.bind(process);
  vi.spyOn(process, 'kill').mockImplementation((pid, signal) =>
    pid < 0 && signal === 0 ? true : realKill(pid, signal)
  );
  expect(
    await handleEnvironmentLogs(
      { ...payload, params: { ...payload.params, logsCommand: 'printf fixture' } },
      {}
    )
  ).toMatchObject({ success: true, data: { logs: 'fixture', workspaceQuiescent: false } });
}, 15_000);

it.runIf(process.platform === 'linux' || process.platform === 'darwin')(
  'reports confirmed absence when spawn synchronously rejects a Logs shell',
  async () => {
    vi.mocked(createExecutorClient).mockResolvedValue({
      service: () => ({ get: vi.fn().mockResolvedValue({ path: tmpdir() }) }),
    } as never);
    const command = `: '${'x'.repeat(2 * 1024 * 1024)}'`;
    expect(
      await handleEnvironmentLogs(
        { ...payload, params: { ...payload.params, logsCommand: command } },
        {}
      )
    ).toMatchObject({ success: false, error: { details: { workspaceQuiescent: true } } });
  }
);
