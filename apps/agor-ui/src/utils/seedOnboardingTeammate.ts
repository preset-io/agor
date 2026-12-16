import type { AgenticToolName, AgorClient, Branch, Repo, Session, UserID } from '@agor-live/client';
import { getTeammateConfig } from '@agor-live/client';
import type { NewSessionConfig, SessionCreationResult } from '../domain/sessionCreation';
import { slugify } from './repoSlug';
import { startTeammateBootstrapSession } from './startTeammateBootstrapSession';
import {
  buildTeammateBootstrapPrompt,
  buildTeammateFirstSessionTitle,
  type RequestedCatalogTool,
} from './teammateBootstrapPrompt';
import { createTeammateBranch, type TeammateCreationDeps } from './teammateCreation';
import { stagePendingTeammateSetup, teammateIntroContext } from './teammateIntro';
import { waitForBranchFilesystemReady } from './waitForBranchFilesystemReady';

export interface SeedOnboardingTeammateInput {
  /** Framework repo the teammate branches from — undefined while it's still cloning. */
  frameworkRepo: Repo | undefined;
  /** Board the wizard already created; the teammate is seeded onto it (no second board). */
  boardId: string;
  teammateName?: string;
  teammateEmoji?: string;
  /**
   * Framework source branch from the chosen gallery template. Undefined falls
   * back to the framework repo's default branch, or the public template's for a
   * github.com private fork (createTeammateBranch). A missing template branch
   * leaves setup incomplete and retryable.
   */
  sourceBranch?: string;
  /** Remote that owns sourceBranch when a built-in template is not on the destination remote. */
  sourceRemoteUrl?: string;
  /**
   * Agent chosen in the LLM step or resolved by the caller as a fallback.
   * `null`/`undefined` means no agent is available, so only the workspace is required.
   */
  agent?: AgenticToolName | null;
  /** False for a fallback tool after skipping AI setup: create an idle session and draft. */
  startInitialTurn: boolean;
  /** Chosen gallery template id (persona); null/undefined = blank starter. */
  templateId?: string | null;
  /** Tools picked in onboarding, listed in the first-session prompt. */
  requestedTools?: readonly RequestedCatalogTool[];
  user?: { name?: string | null; email?: string | null } | null;
  /** Identity that initiated onboarding; the daemon independently validates it. */
  expectedUserId: UserID;
  /** True only while this onboarding completion still belongs to the active caller. */
  isCurrentUser: (expectedUserId: UserID) => boolean;
  client: AgorClient | null;
  repoById: TeammateCreationDeps['repoById'];
  /** Current tenant-scoped maps used to resume a partially completed setup. */
  branchById: Map<string, Branch>;
  sessionById: Map<string, Session>;
  /** Exact prior result retained by the app while a completion retry is open. */
  existingBranchId?: string;
  existingSessionId?: string;
  onCreateBranch: TeammateCreationDeps['onCreateBranch'];
  onUpdateBranch: TeammateCreationDeps['onUpdateBranch'];
  onCreateSession: (
    config: NewSessionConfig,
    boardId: string
  ) => Promise<SessionCreationResult | null>;
  /** Guidance surface; the returned readiness determines whether setup completed. */
  onWarn: (message: string) => void;
}

function isOnboardingTeammateForBoard(branch: Branch, boardId: string): boolean {
  const teammate = branch.custom_context?.teammate as
    | { kind?: unknown; createdViaOnboarding?: unknown }
    | undefined;
  return (
    branch.board_id === boardId &&
    teammate?.kind === 'teammate' &&
    teammate.createdViaOnboarding === true
  );
}

async function findExistingOnboardingBranch(
  input: SeedOnboardingTeammateInput
): Promise<Branch | undefined> {
  if (input.existingBranchId) {
    const fromMap = input.branchById.get(input.existingBranchId);
    if (fromMap && isOnboardingTeammateForBoard(fromMap, input.boardId)) return fromMap;
    if (input.client) {
      try {
        const retained = (await input.client
          .service('branches')
          .get(input.existingBranchId)) as Branch;
        if (isOnboardingTeammateForBoard(retained, input.boardId)) return retained;
      } catch {
        // The retained id may have been deleted between retries. Fall through
        // to the board-scoped discovery and, if needed, create a replacement.
      }
    }
  }

  const fromMap = [...input.branchById.values()].find((branch) =>
    isOnboardingTeammateForBoard(branch, input.boardId)
  );
  if (fromMap || !input.client) return fromMap;

  // The root/home first paint intentionally loads branches in the background.
  // On a reload after a failed final preference patch, the durable onboarding
  // branch may therefore exist before it reaches the client map. Ask the
  // tenant-scoped service before creating; if discovery itself fails, let the
  // caller retry rather than guessing "absent" and duplicating a workspace.
  const result = await input.client.service('branches').find({
    query: { board_id: input.boardId, archived: false, $limit: 100 },
  });
  const branches = Array.isArray(result) ? result : result.data;
  return branches.find((branch) => isOnboardingTeammateForBoard(branch, input.boardId));
}

