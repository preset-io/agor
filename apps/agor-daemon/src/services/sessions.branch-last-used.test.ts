import type { AgorConfig } from '@agor/core/config';
import {
  BranchRepository,
  createTenantScopedDatabaseProxy,
  RepoRepository,
  runWithTenantDatabaseScope,
  UsersRepository,
} from '@agor/core/db';
import type { Application } from '@agor/core/feathers';
import { SessionStatus } from '@agor/core/types';
import { expect } from 'vitest';
import { dbTest } from '../../../../packages/core/src/db/test-helpers';
import { generateId } from '../../../../packages/core/src/lib/ids';
import { SessionsService } from './sessions';

// Regression coverage for #1845: branch.last_used was stamped once at branch
// creation and never advanced when sessions ran in the branch.

function appStub(): Application {
  const config = { execution: { unix_user_mode: 'simple' } } as AgorConfig;
  return {
    get: (key: string) => (key === 'config' ? config : undefined),
    service: () => ({ emit: () => undefined }),
  } as unknown as Application;
}

dbTest('creating a session advances its branch last_used', async ({ db }) => {
  const user = await new UsersRepository(db).create({
    email: `${generateId()}-last-used@example.com`,
    name: 'Last used owner',
  });
  const repo = await new RepoRepository(db).create({
    slug: `last-used-${generateId()}`,
    name: 'Last used repo',
    repo_type: 'remote',
    remote_url: 'https://example.com/last-used.git',
    local_path: `/tmp/${generateId()}`,
    default_branch: 'main',
  });
  const branches = new BranchRepository(db);
  const branch = await branches.create({
    repo_id: repo.repo_id,
    name: `last-used-${generateId()}`,
    ref: 'main',
    branch_unique_id: Math.floor(Math.random() * 1_000_000),
    path: `/tmp/${generateId()}`,
    base_ref: 'main',
    new_branch: false,
    created_by: user.user_id,
    last_used: '2026-01-01T00:00:00.000Z',
  });

  const scopedDb = createTenantScopedDatabaseProxy(db, { requireScope: true });
  const service = new SessionsService(scopedDb, appStub());
  const before = Date.now();
  await runWithTenantDatabaseScope(scopedDb, 'static', () =>
    service.create(
      {
        branch_id: branch.branch_id,
        created_by: user.user_id,
        agentic_tool: 'claude-code',
        status: SessionStatus.IDLE,
      },
      { _agenticConfigResolved: true } as never
    )
  );

  const reloaded = await branches.findById(branch.branch_id);
  expect(new Date(reloaded!.last_used).getTime()).toBeGreaterThanOrEqual(before);
  // Activity is not an edit of the branch itself.
  expect(reloaded!.updated_at).toBe(branch.updated_at);
});
