import { describe, expect, it, vi } from 'vitest';

const runtime = vi.hoisted(() => ({
  execute: vi.fn(async () => undefined),
  createClient: vi.fn(),
}));
vi.mock('./executor-heartbeat.js', () => ({
  startExecutorHeartbeat: () => ({ recordPulse: vi.fn(), stop: vi.fn() }),
}));
vi.mock('./handlers/sdk/tool-registry.js', () => ({
  initializeToolRegistry: vi.fn(async () => undefined),
  ToolRegistry: { execute: runtime.execute },
}));
vi.mock('./services/feathers-client.js', () => ({ createExecutorClient: runtime.createClient }));

import { AgorExecutor } from './index.js';

describe('AgorExecutor task claim', () => {
  it('repeats the claim when the daemon lost its database connection, then runs the task', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    const connectExecutor = vi
      .fn()
      .mockRejectedValueOnce(new Error('write CONNECTION_CLOSED agor-db.example.invalid:5432'))
      .mockResolvedValueOnce({ task_id: 'task-1', status: 'running' });
    const service = () => ({ connectExecutor, patch: vi.fn(), get: vi.fn(), on: vi.fn() });
    runtime.createClient.mockResolvedValue({ service });

    await new AgorExecutor({
      sessionToken: 'token',
      sessionId: 'session-1',
      taskId: 'task-1',
      prompt: 'prompt',
      tool: 'codex',
      daemonUrl: 'http://daemon',
    }).start();

    expect(connectExecutor).toHaveBeenCalledTimes(2);
    expect(runtime.execute).toHaveBeenCalledOnce();
    expect(exit).toHaveBeenCalledWith(0);
  });
});
