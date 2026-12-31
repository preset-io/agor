import type {
  AgorClient,
  Artifact,
  ArtifactPayload,
  SandpackTemplate,
  SessionID,
  User,
} from '@agor-live/client';
import { sessionPath } from '@agor-live/client';
import {
  ArrowLeftOutlined,
  EyeInvisibleOutlined,
  MessageOutlined,
  ReloadOutlined,
} from '@ant-design/icons';
import {
  type SandpackPredefinedTemplate,
  SandpackPreview,
  SandpackProvider,
  type SandpackSetup,
} from '@codesandbox/sandpack-react';
import { Button, Layout, Space, Spin, Tooltip, Typography, theme } from 'antd';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useParams, useSearchParams } from 'react-router-dom';
import { surfaceTitle } from '@/branding/brand';
import {
  ArtifactConsoleReporter,
  ArtifactRuntimeBridge,
  ArtifactSandpackErrorReporter,
  ArtifactTrustStatusIcon,
} from '@/components/artifacts/ArtifactRenderSupport';
import { ensureSandpackCryptoSubtle } from '@/utils/sandpackCrypto';
import { uiRouteHref } from '@/utils/uiRoutes';
import { ArtifactConsentModal } from '../components/ArtifactConsentModal/ArtifactConsentModal';
import { BrandLogo } from '../components/BrandLogo';
import { GlobalUserMenu } from '../components/GlobalUserMenu';
import { useMobileBack } from '../components/mobile/useMobileBack';
import {
  ArtifactLegacyNotice,
  ArtifactLoadErrorNotice,
} from '../components/SessionCanvas/canvas/ArtifactNotices';
import {
  type ArtifactLoadFailure,
  fetchArtifactPayload,
} from '../components/SessionCanvas/canvas/artifactLoadError';
import { useStableSandpackProviderInputs } from '../components/SessionCanvas/canvas/utils/sandpackDefaults';
import { ThemeSwitcher } from '../components/ThemeSwitcher';
import { uiText } from '../i18n';

ensureSandpackCryptoSubtle();

const { Header, Content } = Layout;
const { Title } = Typography;

interface ArtifactFullscreenPageProps {
  client: AgorClient | null;
  currentUser?: User | null;
  onUserSettingsClick?: () => void;
  onLogout?: () => void;
  externalAppLink?: string;
  externalAppLabel?: string;
}

interface ArtifactFullscreenNavbarProps {
  artifact: Artifact | null;
  payload: ArtifactPayload | null;
  title: string;
  loading: boolean;
  currentUser?: User | null;
  /** When set, the left control is an in-app Back to the mobile shell. */
  onBackToShell?: () => void;
  onReload: () => void;
  onTrustClick: () => void;
  onHideNavbar: () => void;
  onUserSettingsClick?: () => void;
  onLogout?: () => void;
  externalAppLink?: string;
  externalAppLabel?: string;
}

function ArtifactFullscreenNavbar({
  artifact,
  payload,
  title,
  loading,
  currentUser,
  onBackToShell,
  onReload,
  onTrustClick,
  onHideNavbar,
  onUserSettingsClick,
  onLogout,
  externalAppLink,
  externalAppLabel,
}: ArtifactFullscreenNavbarProps) {
  const { token } = theme.useToken();
  return (
    <Header
      style={{
        height: 56,
        padding: '0 16px',
        background: token.colorBgContainer,
        borderBottom: `1px solid ${token.colorBorderSecondary}`,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 16,
      }}
    >
      <Space size={12} style={{ minWidth: 0, flex: 1, overflow: 'hidden' }}>
        {onBackToShell ? (
          <Button type="text" icon={<ArrowLeftOutlined />} onClick={onBackToShell}>
            {uiText('Back')}
          </Button>
        ) : (
          <Button
            type="text"
            icon={<ArrowLeftOutlined />}
            href={artifact?.url ?? undefined}
            disabled={!artifact?.url}
          >
            {uiText('Board')}
          </Button>
        )}
        <BrandLogo level={5} />
        <div
          style={{
            minWidth: 0,
            maxWidth: 420,
            display: 'flex',
            alignItems: 'center',
            gap: 4,
          }}
        >
          <Title
            level={5}
            style={{ margin: 0, lineHeight: 1.2, minWidth: 0, flex: '1 1 auto' }}
            ellipsis
          >
            {title}
          </Title>
          {payload && <ArtifactTrustStatusIcon payload={payload} onTrustClick={onTrustClick} />}
          <Tooltip title={uiText('Hide navbar')}>
            <Button
              type="text"
              size="small"
              aria-label={uiText('Hide navbar')}
              icon={<EyeInvisibleOutlined />}
              onClick={onHideNavbar}
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
                flexShrink: 0,
              }}
            />
          </Tooltip>
        </div>
      </Space>
      <Space style={{ flexShrink: 0 }}>
        {(payload?.source_session_id || artifact?.source_session_id) && (
          <Tooltip title={uiText('Open session that created this artifact')}>
            <Button
              icon={<MessageOutlined />}
              href={uiRouteHref(
                sessionPath(
                  (payload?.source_session_id ?? artifact?.source_session_id) as SessionID
                )
              )}
              target="_blank"
              rel="noopener noreferrer"
            >
              {uiText('Session')}
            </Button>
          </Tooltip>
        )}
        {artifact?.url && (
          <Button href={artifact.url} target="_blank" rel="noopener noreferrer">
            {uiText('Open board link')}
          </Button>
        )}
        <Button icon={<ReloadOutlined />} onClick={onReload} loading={loading}>
          {uiText('Reload')}
        </Button>
        <ThemeSwitcher />
        <GlobalUserMenu
          user={currentUser}
          onUserSettingsClick={onUserSettingsClick}
          onLogout={onLogout}
          externalAppLink={externalAppLink}
          externalAppLabel={externalAppLabel}
        />
      </Space>
    </Header>
  );
}

