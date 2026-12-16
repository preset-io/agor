import { describe, expect, it } from 'vitest';
import {
  boardViewMoveForKey,
  moveBoardView,
  movePaneTab,
  orderPaneTabs,
  paneViewOrder,
  splitPaneTabs,
} from './boardViews';

describe('moveBoardView', () => {
  it('moves a tab left or right among the shown tabs', () => {
    expect(moveBoardView(['board', 'chat', 'files'], 'chat', -1)).toEqual([
      'chat',
      'board',
      'files',
    ]);
    expect(moveBoardView(['chat', 'board', 'files'], 'chat', 1)).toEqual([
      'board',
      'chat',
      'files',
    ]);
  });

  it('does nothing past the ends', () => {
    expect(moveBoardView(['chat', 'board', 'files'], 'chat', -1)).toEqual([
      'chat',
      'board',
      'files',
    ]);
    expect(moveBoardView(['chat', 'board', 'files'], 'files', 1)).toEqual([
      'chat',
      'board',
      'files',
    ]);
  });

  it('moves Files like the other tabs', () => {
    expect(moveBoardView(['board', 'files', 'chat'], 'chat', -1)).toEqual([
      'board',
      'chat',
      'files',
    ]);
  });

  it('moves by more than one place for a drop', () => {
    expect(moveBoardView(['board', 'chat', 'files'], 'board', 5)).toEqual([
      'chat',
      'files',
      'board',
    ]);
  });
});

describe('boardViewMoveForKey', () => {
  it('maps Alt + Left and Alt + Right to a move', () => {
    expect(boardViewMoveForKey({ altKey: true, key: 'ArrowLeft' })).toBe(-1);
    expect(boardViewMoveForKey({ altKey: true, key: 'ArrowRight' })).toBe(1);
  });

  it('ignores plain arrows and other keys', () => {
    expect(boardViewMoveForKey({ altKey: false, key: 'ArrowRight' })).toBeNull();
    expect(boardViewMoveForKey({ altKey: true, key: 'Enter' })).toBeNull();
  });
});

describe('pane tabs', () => {
  it('puts Sessions after the board order', () => {
    expect(paneViewOrder(['chat', 'board', 'files'])).toEqual([
      'chat',
      'board',
      'files',
      'sessions',
    ]);
  });

  it("keeps the person's places and adds new tabs after them", () => {
    expect(
      orderPaneTabs(['files', 'gone', 'board'], ['board', 'files', 'sessions', 'doc:1'])
    ).toEqual(['files', 'board', 'sessions', 'doc:1']);
  });

  it("moves a tab onto another tab's place or by a step", () => {
    expect(movePaneTab(['board', 'files', 'sessions', 'doc:1'], 'doc:1', 'files')).toEqual([
      'board',
      'doc:1',
      'files',
      'sessions',
    ]);
    expect(movePaneTab(['board', 'files'], 'board', -1)).toEqual(['board', 'files']);
    expect(movePaneTab(['board', 'files'], 'board', 1)).toEqual(['files', 'board']);
  });

  it('shows six and keeps the active tab in the row', () => {
    const order = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'];
    expect(splitPaneTabs(order, 'a')).toEqual({
      visible: ['a', 'b', 'c', 'd', 'e', 'f'],
      more: ['g', 'h'],
    });
    expect(splitPaneTabs(order, 'h')).toEqual({
      visible: ['a', 'b', 'c', 'd', 'e', 'h'],
      more: ['f', 'g'],
    });
  });
});
