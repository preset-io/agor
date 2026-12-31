import { AGENTIC_TOOL_CAPABILITIES, AGENTIC_TOOL_DISPLAY_NAMES } from '@agor/agentic-tools';
import { type AgenticToolReadiness, getAgenticToolUIIntegration } from '@agor/agentic-tools/ui';
import { AgorUserLifecycleAuthority } from '@agor/core/config/browser';
import { EXECUTION_HOME_KEY_PATTERN } from '@agor/core/types';
import type {
  AgenticAuthMethod,
  AgenticToolConfigField,
  AgenticToolName,
  AgorClient,
  ClaudeCredentialSource,
  EnvVarMetadata,
  EnvVarScope,
  Group,
  GroupMembership,
  TenantAgenticToolName,
  UpdateUserInput,
  User,
} from '@agor-live/client';
import {
  AGENTIC_TOOL_NAMES,
  canAssignUserRole,
  hasMinimumRole,
  hasRoleAuthorityOver,
  ROLE_OPTIONS,
  ROLES,
} from '@agor-live/client';
import {
  BellOutlined,
  CheckCircleFilled,
  CloseOutlined,
  CloudUploadOutlined,
  KeyOutlined,
  LockOutlined,
  MinusCircleOutlined,
  SafetyCertificateOutlined,
  SearchOutlined,
  ThunderboltOutlined,
  UserOutlined,
} from '@ant-design/icons';
import type { MenuProps } from 'antd';
import {
  Alert,
  Badge,
  Button,
  Checkbox,
  ConfigProvider,
  Divider,
  Drawer,
  Flex,
  Form,
  Grid,
  Input,
  Layout,
  Menu,
  Modal,
  Popconfirm,
  Select,
  Space,
  Switch,
  Tabs,
  Tag,
  Typography,
  theme,
} from 'antd';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { isIdentityCapabilityAvailable, useAuthConfig } from '../../hooks/useAuthConfig';
import {
  useAuthenticatedAuthorityScope,
  useAuthorityOperationGuard,
} from '../../hooks/useAuthorityOperationGuard';
import { formatMessage, uiLanguage, uiText } from '../../i18n';
import { LanguagePicker } from '../../i18n/LanguagePicker';
import { useAgorStore } from '../../store/agorStore';
import { selectMcpServerById } from '../../store/selectors';
import { buildAgenticToolCredentialPatch } from '../../utils/agenticToolCredentials';
import { DEFAULT_AUDIO_PREFERENCES } from '../../utils/audio';
import { copyToClipboard } from '../../utils/clipboard';
import {
  type ActionErrorCopy,
  describeActionError,
  notConnectedMessage,
} from '../../utils/connectionErrors';
import { isOnboardingDeferred, type OnboardingReopenMode } from '../../utils/onboardingLifecycle';
import {
  passwordPolicyHelp,
  passwordPolicyRequirements,
  passwordRules,
} from '../../utils/passwordPolicy';
import { searchableSelectProps, toGroupSelectOption } from '../../utils/selectSearch';
import { getSettingsSearchTokens, matchesSettingsSearchTokens } from '../../utils/settingsSearch';
import {
  buildConfigFromFormValues,
  getClearedFormValues,
  getFormValuesFromConfig,
  modelLabelForTool,
} from '../AgenticToolConfigForm';
import { ApiKeyFields, type FieldStatus, TOOL_FIELD_CONFIGS } from '../ApiKeyFields';
import { ClaudeAuthSettings } from '../ClaudeAuth';
import { CodexAuthSettings } from '../CodexAuth';
import { ActionErrorNotice } from '../CompactNotice';
import { EnvVarEditor } from '../EnvVarEditor';
import { HighlightMatch } from '../HighlightMatch';
import { SessionMcpServersField } from '../MCPServerSelect';
import { ToolIcon } from '../ToolIcon';
import { ToolBetaBadge } from '../ToolIcon/ToolBetaBadge';
import { UserIdentityAvatar } from '../UserIdentityAvatar';
import { AudioSettingsTab } from './AudioSettingsTab';
import { syncGroupsForUser } from './groupMembershipSync';
import { PersonalApiKeysTab } from './PersonalApiKeysTab';
import { PrimaryTeammatePicker } from './PrimaryTeammatePicker';
import { FieldRow, PanelHeader, SectionDivider, SettingsSection } from './panelPrimitives';
import { DrillInFrame, useSettingsDrill } from './SettingsDrill';
import { UploadsTab } from './UploadsTab';
import { UserAgenticDefaultEditor } from './UserAgenticDefaultEditor';

const { Sider, Content } = Layout;

const AGENTIC_TOOL_TABS = AGENTIC_TOOL_NAMES;

// Panels sharing one persistent Form. Visited panels stay registered while
// hidden so cross-panel saves retain both values and validation rules.
const MAIN_FORM_KEYS = ['profile', 'security', 'preferences', 'access'] as const;

const PROVIDER_KEY_PREFIX = 'provider:';
const DELETE_CONFIG_ACTION = uiText('delete the saved configuration');

type ProviderSubtab = 'auth' | 'defaults';

// Visually-hidden text so a provider's status is never conveyed by the dot
// color alone: assistive tech reads the label while sighted users see the dot.
const SR_ONLY_STYLE: React.CSSProperties = {
  position: 'absolute',
  width: 1,
  height: 1,
  padding: 0,
  margin: -1,
  overflow: 'hidden',
  clip: 'rect(0, 0, 0, 0)',
  whiteSpace: 'nowrap',
  border: 0,
};

function AgenticToolReadinessSlot({
  tool,
  client,
  canLoadReadiness,
  fallback,
  children,
}: {
  tool: AgenticToolName;
  client: AgorClient | null;
  canLoadReadiness: boolean;
  fallback: AgenticToolReadiness;
  children: (status: AgenticToolReadiness) => React.ReactNode;
}) {
  const Readiness = getAgenticToolUIIntegration(tool)?.Readiness;
  return Readiness ? (
    <Readiness client={client} canLoadReadiness={canLoadReadiness}>
      {children}
    </Readiness>
  ) : (
    children(fallback)
  );
}

function agenticToolReadinessTag(status: AgenticToolReadiness): React.ReactNode {
  if (status.tone === 'positive') {
    return (
      <Tag color="success" icon={<CheckCircleFilled />}>
        {formatMessage(uiLanguage, status.label)}
      </Tag>
    );
  }
  if (status.tone === 'info')
    return <Tag color="processing">{formatMessage(uiLanguage, status.label)}</Tag>;
  return <Tag icon={<MinusCircleOutlined />}>{formatMessage(uiLanguage, status.label)}</Tag>;
}

type AgenticConfigFormValues = Parameters<typeof buildConfigFromFormValues>[1] & {
  defaultSelectionSource?: 'workspace_default' | 'preset' | 'inline';
  defaultPresetId?: string;
  mcpServerIds?: string[];
};

const isAgenticToolTab = (value: string): value is AgenticToolName =>
  AGENTIC_TOOL_TABS.includes(value as AgenticToolName);

const providerKeyFor = (tool: AgenticToolName): string => `${PROVIDER_KEY_PREFIX}${tool}`;
const toolFromProviderKey = (key: string): AgenticToolName =>
  key.slice(PROVIDER_KEY_PREFIX.length) as AgenticToolName;

// Deep links (banners, saved URLs) may still carry pre-redesign tab ids. Map
// them onto the current panel keys so a stale link lands on the right panel
// instead of silently falling through to Profile.
const LEGACY_TAB_ALIASES: Record<string, string> = {
  general: 'profile',
  audio: 'preferences',
  'primary-teammate': 'preferences',
  groups: 'access',
  'personal-api-keys': 'tokens',
};

const normalizeInitialKey = (tab?: string): string => {
  if (!tab) return 'profile';
  if (isAgenticToolTab(tab)) return providerKeyFor(tab);
  const key = Object.hasOwn(LEGACY_TAB_ALIASES, tab) ? LEGACY_TAB_ALIASES[tab] : tab;
  if (key.startsWith(PROVIDER_KEY_PREFIX)) {
    return isAgenticToolTab(key.slice(PROVIDER_KEY_PREFIX.length)) ? key : 'profile';
  }
  return Object.hasOwn(PANEL_META, key) ? key : 'profile';
};

// Flat index powering the modal's global search: every setting maps to the
// panel that hosts it. Provider rows are appended per enabled tool at runtime.
// NOTE: when adding a new setting to any panel, add an entry here (with search
// keywords) so it stays findable.
interface SettingIndexEntry {
  label: string;
  keywords?: string;
  panelKey: string;
  /** 'page' = a nav tab/panel itself; 'setting' = a control within a panel. */
  kind: 'page' | 'setting';
  /** For provider settings, the sub-tab the hit should open (auth vs defaults). */
  subtab?: ProviderSubtab;
}

// Single source of truth for each static (non-provider) panel: the nav label,
// its icon, the PanelHeader title, and search-page keywords all read from here
// so casing/keywords never drift across the three call sites.
const PANEL_META: Record<string, { title: string; icon: React.ReactNode; keywords: string }> = {
  profile: {
    title: uiText('Profile'),
    icon: <UserOutlined />,
    keywords: 'account identity name email',
  },
  preferences: {
    title: uiText('Preferences'),
    icon: <BellOutlined />,
    keywords:
      'assistant teammate primary coding agent agentic tool audio sound notification chime event stream',
  },
  security: {
    title: uiText('Security'),
    icon: <LockOutlined />,
    keywords: 'account password credentials',
  },
  tokens: {
    title: uiText('API tokens'),
    icon: <KeyOutlined />,
    keywords: 'api token key ci pipeline',
  },
  uploads: {
    title: uiText('Uploads'),
    icon: <CloudUploadOutlined />,
    keywords: 'files attachments images downloads',
  },
  'env-vars': {
    title: uiText('Environment variables'),
    icon: <ThunderboltOutlined />,
    keywords: 'env vars secrets',
  },
  access: {
    title: uiText('Groups & access'),
    icon: <SafetyCertificateOutlined />,
    keywords: 'admin groups permissions',
  },
};

const panelTitleForKey = (key: string): string =>
  key.startsWith(PROVIDER_KEY_PREFIX)
    ? AGENTIC_TOOL_DISPLAY_NAMES[toolFromProviderKey(key)]
    : (PANEL_META[key]?.title ?? key);

// A "page" hit: a page/tab entry whose visible name matched every query token.
// A page found only via a keyword alias is NOT treated as a page match.
const isPageMatch = (entry: SettingIndexEntry, tokens: string[]): boolean => {
  if (entry.kind !== 'page') return false;
  const labelLc = entry.label.toLowerCase();
  return tokens.every((token) => labelLc.includes(token));
};

export interface UserSettingsModalProps {
  open: boolean;
  onClose: () => void;
  user: User | null;
  client: AgorClient | null;
  currentUser?: User | null;
  onUpdate?: (
    userId: string,
    updates: UpdateUserInput,
    shouldApply?: () => boolean,
    options?: { errorShownInline?: boolean }
  ) => void | Promise<void>;
  onReopenOnboarding?: (
    mode: OnboardingReopenMode,
    shouldApply?: () => boolean
  ) => void | Promise<void>;
  initialTab?: string;
  /**
   * Render the body as an in-place drill-in (no outer Modal) for the Workspace
   * Settings shell. The editor keeps its own panel-aware footer (ownsFooter) and
   * publishes `dirty` for the shell's leave guard. Default false → the standalone
   * Modal/Drawer used by the personal User Settings surface is unchanged.
   */
  embedded?: boolean;
}

