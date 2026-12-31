import type { Branch } from '@agor-live/client';
import { Alert, Popconfirm, Typography } from 'antd';
import type { ReactNode } from 'react';
import { uiText } from '../../i18n';

interface DeleteBranchPopconfirmProps {
  branch: Branch;
  sessionCount?: number;
  onConfirm: (deleteFromFilesystem: boolean) => void;
  children: ReactNode;
}

export const DeleteBranchPopconfirm: React.FC<DeleteBranchPopconfirmProps> = ({
  branch,
  sessionCount = 0,
  onConfirm,
  children,
}) => {
  const handleConfirm = (e?: React.MouseEvent<HTMLElement>) => {
    e?.stopPropagation();
    onConfirm(true);
  };

  const handleCancel = (e?: React.MouseEvent<HTMLElement>) => {
    e?.stopPropagation();
  };

  return (
    <Popconfirm
      title={uiText('Delete branch?')}
      overlayStyle={{ maxWidth: 500 }}
      onCancel={handleCancel}
      description={
        <div style={{ width: '100%' }}>
          <p>
            {uiText('Are you sure you want to delete branch "')}
            {branch.name}"?
          </p>
          {sessionCount > 0 && (
            <Alert
              title={uiText('Note: This will also delete {0} related session(s)', sessionCount)}
              type="warning"
              showIcon
              style={{ marginBottom: 12 }}
            />
          )}
          <p>
            {uiText(
              'Irreversibly removes the workspace, branch SDK home, and owned conversations and data. Shared resources and remote Git history are retained. Partial failures remain visible on the branch.'
            )}
          </p>
          <div style={{ marginTop: 4, marginBottom: 0 }}>
            <Typography.Text type="secondary">{uiText('Path:')} </Typography.Text>
            <Typography.Text code copyable style={{ fontSize: 11 }}>
              {branch.path}
            </Typography.Text>
          </div>
        </div>
      }
      onConfirm={handleConfirm}
      okText={uiText('Delete')}
      cancelText={uiText('Cancel')}
      okButtonProps={{ danger: true }}
    >
      {children}
    </Popconfirm>
  );
};
