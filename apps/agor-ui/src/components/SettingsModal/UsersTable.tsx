import { AgorUserLifecycleAuthority } from '@agor/core/config/browser';
import { EXECUTION_HOME_KEY_PATTERN } from '@agor/core/types';
import type {
  AgorClient,
  CreateUserInput,
  DirectoryUser,
  GatewayChannel,
  Group,
  GroupMembership,
  UpdateUserInput,
  User,
} from '@agor-live/client';
import {
  canAssignUserRole,
  hasMinimumRole,
  hasRoleAuthorityOver,
  ROLE_OPTIONS,
  ROLES,
} from '@agor-live/client';
import { DeleteOutlined, EditOutlined, PlusOutlined } from '@ant-design/icons';
import {
  Button,
  Checkbox,
  Form,
  Input,
  Popconfirm,
  Select,
  Space,
  Tabs,
  Tag,
  Typography,
} from 'antd';
import { useCallback, useEffect, useLayoutEffect, useMemo, useState } from 'react';
import { type ActionErrorCopy, describeActionError } from '@/utils/connectionErrors';
import { mapToSortedArray } from '@/utils/mapHelpers';
import {
  passwordPolicyHelp,
  passwordPolicyRequirements,
  passwordRules,
} from '@/utils/passwordPolicy';
import { filterBySettingsSearch } from '@/utils/settingsSearch';
import { isIdentityCapabilityAvailable, useAuthConfig } from '../../hooks/useAuthConfig';
import {
  useAuthenticatedAuthorityScope,
  useAuthorityOperationGuard,
} from '../../hooks/useAuthorityOperationGuard';
import { uiText } from '../../i18n';
import { ActionErrorNotice } from '../CompactNotice';
import { HighlightMatch } from '../HighlightMatch';
import { UserIdentityAvatar } from '../UserIdentityAvatar';
import { ResponsiveSettingsHeader } from './ResponsiveSettingsHeader';
import { ResponsiveTable } from './ResponsiveTable';
import { SettingsActionGroup } from './SettingsActionGroup';
import { DrillInFrame, useDrillFormDraft, useSettingsDrill } from './SettingsDrill';
import { UserAvatarsTab } from './UserAvatarsTab';
import { UserSettingsModal } from './UserSettingsModal';

interface UsersTableProps {
  userById: Map<string, DirectoryUser>;
  gatewayChannelById?: Map<string, GatewayChannel>;
  client: AgorClient | null;
  currentUser?: User | null;
  onCreate?: (data: CreateUserInput, shouldApply?: () => boolean) => void | Promise<void>;
  onUpdate?: (
    userId: string,
    updates: UpdateUserInput,
    shouldApply?: () => boolean,
    options?: { errorShownInline?: boolean }
  ) => void | Promise<void>;
  onDelete?: (userId: string, shouldApply?: () => boolean) => void | Promise<void>;
}

