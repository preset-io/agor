import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BoardViewTabs, type PaneTab } from './BoardViewTabs';

const fixed = (key: string, label: string): PaneTab => ({ key, label, closable: false });
const item = (key: string, label: string): PaneTab => ({ key, label, closable: true });
const TABS = [
  fixed('board', 'Board'),
  fixed('files', 'Files'),
  fixed('sessions', 'Sessions'),
  item('document:doc-1', 'Webinar follow-ups'),
];

afterEach(cleanup);

const tab = (name: string) => screen.getByRole('tab', { name: new RegExp(name) });
const renderTabs = (props: Partial<React.ComponentProps<typeof BoardViewTabs>> = {}) => {
  const handlers = { onPick: vi.fn(), onClose: vi.fn(), onReorder: vi.fn() };
  render(<BoardViewTabs tabs={TABS} activeKey="board" {...handlers} {...props} />);
  return handlers;
};

describe('BoardViewTabs', () => {
  it('shows the tabs as text in the person’s order', () => {
    renderTabs();
    // Each label also carries an invisible weight-500 copy that reserves its width.
    const visibleText = (node: HTMLElement) =>
      node.querySelector('[aria-hidden="true"][style*="visibility: hidden"]')?.textContent;
    expect(screen.getAllByRole('tab').map(visibleText)).toEqual([
      'Board',
      'Files',
      'Sessions',
      'Webinar follow-ups',
    ]);
  });

  it('keeps every label the same width whether or not it is selected', () => {
    renderTabs({ activeKey: 'files' });
    for (const tab of screen.getAllByRole('tab')) {
      const copies = tab.querySelectorAll('span[style*="grid-area"]');
      expect(copies).toHaveLength(2);
      expect((copies[1] as HTMLElement).style.fontWeight).toBe('500');
    }
  });

  it('picks a tab on click', () => {
    const { onPick } = renderTabs();
    fireEvent.click(tab('Files'));
    expect(onPick).toHaveBeenCalledWith('files');
  });

  it('closes items but never Board, Files or Sessions', () => {
    const { onClose } = renderTabs();
    const closeButtons = screen.getAllByRole('button', { name: /remove/i });
    expect(closeButtons).toHaveLength(1);
    fireEvent.click(closeButtons[0]);
    expect(onClose).toHaveBeenCalledWith('document:doc-1');
  });

  it('moves the focused tab with Alt + arrow keys', () => {
    const { onReorder } = renderTabs();
    fireEvent.keyDown(tab('Webinar'), { key: 'ArrowLeft', altKey: true });
    expect(onReorder).toHaveBeenCalledWith(['board', 'files', 'document:doc-1', 'sessions']);
  });

  it('offers Move and Close in the context menu', async () => {
    const { onReorder, onClose } = renderTabs();
    fireEvent.contextMenu(tab('Webinar'));
    const menu = await screen.findByRole('menu');
    fireEvent.click(within(menu).getByText('Move left'));
    expect(onReorder).toHaveBeenCalledWith(['board', 'files', 'document:doc-1', 'sessions']);
    fireEvent.contextMenu(tab('Webinar'));
    fireEvent.click(within(await screen.findByRole('menu')).getByText('Close'));
    expect(onClose).toHaveBeenCalledWith('document:doc-1');
  });

  it('shows six tabs and puts the rest in More, keeping the active one in the row', () => {
    const many = [...TABS, item('a:1', 'One'), item('a:2', 'Two'), item('a:3', 'Three')];
    renderTabs({ tabs: many, activeKey: 'a:3' });
    expect(screen.getAllByRole('tab')).toHaveLength(6);
    expect(tab('Three')).toBeTruthy();
    expect(screen.getByRole('button', { name: /More/ })).toBeTruthy();
  });
});