async function findExistingSession(
  input: SeedOnboardingTeammateInput,
  branchId: string
): Promise<Session | undefined> {
  if (input.existingSessionId) {
    const retained = input.sessionById.get(input.existingSessionId);
    if (retained?.branch_id === branchId) return retained;
    if (input.client) {
      try {
        const fetched = (await input.client
          .service('sessions')
          .get(input.existingSessionId)) as Session;
        if (fetched.branch_id === branchId) return fetched;
      } catch {
        // A retained session can be deleted while the completion screen is
        // open. Fall through to branch-scoped discovery before replacing it.
      }
    }
  }
  // Earlier onboarding revisions could leave idle Catalog tryouts here. They
  // are not the bootstrap, nor are normal Catalog tryouts on this teammate.
  // A retained exact session ID above wins even if its title has since changed.
  const isBootstrap = (session: Session) =>
    session.branch_id === branchId &&
    session.title ===
      buildTeammateFirstSessionTitle({
        displayName: input.teammateName?.trim() ?? '',
        emoji: input.teammateEmoji,
      });
  const fromMap = [...input.sessionById.values()].find(isBootstrap);
  if (fromMap || !input.client) return fromMap;

  const result = await input.client.service('sessions').find({
    query: { branch_id: branchId, archived: false, $limit: 100 },
  });
  const sessions = Array.isArray(result) ? result : result.data;
  return sessions.find(isBootstrap);
}

/**
 * Seeds the user's first AI teammate at the end of onboarding: a branch on the
 * framework repo plus a first onboarding session, reusing the board the
 * wizard already created.
 *
 * Durable IDs are recovery handles, not proof of success. The caller must require
 * workspaceReady and, when an agent is selected, a session before completing
 * onboarding. Failures retain IDs so retries can resume without duplicate work.
 *
 * When no agent is available, the workspace must still become filesystem-ready;
 * the caller can then land on the board without starting a session.
 */
