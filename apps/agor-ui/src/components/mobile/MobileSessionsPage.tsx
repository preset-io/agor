import type {
  AgorClient,
  Branch,
  DirectoryUser,
  Session,
  SpawnConfig,
  User,
} from '@agor-live/client';
import { hasMinimumRole, ROLES } from '@agor-live/client';
import { Button, Empty, List, Segmented, Spin, theme } from 'antd';
import { useMemo } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { useBoardPartition } from '../../hooks/useBoardPartition';
import { uiText } from '../../i18n';
import { useAgorStore } from '../../store/agorStore';
import { selectMySessionsLoaded } from '../../store/userScope';
import { MOBILE_TOUCH_TARGET } from '../../utils/deviceDetection';
import { isOwnActiveSession, sortSessions } from '../../utils/sessionSearch';
import { BranchSessionSections } from '../BranchCard';
import { BranchFilesystemRecovery } from '../BranchFilesystemRecovery';
import { mobileScrollAreaStyle } from './constants';
import { MobileHeader } from './MobileHeader';
import { MobileSessionRow } from './MobileSessionRow';

type SessionScope = 'yours' | 'assistant';

interface MobileSessionsPageProps {
  sessionById: Map<string, Session>;
  branchById: Map<string, Branch>;
  userById: Map<string, DirectoryUser>;
  sessionsByBranch: Map<string, Session[]>;
  currentUser?: User | null;
  client: AgorClient | null;
  /** The caller's primary teammate branch, when resolved; enables the Assistant scope. */
  primaryBranch?: Branch | null;
  primaryTeammateName?: string;
  onForkSession: (sessionId: string, prompt: string) => Promise<void>;
  onSpawnSession: (sessionId: string, config: string | Partial<SpawnConfig>) => Promise<void>;
  /** Opens the agent picker to start a session on the given branch. */
  onCreateSessionOnBranch: (branchId: string) => void;
  /** Starts a session with the primary assistant; omit when the caller can't create sessions. */
  onAskPrimary?: () => void;
  onBack: () => void;
}

/**
 * Sessions tab. A scope control switches between the caller's own sessions
 * (default, unchanged) and the primary assistant's sessions, which reuse the
 * same BranchSessionSections surface the desktop Teammate tab renders. Yours
 * reads the user scope; the assistant scope loads the assistant's board (its
 * partition, in the background) while shown. Tapping a row opens the shared
 * full-screen session view.
 */
export const MobileSessionsPage: React.FC<MobileSessionsPageProps> = ({
  sessionById,
  branchById,
  userById,
  sessionsByBranch,
  currentUser,
  client,
  primaryBranch: resolvedPrimaryBranch,
  primaryTeammateName,
  onForkSession,
  onSpawnSession,
  onCreateSessionOnBranch,
  onAskPrimary,
  onBack,
}) => {
  const navigate = useNavigate();
  const { token } = theme.useToken();
  const [searchParams, setSearchParams] = useSearchParams();
  // The resolve is a one-time read; the store copy carries later setup and retry changes.
  const primaryBranch =
    resolvedPrimaryBranch &&
    (branchById.get(resolvedPrimaryBranch.branch_id) ?? resolvedPrimaryBranch);

  const assistantName = primaryTeammateName ?? uiText('Assistant');
  const canScopeAssistant = !!primaryBranch;
  const scope: SessionScope =
    canScopeAssistant && searchParams.get('scope') === 'assistant' ? 'assistant' : 'yours';

  const yourSessions = useMemo(() => {
    const own = Array.from(sessionById.values()).filter((s) =>
      isOwnActiveSession(s, currentUser?.user_id)
    );
    return sortSessions(own, 'recent');
  }, [sessionById, currentUser?.user_id]);
  // An empty list means "none" only once the caller's sessions have loaded.
  const yourSessionsLoaded = useAgorStore(selectMySessionsLoaded);

  const { boardReady: assistantReady } = useBoardPartition(
    client,
    scope === 'assistant' ? primaryBranch?.board_id : null,
    {
      canUseMemberWorkspaceServices: hasMinimumRole(currentUser?.role, ROLES.MEMBER),
      background: true,
    }
  );
  const assistantSessions = useMemo(
    () => (primaryBranch ? (sessionsByBranch.get(primaryBranch.branch_id) ?? []) : []),
    [primaryBranch, sessionsByBranch]
  );

  const setScope = (next: SessionScope) => {
    setSearchParams(
      (params) => {
        if (next === 'assistant') params.set('scope', 'assistant');
        else params.delete('scope');
        return params;
      },
      { replace: true }
    );
  };

  return (
    <div style={{ height: '100%', display: 'flex', flexDirection: 'column', minHeight: 0 }}>
      <MobileHeader title={uiText('Sessions')} onBack={onBack} />
      {canScopeAssistant && (
        <div style={{ paddingInline: token.padding, paddingBottom: token.paddingSM }}>
          <Segmented<SessionScope>
            block
            value={scope}
            onChange={setScope}
            options={[
              { label: uiText('Yours'), value: 'yours' },
              { label: assistantName, value: 'assistant' },
            ]}
          />
        </div>
      )}
      <div style={mobileScrollAreaStyle}>
        {scope === 'assistant' && primaryBranch && !assistantReady ? (
          <Spin style={{ display: 'block', margin: '48px auto' }} />
        ) : scope === 'assistant' && primaryBranch ? (
          <div style={{ paddingInline: token.padding }}>
            <BranchFilesystemRecovery
              branch={primaryBranch}
              client={client}
              currentUser={currentUser}
            />
            <BranchSessionSections
              branch={primaryBranch}
              sessions={assistantSessions}
              userById={userById}
              currentUserId={currentUser?.user_id}
              onSessionClick={(id) => navigate(`/m/session/${id}`)}
              onForkSession={onForkSession}
              onSpawnSession={onSpawnSession}
              onCreateSession={onCreateSessionOnBranch}
              mode="panel"
              client={client}
            />
          </div>
        ) : yourSessions.length === 0 && !yourSessionsLoaded ? (
          <Spin style={{ display: 'block', margin: '48px auto' }} />
        ) : yourSessions.length === 0 ? (
          <div
            style={{
              height: '100%',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
            }}
          >
            {onAskPrimary ? (
              <Empty
                description={uiText('No sessions yet. Ask your primary assistant to get started.')}
              >
                <Button
                  type="primary"
                  style={{ minHeight: MOBILE_TOUCH_TARGET }}
                  onClick={onAskPrimary}
                >
                  {primaryBranch
                    ? uiText('Ask {0}', assistantName)
                    : uiText('Ask your primary assistant')}
                </Button>
              </Empty>
            ) : (
              <Empty description={uiText('No sessions yet.')} />
            )}
          </div>
        ) : (
          <List
            dataSource={yourSessions}
            style={{ paddingInline: token.padding }}
            renderItem={(session) => (
              <MobileSessionRow
                session={session}
                branch={session.branch_id ? branchById.get(session.branch_id) : undefined}
              />
            )}
          />
        )}
      </div>
    </div>
  );
};