const UserSettingsModalForIdentity: React.FC<UserSettingsModalProps> = ({
  open,
  onClose,
  user,
  client,
  currentUser,
  onUpdate,
  onReopenOnboarding,
  initialTab,
  embedded = false,
}) => {
  const { token } = theme.useToken();
  const { config: authConfig, featuresConfig, identityContractState } = useAuthConfig();
  const screens = Grid.useBreakpoint();
  const compact = !screens.md;

  // Entity maps are read from the store rather than drilled through props so
  // the App shell doesn't have to forward them into every modal.
  const mcpServerById = useAgorStore(selectMcpServerById);
  const tenantToolSettings = useAgorStore((state) => state.agenticToolSettingsByName);
  // Tenant tool settings hydrate in the background; until they do, an empty map
  // reports every tool as enabled. Gate provider content on this flag so a
  // disabled-provider deep link can't fail open during the cold-load window.
  const tenantToolSettingsHydrated = useAgorStore((state) => state.agenticToolSettingsHydrated);
  const visibleAgenticToolTabs = useMemo(
    () =>
      AGENTIC_TOOL_TABS.filter(
        (tool) => tenantToolSettings.get(tool as TenantAgenticToolName)?.enabled !== false
      ),
    [tenantToolSettings]
  );

  const [form] = Form.useForm();
  const [rawActiveKey, setActiveKey] = useState<string>(() => normalizeInitialKey(initialTab));
  const [search, setSearch] = useState('');
  const [providerSubtab, setProviderSubtab] = useState<ProviderSubtab>('auth');
  const [savingModal, setSavingModal] = useState(false);
  const [saveError, setSaveError] = useState<ActionErrorCopy | null>(null);
  const [deleteConfigError, setDeleteConfigError] = useState<{
    tool: AgenticToolName;
    error: ActionErrorCopy;
  } | null>(null);
  const initializedUserIdRef = useRef<string | null>(null);
  // A search hit for a provider setting requests the sub-tab it lives on; the
  // provider-subtab reset effect consumes this so the hit lands on the right
  // sub-tab instead of the default Authentication view. Scoped to the provider
  // key so a hit for the ALREADY-active provider can't leak its sub-tab onto
  // the next provider opened.
  const pendingProviderSubtabRef = useRef<{ panelKey: string; subtab: ProviderSubtab } | null>(
    null
  );
  const isAdmin = hasMinimumRole(currentUser?.role, ROLES.ADMIN);
  const externallyManaged =
    authConfig?.identity?.userLifecycle === AgorUserLifecycleAuthority.EXTERNAL;
  const identityWriteAvailable = isIdentityCapabilityAvailable(
    authConfig,
    identityContractState,
    'identityWrite'
  );
  const roleWriteAvailable = isIdentityCapabilityAvailable(
    authConfig,
    identityContractState,
    'roleWrite'
  );
  const passwordWriteAvailable = isIdentityCapabilityAvailable(
    authConfig,
    identityContractState,
    'passwordWrite'
  );
  const passwordRequirements = passwordPolicyRequirements(authConfig?.passwordPolicy);
  const isEditingOther = !!user && !!currentUser && user.user_id !== currentUser.user_id;
  const isSelf = !!user && !!currentUser && user.user_id === currentUser.user_id;
  const canResumeOnboarding =
    isSelf && user?.onboarding_completed !== true && isOnboardingDeferred(user?.preferences);
  const canEditTarget =
    !isEditingOther || (isAdmin && hasRoleAuthorityOver(currentUser?.role, user?.role));
  const callerIdentityKey = currentUser
    ? `${currentUser.user_id}:${currentUser.role}:${user?.user_id ?? '__no-target__'}`
    : null;
  const callerAuthority = useAuthenticatedAuthorityScope(client, callerIdentityKey);
  const operationScope = useMemo(
    () =>
      open && user?.user_id && callerAuthority.operationScope
        ? [...callerAuthority.operationScope, user.user_id, canEditTarget]
        : null,
    [callerAuthority.operationScope, canEditTarget, open, user?.user_id]
  );
  const operationGuard = useAuthorityOperationGuard(operationScope);
  const canAdministerTarget = isAdmin && canEditTarget;
  const canWriteIdentity = canEditTarget && identityWriteAvailable;
  const canWriteRole = canAdministerTarget && !isSelf && roleWriteAvailable;
  const canWritePassword = canEditTarget && passwordWriteAvailable;
  const canWriteExecutionHome = canAdministerTarget && identityWriteAvailable;
  const identityWriteHelp = !identityWriteAvailable
    ? uiText('Managed by your identity provider')
    : canWriteIdentity
      ? undefined
      : uiText('You do not have authority to edit this user');
  const assignableRoleOptions = ROLE_OPTIONS.filter((option) =>
    canAssignUserRole(currentUser?.role, option.value)
  );

  // Authorize the active panel SYNCHRONOUSLY during render (never correct it in
  // an effect): a stale/unauthorized key must resolve to Profile before any
  // content mounts, so the caller-scoped tokens/uploads panels can't start
  // loading the CALLER's data under the edited user's identity, and a
  // tenant-disabled provider deep link can't render its credential controls.
  // Mirrors the permission gating that builds `navGroups`.
  const activeKey = ((): string => {
    if (isEditingOther && !canEditTarget) return 'profile';
    if (rawActiveKey.startsWith(PROVIDER_KEY_PREFIX)) {
      // FAIL CLOSED until availability is known: an unhydrated store reports
      // every tool as enabled, so a disabled-provider deep link would briefly
      // mount its credential/default controls. Resolve to Profile until the
      // settings load, then apply the enabled filter.
      if (!tenantToolSettingsHydrated) return 'profile';
      return visibleAgenticToolTabs.includes(toolFromProviderKey(rawActiveKey))
        ? rawActiveKey
        : 'profile';
    }
    if (rawActiveKey === 'security' && !canWriteExecutionHome && !canWritePassword)
      return 'profile';
    if ((rawActiveKey === 'tokens' || rawActiveKey === 'uploads') && isEditingOther)
      return 'profile';
    if (rawActiveKey === 'access' && !canAdministerTarget) return 'profile';
    return rawActiveKey;
  })();

  // Separate forms for each agentic tool tab
  const [claudeForm] = Form.useForm();
  const [codexForm] = Form.useForm();
  const [geminiForm] = Form.useForm();
  const [opencodeForm] = Form.useForm();
  const [copilotForm] = Form.useForm();
  const [cursorForm] = Form.useForm();
  const [audioForm] = Form.useForm();
  const [primaryToolForm] = Form.useForm();

  const agenticFormByTool = useMemo<Record<AgenticToolName, ReturnType<typeof Form.useForm>[0]>>(
    () => ({
      'claude-code': claudeForm,
      codex: codexForm,
      gemini: geminiForm,
      opencode: opencodeForm,
      copilot: copilotForm,
      cursor: cursorForm,
    }),
    [claudeForm, codexForm, copilotForm, cursorForm, geminiForm, opencodeForm]
  );

  // Jump to initialTab each time the modal opens (e.g. from a banner deep-link).
  useEffect(() => {
    if (open && initialTab) setActiveKey(normalizeInitialKey(initialTab));
  }, [open, initialTab]);

  // Per-tool credential presence state, keyed `${tool}.${field}` for spinner
  // tracking. The actual presence map is rebuilt from `user.agentic_tools`
  // each time the modal opens.
  const [agenticToolStatus, setAgenticToolStatus] = useState<Record<AgenticToolName, FieldStatus>>({
    'claude-code': {},
    codex: {},
    gemini: {},
    opencode: {},
    copilot: {},
    cursor: {},
  });
  const [savingToolField, setSavingToolField] = useState<Record<string, boolean>>({});
  const [agenticAuthMethods, setAgenticAuthMethods] = useState<
    Partial<Record<'claude-code' | 'codex', AgenticAuthMethod>>
  >({});
  const [agenticCredentialSources, setAgenticCredentialSources] = useState<
    Partial<Record<'claude-code', ClaudeCredentialSource>>
  >({});

  // Environment variable management state (scope-aware, v0.5 env-var-access)
  const [userEnvVars, setUserEnvVars] = useState<Record<string, EnvVarMetadata>>({});
  const [savingEnvVars, setSavingEnvVars] = useState<Record<string, boolean>>({});
  const [availableGroups, setAvailableGroups] = useState<Group[]>([]);
  const [userGroupIds, setUserGroupIds] = useState<string[]>([]);
  const [loadingGroups, setLoadingGroups] = useState(false);
  const [groupsLoaded, setGroupsLoaded] = useState(false);
  const [groupsLoadError, setGroupsLoadError] = useState<ActionErrorCopy | null>(null);
  const groupSelectOptions = useMemo(
    () =>
      [...availableGroups].sort((a, b) => a.name.localeCompare(b.name)).map(toGroupSelectOption),
    [availableGroups]
  );

  const [dirtyAgenticConfigTools, setDirtyAgenticConfigTools] = useState<Set<AgenticToolName>>(
    () => new Set()
  );
  const [agenticConfigDraftByTool, setAgenticConfigDraftByTool] = useState<
    Partial<Record<AgenticToolName, AgenticConfigFormValues>>
  >({});
  // `default_mcp_server_ids` is USER-level, but each provider form carries its
  // own `mcpServerIds` field seeded from that shared value. Track which tool most
  // recently edited it so Save reads the intended list instead of whichever tool
  // happened to sort first in the dirty set (which dropped the newer edit).
  const [mcpEditSourceTool, setMcpEditSourceTool] = useState<AgenticToolName | null>(null);

  // The shared `form` (+ audioForm) backs Profile/Security/Preferences/Access.
  // Track which of those panels the user has edited so Save flushes ALL of them
  // — otherwise editing one panel and saving from another would drop the edit.
  const [dirtyMainPanels, setDirtyMainPanels] = useState<Set<string>>(() => new Set());

  // Socket reauthentication preserves this same user's form drafts, but any
  // spinner/result ownership belongs to the old authority generation. Release
  // those locks synchronously so a stale finally block cannot wedge Settings.
  // biome-ignore lint/correctness/useExhaustiveDependencies: operationScope intentionally releases stale generation-owned UI locks
  useLayoutEffect(() => {
    setSavingModal(false);
    setSaveError(null);
    setSavingToolField({});
    setSavingEnvVars({});
    setLoadingGroups(false);
  }, [operationScope]);

  const markMainPanelDirty = useCallback((panel: string) => {
    setDirtyMainPanels((prev) => (prev.has(panel) ? prev : new Set(prev).add(panel)));
  }, []);

  const markAgenticConfigDirty = useCallback((tool: AgenticToolName) => {
    setDirtyAgenticConfigTools((prev) => {
      if (prev.has(tool)) return prev;
      const next = new Set(prev);
      next.add(tool);
      return next;
    });
  }, []);

  // Initialize forms when user changes or modal opens. A deep-linked
  // `initialTab` must win here, otherwise this init (which runs after the
  // initialTab effect on open) would reset the modal back to Profile.
  const initializeForms = useCallback(
    (userData: User) => {
      setActiveKey(normalizeInitialKey(initialTab));
      setDirtyAgenticConfigTools(new Set());
      setAgenticConfigDraftByTool({});
      setMcpEditSourceTool(null);
      setDirtyMainPanels(new Set());
      setSearch('');

      form.setFieldsValue({
        email: userData.email,
        name: userData.name,
        role: userData.role,
        unix_username: userData.unix_username,
        groupIds: [],
        eventStreamEnabled: userData.preferences?.eventStream?.enabled ?? true,
        useSlackAvatar: userData.preferences?.use_slack_avatar !== false,
        must_change_password: userData.must_change_password ?? false,
      });
      primaryToolForm.setFieldValue('primaryAgenticTool', userData.primary_agentic_tool);
    },
    [form, initialTab, primaryToolForm]
  );

  const loadUserGroups = useCallback(async () => {
    const operation = operationGuard.begin();
    const userId = user?.user_id;
    if (!operation.isCurrent()) return;
    if (!client || !userId || !canAdministerTarget) {
      setAvailableGroups([]);
      setUserGroupIds([]);
      setGroupsLoaded(false);
      setGroupsLoadError(null);
      form.setFieldValue('groupIds', []);
      return;
    }

    setLoadingGroups(true);
    setGroupsLoaded(false);
    setGroupsLoadError(null);
    try {
      const [groups, memberships] = await Promise.all([
        client.service('groups').findAll({ query: { archived: false } }),
        client.service('group-memberships').findAll({ query: { user_id: userId } }),
      ]);
      if (!operation.isCurrent()) return;
      const nextGroupIds = (memberships as GroupMembership[]).map(
        (membership) => membership.group_id
      );
      setAvailableGroups(groups as Group[]);
      setUserGroupIds(nextGroupIds);
      setGroupsLoaded(true);
      form.setFieldValue('groupIds', nextGroupIds);
    } catch (error) {
      if (!operation.isCurrent()) return;
      setGroupsLoadError(describeActionError(uiText('load groups'), error, { idempotent: true }));
    } finally {
      if (operation.isCurrent()) setLoadingGroups(false);
    }
  }, [canAdministerTarget, client, form, operationGuard, user?.user_id]);

  // Initialize when modal opens with user data
  useEffect(() => {
    if (!open) {
      initializedUserIdRef.current = null;
      return;
    }

    const userId = user?.user_id;
    if (!user || !userId || initializedUserIdRef.current === userId) return;

    initializedUserIdRef.current = userId;
    initializeForms(user);
    void loadUserGroups();
  }, [open, user, initializeForms, loadUserGroups]);

  const activeTool: AgenticToolName | null = activeKey.startsWith(PROVIDER_KEY_PREFIX)
    ? toolFromProviderKey(activeKey)
    : null;

  // Lazily retain form panels, not caller-scoped tokens/uploads or live auth UIs.
  // Unmounting Form.Items loses their validators even though Ant preserves values.
  const [visitedFormPanels, setVisitedFormPanels] = useState<Set<string>>(() => new Set());
  const isFormPanel =
    MAIN_FORM_KEYS.includes(activeKey as (typeof MAIN_FORM_KEYS)[number]) || activeTool !== null;
  const mountedFormPanels = new Set(visitedFormPanels);
  if (open && isFormPanel) mountedFormPanels.add(activeKey);
  useEffect(() => {
    if (!open) {
      setVisitedFormPanels(new Set());
    } else if (isFormPanel) {
      setVisitedFormPanels((previous) =>
        previous.has(activeKey) ? previous : new Set([...previous, activeKey])
      );
    }
  }, [activeKey, isFormPanel, open]);

  // Reset (or force) the provider sub-tab whenever the active provider changes.
  // Tools with neither host nor package-owned auth settings only have Session
  // Defaults, so they land there directly.
  useEffect(() => {
    if (!activeTool) return;
    // A pending sub-tab from a search hit wins over the default, but only for
    // the provider it targeted; consume it once regardless so it can't leak.
    const pending = pendingProviderSubtabRef.current;
    pendingProviderSubtabRef.current = null;
    const requested = pending?.panelKey === providerKeyFor(activeTool) ? pending.subtab : undefined;
    const hasAuth =
      (TOOL_FIELD_CONFIGS[activeTool] ?? []).length > 0 ||
      !!getAgenticToolUIIntegration(activeTool)?.ProviderSettings;
    setProviderSubtab(requested ?? (hasAuth ? 'auth' : 'defaults'));
  }, [activeTool]);

  // Hydrate tab-specific forms only after that tab has rendered its
  // corresponding <Form>. Calling setFieldsValue on never-mounted form
  // instances triggers Ant's "useForm is not connected" console warning.
  //
  // `agenticConfigDraftByTool` is intentionally NOT a dependency: it is read as
  // a "prefer the in-progress edit over the persisted config" source, but must
  // not itself re-trigger hydration. On tab switch the effect already re-runs
  // (via `activeKey`) with a fresh closure over the latest draft. Including the
  // draft in the deps caused a post-save revert (#1769): `saveAgenticConfigs`
  // clears the draft immediately after the patch resolves, which re-ran this
  // effect against a `user` prop that had not yet been refreshed by the realtime
  // `patched` event — reapplying the stale/empty config and wiping the just-saved
  // model. Reacting only to `activeKey`/`user`/`open` keeps hydration correct
  // while leaving the saved value in place until fresh `user` data arrives.
  // biome-ignore lint/correctness/useExhaustiveDependencies: draft is read-only here; see comment above.
  useEffect(() => {
    if (!open || !user) return;

    if (activeTool) {
      agenticFormByTool[activeTool].setFieldsValue({
        ...getFormValuesFromConfig(activeTool, user.default_agentic_config?.[activeTool]),
        mcpServerIds: user.default_mcp_server_ids ?? [],
        defaultSelectionSource:
          user.default_agentic_selection?.[activeTool]?.source ??
          (user.default_agentic_config?.[activeTool] ? 'inline' : 'workspace_default'),
        defaultPresetId:
          user.default_agentic_selection?.[activeTool]?.source === 'preset'
            ? user.default_agentic_selection[activeTool].preset_id
            : undefined,
        ...agenticConfigDraftByTool[activeTool],
      });
      return;
    }

    // Seed the audio form from persisted values only while it is still
    // pristine. Once the user has edited Preferences, navigating away and back
    // must preserve the in-progress draft rather than reverting to the saved
    // values — the same draft-preservation contract as the agentic config above
    // (and the #1769 revert). `dirtyMainPanels` is intentionally read via the
    // fresh closure, not a dependency, so it never re-triggers hydration.
    if (activeKey === 'preferences' && !dirtyMainPanels.has('preferences')) {
      const audioPrefs = user.preferences?.audio;
      audioForm.setFieldsValue({
        enabled: audioPrefs?.enabled ?? DEFAULT_AUDIO_PREFERENCES.enabled,
        chime: audioPrefs?.chime ?? DEFAULT_AUDIO_PREFERENCES.chime,
        volume: audioPrefs?.volume ?? DEFAULT_AUDIO_PREFERENCES.volume,
        minDurationSeconds:
          audioPrefs?.minDurationSeconds ?? DEFAULT_AUDIO_PREFERENCES.minDurationSeconds,
      });
    }
  }, [activeKey, activeTool, audioForm, agenticFormByTool, open, user]);

  // Rehydrate per-tool credential presence and env-var metadata from the
  // server every time the modal opens, so flags reflect the latest patch.
  useEffect(() => {
    if (!open) return;

    const next: Record<AgenticToolName, FieldStatus> = {
      'claude-code': {},
      codex: {},
      gemini: {},
      opencode: {},
      copilot: {},
      cursor: {},
    };
    const stored = user?.agentic_tools;
    if (stored) {
      for (const tool of Object.keys(next) as AgenticToolName[]) {
        const flags = (stored as Record<string, Record<string, boolean> | undefined>)[tool];
        if (flags) {
          next[tool] = { ...flags };
        }
      }
    }
    setAgenticToolStatus(next);
    setAgenticAuthMethods(user?.agentic_auth_methods ?? {});
    setAgenticCredentialSources(user?.agentic_credential_sources ?? {});

    if (user?.env_vars) {
      setUserEnvVars(user.env_vars);
    } else {
      setUserEnvVars({});
    }
  }, [open, user]);

  const inlineSavePending =
    Object.values(savingToolField).some(Boolean) || Object.values(savingEnvVars).some(Boolean);
  const saving = savingModal || inlineSavePending;

  const handleClose = () => {
    form.resetFields();
    setSaveError(null);
    setAvailableGroups([]);
    setUserGroupIds([]);
    setGroupsLoaded(false);
    setDirtyAgenticConfigTools(new Set());
    setAgenticConfigDraftByTool({});
    setMcpEditSourceTool(null);
    setDirtyMainPanels(new Set());
    setActiveKey('profile');
    setSearch('');
    onClose();
  };

  const requestClose = () => {
    // Let persistence settle before dismissing the field saving/error state.
    if (!saving) handleClose();
  };
  // Inside Workspace Settings, Close runs the drill-in's unsaved-changes guard;
  // outside a drill shell this leaves at once.
  const { confirmLeaveIfDirty } = useSettingsDrill();

  const syncUserGroups = async (
    nextGroupIds: string[],
    operation: ReturnType<typeof operationGuard.begin>
  ) => {
    if (!client || !user || !canAdministerTarget || !groupsLoaded || !operation.isCurrent()) {
      return;
    }
    await syncGroupsForUser(client, user.user_id, userGroupIds, nextGroupIds);
    if (!operation.isCurrent()) return;
    setUserGroupIds(nextGroupIds);
  };

  const getAgenticConfigToolsToSave = (activeToolName?: AgenticToolName): AgenticToolName[] => [
    ...new Set([
      ...dirtyAgenticConfigTools,
      ...(activeToolName ? [activeToolName] : []),
    ] satisfies AgenticToolName[]),
  ];

  const buildAgenticConfigUpdates = (tools: AgenticToolName[]): UpdateUserInput => {
    if (!user || tools.length === 0) return {};

    const nextConfig: NonNullable<UpdateUserInput['default_agentic_config']> = {
      ...(user.default_agentic_config ?? {}),
    };
    const nextSelections: NonNullable<UpdateUserInput['default_agentic_selection']> = {
      ...(user.default_agentic_selection ?? {}),
    };

    for (const tool of tools) {
      const values: AgenticConfigFormValues =
        agenticConfigDraftByTool[tool] ??
        (agenticFormByTool[tool].getFieldsValue() as AgenticConfigFormValues);
      if (values.defaultSelectionSource === 'inline') {
        nextConfig[tool] = buildConfigFromFormValues(tool, values);
      }
      nextSelections[tool] =
        values.defaultSelectionSource === 'preset' && values.defaultPresetId
          ? { source: 'preset', preset_id: values.defaultPresetId as never }
          : values.defaultSelectionSource === 'inline'
            ? { source: 'inline' }
            : { source: 'workspace_default' };
    }

    // `default_mcp_server_ids` is user-level, so read it from the tool that most
    // recently edited it (falling back to the first saved tool). Reading from
    // `tools[0]` alone dropped the newer edit when two tools were dirty.
    const mcpSourceTool =
      mcpEditSourceTool && tools.includes(mcpEditSourceTool) ? mcpEditSourceTool : tools[0];
    const defaultMcpServerIds = mcpSourceTool
      ? ((agenticConfigDraftByTool[mcpSourceTool]?.mcpServerIds ??
          agenticFormByTool[mcpSourceTool].getFieldValue('mcpServerIds')) as string[] | undefined)
      : user.default_mcp_server_ids;
    return {
      default_agentic_config: nextConfig,
      default_agentic_selection: nextSelections,
      default_mcp_server_ids: defaultMcpServerIds ?? [],
    };
  };

  const validateMainPanels = async (
    panels: Set<string>,
    operation: ReturnType<typeof operationGuard.begin>
  ) => {
    const panelFields: Record<string, string[]> = {
      profile: [...(canWriteIdentity ? ['email', 'name'] : []), ...(canWriteRole ? ['role'] : [])],
      security: [
        ...(canWriteExecutionHome ? ['unix_username'] : []),
        ...(canWritePassword ? ['password'] : []),
      ],
    };
    for (const panel of panels) {
      if (!operation.isCurrent()) return;
      try {
        await form.validateFields(panelFields[panel] ?? []);
        if (panel === 'preferences') await audioForm.validateFields();
      } catch (error) {
        if (!operation.isCurrent()) return;
        setActiveKey(panel);
        setSearch('');
        throw error;
      }
    }
  };

  const validateAgenticConfigs = async (
    tools: AgenticToolName[],
    operation: ReturnType<typeof operationGuard.begin>
  ) => {
    for (const tool of tools) {
      if (!operation.isCurrent()) return;
      if (!tenantToolSettingsHydrated || !visibleAgenticToolTabs.includes(tool)) {
        throw new Error(
          uiText('Provider availability changed. Reopen Settings before saving these defaults.')
        );
      }
      try {
        await agenticFormByTool[tool].validateFields();
      } catch (error) {
        if (!operation.isCurrent()) return;
        setActiveKey(providerKeyFor(tool));
        setProviderSubtab('defaults');
        pendingProviderSubtabRef.current = { panelKey: providerKeyFor(tool), subtab: 'defaults' };
        setSearch('');
        throw error;
      }
    }
  };

  // Profile panel: identity fields + Slack-avatar preference.
  // Commit every edited main-form panel in a single patch. Building one
  // `preferences` object here (rather than one patch per panel) is what keeps a
  // Profile edit and a Preferences edit from clobbering each other's keys when
  // both are flushed against the same not-yet-refreshed `user` prop.
  const commitMainPanels = async (
    panels: Set<string>,
    operation: ReturnType<typeof operationGuard.begin>,
    agenticUpdates: UpdateUserInput
  ): Promise<boolean> => {
    if (!user || !canEditTarget || !operation.isCurrent()) return false;

    try {
      const updates: UpdateUserInput = { ...agenticUpdates };
      const nextPreferences: NonNullable<UpdateUserInput['preferences']> = { ...user.preferences };
      let preferencesTouched = false;

      if (panels.has('profile')) {
        const values = form.getFieldsValue(['email', 'name', 'role', 'useSlackAvatar']);
        if (canWriteIdentity) {
          updates.email = values.email;
          updates.name = values.name;
        }
        if (values.useSlackAvatar === false) {
          nextPreferences.use_slack_avatar = false;
        } else {
          delete nextPreferences.use_slack_avatar;
        }
        preferencesTouched = true;
        if (canWriteRole) updates.role = values.role;
      }

      if (panels.has('security')) {
        const values = form.getFieldsValue(['unix_username', 'password']);
        if (canWriteExecutionHome) updates.unix_username = values.unix_username;
        if (canWritePassword && typeof values.password === 'string' && values.password !== '') {
          updates.password = values.password;
        }
      }

      if (panels.has('preferences')) {
        const audioValues = audioForm.getFieldsValue(true);
        nextPreferences.audio = {
          enabled: audioValues.enabled,
          chime: audioValues.chime,
          volume: audioValues.volume,
          minDurationSeconds: audioValues.minDurationSeconds,
        };
        nextPreferences.eventStream = { enabled: form.getFieldValue('eventStreamEnabled') ?? true };
        const primaryAgenticTool = primaryToolForm.getFieldValue('primaryAgenticTool') as
          | AgenticToolName
          | undefined;
        if (primaryAgenticTool !== undefined) {
          updates.primary_agentic_tool = primaryAgenticTool;
        }
        preferencesTouched = true;
      }

      if (panels.has('access') && canAdministerTarget && isEditingOther && canWritePassword) {
        updates.must_change_password = form.getFieldValue('must_change_password');
      }

      if (preferencesTouched) updates.preferences = nextPreferences;

      if (!operation.isCurrent()) return false;
      if (Object.keys(updates).length > 0) {
        await onUpdate?.(user.user_id, updates, operation.isCurrent, { errorShownInline: true });
      }
      if (!operation.isCurrent()) return false;
      if (panels.has('security')) form.setFieldValue('password', '');
      if (panels.has('access')) {
        if (!operation.isCurrent()) return false;
        await syncUserGroups(form.getFieldValue('groupIds') || [], operation);
      }
      return operation.isCurrent();
    } catch (err) {
      if (!operation.isCurrent()) return false;
      setSaveError(describeActionError(uiText('save your settings'), err, { idempotent: true }));
      return false;
    }
  };

  // Persist a per-tool credential field. Patch is shaped as
  // `{ agentic_tools: { [tool]: { [field]: value | null } } }` — the daemon
  // service merges only the touched fields and encrypts at rest.
  const handleToolFieldSave = async (
    tool: AgenticToolName,
    field: AgenticToolConfigField,
    value: string
  ): Promise<void> => {
    const operation = operationGuard.begin();
    if (!user || !operation.isCurrent()) return;
    const spinnerKey = `${tool}.${field}`;

    try {
      setSavingToolField((prev) => ({ ...prev, [spinnerKey]: true }));
      const patch = buildAgenticToolCredentialPatch(tool, field, value);
      await onUpdate?.(user.user_id, patch, operation.isCurrent, { errorShownInline: true });
      if (!operation.isCurrent()) return;
      if (patch.agentic_auth_methods) {
        setAgenticAuthMethods((current) => ({ ...current, ...patch.agentic_auth_methods }));
      }
      if (patch.agentic_credential_sources) {
        setAgenticCredentialSources((current) => ({
          ...current,
          ...patch.agentic_credential_sources,
        }));
      }
      setAgenticToolStatus((prev) => ({
        ...prev,
        [tool]: { ...(prev[tool] ?? {}), [field]: true },
      }));
    } catch (err) {
      if (!operation.isCurrent()) return;
      throw err;
    } finally {
      if (operation.isCurrent()) {
        setSavingToolField((prev) => ({ ...prev, [spinnerKey]: false }));
      }
    }
  };

  // Clear a per-tool credential field by sending `null` in the patch.
  const handleToolFieldClear = async (
    tool: AgenticToolName,
    field: AgenticToolConfigField
  ): Promise<void> => {
    const operation = operationGuard.begin();
    if (!user || !operation.isCurrent()) return;
    const spinnerKey = `${tool}.${field}`;

    try {
      setSavingToolField((prev) => ({ ...prev, [spinnerKey]: true }));
      const patch = buildAgenticToolCredentialPatch(tool, field, null);
      await onUpdate?.(user.user_id, patch, operation.isCurrent, { errorShownInline: true });
      if (!operation.isCurrent()) return;
      if (patch.agentic_auth_methods) {
        setAgenticAuthMethods((current) => ({ ...current, ...patch.agentic_auth_methods }));
      }
      if (tool === 'claude-code') {
        const remaining = { ...(agenticToolStatus[tool] ?? {}) };
        delete remaining[field];
        setAgenticCredentialSources((current) => {
          const active = current['claude-code'];
          const clearedActiveToken =
            field === 'CLAUDE_CODE_OAUTH_TOKEN' &&
            (active === 'subscription_token' ||
              (active === undefined &&
                agenticAuthMethods['claude-code'] === 'subscription' &&
                !!agenticToolStatus['claude-code']?.CLAUDE_CODE_OAUTH_TOKEN));
          const clearedLastApiCredential =
            active === 'api_key' &&
            (field === 'ANTHROPIC_API_KEY' || field === 'ANTHROPIC_AUTH_TOKEN') &&
            !remaining.ANTHROPIC_API_KEY &&
            !remaining.ANTHROPIC_AUTH_TOKEN;
          return clearedActiveToken || clearedLastApiCredential
            ? { ...current, 'claude-code': 'none' }
            : current;
        });
      }
      setAgenticToolStatus((prev) => {
        const nextToolFields = { ...(prev[tool] ?? {}) };
        delete nextToolFields[field];
        return { ...prev, [tool]: nextToolFields };
      });
    } catch (err) {
      if (!operation.isCurrent()) return;
      throw err;
    } finally {
      if (operation.isCurrent()) {
        setSavingToolField((prev) => ({ ...prev, [spinnerKey]: false }));
      }
    }
  };

  const handleAuthMethodChange = async (
    tool: 'claude-code' | 'codex',
    method: AgenticAuthMethod
  ) => {
    const operation = operationGuard.begin();
    if (!user || !operation.isCurrent()) return;
    const next = { ...agenticAuthMethods, [tool]: method };
    setAgenticAuthMethods(next);
    try {
      // The service merges this map. Re-sending another tool's method is a
      // credential mutation, not a no-op, and can retire its managed OAuth grant.
      await onUpdate?.(
        user.user_id,
        { agentic_auth_methods: { [tool]: method } },
        operation.isCurrent
      );
    } catch (error) {
      if (!operation.isCurrent()) return;
      setAgenticAuthMethods(user.agentic_auth_methods ?? {});
      throw error;
    }
  };

  // Handle env var save (value + scope). v0.5 env-var-access.
  const handleEnvVarSave = async (key: string, value: string, scope: EnvVarScope) => {
    const operation = operationGuard.begin();
    if (!user || !operation.isCurrent()) return;

    try {
      setSavingEnvVars((prev) => ({ ...prev, [key]: true }));
      await onUpdate?.(
        user.user_id,
        {
          env_vars: { [key]: value },
          env_var_scopes: { [key]: scope },
        },
        operation.isCurrent,
        { errorShownInline: true }
      );
      if (!operation.isCurrent()) return;
      setUserEnvVars((prev) => ({
        ...prev,
        [key]: { set: true, scope, resource_id: null },
      }));
    } catch (err) {
      if (!operation.isCurrent()) return;
      throw err;
    } finally {
      if (operation.isCurrent()) setSavingEnvVars((prev) => ({ ...prev, [key]: false }));
    }
  };

  // Handle scope change for an existing env var (no value rotation).
  const handleEnvVarScopeChange = async (key: string, scope: EnvVarScope) => {
    const operation = operationGuard.begin();
    if (!user || !operation.isCurrent()) return;
    try {
      setSavingEnvVars((prev) => ({ ...prev, [key]: true }));
      await onUpdate?.(user.user_id, { env_var_scopes: { [key]: scope } }, operation.isCurrent, {
        errorShownInline: true,
      });
      if (!operation.isCurrent()) return;
      setUserEnvVars((prev) => ({
        ...prev,
        [key]: { ...(prev[key] ?? { set: true }), set: true, scope, resource_id: null },
      }));
    } catch (err) {
      if (!operation.isCurrent()) return;
      throw err;
    } finally {
      if (operation.isCurrent()) setSavingEnvVars((prev) => ({ ...prev, [key]: false }));
    }
  };

  // Handle env var delete
  const handleEnvVarDelete = async (key: string) => {
    const operation = operationGuard.begin();
    if (!user || !operation.isCurrent()) return;

    try {
      setSavingEnvVars((prev) => ({ ...prev, [key]: true }));
      await onUpdate?.(user.user_id, { env_vars: { [key]: null } }, operation.isCurrent, {
        errorShownInline: true,
      });
      if (!operation.isCurrent()) return;
      setUserEnvVars((prev) => {
        const updated = { ...prev };
        delete updated[key];
        return updated;
      });
    } catch (err) {
      if (!operation.isCurrent()) return;
      throw err;
    } finally {
      if (operation.isCurrent()) setSavingEnvVars((prev) => ({ ...prev, [key]: false }));
    }
  };

  // Handle agentic tool config clear
  const handleAgenticConfigClear = (tool: AgenticToolName) => {
    const clearedValues: AgenticConfigFormValues = {
      ...agenticFormByTool[tool].getFieldsValue(true),
      ...getClearedFormValues(tool),
      defaultSelectionSource: 'workspace_default',
      defaultPresetId: undefined,
    };
    agenticFormByTool[tool].setFieldsValue(clearedValues);
    setAgenticConfigDraftByTool((prev) => ({ ...prev, [tool]: clearedValues }));
    markAgenticConfigDirty(tool);
  };

  // Resolve a tool's effective credential source, auth method, and connection
  // status. Shared by the sidebar status dot and the provider panel so both
  // read from one place instead of drifting.
  const resolveProvider = useCallback(
    (tool: AgenticToolName) => {
      // Field set is owned by ApiKeyFields' `TOOL_FIELD_CONFIGS`. Claude and Codex
      // expose an explicit method so dormant credentials are never selected by accident.
      const allToolFields = TOOL_FIELD_CONFIGS[tool] ?? [];
      const fieldStatus: FieldStatus = agenticToolStatus[tool] ?? {};
      const claudeSource =
        tool === 'claude-code' ? agenticCredentialSources['claude-code'] : undefined;
      const authMethod =
        tool === 'claude-code'
          ? claudeSource === 'managed_file' ||
            claudeSource === 'managed_oauth' ||
            claudeSource === 'subscription_token'
            ? 'subscription'
            : claudeSource === 'api_key' || claudeSource === 'none'
              ? 'api_key'
              : (agenticAuthMethods['claude-code'] ??
                (fieldStatus.CLAUDE_CODE_OAUTH_TOKEN ? 'subscription' : 'api_key'))
          : tool === 'codex'
            ? (agenticAuthMethods.codex ?? 'api_key')
            : undefined;
      const toolFields = allToolFields.filter((field) => {
        if (tool === 'claude-code') {
          return authMethod === 'subscription'
            ? field.field === 'CLAUDE_CODE_OAUTH_TOKEN'
            : field.field !== 'CLAUDE_CODE_OAUTH_TOKEN';
        }
        return tool !== 'codex' || authMethod === 'api_key';
      });
      const tenantSettings = tenantToolSettings.get(tool as TenantAgenticToolName);
      const resolutionPolicy = tenantSettings?.resolution_policy ?? 'user_preferred';
      const personalConfigured =
        tool === 'claude-code'
          ? claudeSource === 'managed_file' ||
            claudeSource === 'managed_oauth' ||
            (claudeSource === 'subscription_token' && !!fieldStatus.CLAUDE_CODE_OAUTH_TOKEN) ||
            (claudeSource === 'api_key' &&
              (!!fieldStatus.ANTHROPIC_API_KEY || !!fieldStatus.ANTHROPIC_AUTH_TOKEN)) ||
            (claudeSource === undefined &&
              (authMethod === 'subscription'
                ? !!fieldStatus.CLAUDE_CODE_OAUTH_TOKEN
                : !!fieldStatus.ANTHROPIC_API_KEY || !!fieldStatus.ANTHROPIC_AUTH_TOKEN))
          : (tool === 'codex' && authMethod === 'subscription') ||
            toolFields.some(
              ({ field }) => fieldStatus[field] && !String(field).endsWith('_BASE_URL')
            );
      const workspaceConfigured = Object.entries(tenantSettings?.connection ?? {}).some(
        ([field, status]) => status?.configured && !field.endsWith('_BASE_URL')
      );
      const managedByWorkspace = resolutionPolicy === 'tenant_required';
      const personalSource = personalConfigured ? 'personal' : null;
      const workspaceSource = workspaceConfigured ? 'workspace' : null;
      const effectiveSource =
        resolutionPolicy === 'user_required'
          ? personalSource
          : managedByWorkspace
            ? workspaceSource
            : resolutionPolicy === 'tenant_preferred'
              ? (workspaceSource ?? personalSource)
              : (personalSource ?? workspaceSource);
      // An unresolvable credential reads as "not connected" even under a
      // workspace-managed policy — otherwise a tenant_required tool with no
      // workspace credential would show a "managed" dot while its own panel
      // says the effective source is Unavailable.
      const status: AgenticToolReadiness =
        effectiveSource === null
          ? { tone: 'neutral', label: uiText('Not connected') }
          : managedByWorkspace
            ? { tone: 'info', label: uiText('Managed by workspace') }
            : { tone: 'positive', label: uiText('Connected') };
      return {
        allToolFields,
        fieldStatus,
        authMethod,
        claudeSource,
        toolFields,
        resolutionPolicy,
        personalConfigured,
        managedByWorkspace,
        effectiveSource,
        status,
      };
    },
    [agenticAuthMethods, agenticCredentialSources, agenticToolStatus, tenantToolSettings]
  );

  const statusDotColor = useMemo<Record<AgenticToolReadiness['tone'], string>>(
    () => ({
      positive: token.colorSuccess,
      neutral: token.colorTextQuaternary,
      info: token.colorPrimary,
    }),
    [token.colorSuccess, token.colorTextQuaternary, token.colorPrimary]
  );

  // Scoped theme for the modal nav: a muted selected-pill so the rail reads like
  // the rest of the app (v6's default selected bg is too bright here).
  const scopedTheme = useMemo(
    () => ({
      components: {
        Menu: {
          itemSelectedBg: token.colorFillTertiary,
          itemSelectedColor: token.colorPrimary,
        },
      },
    }),
    [token.colorFillTertiary, token.colorPrimary]
  );

  // Sidebar navigation model. Kept as plain data so the same structure feeds
  // both the AntD menu and the search filter.
  const navGroups = useMemo(() => {
    if (isEditingOther && !canEditTarget) {
      return [
        {
          key: 'grp-account',
          label: uiText('Account'),
          children: [{ key: 'profile', ...PANEL_META.profile }],
        },
      ];
    }
    const groups: Array<{
      key: string;
      label: string;
      children: Array<{
        key: string;
        title: string;
        icon?: React.ReactNode;
        provider?: {
          tool: AgenticToolName;
          fallbackStatus: AgenticToolReadiness;
        };
      }>;
    }> = [
      {
        key: 'grp-account',
        label: uiText('Account'),
        children: [
          { key: 'profile', ...PANEL_META.profile },
          { key: 'preferences', ...PANEL_META.preferences },
          ...(!canWriteExecutionHome && !canWritePassword
            ? []
            : [{ key: 'security', ...PANEL_META.security }]),
          // Personal API tokens and uploads are scoped to the signed-in caller,
          // so they are meaningless (and misleading) when an admin edits another
          // user. The caller-scoped Primary Assistant control lives within
          // Preferences and is hidden there while editing another user.
          ...(isEditingOther
            ? []
            : [
                { key: 'tokens', ...PANEL_META.tokens },
                { key: 'uploads', ...PANEL_META.uploads },
              ]),
        ],
      },
      {
        key: 'grp-providers',
        label: uiText('AI Providers'),
        children: visibleAgenticToolTabs.map((tool) => ({
          key: providerKeyFor(tool),
          title: AGENTIC_TOOL_DISPLAY_NAMES[tool],
          provider: { tool, fallbackStatus: resolveProvider(tool).status },
        })),
      },
      {
        key: 'grp-environment',
        label: uiText('Environment'),
        children: [{ key: 'env-vars', ...PANEL_META['env-vars'] }],
      },
    ];

    if (canAdministerTarget) {
      groups.push({
        key: 'grp-admin',
        label: uiText('Admin'),
        children: [{ key: 'access', ...PANEL_META.access }],
      });
    }
    return groups;
  }, [
    canAdministerTarget,
    canEditTarget,
    canWriteExecutionHome,
    canWritePassword,
    isEditingOther,
    resolveProvider,
    visibleAgenticToolTabs,
  ]);

  const menuItems: MenuProps['items'] = useMemo(
    () =>
      navGroups.map((group) => ({
        key: group.key,
        type: 'group' as const,
        label: group.label,
        children: group.children.map((child) => ({
          key: child.key,
          icon: child.icon,
          label: child.provider ? (
            <AgenticToolReadinessSlot
              tool={child.provider.tool}
              client={client}
              canLoadReadiness={isSelf}
              fallback={child.provider.fallbackStatus}
            >
              {(status) => (
                <Space size={8}>
                  <Badge color={statusDotColor[status.tone]} />
                  <span>{child.title}</span>
                  {child.provider && <ToolBetaBadge tool={child.provider.tool} />}
                  <span style={SR_ONLY_STYLE}>{formatMessage(uiLanguage, status.label)}</span>
                </Space>
              )}
            </AgenticToolReadinessSlot>
          ) : (
            child.title
          ),
        })),
      })),
    [client, isSelf, navGroups, statusDotColor]
  );

  const activeInNav = navGroups.some((group) =>
    group.children.some((child) => child.key === activeKey)
  );

  // Global search index across every panel's contents. Settings are pushed
  // before pages so that, among equally-ranked keyword-only hits, a specific
  // setting sorts ahead of a broad page-alias hit. Labels mirror the RENDERED
  // labels so searching what's on screen finds it; the friendly/older phrasing
  // lives in `keywords`.
  const settingsIndex = useMemo<SettingIndexEntry[]>(() => {
    const entries: SettingIndexEntry[] = [
      { label: uiText('Name'), kind: 'setting', panelKey: 'profile' },
      { label: uiText('Emoji'), kind: 'setting', keywords: 'avatar icon', panelKey: 'profile' },
      { label: uiText('Email'), kind: 'setting', panelKey: 'profile' },
      {
        label: uiText('Use Slack avatar when available'),
        kind: 'setting',
        keywords: 'profile image picture',
        panelKey: 'profile',
      },
      {
        label: uiText('Role'),
        kind: 'setting',
        keywords: 'permission admin member viewer',
        panelKey: 'profile',
      },
      {
        label: uiText('Enable chimes'),
        kind: 'setting',
        keywords: 'sound audio notification dźwięk dzwiek powiadomienia',
        panelKey: 'preferences',
      },
      {
        label: uiText('Volume'),
        kind: 'setting',
        keywords: 'sound audio loudness dźwięk glosnosc dzwiek',
        panelKey: 'preferences',
      },
      {
        label: uiText('Chime sound'),
        kind: 'setting',
        keywords: 'audio notification tone',
        panelKey: 'preferences',
      },
      {
        label: uiText('Only play for tasks longer than'),
        kind: 'setting',
        keywords: 'minimum task duration chime seconds threshold',
        panelKey: 'preferences',
      },
      {
        label: uiText('Live event stream'),
        kind: 'setting',
        keywords: 'websocket debug beta navbar',
        panelKey: 'preferences',
      },
    ];
    if (canWritePassword) {
      entries.push({
        label: uiText('Password'),
        kind: 'setting',
        keywords: 'credentials security',
        panelKey: 'security',
      });
    }
    if (canWriteExecutionHome) {
      entries.push({
        label: uiText('Execution home key'),
        kind: 'setting',
        keywords: 'impersonation os process user',
        panelKey: 'security',
      });
    }
    if (!isEditingOther) {
      entries.push({
        label: uiText('Primary assistant'),
        kind: 'setting',
        keywords: 'teammate default agent personal ambient work',
        panelKey: 'preferences',
      });
      entries.push({
        label: uiText('Primary coding agent'),
        kind: 'setting',
        keywords: 'agentic tool default claude codex gemini opencode copilot cursor',
        panelKey: 'preferences',
      });
    }
    if (isSelf) {
      entries.push({
        label: uiText('Interface language'),
        keywords: 'language english polish język jezyk angielski polski',
        kind: 'setting',
        panelKey: 'preferences',
      });
    }
    if (isSelf && onReopenOnboarding) {
      entries.push({
        label: canResumeOnboarding ? uiText('Resume onboarding') : uiText('Restart onboarding'),
        kind: 'setting',
        keywords: 'wizard setup teammate',
        panelKey: 'profile',
      });
    }
    if (!isEditingOther) {
      entries.push({
        label: uiText('Create New Key'),
        kind: 'setting',
        keywords: 'api token new create',
        panelKey: 'tokens',
      });
    }
    if (canAdministerTarget) {
      entries.push({
        label: uiText('Groups'),
        kind: 'setting',
        keywords: 'membership branch permissions',
        panelKey: 'access',
      });
    }
    if (canAdministerTarget && isEditingOther && canWritePassword) {
      entries.push({
        label: uiText('Force password change on next login'),
        kind: 'setting',
        keywords: 'security reset',
        panelKey: 'access',
      });
    }
    // Provider entries mirror ONLY what each tool actually renders: the
    // Authentication tab exists solely when the tool has credential fields, the
    // Session defaults tab always renders its strategy/MCP controls, and the
    // model label matches the real rendered label (e.g. "OpenCode LLM Provider").
    for (const tool of visibleAgenticToolTabs) {
      const name = AGENTIC_TOOL_DISPLAY_NAMES[tool];
      const providerKey = providerKeyFor(tool);
      const kw = (extra: string) => `${name} ${tool} ${extra}`;
      // `allToolFields` decides whether an Authentication pane exists at all;
      // `toolFields` is the subset actually rendered for the effective auth
      // method — index only those so every credential hit lands on a VISIBLE
      // control (e.g. no OpenAI key entry while Codex is on a ChatGPT login).
      const { allToolFields, toolFields } = resolveProvider(tool);

      if (allToolFields.length > 0) {
        entries.push({
          label: uiText('Authentication'),
          kind: 'setting',
          keywords: kw('api key credentials sign in oauth'),
          panelKey: providerKey,
          subtab: 'auth',
        });
        for (const field of toolFields) {
          entries.push({
            label: field.label,
            kind: 'setting',
            keywords: kw('credentials'),
            panelKey: providerKey,
            subtab: 'auth',
          });
        }
      }

      entries.push(
        {
          label: uiText('Session defaults'),
          kind: 'setting',
          keywords: kw('permission mode model mcp effort preset'),
          panelKey: providerKey,
          subtab: 'defaults',
        },
        {
          label: uiText('Default for new configurations'),
          kind: 'setting',
          keywords: kw('workspace preset inline strategy'),
          panelKey: providerKey,
          subtab: 'defaults',
        },
        {
          label: uiText('MCP servers'),
          kind: 'setting',
          keywords: kw('tools'),
          panelKey: providerKey,
          subtab: 'defaults',
        },
        {
          label: uiText('Preset'),
          kind: 'setting',
          keywords: kw('configuration'),
          panelKey: providerKey,
          subtab: 'defaults',
        },
        {
          label: modelLabelForTool(tool),
          kind: 'setting',
          keywords: kw('alias'),
          panelKey: providerKey,
          subtab: 'defaults',
        },
        {
          label: uiText('Permission Mode'),
          kind: 'setting',
          keywords: kw('approval'),
          panelKey: providerKey,
          subtab: 'defaults',
        }
      );
      if (AGENTIC_TOOL_CAPABILITIES[tool]?.reasoningEffortLevels) {
        entries.push({
          label: uiText('Reasoning Effort'),
          kind: 'setting',
          keywords: kw('thinking'),
          panelKey: providerKey,
          subtab: 'defaults',
        });
      }
      if (tool === 'codex') {
        entries.push(
          {
            label: uiText('Sandbox Mode'),
            kind: 'setting',
            keywords: kw('filesystem'),
            panelKey: providerKey,
            subtab: 'defaults',
          },
          {
            label: uiText('Approval Policy'),
            kind: 'setting',
            keywords: kw('commands'),
            panelKey: providerKey,
            subtab: 'defaults',
          },
          {
            label: uiText('Network Access'),
            kind: 'setting',
            keywords: kw('http outbound'),
            panelKey: providerKey,
            subtab: 'defaults',
          }
        );
      }
    }
    // Pages last: one per nav item, from the single source of truth (navGroups).
    for (const group of navGroups) {
      for (const child of group.children) {
        const isProvider = child.key.startsWith(PROVIDER_KEY_PREFIX);
        entries.push({
          label: panelTitleForKey(child.key),
          kind: 'page',
          panelKey: child.key,
          keywords: isProvider
            ? `${toolFromProviderKey(child.key)} provider ai model`
            : PANEL_META[child.key]?.keywords,
        });
      }
    }
    return entries;
  }, [
    navGroups,
    visibleAgenticToolTabs,
    resolveProvider,
    canAdministerTarget,
    isEditingOther,
    isSelf,
    canResumeOnboarding,
    onReopenOnboarding,
    canWriteExecutionHome,
    canWritePassword,
  ]);

  const searchActive = search.trim().length > 0;

  // Relevance ranking, most significant first: (1) a matched page/tab name;
  // (2) a setting that lives in a matched tab (tab-membership outranks how the
  // setting matched, so a keyword-only hit in the matched tab still beats a
  // label hit elsewhere); (3) a label match over a keyword/alias-only match;
  // (4) a prefix over a mid-substring; (5) index for a stable, deterministic tie.
  const searchResults = useMemo(() => {
    if (!searchActive) return [];
    const fullQuery = search.trim().toLowerCase();
    const tokens = getSettingsSearchTokens(search);
    const labelHasEveryToken = (entry: SettingIndexEntry) => {
      const labelLc = entry.label.toLowerCase();
      return tokens.every((token) => labelLc.includes(token));
    };
    const matched = settingsIndex
      .map((entry, index) => ({ entry, index }))
      .filter(({ entry }) =>
        matchesSettingsSearchTokens(entry, tokens, [(e) => e.label, (e) => e.keywords])
      );
    const matchedTabKeys = new Set(
      matched.filter(({ entry }) => isPageMatch(entry, tokens)).map(({ entry }) => entry.panelKey)
    );
    return matched
      .map(({ entry, index }) => ({
        entry,
        index,
        t1: isPageMatch(entry, tokens) ? 0 : 1,
        t2: matchedTabKeys.has(entry.panelKey) ? 0 : 1,
        t3: labelHasEveryToken(entry) ? 0 : 1,
        t4: entry.label.toLowerCase().startsWith(fullQuery) ? 0 : 1,
      }))
      .sort((a, b) => a.t1 - b.t1 || a.t2 - b.t2 || a.t3 - b.t3 || a.t4 - b.t4 || a.index - b.index)
      .map(({ entry }) => entry);
  }, [settingsIndex, search, searchActive]);

  const searchMenuItems: MenuProps['items'] = useMemo(() => {
    const tokens = getSettingsSearchTokens(search);
    // Page hits are ranked first; drop a divider before the first non-page hit
    // only when both kinds are present (no dangling divider).
    const showDivider =
      searchResults.some((entry) => isPageMatch(entry, tokens)) &&
      searchResults.some((entry) => !isPageMatch(entry, tokens));
    const items: NonNullable<MenuProps['items']> = [];
    let dividerPlaced = false;
    searchResults.forEach((entry, index) => {
      if (showDivider && !dividerPlaced && !isPageMatch(entry, tokens)) {
        items.push({ type: 'divider' });
        dividerPlaced = true;
      }
      const panelTitle = panelTitleForKey(entry.panelKey);
      items.push({
        key: String(index),
        label: (
          <Space size={6}>
            <span>
              <HighlightMatch text={entry.label} query={search} />
            </span>
            {panelTitle !== entry.label && (
              <Typography.Text type="secondary" style={{ fontSize: token.fontSizeSM }}>
                · {panelTitle}
              </Typography.Text>
            )}
          </Space>
        ),
      });
    });
    return items;
  }, [searchResults, search, token.fontSizeSM]);

  // A search that hides the active panel from the nav keeps the panel rendering
  // (renderContent reads activeKey, not the search) so in-progress edits are
  // never dropped; clicking a hit navigates and clears the query.
  const handleSearchResultClick = (key: string) => {
    const entry = searchResults[Number(key)];
    if (!entry) return;
    // Provider hits carry the sub-tab they live on so a "Session defaults"
    // result opens the defaults pane, not the default Authentication view. Set
    // it directly (covers the already-active provider, where the reset effect
    // won't re-fire) and queue it scoped to the target for the tab switch.
    if (entry.subtab) {
      pendingProviderSubtabRef.current = { panelKey: entry.panelKey, subtab: entry.subtab };
      setProviderSubtab(entry.subtab);
    }
    setActiveKey(entry.panelKey);
    setSearch('');
  };

  const isInlineSavePanel =
    activeKey === 'env-vars' ||
    activeKey === 'tokens' ||
    activeKey === 'uploads' ||
    (!!activeTool && providerSubtab === 'auth');

  // Unified footer action. Batch panels commit their edits and close; inline
  // panels (env vars, tokens, provider auth) have already persisted per row /
  // per field, so "Done" only flushes any dirty session-defaults left over
  // from another provider before closing.
  const handleModalSave = async () => {
    if (!user || saving || !canEditTarget) return;
    const operation = operationGuard.begin();
    if (!operation.isCurrent()) return;
    setSavingModal(true);
    setSaveError(null);
    try {
      // Flush EVERY edited main panel (plus the active one if it owns the shared
      // form), regardless of which panel is in view — a dirty Profile edit must
      // survive saving from a provider tab just as it does from another main
      // panel. Validate every pending edit before sending any mutation.
      const mainPanels = new Set(dirtyMainPanels);
      if (MAIN_FORM_KEYS.includes(activeKey as (typeof MAIN_FORM_KEYS)[number])) {
        mainPanels.add(activeKey);
      }
      const toolsToSave = getAgenticConfigToolsToSave(
        activeTool && providerSubtab === 'defaults' ? activeTool : undefined
      );
      await validateMainPanels(mainPanels, operation);
      if (!operation.isCurrent()) return;
      await validateAgenticConfigs(toolsToSave, operation);
      if (!operation.isCurrent()) return;
      // One user patch: password reauthentication cannot invalidate a second
      // defaults write, and a defaults failure cannot partially save Profile.
      if (!(await commitMainPanels(mainPanels, operation, buildAgenticConfigUpdates(toolsToSave))))
        return;
      if (!operation.isCurrent()) return;
      handleClose();
    } catch (error) {
      if (!operation.isCurrent()) return;
      setSaveError(
        // Only local validation reaches here, and its text is already user copy.
        {
          message:
            error instanceof Error
              ? error.message
              : uiText('Check the highlighted settings before saving.'),
          raw: null,
        }
      );
    } finally {
      if (operation.isCurrent()) setSavingModal(false);
    }
  };

  const handleReopenOnboarding = async (mode: OnboardingReopenMode) => {
    const operation = operationGuard.begin();
    if (!onReopenOnboarding || !operation.isCurrent()) return;
    await onReopenOnboarding(mode, operation.isCurrent);
    // The owner callback may close Settings/open another surface only while
    // this exact authority cycle is still current; stale children do nothing.
    if (!operation.isCurrent()) return;
  };

  const renderProfilePanel = () => (
    <>
      <PanelHeader title={PANEL_META.profile.title} />
      {externallyManaged && (
        <Alert
          type="info"
          showIcon
          title={uiText('Identity and role are managed by your workspace')}
          description={uiText(
            'Changes appear after the next workspace sign-in. Your Agor preferences and connections remain editable.'
          )}
          style={{ marginBottom: 20 }}
        />
      )}

      <FieldRow label={uiText('Name')} name="name" help={identityWriteHelp}>
        <Input placeholder={uiText('John Doe')} disabled={!canWriteIdentity || saving} />
      </FieldRow>

      <FieldRow
        label={uiText('Email')}
        required
        name="email"
        rules={[
          { required: true, message: uiText('Please enter an email') },
          { type: 'email', message: uiText('Please enter a valid email') },
        ]}
        help={identityWriteHelp}
      >
        <Input placeholder="user@example.com" disabled={!canWriteIdentity || saving} />
      </FieldRow>

      <FieldRow
        label={uiText('Use Slack avatar when available')}
        name="useSlackAvatar"
        valuePropName="checked"
        tooltip={uiText(
          'Shows your Slack-synced profile image instead of your initials tile. Turns off automatically if Slack sync is removed.'
        )}
      >
        <Switch disabled={!canEditTarget || saving} />
      </FieldRow>

      <FieldRow
        label={uiText('Role')}
        required
        name="role"
        rules={[{ required: true, message: uiText('Please select a role') }]}
        help={
          !roleWriteAvailable
            ? uiText('Managed by your identity provider')
            : canWriteRole
              ? undefined
              : uiText('Maintained by administrators')
        }
      >
        <Select
          disabled={!canWriteRole || saving}
          style={{ maxWidth: 320 }}
          options={assignableRoleOptions.map((opt) => ({
            value: opt.value,
            label: opt.label,
            description: opt.description,
          }))}
          optionRender={(opt) => (
            <div>
              <div>{opt.data.label}</div>
              <Typography.Text type="secondary" style={{ fontSize: token.fontSizeSM }}>
                {opt.data.description}
              </Typography.Text>
            </div>
          )}
        />
      </FieldRow>

      {onReopenOnboarding && isSelf && (
        <>
          <SectionDivider label={uiText('Onboarding')} />
          <Typography.Paragraph type="secondary" style={{ maxWidth: 480 }}>
            {canResumeOnboarding
              ? uiText(
                  'Continue the AI teammate setup wizard from your saved progress, or start over.'
                )
              : uiText(
                  'Reopen the AI teammate setup wizard from the beginning. Existing repos, boards, branches, and credentials stay in place.'
                )}
          </Typography.Paragraph>
          <Space wrap>
            {canResumeOnboarding && (
              <Popconfirm
                title={uiText('Resume onboarding?')}
                description={uiText('This keeps saved wizard progress and opens onboarding again.')}
                okText={uiText('Resume')}
                cancelText={uiText('Cancel')}
                onConfirm={() => handleReopenOnboarding('resume')}
              >
                <Button>{uiText('Resume onboarding')}</Button>
              </Popconfirm>
            )}
            <Popconfirm
              title={uiText('Restart onboarding?')}
              description={uiText('This clears saved wizard progress and opens onboarding again.')}
              okText={uiText('Restart')}
              cancelText={uiText('Cancel')}
              onConfirm={() => handleReopenOnboarding('restart')}
            >
              <Button>
                {canResumeOnboarding
                  ? uiText('Restart from beginning')
                  : uiText('Restart onboarding')}
              </Button>
            </Popconfirm>
          </Space>
        </>
      )}
    </>
  );

  const renderSecurityPanel = () => (
    <>
      <PanelHeader title={PANEL_META.security.title} />

      {canWritePassword && (
        <FieldRow
          label={uiText('Password')}
          name="password"
          help={uiText(
            'Leave blank to keep current password. {0}',
            passwordPolicyHelp(passwordRequirements)
          )}
          rules={passwordRules(passwordRequirements, { required: false })}
        >
          <Input.Password placeholder="••••••••" autoComplete="new-password" disabled={saving} />
        </FieldRow>
      )}

      {canWriteExecutionHome && (
        <FieldRow
          label={uiText('Execution home key')}
          name="unix_username"
          help={uiText('Transitional home key used only by delegated execution')}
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
          <Input placeholder="johnsmith" maxLength={32} disabled={saving} />
        </FieldRow>
      )}
    </>
  );

  const renderPreferencesPanel = () => (
    <>
      <PanelHeader title={PANEL_META.preferences.title} />
      {isSelf && <LanguagePicker />}

      {!isEditingOther && hasMinimumRole(currentUser?.role, ROLES.MEMBER) && (
        <SettingsSection title={uiText('Assistant')}>
          <Typography.Text strong>{uiText('Primary assistant')}</Typography.Text>
          <Typography.Paragraph
            type="secondary"
            style={{ maxWidth: 560, marginTop: token.marginXXS, marginBottom: token.marginMD }}
          >
            {uiText('Choose the teammate Agor uses by default for personal and ambient work.')}
          </Typography.Paragraph>
          <PrimaryTeammatePicker
            key={currentUser?.user_id ?? 'anonymous'}
            client={client}
            currentUserId={currentUser?.user_id}
            compact
          />

          <SectionDivider label={uiText('Coding sessions')} />
          <Form
            form={primaryToolForm}
            layout="vertical"
            onValuesChange={() => markMainPanelDirty('preferences')}
          >
            <FieldRow
              name="primaryAgenticTool"
              label={uiText('Primary coding agent')}
              help={
                user?.primary_agentic_tool
                  ? uiText(
                      'Used to quick-start “Ask your primary assistant” and when an agent creates a session via MCP without specifying a coding agent.'
                    )
                  : uiText(
                      'Used to quick-start “Ask your primary assistant” and when an agent creates a session via MCP without specifying a coding agent. Once you successfully use a coding agent, Agor will remember it here. You can choose one now instead.'
                    )
              }
              style={{ maxWidth: 560, marginBottom: 0 }}
            >
              <Select
                placeholder={uiText('Not set')}
                loading={!tenantToolSettingsHydrated}
                disabled={!tenantToolSettingsHydrated || saving}
                options={AGENTIC_TOOL_TABS.map((tool) => ({
                  value: tool,
                  disabled:
                    tenantToolSettings.get(tool as TenantAgenticToolName)?.enabled === false,
                  label: (
                    <Space size={8}>
                      <ToolIcon tool={tool} size={16} />
                      <span>{AGENTIC_TOOL_DISPLAY_NAMES[tool]}</span>
                      <ToolBetaBadge tool={tool} />
                      {tenantToolSettings.get(tool as TenantAgenticToolName)?.enabled === false && (
                        <Typography.Text type="secondary">{uiText('Disabled')}</Typography.Text>
                      )}
                    </Space>
                  ),
                }))}
              />
            </FieldRow>
          </Form>
        </SettingsSection>
      )}

      <SettingsSection title={uiText('Notifications')}>
        <AudioSettingsTab
          form={audioForm}
          onValuesChange={() => markMainPanelDirty('preferences')}
        />
      </SettingsSection>

      <SettingsSection title={uiText('Developer tools')}>
        <FieldRow
          label={uiText('Live event stream')}
          badge={
            <Tag color={token.colorPrimary} style={{ fontSize: token.fontSizeSM }}>
              BETA
            </Tag>
          }
          name="eventStreamEnabled"
          valuePropName="checked"
          help={uiText(
            'Show a navbar shortcut for inspecting live WebSocket events while debugging.'
          )}
        >
          <Switch disabled={saving} />
        </FieldRow>
      </SettingsSection>
    </>
  );

  const renderEnvVarsPanel = () => (
    <>
      <PanelHeader title={PANEL_META['env-vars'].title} />
      <Typography.Paragraph type="secondary" style={{ marginBottom: 16 }}>
        {uiText(
          'Environment variables are encrypted at rest and available to all sessions for this user.'
        )}
      </Typography.Paragraph>
      <Alert
        type="info"
        showIcon
        style={{ marginBottom: 16 }}
        title={
          <span>
            {uiText('Looking for SDK credentials? API keys and per-tool config live under')}{' '}
            <strong>{uiText('AI Providers')}</strong>{' '}
            {uiText('in the sidebar, scoped so credentials never leak across SDKs.')}
          </span>
        }
      />
      <EnvVarEditor
        identityKey={callerIdentityKey}
        operationScope={operationScope}
        envVars={userEnvVars}
        onSave={handleEnvVarSave}
        onScopeChange={handleEnvVarScopeChange}
        onDelete={handleEnvVarDelete}
        loading={savingEnvVars}
      />
    </>
  );

  const renderAccessPanel = () => (
    <>
      <PanelHeader title={PANEL_META.access.title} />
      <Typography.Paragraph type="secondary" style={{ marginBottom: 16 }}>
        {uiText('Add or remove this user from admin-managed groups.')}
      </Typography.Paragraph>
      {groupsLoadError && (
        <ActionErrorNotice
          error={groupsLoadError}
          action={{ label: uiText('Try again'), onClick: () => void loadUserGroups() }}
          style={{ marginBottom: 16 }}
        />
      )}

      <FieldRow
        label={uiText('Groups')}
        name="groupIds"
        help={uiText('Group memberships affect group-aware branch permissions.')}
      >
        <Select
          mode="multiple"
          loading={loadingGroups}
          disabled={saving || !groupsLoaded}
          placeholder={uiText('Select groups...')}
          options={groupSelectOptions}
          {...searchableSelectProps}
        />
      </FieldRow>

      {canAdministerTarget && isEditingOther && canWritePassword && (
        <>
          <SectionDivider label={uiText('Danger zone')} />
          <Form.Item
            name="must_change_password"
            valuePropName="checked"
            style={{ marginBottom: 0 }}
          >
            <Checkbox disabled={saving}>{uiText('Force password change on next login')}</Checkbox>
          </Form.Item>
        </>
      )}
    </>
  );

  const renderProviderPanel = (tool: AgenticToolName) => {
    const currentForm = agenticFormByTool[tool];
    const displayName = AGENTIC_TOOL_DISPLAY_NAMES[tool];
    const ProviderSettings = getAgenticToolUIIntegration(tool)?.ProviderSettings;
    const {
      allToolFields,
      fieldStatus,
      authMethod,
      claudeSource,
      toolFields,
      resolutionPolicy,
      personalConfigured,
      managedByWorkspace,
      effectiveSource,
      status,
    } = resolveProvider(tool);

    const savingForTool: Partial<Record<AgenticToolConfigField, boolean>> = Object.fromEntries(
      toolFields.map((c) => [c.field, !!savingToolField[`${tool}.${c.field}`]])
    );

    const statusTag = (
      <AgenticToolReadinessSlot
        tool={tool}
        client={client}
        canLoadReadiness={isSelf && open && activeTool === tool}
        fallback={status}
      >
        {agenticToolReadinessTag}
      </AgenticToolReadinessSlot>
    );

    const header = (
      <PanelHeader
        title={displayName}
        icon={<ToolIcon tool={tool} size={32} />}
        extra={
          <Space>
            <ToolBetaBadge tool={tool} />
            {statusTag}
          </Space>
        }
      />
    );

    const defaultsPane = (
      <>
        <Typography.Paragraph type="secondary" style={{ marginBottom: 20 }}>
          {uiText('Prepopulates session creation forms with these defaults.')}
        </Typography.Paragraph>
        <Form
          key={tool}
          form={currentForm}
          disabled={saving}
          layout="vertical"
          onValuesChange={(changed, allValues) => {
            setAgenticConfigDraftByTool((prev) => ({ ...prev, [tool]: allValues }));
            markAgenticConfigDirty(tool);
            // The MCP list is user-level; remember who touched it last so Save
            // reads this tool's value rather than the dirty set's first tool.
            if (changed && 'mcpServerIds' in changed) setMcpEditSourceTool(tool);
          }}
        >
          <UserAgenticDefaultEditor
            tool={tool}
            client={client}
            modelCatalogClient={
              user?.user_id && user.user_id === currentUser?.user_id ? client : null
            }
            isAdmin={isAdmin}
          />
          <SessionMcpServersField mcpServerById={mcpServerById} showHelpText={false} />
        </Form>
        <Divider style={{ margin: '20px 0' }} />
        <Button danger type="text" disabled={saving} onClick={() => handleAgenticConfigClear(tool)}>
          {uiText('Clear defaults')}
        </Button>
      </>
    );

    if (ProviderSettings) {
      let providersPane = (
        <Alert
          type="info"
          showIcon
          title={uiText('{0} connections can only be managed by that user.', displayName)}
        />
      );
      if (isSelf && client) {
        providersPane = (
          <ProviderSettings
            text={formatMessage.bind(null, uiLanguage)}
            key={currentUser?.user_id}
            client={client}
            copyText={copyToClipboard}
          />
        );
      } else if (isSelf) {
        providersPane = <Alert type="warning" showIcon title={uiText('Not connected to Agor.')} />;
      }

      return (
        <>
          {header}
          <Tabs
            activeKey={providerSubtab}
            onChange={(key) => setProviderSubtab(key as ProviderSubtab)}
            items={[
              {
                key: 'auth',
                label: uiText('Providers'),
                children: open && activeTool === tool ? providersPane : null,
              },
              {
                key: 'defaults',
                label: uiText('Session defaults'),
                children: defaultsPane,
                forceRender: true,
              },
            ]}
          />
        </>
      );
    }

    // Tools with no auth/config fields (e.g. OpenCode) skip the tab strip entirely.
    if (allToolFields.length === 0) {
      return (
        <>
          {header}
          {defaultsPane}
        </>
      );
    }

    const personalPolicyDescription =
      resolutionPolicy === 'user_required'
        ? uiText('Your personal configuration is required. Workspace credentials will not be used.')
        : resolutionPolicy === 'user_preferred'
          ? uiText(
              'Your personal configuration is used first, with workspace configuration as fallback.'
            )
          : uiText(
              'Workspace configuration is used first. Your personal configuration is retained as fallback.'
            );

    // Actionable states surface as a compact Alert above the fields; the
    // steady-state "effective source" reads as a caption below them.
    const aboveNote = managedByWorkspace ? (
      <Alert
        type="info"
        showIcon
        title={uiText(
          'Authentication is managed by this workspace; your personal configuration is never used while this policy is active.'
        )}
        style={{ marginBottom: 16 }}
      />
    ) : effectiveSource === null ? (
      <Alert
        type="warning"
        showIcon
        title={uiText('No credentials configured yet')}
        style={{ marginBottom: 16 }}
      />
    ) : null;

    const effectiveSourceCaption =
      !managedByWorkspace && effectiveSource !== null ? (
        <Typography.Paragraph
          type="secondary"
          style={{ fontSize: token.fontSizeSM, marginTop: 20, marginBottom: 0 }}
        >
          {uiText('Effective source:')}{' '}
          {effectiveSource === 'personal'
            ? uiText('Personal configuration')
            : uiText('Workspace configuration')}
          . {personalPolicyDescription}
        </Typography.Paragraph>
      ) : null;

    const nativeClaudeLogin =
      tool === 'claude-code' &&
      (claudeSource === 'managed_file' || claudeSource === 'managed_oauth');

    const authPane = (
      <>
        {aboveNote}
        {managedByWorkspace ? (
          personalConfigured && (
            <Space direction="vertical">
              <Typography.Text type="secondary">
                {uiText(
                  'Saved personal configuration is inactive and will be retained if the workspace policy changes.'
                )}
              </Typography.Text>
              {nativeClaudeLogin && !isSelf ? (
                <Typography.Text type="secondary">
                  {uiText('Only this user can disconnect their Claude subscription login.')}
                </Typography.Text>
              ) : (
                <Popconfirm
                  title={uiText('Delete saved personal configuration?')}
                  description={uiText(
                    'This permanently removes your saved credentials for this tool.'
                  )}
                  onConfirm={async () => {
                    setDeleteConfigError(null);
                    if (nativeClaudeLogin && !client) {
                      setDeleteConfigError({
                        tool,
                        error: { message: notConnectedMessage(DELETE_CONFIG_ACTION), raw: null },
                      });
                      return;
                    }
                    try {
                      if (nativeClaudeLogin) {
                        await client?.service('claude-auth/logout').create({});
                        return;
                      }
                      for (const field of allToolFields) {
                        if (fieldStatus[field.field]) {
                          await handleToolFieldClear(tool, field.field);
                        }
                      }
                    } catch (error) {
                      setDeleteConfigError({
                        tool,
                        error: describeActionError(DELETE_CONFIG_ACTION, error, {
                          idempotent: true,
                        }),
                      });
                      return;
                    }
                    if (tool === 'codex' || tool === 'claude-code') {
                      // onUpdate already shows this failure as a toast.
                      await handleAuthMethodChange(tool, 'api_key').catch(() => undefined);
                    }
                  }}
                >
                  <Button danger>{uiText('Delete saved personal configuration')}</Button>
                </Popconfirm>
              )}
              {deleteConfigError?.tool === tool && (
                <ActionErrorNotice error={deleteConfigError.error} />
              )}
            </Space>
          )
        ) : tool === 'codex' ? (
          <CodexAuthSettings
            client={client}
            identityKey={callerIdentityKey}
            operationScope={operationScope}
            authMethod={authMethod ?? 'api_key'}
            allowChatgptLogin={isSelf}
            apiKeyFields={allToolFields}
            fieldStatus={fieldStatus}
            onSaveField={(field, value) => handleToolFieldSave(tool, field, value)}
            onClearField={(field) => handleToolFieldClear(tool, field)}
            savingFields={Object.fromEntries(
              allToolFields.map((c) => [c.field, !!savingToolField[`${tool}.${c.field}`]])
            )}
            publicValues={
              user?.agentic_tools_public_values?.[tool] as
                | Partial<Record<AgenticToolConfigField, string>>
                | undefined
            }
          />
        ) : tool === 'claude-code' ? (
          <ClaudeAuthSettings
            client={client}
            identityKey={callerIdentityKey}
            operationScope={operationScope}
            authMethod={authMethod ?? 'api_key'}
            credentialSource={claudeSource}
            allowSubscriptionLogin={isSelf}
            allowOAuthSignIn={featuresConfig?.claudeSubscriptionOAuth === true}
            oauthCapability={featuresConfig?.claudeOAuthCapability}
            apiKeyFields={allToolFields}
            fieldStatus={fieldStatus}
            onSaveField={(field, value) => handleToolFieldSave(tool, field, value)}
            onClearField={(field) => handleToolFieldClear(tool, field)}
            savingFields={Object.fromEntries(
              allToolFields.map((c) => [c.field, !!savingToolField[`${tool}.${c.field}`]])
            )}
            publicValues={
              user?.agentic_tools_public_values?.[tool] as
                | Partial<Record<AgenticToolConfigField, string>>
                | undefined
            }
          />
        ) : (
          <Form component={false} layout="vertical">
            <Typography.Paragraph type="secondary" style={{ marginBottom: 16 }}>
              {uiText(
                'Personal credentials are encrypted at rest and injected only into the agent runtime.'
              )}
            </Typography.Paragraph>
            <ApiKeyFields
              identityKey={callerIdentityKey}
              operationScope={operationScope}
              tool={tool}
              fields={toolFields}
              fieldStatus={fieldStatus}
              onSave={(field, value) => handleToolFieldSave(tool, field, value)}
              onClear={(field) => handleToolFieldClear(tool, field)}
              saving={savingForTool}
              publicValues={
                user?.agentic_tools_public_values?.[tool] as
                  | Partial<Record<AgenticToolConfigField, string>>
                  | undefined
              }
            />
          </Form>
        )}
        {effectiveSourceCaption}
      </>
    );

    return (
      <>
        {header}
        <Tabs
          activeKey={providerSubtab}
          onChange={(key) => setProviderSubtab(key as ProviderSubtab)}
          items={[
            {
              key: 'auth',
              label: uiText('Authentication'),
              children: open && activeTool === tool ? authPane : null,
            },
            // Force-render so the Session Defaults <Form> is mounted (and
            // connected) even while Authentication is the visible sub-tab —
            // otherwise the hydration effect calls setFieldsValue on an
            // unconnected form and Ant logs a "not connected" warning.
            {
              key: 'defaults',
              label: uiText('Session defaults'),
              children: defaultsPane,
              forceRender: true,
            },
          ]}
        />
      </>
    );
  };

  const renderContent = () => {
    switch (activeKey) {
      case 'env-vars':
        return renderEnvVarsPanel();
      case 'tokens':
        return (
          <>
            <PanelHeader title={PANEL_META.tokens.title} />
            <Typography.Paragraph type="secondary" style={{ marginBottom: 16 }}>
              {uiText(
                'Agor API tokens allow you to authenticate with the Agor API from scripts, CI pipelines, and external tools. Tokens have the same permissions as your user account.'
              )}
            </Typography.Paragraph>
            <PersonalApiKeysTab
              client={client}
              identityKey={callerIdentityKey}
              operationScope={operationScope}
            />
          </>
        );
      case 'uploads':
        return (
          <>
            <PanelHeader title={PANEL_META.uploads.title} />
            <UploadsTab identityKey={callerIdentityKey} operationScope={operationScope} />
          </>
        );
      default:
        return null;
    }
  };

  const renderFormPanels = () => (
    <>
      {saveError && (
        <ActionErrorNotice error={saveError} style={{ marginBottom: token.marginMD }} />
      )}
      <Form
        form={form}
        layout="vertical"
        component={false}
        onValuesChange={() => markMainPanelDirty(activeKey)}
      >
        {MAIN_FORM_KEYS.filter(
          (key) => mountedFormPanels.has(key) && (key !== 'access' || canAdministerTarget)
        ).map((key) => (
          <div key={key} hidden={activeKey !== key}>
            {key === 'profile'
              ? renderProfilePanel()
              : key === 'security'
                ? renderSecurityPanel()
                : key === 'preferences'
                  ? renderPreferencesPanel()
                  : renderAccessPanel()}
          </div>
        ))}
      </Form>
      {visibleAgenticToolTabs
        .filter(
          (tool) =>
            tenantToolSettingsHydrated &&
            canEditTarget &&
            mountedFormPanels.has(providerKeyFor(tool))
        )
        .map((tool) => (
          <div key={tool} hidden={activeTool !== tool}>
            {renderProviderPanel(tool)}
          </div>
        ))}
      {renderContent()}
    </>
  );

  // With the modal header bar removed, the identity lives at the top of the
  // elevated sider — including the "Editing <user>" indicator for admins.
  const siderTitle = isEditingOther ? (
    <Space size={8} align="center">
      <UserIdentityAvatar user={user} size={24} fontSize="14px" />
      <Typography.Text strong style={{ fontSize: token.fontSizeLG }}>
        {uiText('Editing')} {user?.name || user?.email}
      </Typography.Text>
    </Space>
  ) : (
    <Typography.Text strong style={{ fontSize: token.fontSizeLG }}>
      {uiText('User Settings')}
    </Typography.Text>
  );

  const footer = isInlineSavePanel
    ? [
        <Typography.Text
          key="hint"
          type="secondary"
          style={{ fontSize: token.fontSizeSM, marginRight: token.marginSM }}
        >
          {dirtyMainPanels.size || dirtyAgenticConfigTools.size
            ? uiText('Done saves pending changes')
            : uiText('Changes save automatically')}
        </Typography.Text>,
        <Button
          key="done"
          type="primary"
          onClick={handleModalSave}
          loading={savingModal}
          disabled={inlineSavePending || !canEditTarget}
        >
          {uiText('Done')}
        </Button>,
      ]
    : [
        <Button key="close" onClick={() => confirmLeaveIfDirty(requestClose)} disabled={saving}>
          {uiText('Close')}
        </Button>,
        <Button
          key="save"
          type="primary"
          onClick={handleModalSave}
          loading={savingModal}
          disabled={!canEditTarget || inlineSavePending}
        >
          {uiText('Save')}
        </Button>,
      ];

  const mobileSectionOptions = navGroups.flatMap((group) =>
    group.children.map((child) => ({
      label: `${group.label} · ${child.title}`,
      value: child.key,
    }))
  );

  const hiddenForms = (
    <div hidden aria-hidden="true">
      {!mountedFormPanels.has('preferences') && (
        <>
          <Form component={false} form={audioForm} />
          <Form component={false} form={primaryToolForm} />
        </>
      )}
      {visibleAgenticToolTabs.map((tool) =>
        mountedFormPanels.has(providerKeyFor(tool)) ? null : (
          <Form key={tool} component={false} form={agenticFormByTool[tool]} />
        )
      )}
    </div>
  );

  const desktopBody = (
    <ConfigProvider theme={scopedTheme}>
      <Layout
        style={{
          height: '100%',
          background: token.colorBgContainer,
          flexDirection: compact ? 'column' : 'row',
        }}
      >
        <Sider
          width={compact ? '100%' : 220}
          style={{
            background: token.colorBgElevated,
            borderRight: compact ? 0 : `1px solid ${token.colorBorderSecondary}`,
            borderBottom: compact ? `1px solid ${token.colorBorderSecondary}` : 0,
            overflow: 'auto',
            maxHeight: compact ? 240 : undefined,
            flex: compact ? '0 0 auto' : undefined,
            padding: compact ? `${token.paddingSM}px` : `20px ${token.marginSM}px`,
          }}
        >
          <div style={{ padding: `0 ${token.marginXXS}px ${token.marginMD}px` }}>{siderTitle}</div>
          <div style={{ padding: `0 ${token.marginXXS}px ${token.marginSM}px` }}>
            <Input
              allowClear
              placeholder={uiText('Search settings')}
              prefix={<SearchOutlined style={{ color: token.colorTextTertiary }} />}
              value={search}
              onChange={(event) => setSearch(event.target.value)}
            />
          </div>
          {searchActive ? (
            searchResults.length === 0 ? (
              <div style={{ padding: '8px 16px' }}>
                <Typography.Text type="secondary">
                  {uiText('No settings match “')}
                  {search}”
                </Typography.Text>
              </div>
            ) : (
              <Menu
                mode="inline"
                selectedKeys={[]}
                onClick={({ key }) => handleSearchResultClick(key)}
                items={searchMenuItems}
                style={{ borderInlineEnd: 'none', background: 'transparent' }}
              />
            )
          ) : (
            <Menu
              mode="inline"
              selectedKeys={activeInNav ? [activeKey] : []}
              onClick={({ key }) => setActiveKey(key)}
              items={menuItems}
              style={{ borderInlineEnd: 'none', background: 'transparent' }}
            />
          )}
        </Sider>
        <Content style={{ padding: '28px 32px', overflow: 'auto' }}>{renderFormPanels()}</Content>
      </Layout>
    </ConfigProvider>
  );

  // The phone layout: a section picker instead of the sider. Inside Settings
  // the shell already supplies Back and Close.
  const compactBody = (
    <ConfigProvider theme={scopedTheme}>
      <Layout style={{ height: '100%', background: token.colorBgContainer }}>
        <Flex
          vertical
          gap={token.marginSM}
          style={{
            padding: `${token.paddingSM}px ${token.paddingMD}px`,
            borderBottom: `1px solid ${token.colorBorderSecondary}`,
            background: token.colorBgElevated,
            flex: '0 0 auto',
          }}
        >
          <Flex align="center" justify="space-between" gap={token.marginSM}>
            <div style={{ minWidth: 0 }}>{siderTitle}</div>
            {!embedded && (
              <Button
                type="text"
                icon={<CloseOutlined />}
                aria-label={uiText('Close user settings')}
                disabled={saving}
                onClick={requestClose}
              />
            )}
          </Flex>
          <Select
            aria-label={uiText('User settings section')}
            showSearch
            optionFilterProp="label"
            value={activeInNav ? activeKey : undefined}
            placeholder={uiText('Choose a settings section')}
            options={mobileSectionOptions}
            onChange={setActiveKey}
            style={{ width: '100%' }}
            size="large"
          />
        </Flex>
        <Content
          style={{
            padding: `${token.paddingLG}px ${token.paddingMD}px ${token.paddingXL}px`,
            overflowY: 'auto',
            overflowX: 'hidden',
            minWidth: 0,
            width: '100%',
            maxWidth: '100%',
            boxSizing: 'border-box',
          }}
        >
          <div style={{ minWidth: 0, width: '100%', maxWidth: '100%' }}>{renderFormPanels()}</div>
        </Content>
      </Layout>
    </ConfigProvider>
  );

  // Drill-in mode for the Workspace Settings shell: no outer Modal. The editor
  // keeps its own panel-aware footer (ownsFooter) and publishes `dirty` for the
  // shell leave guard; the breadcrumb backs out via requestClose → onClose.
  if (embedded) {
    return (
      <DrillInFrame
        title={user?.name || user?.email || uiText('Edit user')}
        dirty={dirtyMainPanels.size > 0 || dirtyAgenticConfigTools.size > 0}
        ownsFooter
        onBack={requestClose}
      >
        <Flex vertical style={{ height: '100%', minHeight: 0 }}>
          {hiddenForms}
          <div style={{ flex: 1, minHeight: 0 }}>{compact ? compactBody : desktopBody}</div>
          <Space
            style={{
              width: '100%',
              justifyContent: 'flex-end',
              paddingTop: token.paddingSM,
              marginTop: token.marginSM,
              borderTop: `1px solid ${token.colorBorderSecondary}`,
            }}
          >
            {footer}
          </Space>
        </Flex>
      </DrillInFrame>
    );
  }

  if (compact) {
    return (
      <Drawer
        open={open}
        onClose={requestClose}
        title={null}
        aria-label={uiText('User settings')}
        closable={false}
        placement="bottom"
        size="94dvh"
        footer={<Space style={{ width: '100%', justifyContent: 'flex-end' }}>{footer}</Space>}
        styles={{ body: { padding: 0, overflow: 'hidden' } }}
      >
        {hiddenForms}
        {compactBody}
      </Drawer>
    );
  }

  return (
    <Modal
      open={open}
      onCancel={requestClose}
      // The header bar is hidden (styles.header), but the dialog still needs an
      // accessible name: this `title` becomes rc-dialog's `aria-labelledby`
      // target (its text is used for the name even though the header is
      // `display: none`), so screen readers announce the dialog.
      title={uiText('User Settings')}
      footer={footer}
      closable
      closeIcon={<CloseOutlined />}
      width={compact ? 'calc(100vw - 16px)' : 'min(1050px, calc(100vw - 32px))'}
      style={{ top: compact ? 8 : undefined }}
      styles={{
        // Zero the card's default 20px 24px frame and clip to the rounded
        // corners so the inner Layout fills the card edge-to-edge — the Sider
        // sits flush against the modal's rounded left/top/bottom edges instead
        // of floating inside a colorBgElevated padding frame (AntD v6: the card
        // slot — rendered `.ant-modal-container` — is the `container` key).
        container: { padding: 0, overflow: 'hidden' },
        header: { display: 'none' },
        body: {
          padding: 0,
          height: compact ? 'calc(100dvh - 88px)' : 'calc(100vh - 280px)',
          minHeight: compact ? 0 : 450,
          maxHeight: compact ? 'none' : 650,
        },
        // With the card frame gone, the footer supplies its own padding and a
        // top divider so it reads as one bar across the bottom of the card.
        footer: {
          margin: 0,
          padding: '12px 24px',
          background: token.colorBgContainer,
          borderTop: `1px solid ${token.colorBorderSecondary}`,
        },
      }}
    >
      {/* Keep inactive form instances connected to Ant Form. Without these
          lightweight hidden connectors, calling form methods while switching
          panels can produce noisy "useForm is not connected" console warnings. */}
      {hiddenForms}
      {desktopBody}
    </Modal>
  );
};

/**
 * Provider tokens, personal environment values, API keys, and Ant Form drafts
 * are private to both the authenticated caller and the selected target. A
 * launch-auth identity replacement must destroy them even when both callers
 * have the same role; same-user reconnects retain the stable key.
 */
export const UserSettingsModal: React.FC<UserSettingsModalProps> = (props) => (
  <UserSettingsModalForIdentity
    key={`${props.currentUser?.user_id ?? '__no-authenticated-user__'}:${props.currentUser?.role ?? '__no-authenticated-role__'}:${props.user?.user_id ?? '__no-target-user__'}:${props.user?.role ?? '__no-target-role__'}`}
    {...props}
  />
);