export async function seedOnboardingTeammate(input: SeedOnboardingTeammateInput): Promise<{
  branchId?: string;
  sessionId?: string;
  /** Explicit success signal; IDs alone can also be returned after failed setup. */
  workspaceReady?: true;
  initialization?: SessionCreationResult;
}> {
  const isCurrentUser = () => input.isCurrentUser(input.expectedUserId);
  const warn = (message: string) => {
    if (isCurrentUser()) input.onWarn(message);
  };

  const teammateName = input.teammateName?.trim();
  // Nothing to seed — the user skipped naming a teammate.
  if (!teammateName || !input.boardId || !isCurrentUser()) return {};

  let branch: Branch | undefined;
  try {
    branch = await findExistingOnboardingBranch(input);
    if (!isCurrentUser()) return {};

    if (branch) {
      // A refresh or failed final preference patch can leave the durable branch
      // behind while onboarding is still incomplete. Reassert the primary link
      // and continue from it instead of creating a duplicate git workspace.
      await input.client
        ?.service('boards')
        .setPrimaryTeammate({ boardId: input.boardId, branchId: branch.branch_id });
    } else {
      if (!input.frameworkRepo) {
        warn(
          "Your board is ready, but your AI teammate's workspace is still finishing setup. You can add a teammate from the board in a moment."
        );
        return {};
      }
      branch =
        (await createTeammateBranch(
          {
            displayName: teammateName,
            // Setup suggests the same few names to everyone, so key the
            // workspace to this user: a teammate's "Pip" must not collide.
            branchName: `private-${slugify(teammateName)}-${input.expectedUserId.replace(/-/g, '').slice(-4)}`,
            emoji: input.teammateEmoji,
            repoId: input.frameworkRepo.repo_id,
            repo: input.frameworkRepo,
            sourceBranch: input.sourceBranch,
            sourceRemoteUrl: input.sourceRemoteUrl,
            boardId: input.boardId,
            createdViaOnboarding: true,
          },
          {
            client: input.client,
            repoById: input.repoById,
            onCreateBranch: input.onCreateBranch,
            onUpdateBranch: input.onUpdateBranch,
            shouldContinue: isCurrentUser,
          }
        )) ?? undefined;
    }

    if (!isCurrentUser()) return {};
    if (!branch) {
      warn(
        "Your board is ready, but we couldn't set up your AI teammate's workspace. You can add a teammate from the board anytime."
      );
      return {};
    }

    // Persist the caller's default immediately. The daemon validates session
    // eligibility and uses set-if-unset so a concurrent explicit Settings pick
    // always wins. This also covers users who skip model setup and never create
    // the bootstrap session below.
    if (!input.client) {
      warn(
        `${teammateName}'s workspace is ready, but it couldn't be set as your primary assistant yet.`
      );
    } else {
      try {
        await input.client.service('users').setPrimaryTeammateIfUnset({
          branchId: branch.branch_id,
          expectedUserId: input.expectedUserId,
        });
      } catch (error) {
        warn(
          `${teammateName}'s workspace is ready, but it couldn't be set as your primary assistant. (${
            error instanceof Error ? error.message : String(error)
          })`
        );
      }
    }
    if (!isCurrentUser()) return {};
    if (!input.client) throw new Error('Reconnect to Agor to confirm workspace readiness.');

    const existingSession = await findExistingSession(input, branch.branch_id);
    if (!isCurrentUser()) return {};
    // New sessions wait in the shared bootstrap runner. Paths that do not
    // start a session must independently confirm the same filesystem contract.
    if (existingSession || !input.agent) {
      await waitForBranchFilesystemReady(input.client, branch.branch_id);
      if (!isCurrentUser()) return {};
    }
    if (existingSession) {
      return {
        branchId: branch.branch_id,
        sessionId: existingSession.session_id,
        workspaceReady: true,
      };
    }

    // Callers resolve a fallback agent so onboarding lands in the first-task
    // composer even when the LLM step was skipped. This branch only remains for the rare
    // case where no agentic tool is available at all — then there is nothing to
    // open a session with, so stop at the workspace with guidance.
    if (!input.agent) {
      warn(
        `${teammateName}'s workspace is ready. Connect an AI model in Settings - AI & Agents to start your first session.`
      );
      return { branchId: branch.branch_id, workspaceReady: true };
    }

    const starterPrompt = buildTeammateBootstrapPrompt({
      displayName: teammateName,
      emoji: input.teammateEmoji,
      userName: input.user?.name,
      userEmail: input.user?.email,
      templateId: input.templateId,
      requestedTools: input.requestedTools,
      localHome: getTeammateConfig(branch)?.localHome,
      silent: true,
    });
    const initialization = await startTeammateBootstrapSession({
      client: input.client,
      branchId: branch.branch_id,
      boardId: branch.board_id || input.boardId,
      sessionConfig: {
        branch_id: branch.branch_id,
        agent: input.agent,
        title: buildTeammateFirstSessionTitle({
          displayName: teammateName,
          emoji: input.teammateEmoji,
        }),
        initialPrompt: input.startInitialTurn ? starterPrompt : undefined,
        // The setup prompt is the first turn, never shown; the product writes
        // the teammate's first messages instead.
        customContext: teammateIntroContext(),
      },
      onCreateSession: input.onCreateSession,
      shouldContinue: isCurrentUser,
    });

    if (!isCurrentUser()) return {};
    if (!input.startInitialTurn) {
      // Never in the composer: it waits, unseen, until an AI is connected.
      stagePendingTeammateSetup(input.expectedUserId, initialization.sessionId, starterPrompt);
    }
    return {
      branchId: branch.branch_id,
      sessionId: initialization.sessionId,
      workspaceReady: true,
      initialization,
    };
  } catch (error) {
    const recovery = branch
      ? 'Your teammate is saved. Open it on the board for details. If provisioning failed, ask an administrator to check template setup and Git access, then use Retry on that same teammate.'
      : 'You can create one from the board anytime.';
    warn(
      `Your board is ready, but your AI teammate didn't start. ${recovery} (${
        error instanceof Error ? error.message : String(error)
      })`
    );
    return isCurrentUser() && branch ? { branchId: branch.branch_id } : {};
  }
}
