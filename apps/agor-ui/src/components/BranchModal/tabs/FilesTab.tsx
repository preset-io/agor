import type {
  AgorClient,
  Branch,
  FileDetail,
  FileListItem,
  GitFileStatusSource,
} from '@agor-live/client';
import { ReloadOutlined } from '@ant-design/icons';
import { Alert, Button, Space, Tabs } from 'antd';
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { uiLocale, uiText } from '../../../i18n';
import { formatActionError } from '../../../utils/connectionErrors';
import { useThemedMessage } from '../../../utils/message';
import { CodePreviewModal } from '../../CodePreviewModal/CodePreviewModal';
import type { FileItem } from '../../FileCollection/FileCollection';
import { FileCollection } from '../../FileCollection/FileCollection';

const MAX_FILES = 50000;

interface FilesTabProps {
  branch: Branch;
  client: AgorClient | null;
}

const FilesTabInner: React.FC<FilesTabProps> = ({ branch, client }) => {
  const [files, setFiles] = useState<FileListItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const fileRequestIdRef = useRef(0);
  const detailRequestIdRef = useRef(0);

  // Modal state
  const [selectedFile, setSelectedFile] = useState<FileDetail | null>(null);
  const [modalOpen, setModalOpen] = useState(false);
  const [loadingDetail, setLoadingDetail] = useState(false);

  // Store client and branch_id in refs to keep callbacks stable
  const clientRef = useRef(client);
  clientRef.current = client;

  const branchIdRef = useRef(branch.branch_id);
  branchIdRef.current = branch.branch_id;

  const { showLoading, showSuccess, showError, showInfo } = useThemedMessage();

  // The endpoint reads the worktree and git status on every request, so the
  // same operation handles both the initial load and an in-place refresh.
  const fetchFiles = useCallback(
    async (initialLoad = false) => {
      const requestId = ++fileRequestIdRef.current;

      if (!client) {
        setLoading(false);
        setRefreshing(false);
        return;
      }

      if (initialLoad) {
        setLoading(true);
      } else {
        setRefreshing(true);
      }
      setError(null);

      try {
        const data = await client.service('file').findAll({
          query: { branch_id: branch.branch_id },
        });

        if (fileRequestIdRef.current === requestId) {
          setFiles(data as FileListItem[]);
        }
      } catch (err) {
        console.error('Failed to fetch files:', err);
        if (fileRequestIdRef.current === requestId) {
          setError(err instanceof Error ? err.message : String(err));
        }
      } finally {
        if (fileRequestIdRef.current === requestId) {
          setLoading(false);
          setRefreshing(false);
        }
      }
    },
    [client, branch.branch_id]
  );

  // Fetch files when tab is opened or switches to a different branch.
  useEffect(() => {
    setSelectedFile(null);
    setModalOpen(false);
    setLoadingDetail(false);
    void fetchFiles(true);

    return () => {
      // Ignore a response from a branch that is no longer being displayed.
      fileRequestIdRef.current += 1;
      detailRequestIdRef.current += 1;
    };
  }, [fetchFiles]);

  const handleRefresh = useCallback(() => {
    void fetchFiles();
  }, [fetchFiles]);

  // Download file (handles both UTF-8 text and base64 binary)
  const downloadFile = useCallback(
    async (file: FileItem) => {
      const currentClient = clientRef.current;
      if (!currentClient) return;

      if (file.gitStatus === 'deleted') {
        showInfo(uiText("This file was deleted, so there's nothing to open."));
        return;
      }

      try {
        showLoading(uiText('Downloading file…'), { key: 'download' });

        const detail = (await currentClient.service('file').get(file.path, {
          query: { branch_id: branchIdRef.current },
        })) as FileDetail;

        // Decode content based on encoding
        let blob: Blob;
        const mimeType = 'mimeType' in file ? file.mimeType : undefined;

        if (detail.encoding === 'base64') {
          // Binary file: decode base64 to binary
          const binaryString = atob(detail.content);
          const bytes = new Uint8Array(binaryString.length);
          for (let i = 0; i < binaryString.length; i++) {
            bytes[i] = binaryString.charCodeAt(i);
          }
          blob = new Blob([bytes], {
            type: mimeType || 'application/octet-stream',
          });
        } else {
          // Text file: use UTF-8 string directly
          blob = new Blob([detail.content], {
            type: mimeType || 'text/plain',
          });
        }

        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = file.path.split('/').pop() || 'download';
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        URL.revokeObjectURL(url);

        showSuccess(uiText('File downloaded.'), { key: 'download' });
      } catch (err) {
        showError(formatActionError(uiText('download the file'), err, { idempotent: true }), {
          key: 'download',
        });
      }
    },
    [showLoading, showSuccess, showError, showInfo]
  );

  // Handle file click - preview text files or download others - stable callback
  const handleFileClick = useCallback(
    async (file: FileItem, gitStatusSource: GitFileStatusSource = 'combined') => {
      const currentClient = clientRef.current;
      if (!currentClient) return;

      // If text file under size limit, preview in modal
      if (gitStatusSource !== 'combined' || (file.isText && file.size <= 1024 * 1024)) {
        const requestId = ++detailRequestIdRef.current;
        try {
          setSelectedFile(null);
          setLoadingDetail(true);
          setModalOpen(true);

          // Fetch full file detail with content
          const detail = await currentClient.service('file').get(file.path, {
            query: {
              branch_id: branchIdRef.current,
              git_status_source: gitStatusSource,
            },
          });

          if (detailRequestIdRef.current === requestId) setSelectedFile(detail as FileDetail);
        } catch (err) {
          if (detailRequestIdRef.current === requestId) {
            showError(formatActionError(uiText('open the file'), err, { idempotent: true }));
            setModalOpen(false);
          }
        } finally {
          if (detailRequestIdRef.current === requestId) setLoadingDetail(false);
        }
      } else {
        // Download file directly
        downloadFile(file);
      }
    },
    [downloadFile, showError]
  );

  const handleWorkingTreeFileClick = useCallback(
    (file: FileItem) => handleFileClick(file, 'workingTree'),
    [handleFileClick]
  );
  const handleStagedFileClick = useCallback(
    (file: FileItem) => handleFileClick(file, 'staged'),
    [handleFileClick]
  );

  // Handle modal close - stable callback
  const handleModalClose = useCallback(() => {
    detailRequestIdRef.current += 1;
    setModalOpen(false);
    setSelectedFile(null);
  }, []);

  const isTruncated = files.length >= MAX_FILES;
  const visibleFiles = useMemo(
    // Deleted entries are synthesized by the executor for source-control
    // views; the regular file browser mirrors the actual worktree instead.
    () => files.filter((file) => file.gitStatus !== 'deleted'),
    [files]
  );
  const workingTreeChanges = useMemo(
    () =>
      files.filter((file) => file.gitWorkingTreeStatus && file.gitWorkingTreeStatus !== 'ignored'),
    [files]
  );
  const stagedChanges = useMemo(
    () => files.filter((file) => file.gitStagedStatus !== undefined),
    [files]
  );

  return (
    <div style={{ width: '100%', maxHeight: '70vh', overflowY: 'auto' }}>
      <Space orientation="vertical" size="large" style={{ width: '100%' }}>
        {isTruncated && (
          <Alert
            type="warning"
            title={uiText('Woah! Big repo alert!')}
            description={uiText(
              'Only {0} files were loaded to prevent your browser from crashing. Use git/IDE for full repo browsing.',
              MAX_FILES.toLocaleString(uiLocale)
            )}
            showIcon
          />
        )}

        {!isTruncated && files.length > 10000 && (
          <Alert
            type="info"
            title={uiText(
              'Large repository: {0} files loaded.',
              files.length.toLocaleString(uiLocale)
            )}
            description={uiText('Use search to find files quickly.')}
            showIcon
          />
        )}

        {error && <Alert title={uiText('Error')} description={error} type="error" showIcon />}

        <Tabs
          destroyOnHidden
          tabBarStyle={{ marginInline: 24 }}
          tabBarExtraContent={
            <Button
              icon={<ReloadOutlined />}
              aria-label={uiText('Refresh files')}
              loading={refreshing}
              disabled={!client || loading}
              onClick={handleRefresh}
            >
              {uiText('Refresh')}
            </Button>
          }
          items={[
            {
              key: 'all-files',
              label: uiText('All files'),
              children: (
                <FileCollection
                  files={visibleFiles}
                  loading={loading}
                  onFileClick={handleFileClick}
                  onDownload={downloadFile}
                  emptyMessage={uiText('No files found in branch')}
                />
              ),
            },
            {
              key: 'changes',
              label: uiText('Changes ({0})', workingTreeChanges.length),
              children: (
                <FileCollection
                  files={workingTreeChanges}
                  loading={loading}
                  onFileClick={handleWorkingTreeFileClick}
                  emptyMessage={uiText('No unstaged changes')}
                  gitStatusSource="workingTree"
                />
              ),
            },
            {
              key: 'staged-changes',
              label: uiText('Staged changes ({0})', stagedChanges.length),
              children: (
                <FileCollection
                  files={stagedChanges}
                  loading={loading}
                  onFileClick={handleStagedFileClick}
                  emptyMessage={uiText('No staged changes')}
                  gitStatusSource="staged"
                />
              ),
            },
          ]}
        />

        <CodePreviewModal
          file={selectedFile}
          open={modalOpen}
          onClose={handleModalClose}
          loading={loadingDetail}
        />
      </Space>
    </div>
  );
};

// Memoize FilesTab to prevent re-renders when parent re-renders with same branch
export const FilesTab = memo(FilesTabInner);
