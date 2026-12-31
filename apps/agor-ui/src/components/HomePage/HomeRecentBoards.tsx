import type { Board } from '@agor-live/client';
import { Badge, Button, Flex, Typography, theme } from 'antd';
import { memo, useMemo } from 'react';
import { uiText } from '../../i18n';
import { agorStore, shallow, useAgorStore, useStoreWithEqualityFn } from '../../store/agorStore';
import { makeOwnBoardActivitySelector } from '../../store/selectors';
import { BoardTile, getBoardEmoji } from '../BoardTile';
import { glassCardStyle } from '../GlassSurface/glassStyles';
import { HomeLink, useHomeCompact } from './HomeSection';
import { HOME_BOARD_PILL_MAX_WIDTH } from './homeLayout';

const RecentBoardPill: React.FC<{
  board: Board;
  userId?: string;
  onClick: (boardId: string) => void;
}> = ({ board, userId, onClick }) => {
  const { token } = theme.useToken();
  const isMobile = useHomeCompact();
  const activity = useStoreWithEqualityFn(
    agorStore,
    useMemo(() => makeOwnBoardActivitySelector(board.board_id, userId), [board.board_id, userId]),
    shallow
  );
  const status = activity.hasReady
    ? uiText('needs you')
    : activity.hasRunning
      ? uiText('running')
      : null;
  return (
    <Button
      shape="round"
      size="small"
      aria-label={status ? `${board.name}, ${status}` : board.name}
      title={board.name}
      styles={{ content: { minWidth: 0, overflow: 'hidden' } }}
      onClick={() => onClick(board.board_id)}
      style={{
        ...glassCardStyle(token, 0.3),
        maxWidth: HOME_BOARD_PILL_MAX_WIDTH[isMobile ? 'compact' : 'wide'],
      }}
    >
      <BoardTile
        emoji={getBoardEmoji(board)}
        size={18}
        style={{ background: 'transparent', fontSize: token.fontSize }}
      />
      <Typography.Text ellipsis style={{ minWidth: 0 }}>
        {board.name}
      </Typography.Text>
      {status && <Badge status={activity.hasReady ? 'warning' : 'success'} />}
    </Button>
  );
};

/** One slim row of the caller's last visited boards, and always the way to all of them. */
export const HomeRecentBoards = memo(function HomeRecentBoards({
  recentBoardIds,
  userId,
  onBoardClick,
  onAllBoards,
}: {
  recentBoardIds: string[];
  /** The caller: the dots show only their running / needs-you sessions. */
  userId?: string;
  onBoardClick: (boardId: string) => void;
  onAllBoards: () => void;
}) {
  const { token } = theme.useToken();
  const isMobile = useHomeCompact();
  const limit = isMobile ? 3 : 5;
  const boardById = useAgorStore((s) => s.boardById);
  const boards = useMemo(
    () =>
      recentBoardIds
        .map((id) => boardById.get(id))
        .filter((board): board is Board => !!board && !board.archived)
        .slice(0, limit),
    [boardById, recentBoardIds, limit]
  );
  return (
    <Flex
      align="center"
      gap={token.marginXS}
      wrap
      aria-label={uiText('Recent boards')}
      role="group"
    >
      {!isMobile && boards.length > 0 && (
        <Typography.Text type="secondary" style={{ fontSize: token.fontSizeSM }}>
          {uiText('Recent boards')}
        </Typography.Text>
      )}
      {boards.map((board) => (
        <RecentBoardPill
          key={board.board_id}
          board={board}
          userId={userId}
          onClick={onBoardClick}
        />
      ))}
      <HomeLink onClick={onAllBoards}>{uiText('All boards')}</HomeLink>
    </Flex>
  );
});
