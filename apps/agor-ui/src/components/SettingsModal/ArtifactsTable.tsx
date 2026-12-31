import type {
  AgorClient,
  Artifact,
  ArtifactID,
  Board,
  Branch,
  DirectoryUser,
} from '@agor-live/client';
import { artifactFullscreenPath, shortId } from '@agor-live/client';
import { AimOutlined, DeleteOutlined, EditOutlined, ExportOutlined } from '@ant-design/icons';
import {
  Badge,
  Button,
  Empty,
  Form,
  Input,
  Popconfirm,
  Select,
  Tag,
  Tooltip,
  Typography,
} from 'antd';
import type { CSSProperties } from 'react';
import { useCallback, useMemo, useState } from 'react';
import { mapToArray, mapToSortedArray } from '@/utils/mapHelpers';
import { filterBySettingsSearch } from '@/utils/settingsSearch';
import { uiRouteHref } from '@/utils/uiRoutes';
import { useAppNavigation } from '../../hooks/useAppNavigation';
import { useEnsureBranches } from '../../hooks/useEnsureRows';
import { uiLocale, uiText } from '../../i18n';
import { boardSelectFilter, boardSelectOptions, getBoardEmoji } from '../BoardTile';
import { HighlightMatch } from '../HighlightMatch';
import { ResponsiveSettingsHeader } from './ResponsiveSettingsHeader';
import { ResponsiveTable } from './ResponsiveTable';
import { SettingsActionGroup } from './SettingsActionGroup';
import { DrillInFrame, useDrillFormDraft, useSettingsDrill } from './SettingsDrill';
import { SettingsIdentity } from './SettingsIdentity';

interface ArtifactsTableProps {
  client?: AgorClient | null;
  artifactById: Map<string, Artifact>;
  branchById: Map<string, Branch>;
  boardById: Map<string, Board>;
  userById: Map<string, DirectoryUser>;
  onUpdate?: (artifactId: string, updates: Partial<Artifact>) => void;
  onDelete?: (artifactId: string) => void;
  /** Close the parent Settings modal so the canvas isn't obscured by it
   *  after recenter. Wired by SettingsModal. */
  onClose?: () => void;
}

const templateColors: Record<string, string> = {
  static: 'default',
  react: 'cyan',
  'react-ts': 'blue',
  vanilla: 'green',
  'vanilla-ts': 'geekblue',
};

const artifactTextStyle: CSSProperties = {
  display: 'block',
  maxWidth: '100%',
};

