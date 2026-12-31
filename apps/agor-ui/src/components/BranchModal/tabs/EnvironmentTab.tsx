/**
 * Environment Tab — v2 variants UI.
 *
 * Layout matches `docs/designs/env-command-variants.md` §4:
 *   - Top editor: repo-level `environment` (variants + default). Admin-only to edit.
 *   - Variant picker + Render button (branch `all`/admins).
 *   - Bottom editor: rendered snapshot on the branch (start, stop, ...).
 *     Admin-only to edit; members see read-only.
 *
 * Read/edit exclusivity: only one editor is "active" at a time.
 *
 * YAML is parsed/emitted via `@agor-live/client/yaml`, which re-exports
 * `@agor/core/yaml` (a browser-safe thin wrapper over `js-yaml`). Keeps the
 * YAML dep centralized in core rather than pulling it directly into the UI.
 */

import {
  MANAGED_ENV_EXECUTION_MODE_DEFAULT,
  type ManagedEnvExecutionMode,
  validateManagedEnvLifecyclePolicy,
  validateRepoEnvironmentLifecyclePolicy,
} from '@agor/core/environment/webhook';
import { hasActiveEnvironmentCommand } from '@agor/core/types';
import {
  type AgorClient,
  type Branch,
  type Repo,
  type RepoEnvironment,
  validateRepoEnvironment,
} from '@agor-live/client';
import * as yaml from '@agor-live/client/yaml';
import {
  CheckCircleOutlined,
  CodeOutlined,
  DownloadOutlined,
  EditOutlined,
  ExclamationCircleOutlined,
  FileTextOutlined,
  FireOutlined,
  LoadingOutlined,
  PlayCircleOutlined,
  PoweroffOutlined,
  ReloadOutlined,
  SaveOutlined,
  ThunderboltOutlined,
  UploadOutlined,
} from '@ant-design/icons';
import {
  Alert,
  Button,
  Card,
  Collapse,
  Select,
  Space,
  Spin,
  Tag,
  Tooltip,
  Typography,
  theme,
} from 'antd';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useAuthConfig } from '../../../hooks/useAuthConfig';
import { useConfirmNukeEnvironment } from '../../../hooks/useConfirmNukeEnvironment';
import { useEnvironmentStart } from '../../../hooks/useEnvironmentStart';
import { usePermissions } from '../../../hooks/usePermissions';
import { uiText } from '../../../i18n';
import { formatActionError } from '../../../utils/connectionErrors';
import { getEnvironmentCommandStatus, hasEnvironmentLogs } from '../../../utils/environmentCommand';
import {
  getEnvironmentState,
  getEnvironmentStateDescription,
} from '../../../utils/environmentState';
import { useThemedMessage } from '../../../utils/message';
import { useThemedModal } from '../../../utils/modal';
import { CodeEditor } from '../../CodeEditor';
import { CompactNotice } from '../../CompactNotice';
import { EnvironmentLogsModal } from '../../EnvironmentLogsModal';
import {
  ENVIRONMENT_NO_CONTROL,
  getEnvironmentProblemLabel,
  getEnvironmentProblemNotice,
  isEnvironmentUnconfirmed,
} from '../../EnvironmentPill/environmentStatusCopy';
import { EnvironmentAccessLinks } from './EnvironmentAccessLinks';
import { EnvironmentDisclaimer } from './EnvironmentDisclaimer';

const DOCS_URL = 'https://agor.live/guide/environment-configuration';

interface EnvironmentTabProps {
  branch: Branch;
  repo: Repo;
  client: AgorClient | null;
  onUpdateRepo?: (repoId: string, updates: Partial<Repo>) => void;
  onUpdateBranch?: (branchId: string, updates: Partial<Branch>) => void;
  canControlEnvironment?: boolean;
}

/**
 * Shape of the bottom editor — rendered commands persisted on the branch.
 * Keys match v2 variant field names; `health` maps to `health_check_url` and
 * `app` maps to `app_url` on the wire.
 */
interface BranchRenderedSnapshot {
  start?: string;
  stop?: string;
  nuke?: string;
  logs?: string;
  health?: string;
  app?: string;
}

/** The only snapshot keys persisted to the branch — anything else is dropped. */
const RECOGNIZED_SNAPSHOT_KEYS: (keyof BranchRenderedSnapshot)[] = [
  'start',
  'stop',
  'nuke',
  'logs',
  'health',
  'app',
];

function snapshotFromBranch(wt: Branch): BranchRenderedSnapshot {
  return {
    start: wt.start_command || undefined,
    stop: wt.stop_command || undefined,
    nuke: wt.nuke_command || undefined,
    logs: wt.logs_command || undefined,
    health: wt.health_check_url || undefined,
    app: wt.app_url || undefined,
  };
}

/** `syntax` separates YAML parse errors from schema and policy errors. */
interface YamlError {
  message: string;
  syntax?: boolean;
}

function prettyYaml(value: unknown): string {
  try {
    return yaml.dump(value, { indent: 2, lineWidth: 100, noRefs: true });
  } catch {
    return '';
  }
}

