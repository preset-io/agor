import type { AgorClient, Board } from '@agor-live/client';
import type React from 'react';
import { useMemo } from 'react';
import { useAgorStore } from '../../store/agorStore';
import { selectBranchById, selectCommentById, selectUserById } from '../../store/selectors';
import { mapToArray } from '../../utils/mapHelpers';
import { CommentsPanel, type CommentsPanelProps } from '../CommentsPanel';

type CommentHandlers = Pick<
  CommentsPanelProps,
  | 'onSendComment'
  | 'onReplyComment'
  | 'onResolveComment'
  | 'onToggleReaction'
  | 'onDeleteComment'
  | 'hoveredCommentId'
  | 'selectedCommentId'
>;

/** The work pane's Comments tab: the board's comments, read from the store while it is open. */
export const BoardCommentsView: React.FC<
  CommentHandlers & { client: AgorClient | null; board: Board; currentUserId?: string }
> = ({ client, board, currentUserId, ...handlers }) => {
  const commentById = useAgorStore(selectCommentById);
  const userById = useAgorStore(selectUserById);
  const branchById = useAgorStore(selectBranchById);
  const comments = useMemo(
    () => mapToArray(commentById).filter((comment) => comment.board_id === board.board_id),
    [commentById, board.board_id]
  );
  return (
    <div style={{ height: '100%' }}>
      <CommentsPanel
        client={client}
        boardId={board.board_id}
        comments={comments}
        userById={userById}
        currentUserId={currentUserId || 'unknown'}
        boardObjects={board.objects}
        branchById={branchById}
        {...handlers}
      />
    </div>
  );
};
