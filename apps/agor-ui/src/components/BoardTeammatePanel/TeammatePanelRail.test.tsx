import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TeammatePanelRail } from './TeammatePanelRail';

afterEach(cleanup);

describe('TeammatePanelRail', () => {
  it('shows the teammate, session search and expand as icons', () => {
    render(<TeammatePanelRail onSelectTab={vi.fn()} teammateEmoji="🦊" teammateName="Pip" />);
    expect(screen.getByRole('button', { name: 'Pip' })).toHaveTextContent('🦊');
    expect(screen.getByRole('button', { name: 'Search sessions' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Expand panel' })).toBeInTheDocument();
  });

  it('opens the panel from any icon', () => {
    const onSelectTab = vi.fn();
    render(<TeammatePanelRail onSelectTab={onSelectTab} />);
    fireEvent.click(screen.getByRole('button', { name: 'Teammate' }));
    fireEvent.click(screen.getByRole('button', { name: 'Search sessions' }));
    expect(onSelectTab).toHaveBeenNthCalledWith(1, 'teammate');
    expect(onSelectTab).toHaveBeenNthCalledWith(2, 'all-sessions');
  });
});
