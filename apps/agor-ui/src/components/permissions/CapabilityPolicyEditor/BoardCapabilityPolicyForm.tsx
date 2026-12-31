import type {
  BoardCapabilityPoliciesDraft,
  CapabilityPolicyPrincipalDescriptor,
  UserID,
} from '@agor/core/types';
import { BranchesOutlined, LayoutOutlined } from '@ant-design/icons';
import { Divider, Flex, Tabs, Typography, theme } from 'antd';
import { uiText } from '../../../i18n';
import { BranchPermissionConfigEditor } from './BranchPermissionConfigEditor';
import { CapabilityPolicyEditor } from './CapabilityPolicyEditor';
import type { EffectiveAccessSubject } from './effectiveAccessPreviewModel';
import { PrimaryOwner } from './PrimaryOwner';
import { BOARD_ACCESS_EDITOR_CONTEXT } from './policyEditorModel';

interface BoardCapabilityPolicyFormProps {
  value: BoardCapabilityPoliciesDraft;
  onChange: (value: BoardCapabilityPoliciesDraft) => void;
  principals: CapabilityPolicyPrincipalDescriptor[];
  subjects: EffectiveAccessSubject[];
  sampleBranchOwnerUserId: UserID;
  sessionSharingWorkspaceEnabled?: boolean;
  canManageAccess?: boolean;
  ownershipAction?: React.ReactNode;
}

function findUserDescriptor(
  principals: CapabilityPolicyPrincipalDescriptor[],
  userId: UserID
): CapabilityPolicyPrincipalDescriptor | undefined {
  return principals.find(
    (principal) =>
      principal.principal.principal_type === 'user' && principal.principal.user_id === userId
  );
}

export const BoardCapabilityPolicyForm: React.FC<BoardCapabilityPolicyFormProps> = ({
  value,
  onChange,
  principals,
  subjects,
  sampleBranchOwnerUserId,
  sessionSharingWorkspaceEnabled = true,
  canManageAccess = true,
  ownershipAction,
}) => {
  const { token } = theme.useToken();
  const owner = findUserDescriptor(principals, value.primary_owner_user_id);

  return (
    <Flex vertical gap={token.paddingMD}>
      <div>
        <Typography.Title level={4} style={{ marginBottom: token.paddingXXS }}>
          {uiText('Board permissions')}
        </Typography.Title>
      </div>
      <PrimaryOwner action={ownershipAction} owner={owner} resourceLabel="board" />
      <Divider style={{ marginBlock: 0 }} />
      <Tabs
        defaultActiveKey="board-access"
        size="small"
        items={[
          {
            key: 'board-access',
            label: (
              <span>
                <LayoutOutlined /> {uiText('Board access')}
              </span>
            ),
            children: (
              <CapabilityPolicyEditor
                title={uiText('Who can see and manage this board')}
                description={uiText('Board access does not grant branch access.')}
                value={value.board_access}
                onChange={(boardAccess) => onChange({ ...value, board_access: boardAccess })}
                context={BOARD_ACCESS_EDITOR_CONTEXT}
                primaryOwnerUserId={value.primary_owner_user_id}
                principals={principals}
                subjects={subjects}
                readOnly={!canManageAccess}
              />
            ),
          },
          {
            key: 'branch-template',
            label: (
              <span>
                <BranchesOutlined /> {uiText('Branch defaults')}
              </span>
            ),
            children: (
              <BranchPermissionConfigEditor
                accessTitle={uiText('Defaults inherited by this board’s branches')}
                value={value.branch_template}
                onChange={(branchTemplate) =>
                  onChange({ ...value, branch_template: branchTemplate })
                }
                primaryOwnerUserId={sampleBranchOwnerUserId}
                principals={principals}
                subjects={subjects}
                sharingScope="board_defaults"
                sessionSharingWorkspaceEnabled={sessionSharingWorkspaceEnabled}
                readOnly={!canManageAccess}
              />
            ),
          },
        ]}
      />
    </Flex>
  );
};