export const EnvironmentTab: React.FC<EnvironmentTabProps> = ({
  branch,
  repo,
  client,
  onUpdateRepo,
  onUpdateBranch,
  canControlEnvironment,
}) => {
  const { token } = theme.useToken();
  const { showSuccess, showError } = useThemedMessage();
  const { confirm } = useThemedModal();
  const confirmNuke = useConfirmNukeEnvironment();
  const { isAdmin } = usePermissions();
  const { featuresConfig } = useAuthConfig();
  const startEnvironment = useEnvironmentStart(client);
  const [environment, setEnvironment] = useState(branch.environment_instance);
  const commandActive = hasActiveEnvironmentCommand(environment);
  const asynchronous = featuresConfig?.environmentCommands?.asynchronous === true;
  const shellLogsUnavailable =
    featuresConfig?.environmentCommands?.shellLogs === false &&
    !!branch.logs_command &&
    !/^https?:\/\//i.test(branch.logs_command.trim());

  // ----- Permission gating -----
  const managedEnvsExecutionMode: ManagedEnvExecutionMode =
    featuresConfig?.managedEnvsExecutionMode ?? MANAGED_ENV_EXECUTION_MODE_DEFAULT;
  const isWebhookMode = managedEnvsExecutionMode === 'webhook-only';
  // Unknown access keeps the controls; the server decides and its refusal reaches the toast.
  const canTriggerEnv = canControlEnvironment ?? true;
  const triggerDisabledTooltip =
    canControlEnvironment === false ? ENVIRONMENT_NO_CONTROL : undefined;
  const lifecycleFieldHelp = isWebhookMode
    ? uiText('Use public HTTP(S) URLs for start, stop, nuke, and logs.')
    : uiText('Commands accept shell scripts or HTTP(S) webhooks.');
  const repoPlaceholder = isWebhookMode
    ? 'version: 2\ndefault: remote\nvariants:\n  remote:\n    start: https://env.example.com/start?branch={{branch.name}}\n    stop: https://env.example.com/stop?branch={{branch.name}}\n    health: https://apps.example.com/{{branch.name}}/health\n    app: https://apps.example.com/{{branch.name}}\n'
    : 'version: 2\ndefault: lean\nvariants:\n  lean:\n    start: docker compose up -d\n    stop: docker compose down\n';

  // ----- Repo-level editor state (YAML representation of repo.environment) -----
  const [isEditingRepo, setIsEditingRepo] = useState(false);
  const [repoYamlText, setRepoYamlText] = useState(() =>
    repo.environment ? prettyYaml(repo.environment) : ''
  );
  const [repoYamlError, setRepoYamlError] = useState<YamlError | null>(null);

  // ----- Branch snapshot editor state -----
  const [isEditingSnapshot, setIsEditingSnapshot] = useState(false);
  const [snapshotYamlText, setSnapshotYamlText] = useState(() =>
    prettyYaml(snapshotFromBranch(branch))
  );
  const [snapshotYamlError, setSnapshotYamlError] = useState<YamlError | null>(null);

  // ----- Variant picker -----
  const availableVariants: string[] = repo.environment
    ? Object.keys(repo.environment.variants)
    : [];
  const initialVariant =
    branch.environment_variant ?? repo.environment?.default ?? availableVariants[0] ?? '';
  const [selectedVariant, setSelectedVariant] = useState(initialVariant);
  const [isRendering, setIsRendering] = useState(false);

  // ----- Runtime env state (start/stop/logs) -----
  const [envStatus, setEnvStatus] = useState(branch.environment_instance?.status || 'stopped');
  const [lastHealthCheck, setLastHealthCheck] = useState(
    branch.environment_instance?.last_health_check
  );
  const [isStarting, setIsStarting] = useState(false);
  const [isStopping, setIsStopping] = useState(false);
  const [isRestarting, setIsRestarting] = useState(false);
  const [isNuking, setIsNuking] = useState(false);
  const [logsModalOpen, setLogsModalOpen] = useState(false);

  // Re-sync local editor state when the branch/repo props change (but not
  // mid-edit — users shouldn't lose their in-flight text).
  const prevBranchRef = useRef(branch);
  const prevRepoRef = useRef(repo);

  useEffect(() => {
    setEnvStatus(branch.environment_instance?.status || 'stopped');
    setEnvironment(branch.environment_instance);
    setLastHealthCheck(branch.environment_instance?.last_health_check);

    const branchChanged = prevBranchRef.current !== branch;
    prevBranchRef.current = branch;

    if (branchChanged && !isEditingSnapshot) {
      setSnapshotYamlText(prettyYaml(snapshotFromBranch(branch)));
      setSnapshotYamlError(null);
    }
    if (branchChanged) {
      // Keep picker aligned with what's actually rendered on the branch
      // (unless the user is mid-edit via the picker — that's fine, the picker
      // is just a client-side selection until Render is clicked).
      if (branch.environment_variant) {
        setSelectedVariant(branch.environment_variant);
      }
    }
  }, [branch, isEditingSnapshot]);

  useEffect(() => {
    const repoChanged = prevRepoRef.current !== repo;
    prevRepoRef.current = repo;
    if (repoChanged && !isEditingRepo) {
      setRepoYamlText(repo.environment ? prettyYaml(repo.environment) : '');
      setRepoYamlError(null);
    }
  }, [repo, isEditingRepo]);

  // WebSocket listener for real-time environment updates
  useEffect(() => {
    if (!client) return;
    const handleBranchUpdate = (data: unknown) => {
      const updated = data as Branch;
      if (updated.branch_id === branch.branch_id) {
        setEnvironment(updated.environment_instance);
        setEnvStatus(updated.environment_instance?.status || 'stopped');
        setLastHealthCheck(updated.environment_instance?.last_health_check);
      }
    };
    client.service('branches').on('patched', handleBranchUpdate);
    return () => client.service('branches').removeListener('patched', handleBranchUpdate);
  }, [client, branch.branch_id]);

  // ----- Runtime handlers (start/stop/restart/nuke) -----
  const handleStart = async () => {
    if (!client) return;
    setIsStarting(true);
    try {
      if (!(await startEnvironment(branch.branch_id))) return;
      showSuccess(uiText('Environment start requested'));
    } catch (error) {
      showError(formatActionError(uiText('start the environment'), error, { idempotent: false }));
    } finally {
      setIsStarting(false);
    }
  };
  const handleStop = async () => {
    if (!client) return;
    setIsStopping(true);
    try {
      await client.service(`branches/${branch.branch_id}/stop`).create({});
      showSuccess(uiText('Environment stop requested'));
    } catch (error) {
      showError(formatActionError(uiText('stop the environment'), error, { idempotent: true }));
    } finally {
      setIsStopping(false);
    }
  };
  const handleRestart = async () => {
    if (!client) return;
    setIsRestarting(true);
    try {
      await client.service(`branches/${branch.branch_id}/restart`).create({});
      showSuccess(uiText('Environment restart requested'));
    } catch (error) {
      showError(formatActionError(uiText('restart the environment'), error, { idempotent: false }));
    } finally {
      setIsRestarting(false);
    }
  };
  const handleNuke = () => {
    if (!client) return;
    confirmNuke(async () => {
      setIsNuking(true);
      try {
        await client.service(`branches/${branch.branch_id}/nuke`).create({});
        showSuccess(uiText('Environment nuke requested'));
      } catch (error) {
        showError(formatActionError(uiText('nuke the environment'), error, { idempotent: true }));
      } finally {
        setIsNuking(false);
      }
    });
  };

  // ----- Render (variant → snapshot) -----
  const variantChanged = selectedVariant !== branch.environment_variant;
  const envIsActive = envStatus === 'running' || envStatus === 'starting';
  const renderDisabled =
    commandActive ||
    !canTriggerEnv ||
    !repo.environment ||
    !selectedVariant ||
    (variantChanged && envIsActive) ||
    isRendering;
  const renderDisabledTooltip = commandActive
    ? uiText('Wait for the active environment command to finish')
    : !canTriggerEnv
      ? triggerDisabledTooltip
      : !repo.environment
        ? uiText('Configure repo environment variants first')
        : variantChanged && envIsActive
          ? uiText('Stop the environment before switching variants (currently {0})', envStatus)
          : undefined;

  const performRender = async () => {
    if (!client) return;
    setIsRendering(true);
    try {
      const updated = (await client
        .service(`branches/${branch.branch_id}/render-environment`)
        .create({ variant: selectedVariant })) as Branch;
      showSuccess(
        variantChanged
          ? uiText('Rendered variant "{0}" to branch', selectedVariant)
          : uiText('Re-rendered branch environment')
      );
      // Let parent update, but also refresh local editor immediately so users
      // see the new snapshot without waiting for a WS push.
      setSnapshotYamlText(prettyYaml(snapshotFromBranch(updated)));
      setSnapshotYamlError(null);
      if (updated.environment_variant) setSelectedVariant(updated.environment_variant);
    } catch (error) {
      showError(formatActionError(uiText('render the environment'), error, { idempotent: true }));
    } finally {
      setIsRendering(false);
    }
  };

  const handleRender = () => {
    if (renderDisabled) return;
    // If admin has unsaved manual snapshot edits, confirm before discarding them.
    const snapshotDirty =
      isAdmin && snapshotYamlText.trim() !== prettyYaml(snapshotFromBranch(branch)).trim();
    if (snapshotDirty) {
      confirm({
        title: uiText('Discard local snapshot edits?'),
        content: uiText(
          'The branch has unsaved manual edits in the snapshot editor. Rendering will overwrite them.'
        ),
        okText: uiText('Render anyway'),
        okType: 'danger',
        cancelText: uiText('Cancel'),
        onOk: performRender,
      });
      return;
    }
    void performRender();
  };

  // ----- Repo editor save/cancel -----
  // Validation goes through the shared core validator so UI / daemon / import
  // all enforce the same schema invariants (required start/stop, extends
  // single-level, default-in-variants, etc.). See
  // `packages/core/src/config/variant-resolver.ts`.
  const validateRepoYaml = (text: string): RepoEnvironment | null => {
    if (!text.trim()) {
      setRepoYamlError({
        message: uiText('Empty — paste or write a RepoEnvironment YAML document'),
      });
      return null;
    }
    let parsed: unknown;
    try {
      parsed = yaml.load(text);
    } catch (err) {
      setRepoYamlError({
        message: err instanceof Error ? err.message : uiText('Invalid YAML'),
        syntax: true,
      });
      return null;
    }
    try {
      const validated = validateRepoEnvironment(parsed);
      if (isWebhookMode) {
        try {
          validateRepoEnvironmentLifecyclePolicy(validated, managedEnvsExecutionMode);
        } catch (err) {
          setRepoYamlError({
            message: err instanceof Error ? err.message : uiText('Invalid webhook lifecycle URL'),
          });
          return null;
        }
      }
      setRepoYamlError(null);
      return validated;
    } catch (err) {
      setRepoYamlError({
        message: err instanceof Error ? err.message : uiText('Invalid RepoEnvironment'),
      });
      return null;
    }
  };

  const handleSaveRepo = () => {
    if (!onUpdateRepo) return;
    const parsed = validateRepoYaml(repoYamlText);
    if (!parsed) return;
    onUpdateRepo(repo.repo_id, { environment: parsed });
    setIsEditingRepo(false);
  };

  const handleCancelRepo = () => {
    setRepoYamlText(repo.environment ? prettyYaml(repo.environment) : '');
    setRepoYamlError(null);
    setIsEditingRepo(false);
  };

  // ----- Snapshot editor save/cancel -----
  const validateSnapshotYaml = (text: string): BranchRenderedSnapshot | null => {
    if (!text.trim()) {
      setSnapshotYamlError({ message: uiText('Empty — provide at least `start` and `stop`') });
      return null;
    }
    let parsed: unknown;
    try {
      parsed = yaml.load(text);
    } catch (err) {
      setSnapshotYamlError({
        message: err instanceof Error ? err.message : uiText('Invalid YAML'),
        syntax: true,
      });
      return null;
    }
    if (typeof parsed !== 'object' || parsed === null) {
      setSnapshotYamlError({ message: uiText('Expected a YAML mapping (object)') });
      return null;
    }
    const obj = parsed as BranchRenderedSnapshot;
    if (!obj.start || typeof obj.start !== 'string') {
      setSnapshotYamlError({ message: uiText('`start` is required and must be a string') });
      return null;
    }
    if (!obj.stop || typeof obj.stop !== 'string') {
      setSnapshotYamlError({ message: uiText('`stop` is required and must be a string') });
      return null;
    }
    if (isWebhookMode) {
      try {
        validateManagedEnvLifecyclePolicy(
          {
            start: obj.start,
            stop: obj.stop,
            nuke: obj.nuke,
            logs: obj.logs,
          },
          managedEnvsExecutionMode,
          'branch environment'
        );
      } catch (err) {
        setSnapshotYamlError({
          message: err instanceof Error ? err.message : uiText('Invalid webhook lifecycle URL'),
        });
        return null;
      }
    }
    setSnapshotYamlError(null);
    return obj;
  };

  const handleSaveSnapshot = () => {
    if (!onUpdateBranch) return;
    const parsed = validateSnapshotYaml(snapshotYamlText);
    if (!parsed) return;
    onUpdateBranch(branch.branch_id, {
      start_command: parsed.start || undefined,
      stop_command: parsed.stop || undefined,
      nuke_command: parsed.nuke || undefined,
      logs_command: parsed.logs || undefined,
      health_check_url: parsed.health || undefined,
      app_url: parsed.app || undefined,
    });
    setIsEditingSnapshot(false);
  };

  const handleCancelSnapshot = () => {
    setSnapshotYamlText(prettyYaml(snapshotFromBranch(branch)));
    setSnapshotYamlError(null);
    setIsEditingSnapshot(false);
  };

  // Only the six recognized keys are persisted; any others in the editor are
  // silently discarded on save. Surface them so the drop is a choice, not a
  // surprise. Parse errors are already reported via snapshotYamlError.
  const unrecognizedSnapshotKeys = useMemo(() => {
    try {
      const parsed = yaml.load(snapshotYamlText);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return Object.keys(parsed as Record<string, unknown>).filter(
          (key) => !(RECOGNIZED_SNAPSHOT_KEYS as string[]).includes(key)
        );
      }
    } catch {
      // Invalid YAML — the error alert covers it; no key warning to add.
    }
    return [];
  }, [snapshotYamlText]);

  // Rendered URLs persisted on the branch. A concrete absolute URL becomes a
  // link; a still-templated value ({{ ... }}) or relative path stays as code.
  const renderUrlValue = (url: string) =>
    /^https?:\/\//.test(url) && !url.includes('{{') ? (
      <Typography.Link href={url} target="_blank" rel="noreferrer">
        {url}
      </Typography.Link>
    ) : (
      <Typography.Text code style={{ fontSize: 12 }}>
        {url}
      </Typography.Text>
    );

  // ----- Import / export (admin only) -----
  const handleImport = () => {
    if (!client || !onUpdateRepo) return;
    const variantNamesToOverwrite = repo.environment ? Object.keys(repo.environment.variants) : [];
    confirm({
      title: uiText('Import .agor.yml?'),
      icon: <DownloadOutlined />,
      content: (
        <div>
          <p>
            {uiText('This will replace your repo-level variants with the contents of')}{' '}
            <code>.agor.yml</code> {uiText('in this branch.')}
          </p>
          {variantNamesToOverwrite.length > 0 && (
            <p style={{ marginBottom: 4 }}>
              {uiText('Current variants that will be replaced:')}{' '}
              {variantNamesToOverwrite.map((n) => (
                <Tag key={n} style={{ marginBottom: 4 }}>
                  {n}
                </Tag>
              ))}
            </p>
          )}
          <p style={{ marginTop: 8 }}>
            {uiText('Your')} <code>template_overrides</code>{' '}
            {uiText('and branch-level snapshots are preserved.')}
          </p>
        </div>
      ),
      okText: uiText('Import'),
      cancelText: uiText('Cancel'),
      onOk: async () => {
        try {
          const updated = (await client
            .service(`repos/${repo.repo_id}/import-agor-yml`)
            .create({ branch_id: branch.branch_id })) as Repo;
          if (updated.environment) {
            setRepoYamlText(prettyYaml(updated.environment));
          }
          onUpdateRepo(repo.repo_id, { environment: updated.environment });
          showSuccess(uiText('Imported .agor.yml'));
        } catch (error) {
          showError(formatActionError(uiText('import .agor.yml'), error, { idempotent: true }));
        }
      },
    });
  };

  const handleExport = () => {
    if (!client) return;
    confirm({
      title: uiText('Export to .agor.yml?'),
      icon: <UploadOutlined />,
      content: (
        <div>
          <p>
            {uiText('This will overwrite')} <code>.agor.yml</code>{' '}
            {uiText("in the repo root (this branch's working copy).")}
          </p>
          <p>
            <code>template_overrides</code> {uiText('stays local and will not be written.')}
          </p>
        </div>
      ),
      okText: uiText('Export'),
      cancelText: uiText('Cancel'),
      onOk: async () => {
        try {
          await client
            .service(`repos/${repo.repo_id}/export-agor-yml`)
            .create({ branch_id: branch.branch_id });
          showSuccess(uiText('Environment configuration exported to .agor.yml'));
        } catch (error) {
          showError(formatActionError(uiText('export .agor.yml'), error, { idempotent: true }));
        }
      },
    });
  };

  // ----- Derived UI state -----
  const inferredState = getEnvironmentState(environment);
  const commandStatus = commandActive ? getEnvironmentCommandStatus(environment) : null;
  const problemNotice = commandActive ? null : getEnvironmentProblemNotice(environment);
  const unconfirmed = isEnvironmentUnconfirmed(environment);
  const canViewLogs = hasEnvironmentLogs(
    environment,
    branch.logs_command,
    featuresConfig?.environmentCommands?.shellLogs
  );
  const hasEnvironmentConfig = !!repo.environment;
  const noVariantsConfigured = !hasEnvironmentConfig;

  // Read/edit exclusivity — only one editor active at a time.
  const repoEditBlocked = isEditingSnapshot;
  const snapshotEditBlocked = isEditingRepo;

  const repoDocsLink = (
    <Typography.Text type="secondary" style={{ fontSize: 11 }}>
      <a href={DOCS_URL} target="_blank" rel="noopener noreferrer">
        {uiText('Documentation')}
      </a>
    </Typography.Text>
  );

  const statusBadge = useMemo(() => {
    const stateText =
      getEnvironmentProblemLabel(environment) ?? getEnvironmentStateDescription(inferredState);
    switch (inferredState) {
      case 'healthy':
        return (
          <Typography.Text strong style={{ color: token.colorSuccess }}>
            {stateText}
          </Typography.Text>
        );
      case 'unhealthy':
        return (
          <Typography.Text strong style={{ color: token.colorWarning }}>
            {stateText}
          </Typography.Text>
        );
      case 'running':
        return (
          <Typography.Text strong style={{ color: token.colorInfo }}>
            {stateText}
          </Typography.Text>
        );
      case 'starting':
      case 'stopping':
        return <Typography.Text strong>{stateText}</Typography.Text>;
      case 'error':
        return (
          <Typography.Text strong type={unconfirmed ? 'warning' : 'danger'}>
            {stateText}
          </Typography.Text>
        );
      default:
        return <Typography.Text type="secondary">{stateText}</Typography.Text>;
    }
  }, [inferredState, environment, unconfirmed, token]);

  const healthIcon =
    envStatus === 'running' && lastHealthCheck ? (
      lastHealthCheck.status === 'healthy' ? (
        <CheckCircleOutlined style={{ color: token.colorSuccess }} />
      ) : lastHealthCheck.status === 'unhealthy' ? (
        <ExclamationCircleOutlined style={{ color: token.colorWarning }} />
      ) : null
    ) : null;

  const variantSelectOptions = availableVariants.map((name) => {
    const variant = repo.environment?.variants[name];
    const description = variant?.description;
    const isDefault = repo.environment?.default === name;
    return {
      value: name,
      label: (
        <span>
          <strong>{name}</strong>
          {isDefault && (
            <Tag color="blue" style={{ marginLeft: 6, fontSize: 10 }}>
              {uiText('default')}
            </Tag>
          )}
          {description && (
            <Typography.Text type="secondary" style={{ marginLeft: 8, fontSize: 11 }}>
              {description}
            </Typography.Text>
          )}
        </span>
      ),
    };
  });

  // ----- Render -----
  return (
    <div style={{ width: '100%', maxHeight: '70vh', overflowY: 'auto' }}>
      <Space orientation="vertical" size="large" style={{ width: '100%' }}>
        <EnvironmentDisclaimer markdown={featuresConfig?.environmentDisclaimerMarkdown} />
        <EnvironmentAccessLinks environment={environment} appUrl={branch.app_url} />
        {/* ====== Environment Controls (top — unchanged from prior behavior) ====== */}
        {hasEnvironmentConfig && (
          <Card size="small">
            <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
              {envStatus === 'running' && <Spin size="small" />}
              {healthIcon}
              {statusBadge}
              <div style={{ flex: 1 }} />

              <Button
                type="primary"
                size="small"
                icon={isStarting ? <LoadingOutlined /> : <PlayCircleOutlined />}
                onClick={handleStart}
                loading={isStarting}
                disabled={
                  !canTriggerEnv ||
                  commandActive ||
                  envStatus === 'running' ||
                  envStatus === 'starting' ||
                  isStarting ||
                  isStopping ||
                  isRestarting
                }
                title={triggerDisabledTooltip}
              >
                {uiText('Start')}
              </Button>
              <Button
                size="small"
                icon={isStopping ? <LoadingOutlined /> : <PoweroffOutlined />}
                onClick={handleStop}
                loading={isStopping}
                disabled={!canTriggerEnv || commandActive}
                title={triggerDisabledTooltip}
                danger
              >
                {uiText('Stop')}
              </Button>
              <Button
                size="small"
                icon={isRestarting ? <LoadingOutlined /> : <ReloadOutlined />}
                onClick={handleRestart}
                disabled={
                  !canTriggerEnv || asynchronous || isStarting || isStopping || isRestarting
                }
                loading={isRestarting}
                title={
                  triggerDisabledTooltip ??
                  (asynchronous
                    ? uiText('Use Stop, then Start to restart a remote environment')
                    : undefined)
                }
              >
                {uiText('Restart')}
              </Button>
              {branch.nuke_command && (
                <Button
                  size="small"
                  icon={isNuking ? <LoadingOutlined /> : <FireOutlined />}
                  onClick={handleNuke}
                  disabled={
                    !canTriggerEnv ||
                    commandActive ||
                    isStarting ||
                    isStopping ||
                    isRestarting ||
                    isNuking
                  }
                  loading={isNuking}
                  danger
                  title={
                    triggerDisabledTooltip ??
                    uiText('Nuke environment. This removes all its data and volumes.')
                  }
                >
                  {uiText('Nuke')}
                </Button>
              )}
              <Button
                size="small"
                icon={<FileTextOutlined />}
                onClick={() => setLogsModalOpen(true)}
                disabled={!canTriggerEnv || !canViewLogs}
                title={
                  triggerDisabledTooltip ?? (!canViewLogs ? uiText('No logs yet.') : undefined)
                }
              >
                {uiText('View Logs')}
              </Button>
            </div>

            {commandStatus && (
              <CompactNotice
                style={{ marginTop: token.marginSM }}
                type="info"
                role="status"
                message={commandStatus.text}
              />
            )}
            {problemNotice && (
              <CompactNotice
                style={{ marginTop: token.marginSM }}
                type={problemNotice.type}
                role="alert"
                message={problemNotice.message}
                details={problemNotice.details}
              />
            )}
          </Card>
        )}

        {(asynchronous || shellLogsUnavailable) && (
          <Collapse
            size="small"
            ghost
            items={[
              {
                key: 'remote-guidance',
                label: uiText('About remote environments'),
                children: (
                  <Space orientation="vertical">
                    {asynchronous && (
                      <Typography.Text type="secondary">
                        {uiText(
                          'Commands run remotely; completion does not mean the app is ready or resources are cleaned up. Check health and logs. To restart, Stop then Start.'
                        )}
                      </Typography.Text>
                    )}
                    {shellLogsUnavailable && (
                      <Typography.Text type="secondary">
                        {featuresConfig?.environmentCommands?.shellLogsReason ??
                          uiText("Logs aren't available for this environment.")}
                      </Typography.Text>
                    )}
                  </Space>
                ),
              },
            ]}
          />
        )}

        {/* ====== Empty state (no variants configured) ====== */}
        {noVariantsConfigured && (
          <Alert
            type="info"
            showIcon
            title={uiText('No environment variants configured')}
            description={
              <div>
                <p style={{ marginBottom: 8 }}>
                  {isAdmin
                    ? uiText(
                        'Import from an existing .agor.yml or add variants in the repo editor below.'
                      )
                    : uiText(
                        'Ask an administrator to set up environment commands in the repo editor below.'
                      )}
                </p>
                {isAdmin && (
                  <Space>
                    <Button size="small" icon={<DownloadOutlined />} onClick={handleImport}>
                      {uiText('Import from .agor.yml')}
                    </Button>
                  </Space>
                )}
                <div style={{ marginTop: 8 }}>
                  <a href={DOCS_URL} target="_blank" rel="noopener noreferrer">
                    {uiText('Documentation: environment variants')}
                  </a>
                </div>
              </div>
            }
          />
        )}

        {/* ====== Repo-level editor ====== */}
        <Card
          size="small"
          title={
            <Space>
              <CodeOutlined />
              <span>{uiText('Repository environment (shared)')}</span>
              <Tag color="orange" style={{ fontSize: 10 }}>
                {uiText('Affects all branches on this repo')}
              </Tag>
            </Space>
          }
          extra={
            <Space size="small">
              <Tooltip
                title={
                  isAdmin
                    ? uiText('Replace variants with contents of .agor.yml in this branch')
                    : uiText('Only admins can import .agor.yml')
                }
              >
                <Button
                  type="text"
                  size="small"
                  icon={<DownloadOutlined />}
                  onClick={handleImport}
                  disabled={!isAdmin}
                >
                  {uiText('Import')}
                </Button>
              </Tooltip>
              <Tooltip
                title={
                  !hasEnvironmentConfig
                    ? uiText('No configuration to export')
                    : !isAdmin
                      ? uiText('Only admins can export .agor.yml')
                      : uiText(
                          'Write variants + default to .agor.yml (template_overrides stripped)'
                        )
                }
              >
                <Button
                  type="text"
                  size="small"
                  icon={<UploadOutlined />}
                  onClick={handleExport}
                  disabled={!isAdmin || !hasEnvironmentConfig}
                >
                  {uiText('Export')}
                </Button>
              </Tooltip>
              {!isEditingRepo && (
                <Tooltip
                  title={
                    !isAdmin
                      ? uiText('Only admins can edit repo environment')
                      : repoEditBlocked
                        ? uiText('Finish editing the branch snapshot first')
                        : undefined
                  }
                >
                  <Button
                    type="text"
                    size="small"
                    icon={<EditOutlined />}
                    onClick={() => setIsEditingRepo(true)}
                    disabled={!isAdmin || repoEditBlocked}
                  >
                    {uiText('Edit')}
                  </Button>
                </Tooltip>
              )}
            </Space>
          }
        >
          <Space orientation="vertical" size="small" style={{ width: '100%' }}>
            <Typography.Text type="secondary">{lifecycleFieldHelp}</Typography.Text>
            <Typography.Text type="secondary" style={{ fontSize: 11 }}>
              {uiText('YAML representation of')} <code>repo.environment</code>
              {uiText('. Includes')} <code>version</code>, <code>default</code>,{' '}
              <code>variants</code>
              {uiText(', and optional')} <code>template_overrides</code>. {repoDocsLink}
            </Typography.Text>
            <CodeEditor
              value={repoYamlText}
              onChange={(v) => {
                setRepoYamlText(v);
                if (repoYamlError) setRepoYamlError(null);
              }}
              language="yaml"
              placeholder={noVariantsConfigured && isAdmin ? repoPlaceholder : ''}
              readOnly={!isEditingRepo}
              rows={10}
              maxHeight="480px"
            />
            {repoYamlError && (
              <CompactNotice
                type="error"
                role="alert"
                message={
                  repoYamlError.syntax
                    ? uiText("Couldn't save. The environment config isn't valid YAML.")
                    : uiText("Couldn't save. The environment config isn't valid.")
                }
                details={[{ label: uiText('Error'), value: repoYamlError.message, code: true }]}
              />
            )}
            {isEditingRepo && (
              <Space>
                <Button
                  type="primary"
                  size="small"
                  icon={<SaveOutlined />}
                  onClick={handleSaveRepo}
                >
                  {uiText('Save')}
                </Button>
                <Button size="small" onClick={handleCancelRepo}>
                  {uiText('Cancel')}
                </Button>
                {/* Explicit insert — the template was previously only a ghost
                    placeholder you couldn't edit. Offered while the doc is empty. */}
                {!repoYamlText.trim() && (
                  <Button size="small" onClick={() => setRepoYamlText(repoPlaceholder)}>
                    {uiText('Insert template')}
                  </Button>
                )}
              </Space>
            )}
          </Space>
        </Card>

        {/* ====== Variant picker + Render button ====== */}
        <Card size="small">
          <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
            <Typography.Text strong style={{ fontSize: 13 }}>
              {uiText('Variant:')}
            </Typography.Text>
            <Select
              value={selectedVariant || undefined}
              onChange={setSelectedVariant}
              style={{ minWidth: 260 }}
              size="small"
              options={variantSelectOptions}
              disabled={!hasEnvironmentConfig}
              placeholder={
                noVariantsConfigured
                  ? uiText('No variants configured. Ask an administrator.')
                  : uiText('Select a variant')
              }
            />
            {variantChanged && (
              <Tag color="gold" style={{ fontSize: 10 }}>
                {uiText('will replace snapshot')}
              </Tag>
            )}
            <div style={{ flex: 1 }} />
            <Tooltip title={renderDisabledTooltip}>
              <Button
                type="primary"
                size="small"
                icon={isRendering ? <LoadingOutlined /> : <ThunderboltOutlined />}
                onClick={handleRender}
                loading={isRendering}
                disabled={renderDisabled}
              >
                {uiText('Render')}
              </Button>
            </Tooltip>
          </div>
        </Card>

        {/* ====== Branch snapshot editor ====== */}
        <Card
          size="small"
          title={
            <Space>
              <PlayCircleOutlined />
              <span>
                {uiText('Branch environment:')} {branch.name}
              </span>
              {branch.environment_variant && (
                <Tag color="blue" style={{ fontSize: 10 }}>
                  {uiText('rendered from:')} {branch.environment_variant}
                </Tag>
              )}
            </Space>
          }
          extra={
            !isEditingSnapshot && (
              <Tooltip
                title={
                  !isAdmin
                    ? uiText('Only admins can edit the rendered snapshot directly')
                    : snapshotEditBlocked
                      ? uiText('Finish editing the repo environment first')
                      : uiText('Edit the rendered commands for this branch only')
                }
              >
                <Button
                  type="text"
                  size="small"
                  icon={<EditOutlined />}
                  onClick={() => setIsEditingSnapshot(true)}
                  disabled={!isAdmin || snapshotEditBlocked}
                >
                  {uiText('Edit')}
                </Button>
              </Tooltip>
            )
          }
        >
          <Space orientation="vertical" size="small" style={{ width: '100%' }}>
            <Typography.Text type="secondary" style={{ fontSize: 11 }}>
              {uiText('Rendered snapshot persisted on this branch (fields:')} <code>start</code>,{' '}
              <code>stop</code>, <code>nuke</code>, <code>logs</code>, <code>health</code>,{' '}
              <code>app</code>). {lifecycleFieldHelp}{' '}
              {uiText('Click Render above to regenerate from the variant.')}
            </Typography.Text>
            {/* Surface the two URLs as labeled fields — otherwise they're only
                findable by reading the `app` / `health` lines in the YAML. */}
            {(branch.app_url || branch.health_check_url) && (
              <Space orientation="vertical" size={2} style={{ width: '100%' }}>
                {branch.app_url && (
                  <Typography.Text style={{ fontSize: 12 }}>
                    <Typography.Text strong style={{ fontSize: 12 }}>
                      {uiText('App URL:')}{' '}
                    </Typography.Text>
                    {renderUrlValue(branch.app_url)}
                  </Typography.Text>
                )}
                {branch.health_check_url && (
                  <Typography.Text style={{ fontSize: 12 }}>
                    <Typography.Text strong style={{ fontSize: 12 }}>
                      {uiText('Health Check URL:')}{' '}
                    </Typography.Text>
                    {renderUrlValue(branch.health_check_url)}
                  </Typography.Text>
                )}
              </Space>
            )}
            <CodeEditor
              value={snapshotYamlText}
              onChange={(v) => {
                setSnapshotYamlText(v);
                if (snapshotYamlError) setSnapshotYamlError(null);
              }}
              language="yaml"
              readOnly={!isEditingSnapshot}
              rows={10}
              maxHeight="480px"
            />
            {snapshotYamlError && (
              <CompactNotice
                type="error"
                role="alert"
                message={
                  snapshotYamlError.syntax
                    ? uiText("Couldn't save. The snapshot isn't valid YAML.")
                    : uiText("Couldn't save. The snapshot isn't valid.")
                }
                details={[{ label: uiText('Error'), value: snapshotYamlError.message, code: true }]}
              />
            )}
            {isEditingSnapshot && unrecognizedSnapshotKeys.length > 0 && (
              <Alert
                type="warning"
                showIcon
                message={uiText('Unsupported keys will be dropped on save')}
                description={uiText(
                  'Only start, stop, nuke, logs, health and app are persisted to the branch. These will be discarded when you save: {0}.',
                  unrecognizedSnapshotKeys.join(', ')
                )}
              />
            )}
            {isEditingSnapshot && (
              <Space>
                <Button
                  type="primary"
                  size="small"
                  icon={<SaveOutlined />}
                  onClick={handleSaveSnapshot}
                >
                  {uiText('Save')}
                </Button>
                <Button size="small" onClick={handleCancelSnapshot}>
                  {uiText('Cancel')}
                </Button>
              </Space>
            )}
          </Space>
        </Card>
      </Space>

      <EnvironmentLogsModal
        open={logsModalOpen}
        onClose={() => setLogsModalOpen(false)}
        branch={{ ...branch, environment_instance: environment }}
        client={client}
      />
    </div>
  );
};
