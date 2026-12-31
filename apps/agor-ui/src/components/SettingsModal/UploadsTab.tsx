import { resolveUploadServeType } from '@agor/core/types';
import { DeleteOutlined, DownloadOutlined, EyeOutlined } from '@ant-design/icons';
import { Button, Empty, Popconfirm, Space, Table, Tooltip, Typography } from 'antd';
import { useCallback, useEffect, useLayoutEffect, useState } from 'react';
import { getDaemonUrl } from '../../config/daemon';
import { useAuthorityOperationGuard } from '../../hooks/useAuthorityOperationGuard';
import { uiFixed, uiLocale, uiText } from '../../i18n';
import { getAuthHeaders } from '../../utils/authHeaders';
import {
  type ActionErrorCopy,
  describeActionError,
  formatActionError,
} from '../../utils/connectionErrors';
import { useThemedMessage } from '../../utils/message';
import { openUploadBlob, uploadHttpError } from '../../utils/uploadBlob';
import { ActionErrorNotice } from '../CompactNotice';
import { SettingsActionGroup } from './SettingsActionGroup';

interface UploadRow {
  ref: string;
  displayName: string;
  mimeType: string;
  size: number;
  provenance: string;
  createdAt: string;
  expiresAt: string | null;
}

function humanBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${uiFixed(bytes / 1024, 1)} KiB`;
  return `${uiFixed(bytes / 1024 / 1024, 1)} MiB`;
}

function uploadsUrl(path = ''): string {
  return `${getDaemonUrl().replace(/\/$/, '')}/uploads${path}`;
}

async function fetchContent(upload: UploadRow): Promise<Blob> {
  const response = await fetch(uploadsUrl(`/${encodeURIComponent(upload.ref)}/content`), {
    headers: getAuthHeaders(),
  });
  if (!response.ok) throw uploadHttpError(response);
  return response.blob();
}

export function UploadsTab({
  identityKey,
  operationScope,
}: {
  identityKey: string | null;
  operationScope: readonly unknown[] | null;
}) {
  const { showError } = useThemedMessage();
  const [uploads, setUploads] = useState<UploadRow[]>([]);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<ActionErrorCopy | null>(null);
  const operationGuard = useAuthorityOperationGuard(operationScope);

  // biome-ignore lint/correctness/useExhaustiveDependencies: authorityKey intentionally erases the caller-private list
  useLayoutEffect(() => {
    setUploads([]);
    setLoading(false);
    setLoadError(null);
  }, [identityKey]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: operationScope intentionally releases stale generation-owned UI locks
  useLayoutEffect(() => {
    setLoading(false);
  }, [operationScope]);

  const refresh = useCallback(async () => {
    const operation = operationGuard.begin();
    if (!operation.isCurrent()) return;
    setLoading(true);
    setLoadError(null);
    try {
      const response = await fetch(uploadsUrl(), { headers: getAuthHeaders() });
      if (!operation.isCurrent()) return;
      if (!response.ok) throw uploadHttpError(response);
      const body = (await response.json()) as { uploads?: UploadRow[] };
      if (!operation.isCurrent()) return;
      setUploads([...(body.uploads ?? [])].sort((a, b) => b.createdAt.localeCompare(a.createdAt)));
    } catch (error) {
      if (!operation.isCurrent()) return;
      setLoadError(describeActionError(uiText('load uploads'), error, { idempotent: true }));
    } finally {
      if (operation.isCurrent()) setLoading(false);
    }
  }, [operationGuard]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const openBlob = async (upload: UploadRow, download: boolean) => {
    const operation = operationGuard.begin();
    if (!operation.isCurrent()) return;
    try {
      const blob = await fetchContent(upload);
      if (!operation.isCurrent()) return;
      openUploadBlob(blob, upload.displayName, download);
    } catch (error) {
      if (!operation.isCurrent()) return;
      showError(formatActionError(uiText('open the upload'), error, { idempotent: true }));
    }
  };

  const remove = async (upload: UploadRow) => {
    const operation = operationGuard.begin();
    if (!operation.isCurrent()) return;
    try {
      const response = await fetch(uploadsUrl(`/${encodeURIComponent(upload.ref)}`), {
        method: 'DELETE',
        headers: getAuthHeaders(),
      });
      if (!operation.isCurrent()) return;
      if (!response.ok) throw uploadHttpError(response);
      setUploads((current) => current.filter((item) => item.ref !== upload.ref));
    } catch (error) {
      if (!operation.isCurrent()) return;
      showError(formatActionError(uiText('delete the upload'), error, { idempotent: true }));
    }
  };

  const rename = async (upload: UploadRow, displayName: string) => {
    const operation = operationGuard.begin();
    if (!operation.isCurrent()) return;
    try {
      const response = await fetch(uploadsUrl(`/${encodeURIComponent(upload.ref)}`), {
        method: 'PATCH',
        headers: { ...getAuthHeaders(), 'Content-Type': 'application/json' },
        body: JSON.stringify({ displayName }),
      });
      if (!operation.isCurrent()) return;
      if (!response.ok) throw uploadHttpError(response);
      setUploads((current) =>
        current.map((item) => (item.ref === upload.ref ? { ...item, displayName } : item))
      );
    } catch (error) {
      if (!operation.isCurrent()) return;
      showError(formatActionError(uiText('rename the upload'), error, { idempotent: true }));
    }
  };

  return (
    <>
      <Typography.Paragraph type="secondary">
        {uiText(
          'Uploads are immutable and expire after the configured retention period. Preview loads the original file; Agor does not generate thumbnails.'
        )}
      </Typography.Paragraph>
      {loadError && (
        <ActionErrorNotice
          error={loadError}
          action={{ label: uiText('Try again'), onClick: () => void refresh() }}
          style={{ marginBottom: 12 }}
        />
      )}
      <Table
        rowKey="ref"
        size="small"
        loading={loading}
        dataSource={uploads}
        locale={{ emptyText: loadError ? null : <Empty description={uiText('No uploads')} /> }}
        pagination={{ pageSize: 25, showSizeChanger: false }}
        columns={[
          {
            title: uiText('File'),
            dataIndex: 'displayName',
            render: (name: string, row) => (
              <Typography.Text editable={{ onChange: (value) => void rename(row, value) }}>
                {name}
              </Typography.Text>
            ),
          },
          { title: uiText('Size'), dataIndex: 'size', render: humanBytes },
          {
            title: uiText('Uploaded'),
            dataIndex: 'createdAt',
            defaultSortOrder: 'descend',
            sorter: (a, b) => a.createdAt.localeCompare(b.createdAt),
            render: (value: string, row) => (
              <Tooltip
                title={
                  <Space orientation="vertical" size={0}>
                    <span>
                      {uiText('Uploaded:')} {new Date(value).toLocaleString(uiLocale)}
                    </span>
                    <span>
                      {uiText('Expires:')}{' '}
                      {row.expiresAt
                        ? new Date(row.expiresAt).toLocaleString(uiLocale)
                        : uiText('Never')}
                    </span>
                    <span>
                      {uiText('Type:')} {row.mimeType}
                    </span>
                    <span>
                      {uiText('Source:')} {row.provenance}
                    </span>
                  </Space>
                }
              >
                <Typography.Text>{new Date(value).toLocaleDateString(uiLocale)}</Typography.Text>
              </Tooltip>
            ),
          },
          {
            title: '',
            key: 'actions',
            render: (_, row) => (
              <SettingsActionGroup>
                {resolveUploadServeType(row.mimeType).inline && (
                  <Tooltip title={uiText('Preview upload')}>
                    <Button
                      type="text"
                      size="small"
                      aria-label={uiText('Preview {0}', row.displayName)}
                      icon={<EyeOutlined />}
                      onClick={() => void openBlob(row, false)}
                    />
                  </Tooltip>
                )}
                <Tooltip title={uiText('Download upload')}>
                  <Button
                    type="text"
                    size="small"
                    aria-label={uiText('Download {0}', row.displayName)}
                    icon={<DownloadOutlined />}
                    onClick={() => void openBlob(row, true)}
                  />
                </Tooltip>
                <Popconfirm
                  title={uiText('Delete this upload?')}
                  description={uiText('Conversation history will show it as unavailable.')}
                  onConfirm={() => void remove(row)}
                >
                  <Tooltip title={uiText('Delete upload')}>
                    <Button
                      type="text"
                      danger
                      size="small"
                      aria-label={uiText('Delete {0}', row.displayName)}
                      icon={<DeleteOutlined />}
                    />
                  </Tooltip>
                </Popconfirm>
              </SettingsActionGroup>
            ),
          },
        ]}
        scroll={{ x: 640 }}
      />
    </>
  );
}
