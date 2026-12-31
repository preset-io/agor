import type { DirectoryUser, Session, Task } from '@agor-live/client';
import {
  BranchesOutlined,
  CloseOutlined,
  DragOutlined,
  EditOutlined,
  ExpandOutlined,
  ForkOutlined,
  PlusCircleOutlined,
  PushpinFilled,
  SettingOutlined,
} from '@ant-design/icons';
import { App, Button, Card, Collapse, Space, Typography } from 'antd';
import { useConnectionDisabled } from '../../contexts/ConnectionContext';
import { uiCount, uiText } from '../../i18n';
import { parseGitStateSha } from '../../utils/gitState';
import {
  REACT_FLOW_DRAG_HANDLE_CLASS,
  REACT_FLOW_NO_DRAG_CLASS,
} from '../../utils/reactFlowDragClasses';
import { getSessionDisplayTitle, getSessionTitleStyles } from '../../utils/sessionTitle';
import { CreatedByTag } from '../metadata';
import { Tag } from '../Tag';
import TaskListItem from '../TaskListItem';
import { TaskStatusIcon } from '../TaskStatusIcon';
import { ToolIcon } from '../ToolIcon';

const SESSION_CARD_MAX_WIDTH = 560;

interface SessionCardProps {
  session: Session;
  tasks?: Task[]; // Optional snapshot passed by parent
  userById: Map<string, DirectoryUser>;
  currentUserId?: string;
  onTaskClick?: (taskId: string) => void;
  onSessionClick?: () => void;
  onDelete?: (sessionId: string) => void;
  onOpenSettings?: (sessionId: string) => void;
  onUnpin?: (sessionId: string) => void;
  isPinned?: boolean;
  zoneName?: string;
  zoneColor?: string;
  defaultExpanded?: boolean;
}

