import { afterEach, describe, expect, it, vi } from 'vitest';

const runtime = vi.hoisted(() => ({
  execute: vi.fn().mockResolvedValue(undefined),
  initialize: vi.fn().mockResolvedValue(undefined),
  createClient: vi.fn(),
}));
vi.mock('./executor-heartbeat.js', () => ({
  startExecutorHeartbeat: () => ({ recordPulse: vi.fn(), stop: vi.fn() }),
}));
vi.mock('./handlers/sdk/tool-registry.js', () => ({
  initializeToolRegistry: runtime.initialize,
  ToolRegistry: { execute: runtime.execute },
}));
vi.mock('./mcp-runtime-refresh.js', () => ({
  requestMCPRuntimeRefresh: vi.fn().mockResolvedValue({}),
}));
vi.mock('./services/feathers-client.js', () => ({
  createExecutorClient: runtime.createClient,
}));

import { AgorExecutor } from './index.js';

describe('AgorExecutor task claim', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.clearAllMocks();
  });

  it('repeats the claim when the daemon lost its database connection, then runs the task', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    const connectExecutor = vi
      .fn()
      .mockRejectedValueOnce(new Error('write CONNECTION_CLOSED agor-db.example.invalid:5432'))
      .mockResolvedValueOnce({ task_id: 'task-1', status: 'running' });
    const patch = vi.fn().mockResolvedValue({});
    const service = () => ({ connectExecutor, patch, get: vi.fn(), on: vi.fn() });
    runtime.createClient.mockResolvedValue({ service });

    const executor = new AgorExecutor({
      sessionToken: 'token',
      sessionId: 'session-1',
      taskId: 'task-1',
      prompt: 'prompt',
      tool: 'codex',
      daemonUrl: 'http://daemon',
    });
    await executor.start();

    expect(connectExecutor).toHaveBeenCalledTimes(2);
    expect(runtime.execute).toHaveBeenCalledOnce();
    // The task was never failed by the executor's fail-safe path.
    expect(patch).not.toHaveBeenCalledWith('task-1', expect.objectContaining({ status: 'failed' }));
    expect(exit).toHaveBeenCalledWith(0);
  });
});
