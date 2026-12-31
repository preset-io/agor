import type { CapabilityPolicyPrincipalDescriptor } from '@agor/core/types';
import { Flex } from 'antd';
import { Tag } from '@/components/Tag';
import { uiText } from '../../../i18n';
import { PrincipalIdentity } from './PrincipalIdentity';

interface PrimaryOwnerProps {
  action?: React.ReactNode;
  owner?: CapabilityPolicyPrincipalDescriptor;
  resourceLabel: 'board' | 'branch';
}

export const PrimaryOwner: React.FC<PrimaryOwnerProps> = ({ owner, action, resourceLabel }) => {
  return (
    <Flex
      justify="space-between"
      align="center"
      gap="small"
      wrap
      aria-label={
        resourceLabel === 'board'
          ? uiText('Primary owner of this board')
          : uiText('Primary owner of this branch')
      }
    >
      <Flex align="center" gap="small" style={{ minWidth: 0, maxWidth: '100%' }}>
        <PrincipalIdentity descriptor={owner} compact />
        {action}
      </Flex>
      <Tag color="blue">{uiText('Primary owner')}</Tag>
    </Flex>
  );
};