export function ArtifactFullscreenPage({
  client,
  currentUser,
  onUserSettingsClick,
  onLogout,
  externalAppLink,
  externalAppLabel,
}: ArtifactFullscreenPageProps) {
  const { token } = theme.useToken();
  const { artifactShortId } = useParams();
  const [searchParams, setSearchParams] = useSearchParams();
  // Opened from the mobile shell (?from=m): the left control returns into /m via
  // history rather than the desktop board link, which has no /m equivalent.
  const cameFromMobileShell = searchParams.get('from') === 'm';
  const onBackToShell = useMobileBack('/m');
  const showNavbar =
    searchParams.get('show_navbar') !== 'false' &&
    searchParams.get('chrome') !== '0' &&
    searchParams.get('navbar') !== '0';
  const [artifact, setArtifact] = useState<Artifact | null>(null);
  const [payload, setPayload] = useState<ArtifactPayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<ArtifactLoadFailure | null>(null);
  const [consentOpen, setConsentOpen] = useState(false);
  const lastHashRef = useRef<string | null>(null);

  const artifactIdParam = artifactShortId ?? '';

  const fetchArtifact = useCallback(async () => {
    if (!artifactIdParam) return;
    setLoading(true);
    setError(null);
    const result = await fetchArtifactPayload(artifactIdParam);
    if (result.failure) {
      setError(result.failure);
      setLoading(false);
      return;
    }
    const nextPayload = result.payload;
    setPayload(nextPayload);
    if (client) {
      try {
        const metadata = await client.service('artifacts').get(nextPayload.artifact_id);
        setArtifact(metadata as Artifact);
      } catch {
        // Metadata only powers the optional "back to board" link; payload
        // access is the authoritative visibility/trust check for rendering.
        setArtifact(null);
      }
    }
    lastHashRef.current = nextPayload.content_hash;
    setLoading(false);
  }, [artifactIdParam, client]);

  useEffect(() => {
    fetchArtifact();
  }, [fetchArtifact]);

  // Lightweight equivalent of useAgorData's artifact runtime bridge wiring.
  // The fullscreen surface intentionally does not hydrate Workspace data, but
  // MCP DOM-query tools still need the artifacts service event forwarded to
  // the Sandpack iframe bridge when this tab is the active viewer.
  useEffect(() => {
    if (!client) return;
    const service = client.service('artifacts');
    const handleAgorQuery = (event: unknown) => {
      window.dispatchEvent(new CustomEvent('agor:artifact-runtime-query', { detail: event }));
    };
    service.on('agor-query', handleAgorQuery);
    return () => {
      service.removeListener('agor-query', handleAgorQuery);
    };
  }, [client]);

  useEffect(() => {
    if (!client) return;
    const service = client.service('artifacts');
    const handler = (updated: Artifact) => {
      const currentId = payload?.artifact_id ?? artifact?.artifact_id;
      if (!currentId || updated.artifact_id !== currentId) return;
      setArtifact(updated);
      if (updated.content_hash && updated.content_hash !== lastHashRef.current) {
        fetchArtifact();
      }
    };
    service.on('patched', handler);
    service.on('updated', handler);
    return () => {
      service.removeListener('patched', handler);
      service.removeListener('updated', handler);
    };
  }, [artifact?.artifact_id, client, fetchArtifact, payload?.artifact_id]);

  const sandpackConfig = payload?.sandpack_config ?? {};
  const sandpackOptions = sandpackConfig.options ?? {};
  const sandpackTemplate = (sandpackConfig.template ??
    payload?.template ??
    'react') as SandpackTemplate;
  const sandpackInputs = useStableSandpackProviderInputs({
    template: sandpackTemplate,
    files: payload?.files ?? {},
    customSetup: sandpackConfig.customSetup,
    dependencies: payload?.dependencies,
    entryFile: payload?.entry,
    options: sandpackOptions,
  });
  const title = payload?.name ?? artifact?.name ?? uiText('Artifact {0}', artifactIdParam);

  useEffect(() => {
    document.title = surfaceTitle(payload?.name ?? artifact?.name ?? uiText('Artifact'));
  }, [payload?.name, artifact?.name]);

  const hideNavbar = useCallback(() => {
    const next = new URLSearchParams(searchParams);
    next.set('show_navbar', 'false');
    next.delete('chrome');
    next.delete('navbar');
    setSearchParams(next, { replace: true });
  }, [searchParams, setSearchParams]);

  const showNavbarAgain = useCallback(() => {
    const next = new URLSearchParams(searchParams);
    next.delete('show_navbar');
    next.delete('chrome');
    next.delete('navbar');
    setSearchParams(next, { replace: true });
  }, [searchParams, setSearchParams]);

  const body = (() => {
    if (loading && !payload) {
      return <Spin size="large" tip={uiText('Loading artifact…')} />;
    }
    if (error) {
      return (
        <ArtifactLoadErrorNotice
          failure={error}
          onRetry={fetchArtifact}
          style={{ alignSelf: 'flex-start', flex: 1, margin: token.sizeMD }}
        />
      );
    }
    if (!payload) return null;
    return (
      <div style={{ height: '100%', width: '100%', display: 'flex', flexDirection: 'column' }}>
        {payload.legacy?.is_legacy && (
          <ArtifactLegacyNotice
            upgradeInstructions={payload.legacy.upgrade_instructions}
            style={{ borderRadius: 0, flexShrink: 0, maxHeight: '50%', overflowY: 'auto' }}
          />
        )}
        <style>{`
          .artifact-fullscreen-sandpack .sp-wrapper,
          .artifact-fullscreen-sandpack .sp-layout,
          .artifact-fullscreen-sandpack .sp-stack,
          .artifact-fullscreen-sandpack .sp-preview,
          .artifact-fullscreen-sandpack .sp-preview-container {
            height: 100% !important;
          }
        `}</style>
        <div className="artifact-fullscreen-sandpack" style={{ flex: 1, minHeight: 0 }}>
          <SandpackProvider
            key={payload.content_hash}
            // The shared artifact union includes legacy `vue3`; Sandpack's
            // provider type is narrower than the persisted compatibility set.
            template={sandpackInputs.template as SandpackPredefinedTemplate}
            files={sandpackInputs.files}
            customSetup={sandpackInputs.customSetup as SandpackSetup | undefined}
            theme={sandpackConfig.theme as never}
            options={sandpackInputs.options}
          >
            <SandpackPreview
              style={{ height: '100%', border: 'none' }}
              showNavigator={false}
              showOpenInCodeSandbox={false}
              showRefreshButton
            />
            <ArtifactConsoleReporter
              artifactId={payload.artifact_id}
              contentHash={payload.runtime_report_hash ?? payload.content_hash}
            />
            <ArtifactSandpackErrorReporter
              artifactId={payload.artifact_id}
              contentHash={payload.runtime_report_hash ?? payload.content_hash}
            />
            <ArtifactRuntimeBridge artifactId={payload.artifact_id} />
          </SandpackProvider>
        </div>
      </div>
    );
  })();

  return (
    <Layout style={{ minHeight: '100vh', background: token.colorBgLayout }}>
      {showNavbar ? (
        <ArtifactFullscreenNavbar
          artifact={artifact}
          payload={payload}
          title={title}
          loading={loading}
          currentUser={currentUser}
          onBackToShell={cameFromMobileShell ? onBackToShell : undefined}
          onReload={fetchArtifact}
          onTrustClick={() => setConsentOpen(true)}
          onHideNavbar={hideNavbar}
          onUserSettingsClick={onUserSettingsClick}
          onLogout={onLogout}
          externalAppLink={externalAppLink}
          externalAppLabel={externalAppLabel}
        />
      ) : (
        <Button
          size="small"
          onClick={showNavbarAgain}
          style={{ position: 'fixed', top: 12, right: 12, zIndex: 10 }}
        >
          {uiText('Show navbar')}
        </Button>
      )}
      <Content
        style={{
          height: showNavbar ? 'calc(100vh - 56px)' : '100vh',
          display: 'flex',
          alignItems: loading && !payload ? 'center' : 'stretch',
          justifyContent: loading && !payload ? 'center' : 'stretch',
          overflow: 'hidden',
          background: token.colorBgContainer,
        }}
      >
        {body}
      </Content>
      {payload && consentOpen && (
        <ArtifactConsentModal
          open={consentOpen}
          artifactId={payload.artifact_id}
          name={payload.name}
          files={payload.files}
          requiredEnvVars={payload.required_env_vars ?? []}
          grants={payload.agor_grants ?? {}}
          onClose={() => setConsentOpen(false)}
          onGranted={() => {
            setConsentOpen(false);
            fetchArtifact();
          }}
        />
      )}
    </Layout>
  );
}