export const ArtifactsTable: React.FC<ArtifactsTableProps> = ({
  client = null,
  artifactById,
  branchById,
  boardById,
  userById,
  onUpdate,
  onDelete,
  onClose,
}) => {
  // Edit artifact is a drill-in (no stacked modal on top of Settings).
  const { drill, openDrill, closeDrill } = useSettingsDrill();
  const [searchTerm, setSearchTerm] = useState('');
  const [form] = Form.useForm();
  const editingArtifact =
    drill?.mode === 'edit' && drill.recordId ? (artifactById.get(drill.recordId) ?? null) : null;
  // The store holds only the loaded scopes' branches: read the ones artifacts name.
  useEnsureBranches(
    client,
    Array.from(artifactById.values(), (artifact) => artifact.branch_id ?? '')
  );

  // Reuses the `artifactById` prop so we don't read the same data via
  // both props and context. Only goToArtifact is used from this table.
  const navigation = useAppNavigation({ boardById, artifactById });

  const handleRecenter = useCallback(
    (artifact: Artifact) => {
      // Close the modal first so the canvas isn't obscured by it after the
      // pan/zoom. goToArtifact pushes the shareable URL and recenterMap
      // handles the cross-board case via the queue+switch mechanism.
      onClose?.();
      navigation.goToArtifact(artifact.artifact_id);
    },
    [onClose, navigation]
  );

  const handleEdit = (artifact: Artifact) =>
    openDrill({ mode: 'edit', recordId: artifact.artifact_id });

  // Seeds an opened artifact once; later record updates never overwrite the draft.
  const isDraftDirty = useDrillFormDraft(
    form,
    drill,
    useMemo(
      () =>
        editingArtifact && {
          name: editingArtifact.name,
          description: editingArtifact.description || '',
          board_id: editingArtifact.board_id,
        },
      [editingArtifact]
    )
  );

  const handleUpdate = () => {
    if (!editingArtifact) return;
    form.validateFields().then((values) => {
      // Patch only what this draft changed since it was seeded, so a
      // concurrent edit to another field survives; a no-op submit sends nothing.
      const changed = isDraftDirty.changedValues();
      const updates: Partial<Artifact> = {};
      if ('name' in changed) updates.name = values.name;
      if ('description' in changed) updates.description = values.description || undefined;
      if ('board_id' in changed && values.board_id) updates.board_id = values.board_id;
      if (Object.keys(updates).length > 0) {
        onUpdate?.(editingArtifact.artifact_id, updates);
      }
      closeDrill();
    });
  };

  const boardOptions = boardSelectOptions(mapToArray(boardById), branchById);

  const columns = [
    {
      title: uiText('Artifact'),
      dataIndex: 'name',
      key: 'name',
      render: (name: string, artifact: Artifact) => (
        <SettingsIdentity
          name={name || shortId(artifact.artifact_id)}
          query={searchTerm}
          description={artifact.description}
          metadata={
            <Tag color={templateColors[artifact.template] || 'default'}>
              <HighlightMatch text={artifact.template} query={searchTerm} />
            </Tag>
          }
        />
      ),
    },
    {
      title: uiText('Board'),
      key: 'board',
      width: 140,
      render: (_: unknown, artifact: Artifact) => {
        const board = boardById.get(artifact.board_id);
        const emoji = board ? getBoardEmoji(board, branchById) : undefined;
        const label = board
          ? `${emoji ? `${emoji} ` : ''}${board.name}`
          : uiText('Unavailable board');
        return (
          <Typography.Text ellipsis={{ tooltip: label }} style={artifactTextStyle}>
            <HighlightMatch text={label} query={searchTerm} />
          </Typography.Text>
        );
      },
    },
    {
      title: uiText('Owner'),
      key: 'owner',
      width: 140,
      render: (_: unknown, artifact: Artifact) => {
        // The artifact service authorizes its creator as owner. Resolve only
        // from the existing authorized directory; never fetch identities per row.
        const user = artifact.created_by ? userById.get(artifact.created_by) : undefined;
        const label =
          user?.name ||
          user?.email ||
          (artifact.created_by ? uiText('Unavailable user') : uiText('Not recorded'));
        return (
          <Typography.Text ellipsis={{ tooltip: label }} style={artifactTextStyle}>
            <HighlightMatch text={label} query={searchTerm} />
          </Typography.Text>
        );
      },
    },
    {
      title: uiText('Build status'),
      key: 'status',
      width: 100,
      render: (_: unknown, artifact: Artifact) => {
        const map: Record<
          string,
          { status: 'success' | 'error' | 'processing' | 'default'; text: string }
        > = {
          success: { status: 'success', text: uiText('Success') },
          error: { status: 'error', text: uiText('Error') },
          checking: { status: 'processing', text: uiText('Checking') },
          unknown: { status: 'default', text: uiText('Unknown') },
        };
        const info = map[artifact.build_status] || map.unknown;
        return <Badge status={info.status} text={info.text} />;
      },
    },
    {
      title: uiText('Actions'),
      key: 'actions',
      width: 124,
      fixed: 'right' as const,
      render: (_: unknown, artifact: Artifact) => (
        <SettingsActionGroup>
          {artifact.board_id && (
            <Tooltip title={uiText('Center map on artifact')}>
              <Button
                type="text"
                size="small"
                aria-label={uiText('Center map on artifact')}
                icon={<AimOutlined />}
                onClick={(e) => {
                  e.stopPropagation();
                  handleRecenter(artifact);
                }}
              />
            </Tooltip>
          )}
          <Tooltip title={uiText('Open fullscreen')}>
            <Button
              type="text"
              size="small"
              aria-label={uiText('Open fullscreen')}
              icon={<ExportOutlined />}
              href={uiRouteHref(artifactFullscreenPath(artifact.artifact_id as ArtifactID))}
              target="_blank"
              rel="noopener noreferrer"
              onClick={(e) => e.stopPropagation()}
            />
          </Tooltip>
          <Tooltip title={uiText('Edit artifact')}>
            <Button
              type="text"
              size="small"
              aria-label={uiText('Edit artifact')}
              icon={<EditOutlined />}
              onClick={() => handleEdit(artifact)}
            />
          </Tooltip>
          <Popconfirm
            title={uiText('Delete artifact?')}
            description={uiText('This will remove "{0}" and its files.', artifact.name)}
            onConfirm={() => onDelete?.(artifact.artifact_id)}
            okText={uiText('Delete')}
            cancelText={uiText('Cancel')}
            okButtonProps={{ danger: true }}
          >
            <Tooltip title={uiText('Delete artifact')}>
              <Button
                aria-label={uiText('Delete artifact')}
                type="text"
                size="small"
                icon={<DeleteOutlined />}
                danger
              />
            </Tooltip>
          </Popconfirm>
        </SettingsActionGroup>
      ),
    },
  ];

  const dataSource = useMemo(() => {
    const activeArtifacts = mapToSortedArray(
      artifactById,
      (a, b) =>
        a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }) ||
        a.artifact_id.localeCompare(b.artifact_id)
    ).filter((artifact) => !artifact.archived);
    return filterBySettingsSearch(activeArtifacts, searchTerm, [
      (artifact) => artifact.name,
      (artifact) => artifact.description,
      (artifact) => artifact.template,
      (artifact) => artifact.build_status,
      (artifact) => artifact.artifact_id,
      (artifact) => {
        const user = artifact.created_by ? userById.get(artifact.created_by) : undefined;
        return [user?.name, user?.email];
      },
      (artifact) => {
        const branch = artifact.branch_id ? branchById.get(artifact.branch_id) : undefined;
        return [branch?.name, branch?.ref, artifact.branch_id];
      },
      (artifact) => {
        const board = boardById.get(artifact.board_id);
        return [board?.name, board?.slug, artifact.board_id];
      },
    ]);
  }, [artifactById, searchTerm, branchById, boardById, userById]);

  // Edit artifact drills in place of the list (no stacked modal). Early-returned
  // so the Content pane swaps list↔editor; the shell footer renders Save/Cancel
  // and the breadcrumb ("Artifacts ›") backs out via closeDrill.
  if (editingArtifact) {
    return (
      <DrillInFrame
        title={uiText('Edit Artifact')}
        dirty={isDraftDirty}
        onSave={handleUpdate}
        onBack={() => {
          form.resetFields();
          closeDrill();
        }}
      >
        <Typography.Paragraph type="secondary">
          {uiText('Created')} {new Date(editingArtifact.created_at).toLocaleString(uiLocale)}
          <br />
          {uiText('Source branch:')}{' '}
          {editingArtifact.branch_id
            ? branchById.get(editingArtifact.branch_id)?.name || uiText('Unavailable branch')
            : uiText('Not recorded')}
        </Typography.Paragraph>
        <Form form={form} layout="vertical" style={{ maxWidth: 520 }}>
          <Form.Item
            label={uiText('Name')}
            name="name"
            rules={[{ required: true, message: uiText('Please enter a name') }]}
          >
            <Input placeholder={uiText('My Artifact')} />
          </Form.Item>
          <Form.Item label={uiText('Description')} name="description">
            <Input.TextArea rows={3} placeholder={uiText('Optional description')} />
          </Form.Item>
          <Form.Item
            label={uiText('Board')}
            name="board_id"
            tooltip={uiText(
              'Move this artifact to a different board. Its position on the board is preserved.'
            )}
            rules={[{ required: true, message: uiText('Please select a board') }]}
          >
            <Select
              showSearch
              placeholder={uiText('Select board...')}
              options={boardOptions}
              filterOption={boardSelectFilter}
            />
          </Form.Item>
        </Form>
      </DrillInFrame>
    );
  }

  return (
    <div>
      <ResponsiveSettingsHeader
        title={uiText('Artifacts')}
        description={uiText('Live web application artifacts created by agents via MCP tools.')}
        search={
          <Input
            allowClear
            placeholder={uiText('Search name, description, template, branch, board, or owner')}
            value={searchTerm}
            onChange={(event) => setSearchTerm(event.target.value)}
          />
        }
        count={`${dataSource.length} ${dataSource.length === 1 ? 'artifact' : 'artifacts'}`}
      />

      {dataSource.length === 0 ? (
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            minHeight: 400,
          }}
        >
          <Empty
            description={searchTerm ? uiText('No matching artifacts') : uiText('No artifacts yet')}
          >
            <Typography.Text type="secondary">
              {uiText('Artifacts are created by agents using the')}{' '}
              <code>agor_artifacts_publish</code> {uiText('MCP tool.')}
            </Typography.Text>
          </Empty>
        </div>
      ) : (
        <ResponsiveTable
          key={searchTerm}
          primaryColumnKey="name"
          dataSource={dataSource}
          columns={columns}
          rowKey="artifact_id"
          pagination={false}
          size="small"
          tableLayout="fixed"
          scroll={{ x: 700 }}
        />
      )}
    </div>
  );
};
