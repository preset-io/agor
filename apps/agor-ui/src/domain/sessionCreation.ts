import type {
  CodexApprovalPolicy,
  CodexSandboxMode,
  DefaultModelConfig,
  EffortLevel,
  PermissionMode,
  Session,
} from '@agor-live/client';

export interface NewSessionConfig {
  branch_id: string;
  agent: string;
  agenticToolPresetId?: string;
  title?: string;
  initialPrompt?: string;
  modelConfig?: DefaultModelConfig;
  effort?: EffortLevel;
  mcpServerIds?: string[];
  permissionMode?: PermissionMode;
  codexSandboxMode?: CodexSandboxMode;
  codexApprovalPolicy?: CodexApprovalPolicy;
  codexNetworkAccess?: boolean;
  codexIncludePlugins?: boolean;
  envVarNames?: string[];
  /** Stored on the session as `custom_context` (client-writable keys only). */
  customContext?: Record<string, unknown>;
  /** Files are uploaded only after the session exists; never send them in the create payload. */
  attachmentFiles?: File[];
}

export interface SessionCreationResult {
  /** Durable session id. It remains useful even when initialization failed. */
  sessionId: string;
}

export type SessionCreationStageResult =
  | { status: 'cancelled' }
  | { status: 'create-failed'; error: unknown }
  | { status: 'complete'; session: Session; prompt: string }
  | { status: 'initialization-failed'; session: Session; prompt: string; error: unknown };

export interface SessionCreationStages {
  createSession: () => Promise<Session>;
  /** Runs only while the initiating caller still owns the operation. */
  onSessionCreated: (session: Session) => void;
  initialPrompt: string;
  preparePrompt?: (session: Session, prompt: string) => Promise<string>;
  initializeSession: (session: Session, prompt: string) => Promise<unknown>;
  /** Must synchronously validate both caller identity and auth generation. */
  shouldContinue: () => boolean;
}

/**
 * Browser-side seam around the one gap the daemon cannot own: attachments can
 * only be uploaded after the session exists. Every awaited stage revalidates
 * ownership before the next external or UI side effect.
 */
export async function runSessionCreationStages({
  createSession,
  onSessionCreated,
  initialPrompt,
  preparePrompt,
  initializeSession,
  shouldContinue,
}: SessionCreationStages): Promise<SessionCreationStageResult> {
  let session: Session;
  try {
    session = await createSession();
  } catch (error) {
    return shouldContinue() ? { status: 'create-failed', error } : { status: 'cancelled' };
  }

  if (!shouldContinue()) return { status: 'cancelled' };
  onSessionCreated(session);

  let prompt = initialPrompt;
  try {
    if (preparePrompt) {
      if (!shouldContinue()) return { status: 'cancelled' };
      prompt = await preparePrompt(session, prompt);
      if (!shouldContinue()) return { status: 'cancelled' };
    }

    if (!shouldContinue()) return { status: 'cancelled' };
    await initializeSession(session, prompt);
    if (!shouldContinue()) return { status: 'cancelled' };
    return { status: 'complete', session, prompt };
  } catch (error) {
    return shouldContinue()
      ? { status: 'initialization-failed', session, prompt, error }
      : { status: 'cancelled' };
  }
}

/** Safe, identity-free warning returned only by the authoritative create boundary. */
export function getSessionCreationWarning(session: Session): string | undefined {
  const skipped = session.mcp_defaults_skipped;
  if (!skipped) return undefined;
  return skipped === 1
    ? "Session started without 1 default MCP server because it isn't available. Check MCP servers in branch settings."
    : `Session started without ${skipped} default MCP servers because they aren't available. Check MCP servers in branch settings.`;
}