const SessionCard = ({
  session,
  tasks = [], // Default empty snapshot
  userById,
  currentUserId,
  onTaskClick,
  onSessionClick,
  onDelete,
  onOpenSettings,
  onUnpin,
  isPinned = false,
  zoneName,
  zoneColor,
  defaultExpanded = true,
}: SessionCardProps) => {
  const { modal } = App.useApp();
  const connectionDisabled = useConnectionDisabled();

  const handleDelete = () => {
    modal.confirm({
      title: uiText('Delete Session'),
      content: uiText(
        'Are you sure you want to delete this session? This action cannot be undone.'
      ),
      okText: uiText('Delete'),
      okType: 'danger',
      cancelText: uiText('Cancel'),
      onOk: () => {
        onDelete?.(session.session_id);
      },
    });
  };

  // Show last 5 tasks (oldest to newest)
  const visibleTasks = tasks.slice(-5);
  const hiddenTaskCount = tasks.length - visibleTasks.length;

  const isForked = !!session.genealogy.forked_from_session_id;
  const isSpawned = !!session.genealogy.parent_session_id;

  const latestGitState = tasks.at(-1)?.git_state;
  const hasCompleteEndSnapshot = !!latestGitState?.ref_at_end && !!latestGitState.sha_at_end;
  const latestRef = hasCompleteEndSnapshot
    ? latestGitState.ref_at_end
    : latestGitState?.ref_at_start;
  const latestSha = hasCompleteEndSnapshot
    ? latestGitState.sha_at_end
    : latestGitState?.sha_at_start;
  const { cleanSha, isDirty } = parseGitStateSha(latestSha);

  // Task list collapse header (just the "Tasks" label)
  const taskListHeader = (
    <div
      style={{
        display: 'flex',
        justifyContent: 'space-between',
        alignItems: 'center',
        width: '100%',
      }}
    >
      <Typography.Text strong>{uiText('Tasks')}</Typography.Text>
      {tasks.length > 5 && (
        <Typography.Text type="secondary" style={{ fontSize: 12 }}>
          {uiText('(showing latest 5 of')} {tasks.length})
        </Typography.Text>
      )}
    </div>
  );

  // Task list content (collapsible)
  const taskListContent = (
    <div>
      {hiddenTaskCount > 0 && (
        <div style={{ marginBottom: 8 }}>
          <Button
            type="text"
            icon={<PlusCircleOutlined />}
            size="small"
            onClick={(e) => {
              e.stopPropagation();
              onSessionClick?.();
            }}
          >
            {uiText('See')} {uiCount('more task', hiddenTaskCount)}
          </Button>
        </div>
      )}

      {visibleTasks.map((task) => (
        <TaskListItem key={task.task_id} task={task} onClick={() => onTaskClick?.(task.task_id)} />
      ))}
    </div>
  );

  return (
    <Card
      style={{
        maxWidth: SESSION_CARD_MAX_WIDTH,
        ...(isPinned && zoneColor ? { borderColor: zoneColor, borderWidth: 1 } : {}),
      }}
      styles={{
        body: { padding: 16 },
      }}
    >
      {/* Session header — full-width drag handle */}
      <div
        className={REACT_FLOW_DRAG_HANDLE_CLASS}
        style={{
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          marginBottom: 12,
        }}
      >
        <Space size={8} align="center">
          <div
            className={REACT_FLOW_DRAG_HANDLE_CLASS}
            style={{ display: 'flex', alignItems: 'center' }}
          >
            <ToolIcon tool={session.agentic_tool} size={32} />
          </div>
          <Typography.Text strong>{session.agentic_tool}</Typography.Text>
          <TaskStatusIcon status={session.status} size={16} />
        </Space>

        <Space size={4}>
          <div className={REACT_FLOW_NO_DRAG_CLASS}>
            {isForked && session.fork_origin === 'btw' ? (
              <Tag icon={<ForkOutlined />} color="orange">
                BTW
              </Tag>
            ) : isForked ? (
              <Tag icon={<ForkOutlined />} color="cyan">
                {uiText('FORK')}
              </Tag>
            ) : null}
            {isSpawned && (
              <Tag icon={<BranchesOutlined />} color="purple">
                {uiText('SPAWN')}
              </Tag>
            )}
            {isPinned && zoneName && (
              <Tag
                icon={<PushpinFilled />}
                color="blue"
                onClick={(e) => {
                  e.stopPropagation();
                  onUnpin?.(session.session_id);
                }}
                style={{ cursor: 'pointer' }}
                title={uiText('Pinned to {0} (click to unpin)', zoneName)}
              >
                {zoneName}
              </Tag>
            )}
          </div>
          <Button
            type="text"
            icon={<DragOutlined style={{ fontSize: 16 }} />}
            className={REACT_FLOW_DRAG_HANDLE_CLASS}
            title={uiText('Drag to reposition')}
            style={{ cursor: 'grab', padding: '4px 8px' }}
          />
          <div className={REACT_FLOW_NO_DRAG_CLASS}>
            {onSessionClick && (
              <Button
                type="text"
                size="small"
                icon={<ExpandOutlined />}
                onClick={(e) => {
                  e.stopPropagation();
                  onSessionClick();
                }}
                title={uiText('Open in drawer')}
              />
            )}
            {onOpenSettings && (
              <Button
                type="text"
                size="small"
                icon={<SettingOutlined />}
                onClick={(e) => {
                  e.stopPropagation();
                  onOpenSettings(session.session_id);
                }}
                title={uiText('Session settings')}
              />
            )}
            {onDelete && (
              <Button
                type="text"
                size="small"
                icon={<CloseOutlined />}
                disabled={connectionDisabled}
                onClick={(e) => {
                  e.stopPropagation();
                  handleDelete();
                }}
                title={uiText('Delete session')}
                danger
              />
            )}
          </div>
        </Space>
      </div>

      {/* Session metadata */}
      <div className={REACT_FLOW_NO_DRAG_CLASS}>
        {/* Title/Description */}
        {(session.title || session.description) && (
          <Typography.Text
            strong
            style={{
              fontSize: 16,
              marginBottom: 8,
              ...getSessionTitleStyles(2),
            }}
          >
            {getSessionDisplayTitle(session)}
          </Typography.Text>
        )}

        {/* Created By Tag */}
        {session.created_by && (
          <div style={{ marginBottom: 8 }}>
            <CreatedByTag
              createdBy={session.created_by}
              currentUserId={currentUserId}
              userById={userById}
              prefix={uiText('Created by')}
            />
          </div>
        )}

        {/* Latest task Git state */}
        {latestGitState && latestSha && latestSha !== 'unknown' && (
          <div style={{ marginBottom: 8 }}>
            <Space size={4}>
              <Typography.Text type="secondary">
                📍 {latestRef} @ {cleanSha.substring(0, 7)}
              </Typography.Text>
              {isDirty && (
                <Tag icon={<EditOutlined />} color="orange" style={{ fontSize: 11 }}>
                  {uiText('uncommitted')}
                </Tag>
              )}
            </Space>
          </div>
        )}

        {/* Concepts - TODO: Re-implement with contextFiles */}
        {/* {session.contextFiles && session.contextFiles.length > 0 && (
          <div style={{ marginBottom: 12 }}>
            <Space size={4} wrap>
              <Typography.Text type="secondary">📦</Typography.Text>
              {session.contextFiles.map((file) => (
                <Tag key={file} color="geekblue">
                  {file}
                </Tag>
              ))}
            </Space>
          </div>
        )} */}
      </div>

      {/* Tasks - collapsible */}
      <div className={REACT_FLOW_NO_DRAG_CLASS}>
        <Collapse
          defaultActiveKey={defaultExpanded ? ['tasks'] : []}
          items={[
            {
              key: 'tasks',
              label: taskListHeader,
              children: taskListContent,
            },
          ]}
          ghost
          style={{ marginTop: 8 }}
        />

        {/* Footer spacer */}
        <div style={{ marginTop: 12 }} />
      </div>
    </Card>
  );
};

export default SessionCard;
