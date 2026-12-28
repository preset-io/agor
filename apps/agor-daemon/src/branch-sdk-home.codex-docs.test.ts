import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';

const guide = (name: string) =>
  readFile(new URL(`../../agor-docs/content/guide/${name}.mdx`, import.meta.url), 'utf8');

describe('Codex credential operator contract', () => {
  it('documents write locking without promising serialized refresh requests', async () => {
    const source = await readFile(new URL('./branch-sdk-home.ts', import.meta.url), 'utf8');
    const isolation = await guide('multiplayer-unix-isolation');
    for (const text of [source, isolation]) {
      expect(text).toContain('token requests can race');
      expect(text).toContain('already used');
    }
  });

  it('documents coordinated upgrade and offline link removal before rollback', async () => {
    const text = await guide('daemon-ha');
    expect(text).toContain('Upgrade all replicas together');
    expect(text).toMatch(
      /rollback[\s\S]*stop[\s\S]*executors[\s\S]*remove[\s\S]*auth.json[\s\S]*auth.lock/
    );
    expect(text).toContain('Do not remove the caller');
  });

  it('describes caller-directory links instead of pinned branch credential overlays in HA', async () => {
    const text = await guide('daemon-ha');
    expect(text).not.toContain('projects that pinned inode');
    expect(text).not.toContain('pinned credential overlay');
    expect(text).toContain('caller-directory credential links');
    expect(text).toContain('$HOME/.codex/auth.json');
  });
});
