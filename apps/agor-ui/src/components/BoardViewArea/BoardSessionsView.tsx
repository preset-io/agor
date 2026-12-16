import type { Board } from '@agor-live/client';
import { theme } from 'antd';
import type React from 'react';
import { useAgorStore } from '../../store/agorStore';
import { selectBranchById, selectRepoById, selectSessionsByBranch } from '../../store/selectors';
import { BoardSessionList } from '../BranchListDrawer';

/** The work pane's Sessions tab: the board's sessions with search; a pick switches the conversation. */
export const BoardSessionsView: React.FC<{
  board: Board;
  onSessionClick: (sessionId: string) => void;
}> = ({ board, onSessionClick }) => {
  const { token } = theme.useToken();
  const sessionsByBranch = useAgorStore(selectSessionsByBranch);
  const branchById = useAgorStore(selectBranchById);
  const repoById = useAgorStore(selectRepoById);
  return (
    // The list's own toolbar padding puts the search 16px under the pane's divider.
    <div
      style={{
        height: '100%',
        overflow: 'auto',
        padding: `0 ${token.paddingSM}px ${token.paddingSM}px`,
      }}
    >
      <BoardSessionList
        board={board}
        currentBoardId={board.board_id}
        branchById={branchById}
        repoById={repoById}
        sessionsByBranch={sessionsByBranch}
        onSessionClick={onSessionClick}
      />
    </div>
  );
};
