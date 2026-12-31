/**
 * Modal for confirming zone deletion and explaining its non-destructive scope.
 */

import { Alert, Modal, Typography } from 'antd';
import { useMutationGate } from '../../../contexts/ConnectionContext';
import { uiText } from '../../../i18n';

interface DeleteZoneModalProps {
  open: boolean;
  onCancel: () => void;
  onConfirm: () => void;
  zoneName: string;
  pinnedItemCount: number;
  canEdit: boolean;
}

export const DeleteZoneModal = ({
  open,
  onCancel,
  onConfirm,
  zoneName,
  pinnedItemCount,
  canEdit,
}: DeleteZoneModalProps) => {
  const mutationGate = useMutationGate();

  const handleOk = () => {
    if (!mutationGate.canMutate || !canEdit) return;
    onConfirm();
  };

  return (
    <Modal
      title={uiText('Delete zone?')}
      open={open}
      onCancel={onCancel}
      onOk={handleOk}
      okText={uiText('Delete zone')}
      okButtonProps={{
        danger: true,
        disabled: !mutationGate.canMutate || !canEdit,
      }}
      cancelText={uiText('Cancel')}
      width={480}
    >
      <Typography.Paragraph>
        {uiText('Delete')} <Typography.Text strong>{zoneName}</Typography.Text>
        {uiText(
          '? This removes only the zone. Branches, cards, comments, notes, and sessions are kept.'
        )}
      </Typography.Paragraph>

      {pinnedItemCount > 0 ? (
        <Alert
          type="info"
          showIcon
          title={uiText(
            pinnedItemCount === 1
              ? '{0} pinned branch/card will be unpinned'
              : '{0} pinned branches/cards will be unpinned',
            pinnedItemCount
          )}
          description={uiText(
            'They will remain on the board at the same visible positions. Their content and session history are not changed.'
          )}
        />
      ) : (
        <Typography.Paragraph type="secondary">
          {uiText('Nothing else on the board will be removed.')}
        </Typography.Paragraph>
      )}
    </Modal>
  );
};
