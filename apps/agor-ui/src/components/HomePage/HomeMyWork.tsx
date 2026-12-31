import type { Board, Branch, HomeWorkView, Session } from '@agor-live/client';
import { HOME_WORK_VIEWS } from '@agor-live/client';
import { FilterOutlined, RightOutlined, SearchOutlined } from '@ant-design/icons';
import {
  Badge,
  Button,
  Checkbox,
  Flex,
  Input,
  Popover,
  Segmented,
  Select,
  Typography,
  theme,
} from 'antd';
import { memo, useMemo, useState } from 'react';
import { uiCount, uiText } from '../../i18n';
import {
  type AgorState,
  agorStore,
  shallow,
  useAgorStore,
  useStoreWithEqualityFn,
} from '../../store/agorStore';
import { makeBoardSelector } from '../../store/selectors';
import { boardIdForSession } from '../../utils/boardIdForSession';
import { MOBILE_TOUCH_TARGET } from '../../utils/deviceDetection';
import { sameName, teammateLabel } from '../../utils/teammateLabels';
import { BoardTile, getBoardEmoji } from '../BoardTile';
import { HomeContext, HomeList, HomePressable, HomeSessionRow } from './HomeRow';
import {
  HomeCard,
  HomeLink,
  HomeSection,
  HomeSheet,
  HomeShowMore,
  HomeSkeleton,
  useHomeCompact,
} from './HomeSection';
import {
  formatCount,
  HOME_ROW_LEAD,
  homeDivider,
  homeGroupIndent,
  homeNestedIndent,
} from './homeLayout';

export const MY_WORK_PAGE = 20;

const VIEW_LABELS: Record<HomeWorkView, string> = {
  list: uiText('List'),
  board: uiText('By board'),
};
const VIEW_OPTIONS = HOME_WORK_VIEWS.map((value) => ({ value, label: VIEW_LABELS[value] }));

export type MyWorkTab = 'recent' | 'running';

interface HomeMyWorkProps {
  recent: Session[];
  recentCount: number;
  running: Session[];
  /** Every running session, before the filters. */
  runningCount: number;
  /** Running sessions that pass the filters, uncapped. */
  runningMatchCount: number;
  hydrated: boolean;
  /** My sessions were read only up to the cap: counts are lower bounds ("N+"). */
  truncated?: boolean;
  tab: MyWorkTab;
  onTabChange: (tab: MyWorkTab) => void;
  view: HomeWorkView;
  onViewChange: (view: HomeWorkView) => void;
  query: string;
  onQueryChange: (query: string) => void;
  onlyStartedByMe: boolean;
  onOnlyStartedByMeChange: (value: boolean) => void;
  onShowMore: () => void;
  onOpenSession: (sessionId: string) => void;
  onOpenBoard: (boardId: string) => void;
  onSeeAll: () => void;
}

const BoardGroupHeader: React.FC<{ boardId?: string; onOpenBoard: (id: string) => void }> = ({
  boardId,
  onOpenBoard,
}) => {
  const { token } = theme.useToken();
  const compact = useHomeCompact();
  const board = useAgorStore(useMemo(() => makeBoardSelector(boardId), [boardId]));
  return (
    <HomePressable
      onOpen={board && (() => onOpenBoard(board.board_id))}
      ariaLabel={uiText('Open {0}', board?.name)}
      align="center"
      gap={token.marginXS}
      style={{
        minHeight: compact ? MOBILE_TOUCH_TARGET : undefined,
        padding: `${token.paddingXS}px ${token.paddingSM}px`,
      }}
      trailing={
        board && (
          <Typography.Text
            type="secondary"
            aria-hidden
            className="agor-home-reveal"
            style={{ fontSize: token.fontSizeSM, paddingInlineEnd: token.paddingSM }}
          >
            {!compact && uiText('Open board ')}
            <RightOutlined />
          </Typography.Text>
        )
      }
    >
      <BoardTile emoji={board ? getBoardEmoji(board) : undefined} size={HOME_ROW_LEAD} />
      <Typography.Text strong ellipsis style={{ flex: 1, minWidth: 0 }}>
        {board?.name ?? uiText('No board')}
      </Typography.Text>
    </HomePressable>
  );
};

interface BranchGroup {
  branchId: string;
  sessions: Session[];
  /** The branch or teammate is named like its board, so the board header says it. */
  redundant: boolean;
}

