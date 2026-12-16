import type { Board, BranchID, User } from '@agor-live/client';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { useEffect, useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AppActionsProvider } from '../../contexts/AppActionsContext';
import { useBoardViewContext } from '../../contexts/BoardViewContext';
import type { BoardViewShell } from '../../hooks/useBoardViewShell';
import { userStorageKey } from '../../hooks/useUserLocalStorage';
import type { PaneView } from '../../utils/boardViews';
import { BoardViewArea, type ExtraPaneTab, leftPanelAutoRail } from './BoardViewArea';

const width = vi.hoisted(() => ({ px: 1400 }));
vi.mock('../../hooks/useElementWidth', () => ({ useElementWidth: () => width.px }));

vi.mock('../BoardPreview', async () => {
  const { forwardRef } = await import('react');
  return {
    BoardPreviewPane: forwardRef<HTMLElement, { onClose: () => void }>(function Pane(
      { onClose },
      ref
    ) {
      return (
        <section ref={ref} tabIndex={-1} aria-label="Preview: northwind-qbr">
          <button type="button" onClick={onClose}>
            Close preview
          </button>
        </section>
      );
    }),
  };
});
vi.mock('../BoardFiles', () => ({ BoardFiles: () => <div>Files list</div> }));
vi.mock('./BoardSessionsView', () => ({
  BoardSessionsView: ({ onSessionClick }: { onSessionClick: (id: string) => void }) => (
    <button type="button" onClick={() => onSessionClick('session-2')}>
      QBR prep
    </button>
  ),
}));

const target = { kind: 'branch', id: 'branch-1' as BranchID } as const;
const counts = vi.hoisted(() => ({ mounts: 0 }));

// Stands in for the session panel: reads the context, opens items.
function Conversation() {
  const boardView = useBoardViewContext();
  useEffect(() => {
    counts.mounts += 1;
  }, []);
  return (
    <div>
      <textarea aria-label="Message" data-reading-width={boardView?.readingWidth ?? ''} />
      {boardView?.strip && (
        <button type="button" onClick={boardView.strip.onShowAll}>
          Show the whole conversation
        </button>
      )}
      <button type="button" onClick={() => boardView?.openPreview({ ...target })}>
        Branch details
      </button>
      <button type="button" onClick={() => boardView?.openPreview({ ...target }, { auto: true })}>
        New work
      </button>
    </div>
  );
}

const onSessionClick = vi.fn();
const board = { board_id: 'board-1' } as Board;

/** A shell whose pick and visit really move the view, as useBoardView does. */
function Harness({
  initialView = 'chat',
  extraTabs,
  comments,
}: {
  initialView?: PaneView;
  extraTabs?: ExtraPaneTab[];
  comments?: { unread: number; mentioned: boolean; onOpen: () => void };
}) {
  const [view, setView] = useState<PaneView>(initialView);
  const shell = {
    ready: true,
    view,
    isChat: view === 'chat',
    isFiles: view === 'files',
    paneOrder: ['chat', 'board', 'files', 'sessions'],
    pick: setView,
    visit: setView,
    canManage: false,
    canvasMounted: true,
    highlightTip: null,
    highlightBranchId: null,
    highlightArtifactId: null,
    clearHighlight: vi.fn(),
    showOnBoard: vi.fn(),
    boardId: 'board-1',
  } as unknown as BoardViewShell;
  return (
    <AppActionsProvider value={{ onSessionClick }}>
      <BoardViewArea
        shell={shell}
        client={null}
        user={{ user_id: 'user-1' } as User}
        board={board}
        canvas={<div>Canvas</div>}
        conversation={<Conversation />}
        sessionPanel={{ size: 50, minSize: 20, maxSize: 80 }}
        extraTabs={extraTabs}
        comments={comments}
      />
    </AppActionsProvider>
  );
}

// `hidden: true` also reaches controls while the pane is inert or hidden.
const click = (name: string | RegExp) =>
  fireEvent.click(screen.getByRole('button', { name, hidden: true }));
