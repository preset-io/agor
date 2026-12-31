import type { BranchPermissionLevel, Group, User } from '@agor-live/client';
import { UserOutlined } from '@ant-design/icons';
import { Form, Radio, Select, Space, Typography } from 'antd';
import { useState } from 'react';
import {
  searchableSelectProps,
  selectSearchTextFromLabel,
  toGroupSelectOption,
  toUserSelectOption,
} from '@/utils/selectSearch';
import { uiText } from '../../i18n';
import { CompactNotice } from '../CompactNotice';
import { Tag } from '../Tag';

export type FsAccessLevel = 'none' | 'read' | 'write';
export type RbacVisibility = 'private' | 'shared';

export interface RbacGroupGrantValue {
  group_id: string;
  can: BranchPermissionLevel;
  fs_access?: FsAccessLevel;
}

export interface RbacPermissionValue {
  visibility: RbacVisibility;
  ownerIds: string[];
  groupGrants: RbacGroupGrantValue[];
  othersCan: BranchPermissionLevel;
  othersFsAccess: FsAccessLevel;
}

interface RbacPermissionFieldsProps {
  value: RbacPermissionValue;
  onChange: <K extends keyof RbacPermissionValue>(key: K, value: RbacPermissionValue[K]) => void;
  allUsers: User[];
  allGroups: Group[];
  currentUser?: User | null;
  canEdit: boolean;
  canEditOwners?: boolean;
  canEditGroups?: boolean;
  loadingOwners?: boolean;
  groupGrantsLoading?: boolean;
  groupGrantsUnavailable?: boolean;
  groupGrantsError?: Error | null;
  ownersLoadError?: Error | null;
  ownerHelp?: string;
  groupsHelp?: string;
  visibilityLabel?: string;
  othersCanLabel?: string;
  othersFsAccessLabel?: string;
  /** Boards expose private/shared visibility; branch overrides expose grants and fallback directly. */
  showVisibility?: boolean;
}

const permissionLevelDescriptions: Record<BranchPermissionLevel, string> = {
  none: uiText('No access'),
  view: uiText('View only'),
  session: uiText('Create and prompt own sessions'),
  prompt: uiText('Prompt any session'),
  all: uiText('Full control'),
};

const fsAccessDescriptions: Record<FsAccessLevel, string> = {
  none: uiText('No filesystem access'),
  read: 'Read-only',
  write: 'Read/write',
};