const NO_HOMES: never[] = [];

/** Each session's branch and board, flattened so a shallow compare skips unrelated patches. */
const makeHomesSelector = (sessions: Session[]) => (s: AgorState) =>
  sessions.flatMap((session) => {
    const branch = s.branchById.get(session.branch_id);
    return [branch, s.boardById.get(boardIdForSession(session, s.branchById) ?? '')];
  });

/** Board → branch or teammate → sessions, in the order the sessions arrive. */
function groupByBoard(sessions: Session[], homes: (Branch | Board | undefined)[]) {
  const boards = new Map<string, Map<string, BranchGroup>>();
  for (const [i, session] of sessions.entries()) {
    const branch = homes[2 * i] as Branch | undefined;
    const board = homes[2 * i + 1] as Board | undefined;
    const boardId = board?.board_id ?? '';
    const branches = boards.get(boardId) ?? new Map<string, BranchGroup>();
    boards.set(boardId, branches);
    const group = branches.get(session.branch_id);
    if (group) {
      group.sessions.push(session);
      continue;
    }
    branches.set(session.branch_id, {
      branchId: session.branch_id,
      sessions: [session],
      redundant: !!branch && !!board && sameName(teammateLabel(branch), board.name),
    });
  }
  return [...boards].map(([boardId, branches]) => ({ boardId, branches: [...branches.values()] }));
}

