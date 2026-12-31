import type { Task } from '@agor-live/client';
import {
  EditOutlined,
  FileTextOutlined,
  GithubOutlined,
  MessageOutlined,
  ToolOutlined,
} from '@ant-design/icons';
import { Space, Tooltip, Typography, theme } from 'antd';
import { uiText } from '../../i18n';
import { parseGitStateSha } from '../../utils/gitState';
import { Tag } from '../Tag';
import { TaskStatusIcon } from '../TaskStatusIcon';

const { useToken } = theme;

const TRUNCATION_LENGTH = 120;

interface TaskListItemProps {
  task: Task;
  onClick?: () => void;
  compact?: boolean;
}

const TaskListItem = ({ task, onClick, compact = false }: TaskListItemProps) => {
  const { token } = useToken();

  const messageCount = task.message_range.end_index - task.message_range.start_index + 1;
  const hasReport = !!task.report;

  // Git state transition tracking
  const shaAtStart = task.git_state.sha_at_start;
  const shaAtEnd = task.git_state.sha_at_end;
  const hasTransition = shaAtEnd && shaAtEnd !== 'unknown' && shaAtEnd !== shaAtStart;

  // Prefer end-state SHA when available, fall back to start
  const displaySha = shaAtEnd && shaAtEnd !== 'unknown' ? shaAtEnd : shaAtStart;
  const { cleanSha, isDirty } = parseGitStateSha(displaySha);

  // Truncate prompt if too long
  const description = task.full_prompt || uiText('Untitled task');
  const isTruncated = description.length > TRUNCATION_LENGTH;
  const displayDescription = isTruncated
    ? `${description.substring(0, TRUNCATION_LENGTH)}...`
    : description;

  return (
    <div
      onClick={onClick}
      style={{
        cursor: 'pointer',
        padding: compact ? '4px 8px' : '8px 12px',
        borderRadius: token.borderRadius,
      }}
    >
      <div style={{ width: '100%' }}>
        <div style={{ marginBottom: 4 }}>
          <Space size={8}>
            <Tooltip title={<div style={{ whiteSpace: 'pre-wrap' }}>{task.full_prompt}</div>}>
              <span>
                <TaskStatusIcon status={task.status} size={16} />
              </span>
            </Tooltip>
            <Typography.Text style={{ fontSize: compact ? 13 : 14, fontWeight: 500 }}>
              {displayDescription}
            </Typography.Text>
          </Space>
        </div>

        <div style={{ marginLeft: compact ? 20 : 24 }}>
          <Space size={4} wrap>
            <Tag icon={<MessageOutlined />} color="default">
              {messageCount}
            </Tag>
            {task.recorded_tool_count != null && (
              <Tag icon={<ToolOutlined />} color="default">
                {task.recorded_tool_count}
              </Tag>
            )}
            {hasReport && (
              <Tag icon={<FileTextOutlined />} color="blue">
                {uiText('report')}
              </Tag>
            )}
            {!compact && cleanSha && (
              <Tooltip
                title={
                  hasTransition
                    ? uiText('Git state changed during task')
                    : isDirty
                      ? uiText('Uncommitted changes')
                      : uiText('Clean git state')
                }
              >
                <span>
                  <Tag icon={<GithubOutlined />} color={isDirty ? 'orange' : 'purple'}>
                    <Space size={4}>
                      <Typography.Text style={{ fontSize: 11, fontFamily: 'monospace' }}>
                        {hasTransition && '→ '}
                        {cleanSha.substring(0, 7)}
                      </Typography.Text>
                      {isDirty && <EditOutlined style={{ fontSize: 10 }} />}
                    </Space>
                  </Tag>
                </span>
              </Tooltip>
            )}
          </Space>
        </div>
      </div>
    </div>
  );
};

export default TaskListItem;