export const UsersTable: React.FC<UsersTableProps> = ({
  userById,
  gatewayChannelById = new Map(),
  client,
  currentUser,
  onCreate,
  onUpdate,
  onDelete,
}) => {
  const { config: authConfig, identityContractState } = useAuthConfig();
  // Create user is a drill-in (no stacked modal): the shell footer drives
  // Save/Cancel and the nav-switch / modal-close guards key on `drill`.
  const { drill, openDrill, closeDrill } = useSettingsDrill();
  const [groups, setGroups] = useState<Group[]>([]);
  const [memberships, setMemberships] = useState<GroupMembership[]>([]);
  const [groupsLoadError, setGroupsLoadError] = useState<ActionErrorCopy | null>(null);
  const [searchTerm, setSearchTerm] = useState('');
  const [form] = Form.useForm();
  const isAdmin = hasMinimumRole(currentUser?.role, ROLES.ADMIN);
  const callerAuthority = useAuthenticatedAuthorityScope(
    client,
    currentUser ? `${currentUser.user_id}:${currentUser.role}` : null
  );
  const operationGuard = useAuthorityOperationGuard(callerAuthority.operationScope);

  // biome-ignore lint/correctness/useExhaustiveDependencies: authenticated identity and role intentionally erase password-bearing forms
  useLayoutEffect(() => {
    form.resetFields();
    closeDrill();
  }, [currentUser?.role, currentUser?.user_id, form, closeDrill]);
  const externallyManaged =
    authConfig?.identity?.userLifecycle === AgorUserLifecycleAuthority.EXTERNAL;
  const canCreateUsers =
    isAdmin && isIdentityCapabilityAvailable(authConfig, identityContractState, 'create');
  // Create drill-in is active when the shell's drill targets this section in
  // create mode (and the caller is allowed to create).
  const isCreating = canCreateUsers && drill?.mode === 'create';
  // Edit user also drills in place of the list (embedded UserSettingsModal),
  // driven by the shell drill state so the breadcrumb + leave-guards apply.
  // Only self or admin-viewed rows are editable, and both carry the full profile.
  const editingUser =
    drill?.mode === 'edit' && drill.recordId
      ? ((userById.get(drill.recordId) as User | undefined) ?? null)
      : null;
  // Reset the form to create defaults each time the drill-in opens.
  useEffect(() => {
    if (isCreating) {
      form.resetFields();
    }
  }, [isCreating, form]);
  const isCreateDirty = useDrillFormDraft(form, isCreating ? drill : null);
  const canDeleteUsers = isIdentityCapabilityAvailable(authConfig, identityContractState, 'delete');
  const passwordRequirements = passwordPolicyRequirements(authConfig?.passwordPolicy);
  const canManageAvatarSettings =
    isAdmin &&
    isIdentityCapabilityAvailable(authConfig, identityContractState, 'avatarSettingsWrite');
  const assignableRoleOptions = ROLE_OPTIONS.filter((option) =>
    canAssignUserRole(currentUser?.role, option.value)
  );

  const canEditUser = (target: DirectoryUser): boolean =>
    currentUser?.user_id === target.user_id ||
    (isAdmin && hasRoleAuthorityOver(currentUser?.role, target.role));

  const canDeleteUser = (target: DirectoryUser): boolean =>
    !!currentUser &&
    currentUser.user_id !== target.user_id &&
    isAdmin &&
    canDeleteUsers &&
    hasRoleAuthorityOver(currentUser.role, target.role);

  const loadGroups = useCallback(async () => {
    const operation = operationGuard.begin();
    if (!client || !isAdmin) {
      setGroups([]);
      setMemberships([]);
      setGroupsLoadError(null);
      return;
    }
    try {
      const [nextGroups, nextMemberships] = await Promise.all([
        client.service('groups').findAll({ query: { archived: false } }),
        client.service('group-memberships').findAll({}),
      ]);
      if (!operation.isCurrent()) return;
      setGroups(nextGroups as Group[]);
      setMemberships(nextMemberships as GroupMembership[]);
      setGroupsLoadError(null);
    } catch (error) {
      if (!operation.isCurrent()) return;
      setGroupsLoadError(describeActionError(uiText('load groups'), error, { idempotent: true }));
    }
  }, [client, isAdmin, operationGuard]);

  useEffect(() => {
    void loadGroups();
  }, [loadGroups]);

  const groupsByUser = useMemo(() => {
    const map = new Map<string, Group['group_id'][]>();
    for (const membership of memberships) {
      const ids = map.get(membership.user_id) || [];
      ids.push(membership.group_id);
      map.set(membership.user_id, ids);
    }
    return map;
  }, [memberships]);

  const groupById = useMemo(
    () => new Map(groups.map((group) => [group.group_id, group])),
    [groups]
  );

  const users = useMemo(() => {
    const sorted = mapToSortedArray(userById, (a, b) =>
      a.email.localeCompare(b.email, undefined, { sensitivity: 'base' })
    );
    return filterBySettingsSearch(sorted, searchTerm, [
      (user) => user.email,
      (user) => user.name,
      (user) => user.unix_username,
      (user) => user.role,
      (user) =>
        (groupsByUser.get(user.user_id) || [])
          .map((groupId) => groupById.get(groupId))
          .filter((group): group is Group => Boolean(group))
          .flatMap((group) => [group.name, group.slug]),
    ]);
  }, [userById, searchTerm, groupsByUser, groupById]);

  const handleDelete = (userId: string) => {
    const operation = operationGuard.begin();
    if (!operation.isCurrent()) return;
    onDelete?.(userId, operation.isCurrent);
  };

  const handleCreate = async () => {
    const operation = operationGuard.begin();
    if (!operation.isCurrent()) return;
    try {
      const values = await form.validateFields();
      if (!operation.isCurrent()) return;
      await onCreate?.(
        {
          email: values.email,
          password: values.password,
          name: values.name,
          role: values.role || ROLES.MEMBER,
          unix_username: values.unix_username,
          must_change_password: values.must_change_password || false,
        },
        operation.isCurrent
      );
      if (!operation.isCurrent()) return;
      form.resetFields();
      closeDrill();
    } catch (error) {
      if (!operation.isCurrent()) return;
      const code = (error as { data?: { code?: unknown } } | undefined)?.data?.code;
      if (typeof code === 'string' && code.startsWith('PASSWORD_')) {
        form.setFields([
          {
            name: 'password',
            errors: [error instanceof Error ? error.message : uiText('Password was rejected')],
          },
        ]);
      }
      // Client-side validation already renders field errors. Server failures
      // are toasted by the owning handler; keep the modal and values intact.
    }
  };

  const getRoleColor = (role: DirectoryUser['role']) => {
    switch (role) {
      case 'superadmin':
        return 'purple';
      case 'admin':
        return 'red';
      case 'member':
        return 'blue';
      case 'viewer':
        return 'default';
      default:
        return 'default';
    }
  };

  const columns = [
    {
      title: uiText('User'),
      dataIndex: 'email',
      key: 'email',
      render: (email: string, user: DirectoryUser) => (
        <Space>
          <UserIdentityAvatar user={user} size={28} fontSize="20px" />
          <span>
            <HighlightMatch text={email} query={searchTerm} />
          </span>
        </Space>
      ),
    },
    {
      title: uiText('Name'),
      dataIndex: 'name',
      key: 'name',
      render: (name: string) => (
        <Typography.Text>
          {name ? <HighlightMatch text={name} query={searchTerm} /> : '—'}
        </Typography.Text>
      ),
    },
    // The daemon returns other users' roles to admins only.
    ...(isAdmin
      ? [
          {
            title: uiText('Role'),
            dataIndex: 'role',
            key: 'role',
            width: 120,
            render: (role: DirectoryUser['role']) => (
              <Tag color={getRoleColor(role)}>{role?.toUpperCase()}</Tag>
            ),
          },
        ]
      : []),
    {
      title: uiText('Groups'),
      key: 'groups',
      width: 280,
      render: (_: unknown, user: DirectoryUser) => {
        const userGroupIds = groupsByUser.get(user.user_id) || [];
        if (userGroupIds.length === 0) {
          return <Typography.Text type="secondary">—</Typography.Text>;
        }

        return (
          <Space size={[4, 4]} wrap>
            {userGroupIds
              .map((groupId) => groupById.get(groupId))
              .filter((group): group is Group => Boolean(group))
              .sort((a, b) => a.name.localeCompare(b.name))
              .map((group) => (
                <Tag key={group.group_id}>
                  <HighlightMatch text={group.name} query={searchTerm} />
                </Tag>
              ))}
          </Space>
        );
      },
    },
    {
      title: uiText('Actions'),
      key: 'actions',
      width: 88,
      render: (_: unknown, user: DirectoryUser) => {
        const showEdit = canEditUser(user);
        const showDelete = canDeleteUser(user);
        if (!showEdit && !showDelete) return null;
        return (
          <SettingsActionGroup>
            {showEdit && (
              <Button
                type="text"
                size="small"
                icon={<EditOutlined />}
                aria-label={uiText('Edit {0}', user.email)}
                onClick={() => openDrill({ mode: 'edit', recordId: user.user_id })}
              />
            )}
            {showDelete && (
              <Popconfirm
                title={uiText('Delete user?')}
                description={uiText('Are you sure you want to delete user "{0}"?', user.email)}
                onConfirm={() => handleDelete(user.user_id)}
                okText={uiText('Delete')}
                cancelText={uiText('Cancel')}
                okButtonProps={{ danger: true }}
              >
                <Button
                  type="text"
                  size="small"
                  icon={<DeleteOutlined />}
                  aria-label={uiText('Delete {0}', user.email)}
                  danger
                />
              </Popconfirm>
            )}
          </SettingsActionGroup>
        );
      },
    },
  ];

  // Create user drills in place of the list (no stacked modal). Early-returned
  // so the Content pane swaps list↔editor; the shared shell footer renders
  // Create/Cancel and the breadcrumb ("Users ›") backs out via closeDrill.
  if (isCreating) {
    return (
      <DrillInFrame
        title={uiText('Create User')}
        saveLabel={uiText('Create')}
        dirty={isCreateDirty}
        onSave={handleCreate}
        onBack={() => {
          form.resetFields();
          closeDrill();
        }}
      >
        <Form form={form} layout="vertical" style={{ maxWidth: 520 }}>
          <Form.Item label={uiText('Name')} name="name" style={{ marginBottom: 24 }}>
            <Input placeholder={uiText('John Doe')} />
          </Form.Item>

          <Form.Item
            label={uiText('Email')}
            name="email"
            rules={[
              { required: true, message: uiText('Please enter an email') },
              { type: 'email', message: uiText('Please enter a valid email') },
            ]}
          >
            <Input placeholder="user@example.com" />
          </Form.Item>

          <Form.Item
            label={uiText('Execution Home Key')}
            name="unix_username"
            help={uiText('Optional transitional home key for delegated execution')}
            rules={[
              {
                pattern: EXECUTION_HOME_KEY_PATTERN,
                message: uiText(
                  'Start with a lowercase letter or underscore; then use lowercase letters, numbers, hyphens, or underscores'
                ),
              },
              { max: 32, message: uiText('Execution home key must be 32 characters or less') },
            ]}
          >
            <Input placeholder="johnsmith" maxLength={32} />
          </Form.Item>

          <Form.Item
            label={uiText('Password')}
            name="password"
            extra={passwordPolicyHelp(passwordRequirements)}
            rules={passwordRules(passwordRequirements, { required: true })}
          >
            <Input.Password placeholder="••••••••" autoComplete="new-password" />
          </Form.Item>

          <Form.Item
            label={uiText('Role')}
            name="role"
            initialValue={ROLES.MEMBER}
            rules={[{ required: true, message: uiText('Please select a role') }]}
          >
            <Select
              options={assignableRoleOptions.map((opt) => ({
                value: opt.value,
                label: opt.label,
                title: opt.description,
              }))}
            />
          </Form.Item>

          <Form.Item name="must_change_password" valuePropName="checked" initialValue={false}>
            <Checkbox>{uiText('Force password change on first login')}</Checkbox>
          </Form.Item>
        </Form>
      </DrillInFrame>
    );
  }

  // Edit user drills in place of the list (embedded UserSettingsModal).
  if (editingUser) {
    return (
      <UserSettingsModal
        embedded
        open
        onClose={() => {
          closeDrill();
          void loadGroups();
        }}
        user={editingUser}
        client={client}
        currentUser={currentUser}
        onUpdate={onUpdate}
      />
    );
  }

  const usersTable = (
    <div>
      <ResponsiveSettingsHeader
        title={uiText('Users')}
        description={
          externallyManaged
            ? uiText('User accounts and roles are managed by your identity provider.')
            : uiText('Manage user accounts and permissions.')
        }
        search={
          <Input
            allowClear
            placeholder={uiText('Search name, email, username, role, or groups')}
            value={searchTerm}
            onChange={(event) => setSearchTerm(event.target.value)}
          />
        }
        count={`${users.length} ${users.length === 1 ? 'user' : 'users'}`}
        primaryActions={
          canCreateUsers ? (
            <Button
              type="primary"
              icon={<PlusOutlined />}
              onClick={() => openDrill({ mode: 'create' })}
            >
              {uiText('New User')}
            </Button>
          ) : undefined
        }
      />

      {groupsLoadError && (
        <ActionErrorNotice
          error={groupsLoadError}
          action={{ label: uiText('Try again'), onClick: () => void loadGroups() }}
          style={{ marginBottom: 8 }}
        />
      )}

      <ResponsiveTable
        dataSource={users}
        columns={columns}
        rowKey="user_id"
        pagination={false}
        size="small"
        scroll={{ x: 900 }}
      />
    </div>
  );

  return (
    <Tabs
      defaultActiveKey="users"
      items={[
        { key: 'users', label: uiText('Users'), children: usersTable },
        ...(canManageAvatarSettings
          ? [
              {
                key: 'avatars',
                label: uiText('Avatars'),
                children: (
                  <UserAvatarsTab
                    client={client}
                    gatewayChannelById={gatewayChannelById}
                    identityKey={callerAuthority.identityKey}
                    operationScope={callerAuthority.operationScope}
                  />
                ),
              },
            ]
          : []),
      ]}
    />
  );
};