export const HomeMyWork = memo(function HomeMyWork({
  recent,
  recentCount,
  running,
  runningCount,
  runningMatchCount,
  hydrated,
  truncated = false,
  tab,
  onTabChange,
  view,
  onViewChange,
  query,
  onQueryChange,
  onlyStartedByMe,
  onOnlyStartedByMeChange,
  onShowMore,
  onOpenSession,
  onOpenBoard,
  onSeeAll,
}: HomeMyWorkProps) {
  const { token } = theme.useToken();
  const compact = useHomeCompact();
  const [filtersOpen, setFiltersOpen] = useState(false);
  const sessions = tab === 'running' ? running : recent;
  const filtered = !!query.trim() || onlyStartedByMe;
  const total = tab === 'running' ? runningMatchCount : recentCount;
  const grouped = tab === 'recent' && view === 'board';
  const homes = useStoreWithEqualityFn(
    agorStore,
    useMemo(() => (grouped ? makeHomesSelector(sessions) : () => NO_HOMES), [grouped, sessions]),
    shallow
  );
  const groups = useMemo(
    () => (grouped ? groupByBoard(sessions, homes) : []),
    [grouped, sessions, homes]
  );
  const showLogo = sessions.some((s) => s.agentic_tool !== sessions[0]?.agentic_tool);
  const activeFilters = Number(onlyStartedByMe);

  const clearFilters = () => {
    onQueryChange('');
    onOnlyStartedByMeChange(false);
  };
  const empty =
    filtered && (tab === 'recent' || runningCount > 0) ? (
      <>
        {tab === 'running'
          ? uiText(
              'No running sessions match {0}.',
              query.trim() ? `“${query}”` : uiText('your filters')
            )
          : uiText(
              'No sessions match {0}.',
              query.trim() ? `“${query}”` : uiText('your filters')
            )}{' '}
        <HomeLink onClick={clearFilters}>{uiText('Clear filters')}</HomeLink>
      </>
    ) : tab === 'running' ? (
      uiText('No agents running right now.')
    ) : (
      uiText('Nothing here yet.')
    );

  // A view, not a filter: in the toolbar where it fits, in the Filters sheet on phones.
  const viewSelect = (
    <Select<HomeWorkView>
      value={view}
      onChange={onViewChange}
      prefix={uiText('View')}
      styles={{ prefix: { color: token.colorTextSecondary } }}
      aria-label={uiText('View')}
      popupMatchSelectWidth={false}
      style={{ flex: '0 0 auto' }}
      options={VIEW_OPTIONS}
    />
  );
  const filters = (
    <Flex vertical gap={token.marginSM} style={{ minWidth: 220 }}>
      {compact && viewSelect}
      <Checkbox
        checked={onlyStartedByMe}
        onChange={(e) => onOnlyStartedByMeChange(e.target.checked)}
      >
        {uiText('Only sessions I started')}
      </Checkbox>
    </Flex>
  );
  const filtersButton = (
    <Badge count={activeFilters} size="small">
      <Button
        icon={<FilterOutlined />}
        aria-label={uiText('Filters')}
        onClick={compact ? () => setFiltersOpen(true) : undefined}
      >
        {!compact && uiText('Filters')}
      </Button>
    </Badge>
  );

  return (
    <HomeSection
      id="mywork"
      title={uiText('My work')}
      extra={<HomeLink onClick={onSeeAll}>{uiText('See all sessions')}</HomeLink>}
    >
      {!hydrated && recent.length === 0 && running.length === 0 ? (
        <HomeSkeleton rows={6} />
      ) : (
        <HomeCard>
          <Flex
            align="center"
            gap={token.marginXS}
            data-home-toolbar
            style={{
              padding: `${token.paddingXS}px ${token.paddingSM}px`,
              borderBottom: homeDivider(token),
            }}
          >
            <Segmented<MyWorkTab>
              value={tab}
              onChange={onTabChange}
              style={{ flex: '0 0 auto' }}
              options={[
                { value: 'recent', label: uiText('Recent') },
                {
                  value: 'running',
                  label:
                    hydrated && runningCount
                      ? uiText('Running {0}', formatCount(runningCount, truncated))
                      : uiText('Running'),
                },
              ]}
            />
            <Input
              allowClear
              value={query}
              onChange={(e) => onQueryChange(e.target.value)}
              prefix={<SearchOutlined style={{ color: token.colorTextTertiary }} />}
              placeholder={
                compact ? uiText('Filter') : uiText('Filter by title, branch, assistant or board')
              }
              aria-label={uiText('Filter sessions')}
              style={{ flex: 1, minWidth: 0 }}
            />
            {!compact && viewSelect}
            {compact ? (
              filtersButton
            ) : (
              <Popover trigger="click" placement="bottomRight" content={filters}>
                {filtersButton}
              </Popover>
            )}
          </Flex>
          {compact && (
            <HomeSheet
              open={filtersOpen}
              title={uiText('Filters')}
              onClose={() => setFiltersOpen(false)}
            >
              {filters}
            </HomeSheet>
          )}
          {sessions.length === 0 ? (
            <Typography.Text
              type="secondary"
              style={{ display: 'block', padding: token.paddingSM }}
            >
              {empty}
            </Typography.Text>
          ) : grouped ? (
            groups.map(({ boardId, branches }) => (
              <div key={boardId}>
                <div
                  style={{
                    background: token.colorFillQuaternary,
                    borderBottom: homeDivider(token),
                  }}
                >
                  <BoardGroupHeader boardId={boardId || undefined} onOpenBoard={onOpenBoard} />
                </div>
                {branches.map(({ branchId, sessions: items, redundant }) => (
                  <div key={branchId}>
                    {!redundant && (
                      <Flex
                        align="center"
                        gap={token.marginXS}
                        style={{
                          padding: `${token.paddingXXS}px ${token.paddingSM}px`,
                          paddingInlineStart:
                            token.paddingSM + (compact ? 0 : homeGroupIndent(token)),
                        }}
                      >
                        <HomeContext branchId={branchId} showBoard={false} />
                        {items.length > 1 && (
                          <Typography.Text type="secondary" style={{ fontSize: token.fontSizeSM }}>
                            {uiCount('session', items.length)}
                          </Typography.Text>
                        )}
                      </Flex>
                    )}
                    <HomeList
                      items={items}
                      itemKey={(session) => session.session_id}
                      renderItem={(session) => (
                        <HomeSessionRow
                          session={session}
                          showContext={false}
                          showLogo={showLogo}
                          indent={
                            compact
                              ? token.paddingSM
                              : redundant
                                ? homeGroupIndent(token)
                                : homeNestedIndent(token)
                          }
                          onOpen={onOpenSession}
                        />
                      )}
                    />
                  </div>
                ))}
              </div>
            ))
          ) : (
            <HomeList
              items={sessions}
              itemKey={(session) => session.session_id}
              renderItem={(session) => (
                <HomeSessionRow session={session} showLogo={showLogo} onOpen={onOpenSession} />
              )}
            />
          )}
          {total > sessions.length && (
            <HomeShowMore
              label={uiText('Show {0} more', Math.min(total - sessions.length, MY_WORK_PAGE))}
              onClick={onShowMore}
            />
          )}
        </HomeCard>
      )}
    </HomeSection>
  );
});
