import type { ExecutorCommandName } from '@agor/core/types';
import { expect, it } from 'vitest';
import { getRegisteredCommands, registerCommand, registerInteractiveCommand } from './index.js';
import { WORKSPACE_EXECUTION_CONTRACT } from './workspace-execution-contract.js';

it('covers each actual command registration and rejects an unclassified checkout command', () => {
  const registered = getRegisteredCommands().toSorted();
  expect(registered).toEqual(Object.keys(WORKSPACE_EXECUTION_CONTRACT).toSorted());
  const newCommand = 'branch.unclassified.write' as ExecutorCommandName;
  expect(() => registerCommand(newCommand, async () => ({ success: true }))).toThrow(
    'no workspace execution contract'
  );
  expect(() => registerInteractiveCommand(newCommand, async () => ({ success: true }))).toThrow(
    'no workspace execution contract'
  );
});