const work = () => document.querySelector('section[aria-label="Work"]') as HTMLElement;
const conversation = () => screen.getByRole('region', { name: 'Conversation', hidden: true });
const rail = () => screen.queryByRole('navigation', { name: 'Work pane, closed', hidden: true });

afterEach(() => {
  cleanup();
  counts.mounts = 0;
  width.px = 1400;
  onSessionClick.mockReset();
  document.body.innerHTML = '';
  localStorage.clear();
});

describe('BoardViewArea with nothing open', () => {
  it('centers the conversation at reading width and shows the closed pane as a rail', () => {
    render(<Harness />);
    expect(work().style.display).toBe('none');
    // The thread and composer read at 720px under a full-width header.
    expect(
      screen.getByRole('textbox', { name: 'Message', hidden: true }).dataset.readingWidth
    ).toBe('720');
    const closed = rail();
    expect(closed).not.toBeNull();
    for (const name of ['Board', 'Files', 'Preview', 'Sessions']) {
      expect(
        within(closed as HTMLElement).getByRole('button', { name, hidden: true })
      ).toBeTruthy();
    }
    // Nothing is open yet: Preview is greyed and does nothing.
    const preview = within(closed as HTMLElement).getByRole('button', {
      name: 'Preview',
      hidden: true,
    });
    expect(preview.getAttribute('aria-disabled')).toBe('true');
    fireEvent.click(preview);
    expect(work().style.display).toBe('none');
  });

  it('opens the pane on Board from the rail, beside a 420px conversation', () => {
    render(<Harness />);
    click('Board');
    expect(work().style.display).toBe('flex');
    expect(conversation().style.width).toBe('420px');
    expect(rail()).toBeNull();
    expect(
      screen.getByRole('tab', { name: 'Board', hidden: true }).getAttribute('aria-selected')
    ).toBe('true');
  });
});

describe('BoardViewArea work pane tabs', () => {
  it('keeps Board, Files and Sessions, and opens items as tabs that close', () => {
    render(<Harness initialView="board" />);
    const trigger = screen.getByRole('button', { name: 'Branch details' });
    trigger.focus();
    fireEvent.click(trigger);
    expect(screen.getByRole('tab', { name: 'Branch details', hidden: true })).toBeTruthy();
    expect(document.activeElement).toBe(
      screen.getByRole('region', { name: 'Preview: northwind-qbr' })
    );

    click('Close preview');
    expect(screen.queryByRole('tab', { name: 'Branch details' })).toBeNull();
    expect(document.activeElement).toBe(trigger);
    for (const name of ['Board', 'Files', 'Sessions']) {
      expect(screen.getByRole('tab', { name })).toBeTruthy();
    }
  });

  it('switches the one conversation from Sessions without remounting it', () => {
    render(<Harness initialView="board" />);
    fireEvent.click(screen.getByRole('tab', { name: 'Sessions' }));
    click('QBR prep');
    expect(onSessionClick).toHaveBeenCalledWith('session-2');
    fireEvent.click(screen.getByRole('tab', { name: 'Files' }));
    expect(screen.getByText('Files list')).toBeTruthy();
    expect(counts.mounts).toBe(1);
  });

  it('shows the event stream as a tab that closes', () => {
    const onClose = vi.fn();
    render(
      <Harness
        initialView="board"
        extraTabs={[{ key: 'events', label: 'Events', node: <div>Events list</div>, onClose }]}
      />
    );
    expect(screen.getByRole('tab', { name: 'Events' }).getAttribute('aria-selected')).toBe('true');
    expect(screen.getByText('Events list')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /remove/i }));
    expect(onClose).toHaveBeenCalled();
  });
});