export const RbacPermissionFields: React.FC<RbacPermissionFieldsProps> = ({
  value,
  onChange,
  allUsers,
  allGroups,
  currentUser,
  canEdit,
  canEditOwners = canEdit,
  canEditGroups = canEdit,
  loadingOwners = false,
  groupGrantsLoading = false,
  groupGrantsUnavailable = false,
  groupGrantsError,
  ownersLoadError,
  ownerHelp = uiText('Full access'),
  groupsHelp = uiText('Group access'),
  visibilityLabel = uiText('Visibility'),
  othersCanLabel = uiText('Others Can'),
  othersFsAccessLabel = uiText('Filesystem Access'),
  showVisibility = true,
}) => {
  const [selectKey, setSelectKey] = useState(0);
  const [ownersHint, setOwnersHint] = useState<string | null>(null);
  const currentUserId = currentUser?.user_id;
  const isShared = value.visibility === 'shared';
  const ownerLabel = (ownerId: string) => {
    const user = allUsers.find((candidate) => candidate.user_id === ownerId);
    const name = user?.name || user?.email || ownerId;
    return ownerId === currentUserId ? uiText('{0} (You)', name) : name;
  };
  const privateOwnerLabel =
    value.ownerIds.length === 1
      ? uiText('Private ({0})', ownerLabel(value.ownerIds[0]))
      : uiText('Private');

  const handleOwnersChange = (newOwnerIds: string[]) => {
    if (newOwnerIds.length === 0) {
      setOwnersHint(uiText('Keep at least one owner.'));
      setSelectKey((prev) => prev + 1);
      return;
    }
    setOwnersHint(null);
    onChange('ownerIds', newOwnerIds);
  };

  const handleVisibilityChange = (visibility: RbacVisibility) => {
    setOwnersHint(null);
    onChange('visibility', visibility);
    onChange('othersCan', 'none');
    if (visibility === 'private') {
      const ownerId =
        value.ownerIds.length === 1
          ? value.ownerIds[0]
          : currentUserId && value.ownerIds.includes(currentUserId)
            ? currentUserId
            : value.ownerIds[0] || currentUserId;
      if (ownerId) onChange('ownerIds', [ownerId]);
      onChange('groupGrants', []);
      onChange('othersFsAccess', 'none');
    }
  };

  return (
    <>
      {ownersLoadError && (
        <CompactNotice
          type="error"
          role="alert"
          message={uiText("Couldn't load owners. Close and reopen this window to try again.")}
          details={[{ label: uiText('Error'), value: ownersLoadError.message, code: true }]}
          style={{ marginBottom: 16 }}
        />
      )}

      {showVisibility && (
        <Form.Item
          label={visibilityLabel}
          labelCol={{ span: 8 }}
          wrapperCol={{ span: 16 }}
          help={
            isShared
              ? uiText('Members can view this board. Set branch access below.')
              : uiText('Owner-only access.')
          }
        >
          <Radio.Group
            value={value.visibility}
            disabled={!canEdit}
            onChange={(e) => handleVisibilityChange(e.target.value)}
            options={[
              { value: 'private', label: privateOwnerLabel },
              { value: 'shared', label: uiText('Shared') },
            ]}
          />
        </Form.Item>
      )}

      {isShared && (
        <Form.Item
          label={uiText('Owners')}
          labelCol={{ span: 8 }}
          wrapperCol={{ span: 16 }}
          validateStatus={ownersHint ? 'error' : undefined}
          help={ownersHint ?? ownerHelp}
        >
          <Select
            key={selectKey}
            mode="multiple"
            style={{ width: '100%' }}
            placeholder={uiText('Select owners...')}
            value={value.ownerIds}
            onChange={handleOwnersChange}
            loading={loadingOwners}
            disabled={!canEditOwners}
            {...searchableSelectProps}
            options={allUsers
              .map((user) => {
                const isCurrentUser = user.user_id === currentUserId;
                const option = toUserSelectOption(user);
                const label = isCurrentUser ? uiText('{0} (You)', option.label) : option.label;
                return { ...option, label, searchText: selectSearchTextFromLabel(label) };
              })
              .sort((a, b) => a.label.localeCompare(b.label))}
            tagRender={(props) => {
              const user = allUsers.find((u) => u.user_id === props.value);
              const isCurrentUser = user?.user_id === currentUserId;
              return (
                <Tag
                  {...props}
                  color={isCurrentUser ? 'green' : 'default'}
                  closable={props.closable}
                  onClose={props.onClose}
                  style={{ marginRight: 3 }}
                >
                  <Space size={4}>
                    <UserOutlined style={{ fontSize: 11 }} />
                    <span>{props.label}</span>
                  </Space>
                </Tag>
              );
            }}
          />
        </Form.Item>
      )}

      {isShared && (
        <>
          <Form.Item
            label={uiText('Groups')}
            labelCol={{ span: 8 }}
            wrapperCol={{ span: 16 }}
            help={groupsHelp}
          >
            <Space direction="vertical" style={{ width: '100%' }}>
              {groupGrantsUnavailable && (
                <CompactNotice
                  type="error"
                  role="alert"
                  message={uiText("Couldn't load group permissions.")}
                  details={
                    groupGrantsError?.message
                      ? [{ label: uiText('Error'), value: groupGrantsError.message, code: true }]
                      : undefined
                  }
                />
              )}
              <Select
                mode="multiple"
                style={{ width: '100%' }}
                placeholder={uiText('Select groups...')}
                value={value.groupGrants.map((grant) => grant.group_id)}
                loading={groupGrantsLoading}
                disabled={!canEditGroups}
                options={allGroups
                  .map(toGroupSelectOption)
                  .sort((a, b) => a.label.localeCompare(b.label))}
                {...searchableSelectProps}
                onChange={(groupIds) => {
                  const existing = new Map(
                    value.groupGrants.map((grant) => [grant.group_id, grant])
                  );
                  onChange(
                    'groupGrants',
                    groupIds.map(
                      (groupId) => existing.get(groupId) || { group_id: groupId, can: 'view' }
                    )
                  );
                }}
              />
              {value.groupGrants.map((grant) => {
                const group = allGroups.find((g) => g.group_id === grant.group_id);
                return (
                  <Space
                    key={grant.group_id}
                    style={{ width: '100%', justifyContent: 'space-between' }}
                  >
                    <Typography.Text>{group?.name || grant.group_id}</Typography.Text>
                    <Space>
                      <Select
                        size="small"
                        style={{ width: 140 }}
                        value={grant.can}
                        disabled={!canEditGroups}
                        options={[
                          { value: 'view', label: uiText('View') },
                          { value: 'session', label: uiText('Own Sessions') },
                          { value: 'prompt', label: uiText('Prompt') },
                          { value: 'all', label: uiText('All') },
                        ]}
                        onChange={(can) =>
                          onChange(
                            'groupGrants',
                            value.groupGrants.map((g) =>
                              g.group_id === grant.group_id ? { ...g, can } : g
                            )
                          )
                        }
                      />
                      <Select
                        size="small"
                        style={{ width: 110 }}
                        value={grant.fs_access || 'read'}
                        disabled={!canEditGroups}
                        options={[
                          { value: 'none', label: uiText('No FS') },
                          { value: 'read', label: uiText('Read FS') },
                          { value: 'write', label: uiText('Write FS') },
                        ]}
                        onChange={(fsAccess) =>
                          onChange(
                            'groupGrants',
                            value.groupGrants.map((g) =>
                              g.group_id === grant.group_id ? { ...g, fs_access: fsAccess } : g
                            )
                          )
                        }
                      />
                    </Space>
                  </Space>
                );
              })}
            </Space>
          </Form.Item>

          <Form.Item
            label={othersFsAccessLabel}
            labelCol={{ span: 8 }}
            wrapperCol={{ span: 16 }}
            help={fsAccessDescriptions[value.othersFsAccess]}
          >
            <Select
              value={value.othersFsAccess}
              onChange={(othersFsAccess) => onChange('othersFsAccess', othersFsAccess)}
              disabled={!canEdit}
              options={[
                { value: 'none', label: uiText('None') },
                { value: 'read', label: uiText('Read') },
                { value: 'write', label: uiText('Write') },
              ]}
            />
          </Form.Item>
        </>
      )}

      <Form.Item
        label={othersCanLabel}
        labelCol={{ span: 8 }}
        wrapperCol={{ span: 16 }}
        help={permissionLevelDescriptions[value.othersCan]}
      >
        <Select
          aria-label={othersCanLabel}
          virtual={false}
          value={value.othersCan}
          onChange={(othersCan) => onChange('othersCan', othersCan)}
          disabled={!canEdit || !isShared}
          options={[
            { value: 'none', label: uiText('None') },
            { value: 'view', label: uiText('View') },
            { value: 'session', label: uiText('Own Sessions') },
            { value: 'prompt', label: uiText('Prompt') },
            { value: 'all', label: uiText('All') },
          ]}
        />
      </Form.Item>
    </>
  );
};
