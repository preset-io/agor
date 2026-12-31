import type {
  AgorClient,
  Branch,
  BranchArchiveOrDeleteOptions,
  BranchFilesystemAction,
  BranchMetadataAction,
  Repo,
  User,
} from '@agor-live/client';
import { hasMinimumRole, isTeammate, ROLES } from '@agor-live/client';
import { Alert, Button, Modal, Radio, Space, Typography } from 'antd';
import { useEffect, useId, useState } from 'react';
import {
  useAuthenticatedAuthorityScope,
  useAuthorityOperationGuard,
} from '../../hooks/useAuthorityOperationGuard';
import { uiText } from '../../i18n';
import {
  CLIENT_NOT_CONNECTED_ERROR,
  formatActionError,
  isInFlightConnectionLossError,
} from '../../utils/connectionErrors';
import { useThemedMessage } from '../../utils/message';
import { BranchCleanupWarning } from '../BranchCleanupWarning';
import { describeBranchStatus } from '../BranchFilesystemRecovery/describeBranchStatus';
import { CompactNotice } from '../CompactNotice';
import { RepoCleanupSettingsModal } from './RepoCleanupSettingsModal';
import { useArchiveDeleteEligibility } from './useArchiveDeleteEligibility';

const { Text } = Typography;

const PRIMARY_ACTION_LEADS = {
  retire: uiText("Couldn't retire the teammate."),
  clear: uiText("Couldn't remove this board's primary teammate."),
} as const;

const PRIMARY_ACTION_PHRASES = {
  retire: uiText('retire the teammate'),
  clear: uiText('remove the primary teammate'),
} as const;

interface PrimaryActionError {
  message: string;
  raw?: string;
  /** `warning` when the connection dropped after sending, so the action may have gone through. */
  type: 'error' | 'warning';
}

function describePrimaryActionError(
  action: 'clear' | 'retire',
  error: unknown
): PrimaryActionError {
  const inFlight = isInFlightConnectionLossError(error);
  if (inFlight || (error instanceof Error && error.message === CLIENT_NOT_CONNECTED_ERROR)) {
    return {
      message: formatActionError(PRIMARY_ACTION_PHRASES[action], error, { idempotent: true }),
      type: inFlight ? 'warning' : 'error',
    };
  }
  return error instanceof Error && error.message
    ? { message: PRIMARY_ACTION_LEADS[action], raw: error.message, type: 'error' }
    : { message: uiText("Couldn't update the teammate."), type: 'error' };
}

interface ArchiveDeleteBranchModalProps {
  client?: AgorClient | null;
  currentUser?: User | null;
  open: boolean;
  branch: Branch;
  sessionCount?: number;
  environmentRunning?: boolean;
  initialMetadataAction?: BranchMetadataAction;
  onConfirm: (options: BranchArchiveOrDeleteOptions) => void;
  onCancel: () => void;
  afterClose?: () => void;
}