describe('BoardViewArea new work', () => {
  it('opens the pane by itself while the person has not closed it', () => {
    render(<Harness />);
    click('New work');
    expect(work().style.display).toBe('flex');
    expect(screen.getByRole('tab', { name: 'Branch details', hidden: true })).toBeTruthy();
  });

  it('waits behind a dot once the person closed the pane', () => {
    render(<Harness initialView="board" />);
    click('Close the work pane');
    expect(rail()).not.toBeNull();
    click('New work');
    expect(work().style.display).toBe('none');
    click(/Preview, Something new is ready/);
    expect(work().style.display).toBe('flex');
    expect(
      screen
        .getByRole('tab', { name: 'Branch details', hidden: true })
        .getAttribute('aria-selected')
    ).toBe('true');
  });
});

describe('BoardViewArea conversation width', () => {
  it('moves between 360 and 560 with the keyboard and keeps it per person', () => {
    render(<Harness initialView="board" />);
    const divider = screen.getByRole('separator', { name: 'Conversation width' });
    for (let i = 0; i < 20; i++) fireEvent.keyDown(divider, { key: 'ArrowRight' });
    expect(conversation().style.width).toBe('560px');
    expect(localStorage.getItem(userStorageKey('user-1', 'work-pane:chat-width'))).toBe('560');
    for (let i = 0; i < 20; i++) fireEvent.keyDown(divider, { key: 'ArrowLeft' });
    expect(conversation().style.width).toBe('360px');
  });

  it('leaves a strip you can type in when the work is expanded', () => {
    render(<Harness initialView="board" />);
    click('Expand the work');
    expect(conversation().style.width).toBe('272px');
    expect(screen.getByRole('textbox', { name: 'Message' })).toBeTruthy();
    click('Show the whole conversation');
    expect(conversation().style.width).toBe('420px');
    expect(screen.queryByRole('button', { name: 'Show the whole conversation' })).toBeNull();
  });

  it('shrinks the conversation toward 360 before anything else gives way', () => {
    width.px = 800;
    render(<Harness initialView="board" />);
    // 800 less the gutters and the pane's 400 leaves 376.
    expect(conversation().style.width).toBe('376px');
  });

  it('expands by itself when the window has no room for both', () => {
    width.px = 700;
    render(<Harness initialView="board" />);
    act(() => {});
    expect(conversation().style.width).toBe('272px');
  });
});

describe('BoardViewArea pane header', () => {
  it('opens comments from the header and shows the unread count', () => {
    const onOpen = vi.fn();
    render(<Harness initialView="board" comments={{ unread: 2, mentioned: false, onOpen }} />);
    click('Comments, 2 unread');
    expect(onOpen).toHaveBeenCalled();
  });

  it('shows a tab again when it is asked for while open', () => {
    const tabs = (reveal: number): ExtraPaneTab[] => [
      { key: 'comments', label: 'Comments', node: <div>Thread</div>, onClose: vi.fn(), reveal },
    ];
    const { rerender } = render(<Harness initialView="board" extraTabs={tabs(1)} />);
    fireEvent.click(screen.getByRole('tab', { name: 'Files', hidden: true }));
    expect(
      screen.getByRole('tab', { name: 'Comments', hidden: true }).getAttribute('aria-selected')
    ).toBe('false');
    rerender(<Harness initialView="board" extraTabs={tabs(2)} />);
    expect(
      screen.getByRole('tab', { name: 'Comments', hidden: true }).getAttribute('aria-selected')
    ).toBe('true');
  });
});

describe('leftPanelAutoRail', () => {
  const base = { paneOpen: true, expanded: false, viewportWidth: 1440, leftPanelWidth: 260 };
  it('keeps the panel open while the conversation fits beside the pane', () => {
    expect(leftPanelAutoRail(base)).toBe(false);
    expect(leftPanelAutoRail({ ...base, paneOpen: false, viewportWidth: 900 })).toBe(false);
  });
  it('goes to icons when expanded, or when the conversation would drop under 360', () => {
    expect(leftPanelAutoRail({ ...base, expanded: true })).toBe(true);
    // 1000 - 260 - 24 - 400 = 316
    expect(leftPanelAutoRail({ ...base, viewportWidth: 1000 })).toBe(true);
  });
});