export const ArchiveDeleteBranchModal: React.FC<ArchiveDeleteBranchModalProps> = ({
  client = null,
  currentUser,
  open,
  branch,
  sessionCount = 0,
  environmentRunning = false,
  initialMetadataAction = 'archive',
  onConfirm,
  onCancel,
  afterClose,
}) => {
  const radioGroupId = useId();
  const [filesystemAction, setFilesystemAction] = useState<BranchFilesystemAction>('preserved');
  const [selectionTouched, setSelectionTouched] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsRepo, setSettingsRepo] = useState<Repo | null>(null);
  const eligibility = useArchiveDeleteEligibility(client, currentUser, branch, open);
  const authority = useAuthenticatedAuthorityScope(
    client,
    currentUser ? `${currentUser.user_id}:${currentUser.role}` : null
  );
  const guard = useAuthorityOperationGuard(
    authority.operationScope ? [...authority.operationScope, branch.branch_id, open] : null
  );
  const connectionDisabled = !authority.connectionReady;
  const { showSuccess } = useThemedMessage();
  const [primaryAction, setPrimaryAction] = useState<'clear' | 'retire' | null>(null);
  const [confirmPrimary, setConfirmPrimary] = useState<'clear' | 'retire' | null>(null);
  const [primaryError, setPrimaryError] = useState<PrimaryActionError>();
  const teammate = isTeammate(branch) && !branch.archived;
  // Unavailable board data is unknown, not proof this teammate is non-primary.
  // The server independently enforces clearance before admitting retirement.
  const boardPrimary = eligibility.board
    ? eligibility.board.primary_teammate_id === branch.branch_id
    : undefined;
  const ownPrimary = currentUser?.primary_teammate_id === branch.branch_id;
  const primaryReason = teammate
    ? uiText(
        'For an active teammate, use explicit file-preserving retirement below. Permanent deletion is available after retirement.'
      )
    : undefined;
  // While a deletion runs the modal is read-only: it shows status, nothing can be submitted.
  const deleting = branch.deletion_status === 'deleting';
  const primaryDisabled =
    deleting || !!eligibility.managementReason || connectionDisabled || !!primaryAction;
  const boardActionDisabled =
    deleting || connectionDisabled || !!primaryAction || !eligibility.canEditBoard;
  const runPrimaryAction = async (action: 'clear' | 'retire') => {
    if (!client || (action === 'clear' ? boardActionDisabled : primaryDisabled || boardPrimary))
      return;
    const operation = guard.begin();
    if (!operation.isCurrent()) return;
    setPrimaryAction(action);
    setPrimaryError(undefined);
    try {
      if (action === 'clear' && eligibility.board && eligibility.canEditBoard) {
        await client.service('boards').clearPrimaryTeammate(eligibility.board.board_id);
        if (operation.isCurrent()) {
          setConfirmPrimary(null);
          eligibility.refresh();
        }
      } else if (action === 'retire') {
        await client.service(`branches/${branch.branch_id}/retire-teammate`).create({});
        if (operation.isCurrent()) {
          setConfirmPrimary(null);
          showSuccess(uiText('Teammate retired; files preserved'));
          onCancel();
        }
      }
    } catch (error) {
      if (!operation.isCurrent()) return;
      setPrimaryError(describePrimaryActionError(action, error));
      eligibility.refresh();
    } finally {
      if (operation.isCurrent()) setPrimaryAction(null);
    }
  };
  // The modal itself is the retry path, so the notice needs no action or access lookup.
  const deletionNotice = branch.deletion_status ? describeBranchStatus(branch, 'unknown') : null;
  const canConfigure = hasMinimumRole(currentUser?.role, ROLES.ADMIN);
  const [metadataAction, setMetadataAction] = useState<BranchMetadataAction>(initialMetadataAction);

  // biome-ignore lint/correctness/useExhaustiveDependencies: A new target must reset the previous branch's choices and settings draft.
  useEffect(() => {
    if (open) {
      setMetadataAction(branch.deletion_status ? 'delete' : initialMetadataAction);
      setFilesystemAction('preserved');
      setSelectionTouched(false);
      setSettingsOpen(false);
      setSettingsRepo(null);
      setPrimaryError(undefined);
      setPrimaryAction(null);
      setConfirmPrimary(null);
    }
  }, [
    initialMetadataAction,
    open,
    branch.branch_id,
    branch.deletion_status,
    authority.operationScope,
  ]);

  useEffect(() => {
    if (!open) return;
    if (selectionTouched && eligibility.cleanupReason)
      setFilesystemAction((previous) => (previous === 'cleaned' ? 'preserved' : previous));
  }, [open, eligibility.cleanupReason, selectionTouched]);

  // Derive the untouched default from current eligibility, rather than racing
  // asynchronous policy refreshes against another state update.
  const selectedFilesystemAction = primaryReason
    ? 'preserved'
    : !selectionTouched || (filesystemAction === 'cleaned' && eligibility.cleanupReason)
      ? eligibility.cleanupReason
        ? 'preserved'
        : 'cleaned'
      : filesystemAction;

  const filesystemDeletionReason =
    metadataAction === 'delete' ? eligibility.deletionReason : eligibility.workspaceReason;
  const actionReason =
    primaryReason ??
    (metadataAction === 'delete' || selectedFilesystemAction === 'deleted'
      ? filesystemDeletionReason
      : selectedFilesystemAction === 'cleaned'
        ? eligibility.cleanupReason
        : eligibility.managementReason);
  const handleOk = () => {
    if (actionReason) return;
    onConfirm(
      metadataAction === 'delete'
        ? { metadataAction: 'delete', filesystemAction: 'deleted' }
        : { metadataAction: 'archive', filesystemAction: selectedFilesystemAction }
    );
  };

  // Determine button text and style based on metadata action
  const okText =
    metadataAction === 'archive' ? uiText('Archive Branch') : uiText('Delete Permanently');
  const okButtonProps = {
    danger: metadataAction === 'delete',
    disabled: deleting || !!actionReason || connectionDisabled || !!primaryAction,
  };

  return (
    <Modal
      title={uiText('Archive or Delete Branch')}
      open={open}
      onOk={handleOk}
      onCancel={() => {
        if (!primaryAction) onCancel();
      }}
      closable={!primaryAction}
      keyboard={!primaryAction}
      maskClosable={!primaryAction}
      cancelButtonProps={{ disabled: !!primaryAction }}
      afterClose={afterClose}
      okText={okText}
      okButtonProps={okButtonProps}
      cancelText={uiText('Cancel')}
      width={600}
    >
      <Space orientation="vertical" size="large" style={{ width: '100%' }}>
        {/* Branch Info */}
        <div>
          <Text strong>{uiText('Name:')} </Text>
          <Text code>{branch.name}</Text>
          <br />
          <Text strong>{uiText('Git ref:')} </Text>
          <Text>{branch.ref}</Text>
        </div>

        {teammate && (
          <Alert
            type="info"
            showIcon
            title={uiText('Retire a teammate without deleting its files')}
            description={
              <Space orientation="vertical">
                <Text>
                  {uiText(
                    "Any active teammate may be someone else's private primary. This dialog uses explicit retirement for all active teammates because those preferences are not visible to you. Retirement archives this teammate and its sessions, preserves all files, and clears everyone's personal primary preference for it. It does not choose a replacement."
                  )}
                </Text>
                {eligibility.boardUnavailable && (
                  <Text>
                    {uiText(
                      'Board details or permissions are unavailable; board controls are disabled. Retirement still checks board-primary protection on the server. A board Editor or Manager must clear or replace any board primary designation first.'
                    )}
                  </Text>
                )}
                {boardPrimary && (
                  <>
                    <Text>
                      {uiText(
                        "First clear this board's primary teammate. To choose a replacement afterward, open the board and use Assign in its Teammate panel. Nothing changes until you confirm."
                      )}
                    </Text>
                    <Space wrap>
                      {eligibility.canEditBoard && (
                        <Button
                          aria-label={uiText('Clear board primary')}
                          disabled={boardActionDisabled}
                          loading={primaryAction === 'clear'}
                          onClick={() => {
                            setPrimaryError(undefined);
                            setConfirmPrimary('clear');
                          }}
                        >
                          {uiText('Clear board primary')}
                        </Button>
                      )}
                      {!eligibility.boardUnavailable && (
                        <Typography.Link href={eligibility.board?.url}>
                          {uiText('Open board')}
                        </Typography.Link>
                      )}
                    </Space>
                    {!eligibility.canEditBoard && (
                      <Text>
                        {uiText('A board Editor or Manager must clear or replace the primary.')}
                      </Text>
                    )}
                  </>
                )}
                {ownPrimary && (
                  <Text>
                    {uiText(
                      'This is your personal primary teammate. Retirement clears that preference too.'
                    )}
                  </Text>
                )}
                {eligibility.managementReason && <Text>{eligibility.managementReason}</Text>}
                <Text>
                  {uiText(
                    'For active teammates, Archive uses explicit retirement. Permanent deletion is available after retirement.'
                  )}
                </Text>
                <Button
                  aria-label={uiText('Retire teammate — keep files')}
                  danger
                  disabled={primaryDisabled || boardPrimary}
                  loading={primaryAction === 'retire'}
                  onClick={() => {
                    setPrimaryError(undefined);
                    setConfirmPrimary('retire');
                  }}
                >
                  {uiText('Retire teammate — keep files')}
                </Button>
              </Space>
            }
          />
        )}

        {deletionNotice && (
          <CompactNotice
            type={deletionNotice.type}
            role="status"
            message={deletionNotice.message}
            details={deletionNotice.details}
          />
        )}
        {metadataAction === 'delete' && actionReason && (
          <Alert type="warning" showIcon title={actionReason} />
        )}
        {/* Environment Warning */}
        {environmentRunning && (
          <Alert
            title={
              metadataAction === 'delete'
                ? uiText('Stop the environment before requesting deletion')
                : uiText('Stop the environment before archiving')
            }
            type="warning"
            showIcon
            style={{ marginBottom: 0 }}
          />
        )}

        {metadataAction === 'archive' && selectedFilesystemAction === 'cleaned' && (
          <BranchCleanupWarning />
        )}

        {/* Filesystem Options */}
        <div>
          <Text strong style={{ display: 'block', marginBottom: 8 }}>
            {uiText('Filesystem')}
          </Text>
          <Radio.Group
            name={`${radioGroupId}-filesystem`}
            value={metadataAction === 'delete' ? 'deleted' : selectedFilesystemAction}
            disabled={metadataAction === 'delete' || !!eligibility.managementReason}
            onChange={(e) => {
              setSelectionTouched(true);
              setFilesystemAction(e.target.value);
            }}
          >
            <Space orientation="vertical">
              <Radio value="preserved">
                <div>
                  <div>{uiText('Leave untouched')}</div>
                  <Text type="secondary" style={{ fontSize: 12 }}>
                    {uiText('No changes to disk')}
                  </Text>
                </div>
              </Radio>
              <Radio value="cleaned" disabled={!!eligibility.cleanupReason || !!primaryReason}>
                <div>
                  <div>
                    {uiText('Clean —')}{' '}
                    {eligibility.policy?.command || uiText('repository cleanup command')}
                  </div>
                  <Text type="secondary" style={{ fontSize: 12 }}>
                    {eligibility.cleanupReason ||
                      uiText(
                        'Runs the configured command. Files may be deleted; there is no undo.'
                      )}
                  </Text>
                </div>
              </Radio>
              <Radio value="deleted" disabled={!!filesystemDeletionReason || !!primaryReason}>
                <div>
                  <div>{uiText('Delete completely')}</div>
                  <Text type="secondary" style={{ fontSize: 12 }}>
                    {filesystemDeletionReason ||
                      (metadataAction === 'delete'
                        ? uiText('Removes workspace, branch SDK home, and owned uploads')
                        : uiText('Removes entire branch directory from disk'))}
                  </Text>
                </div>
              </Radio>
            </Space>
          </Radio.Group>
        </div>

        {metadataAction === 'archive' && eligibility.cleanupReason && (
          <Alert
            type="warning"
            showIcon
            title={
              !eligibility.workspaceReason &&
              eligibility.policy?.enabled === false &&
              selectedFilesystemAction === 'preserved'
                ? uiText(
                    'Cleanup is disabled for this repository. Archiving will keep workspace files on disk.'
                  )
                : eligibility.cleanupReason
            }
            description={
              canConfigure || eligibility.workspaceReason
                ? undefined
                : uiText('A repository administrator can configure branch cleanup.')
            }
            action={
              canConfigure &&
              eligibility.repo && (
                <Button
                  onClick={() => {
                    setSettingsRepo(eligibility.repo ?? null);
                    setSettingsOpen(true);
                  }}
                >
                  {uiText('Open repository settings')}
                </Button>
              )
            }
          />
        )}

        {/* Metadata Options */}
        <div>
          <Text strong style={{ display: 'block', marginBottom: 8 }}>
            {uiText('Metadata & Sessions')}
          </Text>
          <Radio.Group
            name={`${radioGroupId}-metadata`}
            value={metadataAction}
            disabled={!!eligibility.managementReason}
            onChange={(e) => setMetadataAction(e.target.value)}
          >
            <Space orientation="vertical">
              <Radio value="archive" disabled={!!branch.deletion_status}>
                <div>
                  <div>{uiText('Archive (recommended)')}</div>
                  <Text type="secondary" style={{ fontSize: 12 }}>
                    {uiText('Hidden from board, data preserved for analytics and history')}
                  </Text>
                </div>
              </Radio>
              <Radio value="delete" disabled={!!eligibility.deletionReason || !!primaryReason}>
                <div>
                  <div>{uiText('Delete permanently')}</div>
                  <Text type="secondary" style={{ fontSize: 12 }}>
                    {eligibility.deletionReason ||
                      uiText('Owned branch data and files deleted — no undo')}
                  </Text>
                </div>
              </Radio>
            </Space>
          </Radio.Group>
        </div>

        {/* Delete Warning */}
        {metadataAction === 'delete' && (
          <Alert
            title={uiText('Warning')}
            description={
              <Space orientation="vertical" size="small" style={{ width: '100%' }}>
                <Text>
                  {uiText(
                    '• All {0} session(s), messages, and history will be permanently deleted',
                    sessionCount
                  )}
                </Text>
                <Text>
                  {uiText('• Token usage data will be lost - prevents analytics and cost tracking')}
                </Text>
                <Text>
                  {uiText('• Workspace, branch SDK home, and owned uploads will be removed')}
                </Text>
                <Text>{uiText('• Shared resources and remote Git history are retained')}</Text>
                <Text>
                  {uiText(
                    '• This action cannot be undone; partial failures remain visible for recovery'
                  )}
                </Text>
                <Text strong style={{ marginTop: 8, display: 'block' }}>
                  {uiText(
                    '💡 Consider archiving instead - keeps data for history but hides from board'
                  )}
                </Text>
              </Space>
            }
            type="error"
            showIcon
          />
        )}

        {/* Path Display */}
        <div>
          <Text type="secondary" style={{ fontSize: 12 }}>
            {uiText('Path:')}{' '}
          </Text>
          <Text code copyable style={{ fontSize: 11 }}>
            {branch.path}
          </Text>
        </div>
      </Space>
      <Modal
        destroyOnHidden
        open={confirmPrimary !== null}
        title={
          confirmPrimary === 'clear'
            ? uiText('Clear board primary teammate?')
            : uiText('Retire teammate and keep all files?')
        }
        okText={confirmPrimary === 'clear' ? uiText('Clear primary') : uiText('Retire teammate')}
        confirmLoading={!!primaryAction}
        okButtonProps={{
          'aria-label':
            confirmPrimary === 'clear' ? uiText('Clear primary') : uiText('Retire teammate'),
          danger: confirmPrimary === 'retire',
          disabled:
            confirmPrimary === 'clear' ? boardActionDisabled : primaryDisabled || boardPrimary,
        }}
        cancelButtonProps={{ disabled: !!primaryAction }}
        closable={!primaryAction}
        keyboard={!primaryAction}
        maskClosable={!primaryAction}
        onCancel={() => {
          if (!primaryAction) setConfirmPrimary(null);
        }}
        onOk={() => confirmPrimary && runPrimaryAction(confirmPrimary)}
      >
        <p>
          {confirmPrimary === 'clear'
            ? uiText(
                'The board will have no primary until you assign a replacement. The teammate stays active.'
              )
            : uiText(
                'Archives this teammate and its sessions and clears all personal primary preferences. All files stay intact. No replacement is selected.'
              )}
        </p>
        {primaryError && (
          <CompactNotice
            role="alert"
            type={primaryError.type}
            message={primaryError.message}
            details={
              primaryError.raw
                ? [{ label: uiText('Error'), value: primaryError.raw, code: true }]
                : undefined
            }
          />
        )}
      </Modal>
      {client && currentUser && settingsRepo && canConfigure && settingsOpen && (
        <RepoCleanupSettingsModal
          client={client}
          user={currentUser}
          repo={settingsRepo}
          open={settingsOpen}
          onCancel={() => setSettingsOpen(false)}
          onSaved={() => {
            setSettingsOpen(false);
            eligibility.refresh();
          }}
        />
      )}
    </Modal>
  );
};
