// biome-ignore-all lint/plugin/noHardcodedColorLiteral: intentional dark-glass first-run surface — bespoke gradient/particle/glass values with no semantic-token equivalent; semantic text/primary/border already use theme tokens
import { type OnboardingAnalyticsStep, PRODUCT_ANALYTICS_EVENTS } from '@agor-live/client';
import { useOnboardingViewAnalytics } from '../../hooks/useProductAnalytics';
import { trackProductEvent } from '../../utils/productAnalytics';
/**
 * OnboardingWizard: teammate-first setup.
 *
 * Steps: workspace (meet your teammate: name + look) → llm (connect and test an
 * AI) → done (setting up, runs automatically, then lands in the teammate's
 * first session). No templates and no tools wall: tools are connected later,
 * when a job needs one. Back and "Set up later" never create resources.
 */

import { TOOL_API_KEY_NAMES } from '@agor/agentic-tools';
import { getAgenticToolUIIntegration } from '@agor/agentic-tools/ui';
import { generateId } from '@agor/core/ids/browser';
import type {
  AgenticToolName,
  AgorClient,
  AuthCheckResult,
  Board,
  OnboardingState,
  UpdateUserInput,
  User,
  UserPreferences,
} from '@agor-live/client';
import { TEAMMATE_BOARD_TAB_ORDER } from '@agor-live/client';
import {
  CheckCircleFilled,
  CheckOutlined,
  CloseOutlined,
  LoadingOutlined,
} from '@ant-design/icons';
import {
  Alert,
  Button,
  ConfigProvider,
  Input,
  Modal,
  Segmented,
  Spin,
  Tooltip,
  Typography,
  theme,
} from 'antd';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { VISUALLY_HIDDEN_STYLE } from '@/utils/accessibility';
import { sanitizeSecretValue } from '@/utils/sanitizeSecret';
import { useAuthenticatedAuthorityScope } from '../../hooks/useAuthorityOperationGuard';
import { useAgorStore } from '../../store/agorStore';
import { type ActionErrorCopy, describeActionError } from '../../utils/connectionErrors';
import {
  CLAUDE_BACKEND_OAUTH_STORAGE_DESCRIPTION,
  CLAUDE_OAUTH_STORAGE_DESCRIPTION,
  ClaudeOAuthSignIn,
} from '../ClaudeAuth';
import { type CodexAuthFallback, CodexDeviceSignIn, CodexImportAuthJson } from '../CodexAuth';
import { ActionErrorNotice } from '../CompactNotice';
import { GlassPanelHighlights } from '../GlassSurface/GlassPanel';
import { ToolIcon } from '../ToolIcon';
import { ToolBetaBadge } from '../ToolIcon/ToolBetaBadge';
import { OnboardingSetupTips } from './OnboardingSetupTips';
import { OnboardingTeammateHero } from './OnboardingTeammateHero';
import {
  DEFAULT_TEAMMATE_EMOJI,
  DEFAULT_TEAMMATE_NAME,
  OnboardingTeammateStep,
} from './OnboardingTeammateStep';

const { Text, Title, Paragraph } = Typography;
const { useToken } = theme;
const openCodeOnboarding = getAgenticToolUIIntegration('opencode').onboardingOption;

// ─── Types ──────────────────────────────────────────────────────────────────

export type WizardStep = Exclude<OnboardingAnalyticsStep, 'tools'>;
type AuthMethod =
  | 'api-key'
  | 'claude-oauth'
  | 'claude-subscription-token'
  | 'codex-auth-json'
  | 'codex-device-auth';
type AuthPane = 'secret' | 'claude-oauth' | 'codex-auth-json' | 'codex-device-auth';

function paneForAuthMethod(method: AuthMethod): AuthPane {
  switch (method) {
    case 'api-key':
    case 'claude-subscription-token':
      return 'secret';
    case 'claude-oauth':
    case 'codex-auth-json':
    case 'codex-device-auth':
      return method;
  }
}

/**
 * Per-agent auth-method toggle entries. Agents absent here have exactly one
 * way in (an API key / endpoint URL) and render no toggle.
 */
const AUTH_METHOD_OPTIONS: Partial<
  Record<AgenticToolName, { label: string; value: AuthMethod }[]>
> = {
  'claude-code': [
    { label: 'Sign in', value: 'claude-oauth' },
    { label: 'API key', value: 'api-key' },
    { label: 'Subscription token', value: 'claude-subscription-token' },
  ],
  codex: [
    { label: 'Sign in', value: 'codex-device-auth' },
    { label: 'API key', value: 'api-key' },
    { label: 'auth.json', value: 'codex-auth-json' },
  ],
};

/** First available way in: sign-in where the deployment supports it, else a key. */
function defaultAuthMethod(agent: AgenticToolName, allowClaudeOAuthSignIn: boolean): AuthMethod {
  if (agent === 'claude-code') return allowClaudeOAuthSignIn ? 'claude-oauth' : 'api-key';
  if (agent === 'codex') return 'codex-device-auth';
  return 'api-key';
}

/** Plain-words failure for a key or token the provider rejected. Never the raw error. */
function keyRejectedCopy(
  agent: AgenticToolName,
  method: AuthMethod,
  allowClaudeOAuthSignIn: boolean
): string {
  if (method === 'claude-subscription-token') {
    return "That token didn't work. Run claude setup-token again and paste the new token.";
  }
  if (agent === 'claude-code' && allowClaudeOAuthSignIn) {
    return "That key didn't work. Check it was copied in full, or sign in with Claude instead.";
  }
  if (agent === 'codex') {
    return "That key didn't work. Check it was copied in full, or sign in with ChatGPT instead.";
  }
  if (agent === 'opencode') return "That didn't work. Check the address and try again.";
  return "That key didn't work. Check it was copied in full and try again.";
}

// ─── Constants ───────────────────────────────────────────────────────────────

const STEPS: readonly WizardStep[] = ['workspace', 'llm', 'done'];
/** Steps shown as progress dots. `done` (setting up) shows them all complete. */
const DOT_STEPS: readonly WizardStep[] = ['workspace', 'llm'];

const STEP_META: Record<WizardStep, { label: string; skippable: boolean }> = {
  workspace: { label: 'Teammate', skippable: false },
  llm: { label: 'AI', skippable: true },
  done: { label: 'Setting up', skippable: false },
};

interface LlmOption {
  id: string;
  agent: AgenticToolName;
  provider: string;
  title: string;
  /** One plain line under the provider picker. */
  caption: string;
  placeholder: string;
  keyLink: string | null;
  keyLinkLabel: string | null;
  recommended?: boolean;
}

const LLM_OPTIONS: LlmOption[] = [
  {
    id: 'claude',
    agent: 'claude-code',
    provider: 'Anthropic',
    title: 'Claude',
    caption: 'Recommended. Use your Claude Pro or Max plan, or an API key.',
    placeholder: 'sk-ant-api03-…',
    keyLink: 'https://console.anthropic.com/',
    keyLinkLabel: 'console.anthropic.com',
    recommended: true,
  },
  {
    id: 'openai',
    agent: 'codex',
    provider: 'OpenAI',
    title: 'GPT',
    caption: 'Use your ChatGPT plan, or an API key.',
    placeholder: 'sk-proj-…',
    keyLink: 'https://platform.openai.com/api-keys',
    keyLinkLabel: 'platform.openai.com/api-keys',
    recommended: true,
  },
  {
    id: 'gemini',
    agent: 'gemini',
    provider: 'Google',
    title: 'Gemini',
    caption: 'Paste a key from Google AI Studio.',
    placeholder: 'AIzaSy…',
    keyLink: 'https://aistudio.google.com/',
    keyLinkLabel: 'aistudio.google.com',
  },
  {
    id: 'custom',
    agent: 'opencode',
    provider: '',
    // Named for what it is, as in the prototype; other surfaces keep the integration's label.
    title: 'OpenCode',
    caption: openCodeOnboarding.description,
    placeholder: 'https://…',
    keyLink: null,
    keyLinkLabel: null,
  },
];

function validateLlmKeyPattern(agent: AgenticToolName, key: string): string | null {
  const k = sanitizeSecretValue(key);
  if (!k) return null;
  switch (agent) {
    case 'claude-code':
      if (!k.startsWith('sk-ant-')) return 'Claude keys start with sk-ant-…';
      if (k.startsWith('sk-ant-oat'))
        return 'That looks like a subscription token. Use the Subscription token option.';
      if (k.length < 50) return 'Key looks incomplete. Copy the full key.';
      return null;
    case 'codex':
      if (k.startsWith('sk-ant-')) return 'That looks like a Claude key. Pick Claude instead.';
      if (!k.startsWith('sk-')) return 'OpenAI keys start with sk-…';
      if (k.length < 30) return 'Key looks incomplete.';
      return null;
    case 'gemini':
      if (!k.startsWith('AIzaSy')) return 'Gemini keys start with AIzaSy…';
      if (k.length < 20) return 'Key looks incomplete.';
      return null;
    case 'opencode': {
      try {
        new URL(k);
        return null;
      } catch {
        return 'Enter a valid URL starting with https://';
      }
    }
    default:
      return null;
  }
}

function hasManagedClaudeLogin(user: User | null | undefined): boolean {
  return (
    user?.agentic_credential_sources?.['claude-code'] === 'managed_file' ||
    user?.agentic_credential_sources?.['claude-code'] === 'managed_oauth'
  );
}

function hasUsableClaudeCredential(
  user: User | null | undefined,
  managedClaudeLoginAvailable: boolean
): boolean {
  if (!user) return false;
  if (hasManagedClaudeLogin(user)) return managedClaudeLoginAvailable;
  const claude = user.agentic_tools?.['claude-code'];
  return !!(
    claude?.ANTHROPIC_API_KEY ||
    claude?.CLAUDE_CODE_OAUTH_TOKEN ||
    user.env_vars?.ANTHROPIC_API_KEY
  );
}

function hasAnyLlmKey(
  user: User | null | undefined,
  managedClaudeLoginAvailable: boolean
): boolean {
  if (!user) return false;
  const codex = user.agentic_tools?.codex;
  const gemini = user.agentic_tools?.gemini;
  return !!(
    hasUsableClaudeCredential(user, managedClaudeLoginAvailable) ||
    codex?.OPENAI_API_KEY ||
    user.agentic_auth_methods?.codex === 'subscription' ||
    gemini?.GEMINI_API_KEY ||
    user.env_vars?.OPENAI_API_KEY ||
    user.env_vars?.GEMINI_API_KEY
  );
}

function keyNameForAgent(agent: AgenticToolName, authMethod: AuthMethod = 'api-key'): string {
  if (agent === 'claude-code' && authMethod === 'claude-subscription-token') {
    return 'CLAUDE_CODE_OAUTH_TOKEN';
  }
  return TOOL_API_KEY_NAMES[agent] ?? 'ANTHROPIC_API_KEY';
}

function getKeyLabel(agent: AgenticToolName, authMethod: AuthMethod): string {
  if (authMethod === 'claude-subscription-token') return 'Subscription token';
  // Note: the codex-auth-json method renders its own pane (CodexImportAuthJson)
  // and never reaches this label, so no case is needed for it here.
  switch (agent) {
    case 'claude-code':
      return 'Anthropic API key';
    case 'codex':
      return 'OpenAI API key';
    case 'gemini':
      return 'Google API key';
    case 'opencode':
      return 'Endpoint URL';
    default:
      return 'API key';
  }
}

// Hoisted to module scope — no reactive deps, avoids string re-allocation on every render
const ONB_ANIM_CSS = `
  @keyframes onb-fade-in {
    from { opacity: 0; transform: scale(0.97); }
    to   { opacity: 1; transform: scale(1);    }
  }
  @keyframes onb-pop {
    0%   { transform: scale(0) rotate(-15deg); }
    60%  { transform: scale(1.25) rotate(5deg); }
    100% { transform: scale(1) rotate(0deg);    }
  }
  @keyframes onb-draw {
    from { stroke-dashoffset: 239; }
    to   { stroke-dashoffset: 0;   }
  }
  @keyframes onb-p0 { 0%{transform:translate(0,0);opacity:1} 100%{transform:translate(0px,-72px) scale(0);opacity:0} }
  @keyframes onb-p1 { 0%{transform:translate(0,0);opacity:1} 100%{transform:translate(51px,-51px) scale(0);opacity:0} }
  @keyframes onb-p2 { 0%{transform:translate(0,0);opacity:1} 100%{transform:translate(72px,0px) scale(0);opacity:0} }
  @keyframes onb-p3 { 0%{transform:translate(0,0);opacity:1} 100%{transform:translate(51px,51px) scale(0);opacity:0} }
  @keyframes onb-p4 { 0%{transform:translate(0,0);opacity:1} 100%{transform:translate(0px,72px) scale(0);opacity:0} }
  @keyframes onb-p5 { 0%{transform:translate(0,0);opacity:1} 100%{transform:translate(-51px,51px) scale(0);opacity:0} }
  @keyframes onb-p6 { 0%{transform:translate(0,0);opacity:1} 100%{transform:translate(-72px,0px) scale(0);opacity:0} }
  @keyframes onb-p7 { 0%{transform:translate(0,0);opacity:1} 100%{transform:translate(-51px,-51px) scale(0);opacity:0} }

  /* Success hero: a soft accent glow fades in behind the avatar, and a single
     accent ring expands + fades once on entry — a brief celebratory settle. */
  @keyframes onb-glow {
    from { opacity: 0; transform: scale(0.7); }
    to   { opacity: 1; transform: scale(1);   }
  }
  @keyframes onb-ring {
    0%   { opacity: 0.55; transform: scale(0.72); }
    70%  { opacity: 0;    transform: scale(1.9);  }
    100% { opacity: 0;    transform: scale(1.9);  }
  }

  .onb-step  { animation: onb-fade-in 0.22s cubic-bezier(0.16,1,0.3,1) both; }
  .onb-check { animation: onb-pop 0.25s cubic-bezier(0.34,1.56,0.64,1) both; }
  .onb-draw  { animation: onb-draw 0.75s cubic-bezier(0.4,0,0.2,1) 0.1s both; }
  .onb-glow  { animation: onb-glow 0.5s ease-out both; }
  .onb-ring  { animation: onb-ring 1.1s cubic-bezier(0.16,1,0.3,1) 0.15s both; }
  /* The hero's slow orbit of three dots. */
  @keyframes onb-spin { to { transform: rotate(360deg); } }
  .onb-orbit { animation: onb-spin 14s linear infinite; }

  @media (prefers-reduced-motion: reduce) {
    .onb-step,
    .onb-check,
    .onb-draw,
    .onb-glow,
    .onb-ring,
    .onb-orbit,
    .onb-particle {
      animation: none !important;
    }
    /* Keep the accent glow visible (just un-animated); hide the one-shot ring
       and the particle burst, which only read as motion. */
    .onb-ring,
    .onb-particle { display: none !important; }
  }
`;

// ─── Props ────────────────────────────────────────────────────────────────────

export interface OnboardingCompletionResult {
  branchId: string;
  sessionId: string;
  boardId: string;
  path: 'teammate';
  /** Name of the first AI teammate to create on completion. */
  teammateName?: string;
  /** Avatar emoji for the first AI teammate. */
  teammateEmoji?: string;
  /** Agent connected in the AI step, used for the teammate's first session. */
  agent?: AgenticToolName | null;
  // May run async (teammate creation) — the wizard awaits it and shows a
  // loading state until it resolves, so the modal covers the whole operation.
}

export interface OnboardingCompletionAttempt {
  /** False after dismissal, remount, rejection retirement, or authenticated-owner replacement. */
  isCurrent: () => boolean;
}

export interface OnboardingWizardProps {
  open: boolean;
  /** Optional prefetch status, shown contextually at the required workspace step. */
  repositorySetupNotice?: string;
  /** Synchronous owner fence for every async continuation in this wizard instance. */
  isCurrent?: () => boolean;
  onComplete: (
    result: OnboardingCompletionResult,
    attempt: OnboardingCompletionAttempt
  ) => void | Promise<void>;
  /** Called when the user dismisses the wizard without completing it. */
  onDismiss?: (progress: Partial<OnboardingState>) => void;

  user?: User | null;
  client: AgorClient | null;

  onUpdateUser: (userId: string, updates: UpdateUserInput) => Promise<void>;

  onCheckAuth?: (tool: AgenticToolName, apiKey?: string) => Promise<AuthCheckResult>;

  /** Deployment capability for daemon-driven Claude OAuth. Fail-closed by default. */
  allowClaudeOAuthSignIn?: boolean;
  claudeOAuthCapability?: import('@agor/core/types').ClaudeOAuthCapability;

  /** Re-open wizard starting at a specific step (used by tests / future callers). */
  initialStep?: WizardStep;
  /** Override only for deterministic slow-operation tests. */
  completionSlowThresholdMs?: number;
  /**
   * Only the AI step, for a teammate set up without one: a tested connection
   * reports the provider instead of setting anything up; Back and Set up later close.
   */
  connectOnly?: {
    onConnected: (agent: AgenticToolName | null) => void | Promise<void>;
    onClose: () => void;
  };
}

const ALWAYS_CURRENT = () => true;
export const ONBOARDING_COMPLETION_SLOW_THRESHOLD_MS = 45_000;

async function observeSlowCompletion<T>(
  promise: Promise<T>,
  thresholdMs: number,
  onSlow: () => void
): Promise<T> {
  const timer = window.setTimeout(onSlow, thresholdMs);
  try {
    return await promise;
  } finally {
    window.clearTimeout(timer);
  }
}

// ─── Static glass layer (non-token values intentionally kept) ─────────────────

// Deep dark with strong teal pulse bottom-right and indigo hint top-left
const MODAL_BG = [
  'radial-gradient(ellipse at 25% 0%, #0e1a30 0%, #050810 60%)',
  'radial-gradient(circle at 90% 95%, rgba(46,154,146,0.32) 0%, transparent 50%)',
  'radial-gradient(circle at 0% 60%, rgba(79,109,245,0.16) 0%, transparent 45%)',
].join(', ');
const GLASS_BORDER = '1px solid rgba(255,255,255,0.12)';
// The provider bar: bordered segments, the pick a lighter glass.
const PROVIDER_SEGMENTS = {
  trackBg: 'rgba(255,255,255,0.03)',
  itemSelectedBg: 'rgba(255,255,255,0.12)',
  itemSelectedColor: '#fff',
  itemColor: 'rgba(255,255,255,0.72)',
  itemHoverColor: '#fff',
  itemHoverBg: 'rgba(255,255,255,0.06)',
};
// "Connect with": small pills, the pick in teal.
const METHOD_PILLS = {
  trackBg: 'rgba(255,255,255,0.03)',
  itemSelectedBg: 'rgba(46,154,146,0.28)',
  itemSelectedColor: '#fff',
  itemColor: 'rgba(255,255,255,0.72)',
  itemHoverColor: '#fff',
  itemHoverBg: 'rgba(255,255,255,0.06)',
};
// Inset glass box that holds the chosen provider's sign-in or key form.
const METHOD_BOX_BG = 'rgba(0,0,0,0.22)';
const METHOD_BOX_BORDER = '1px solid rgba(255,255,255,0.12)';

// ─── Component ────────────────────────────────────────────────────────────────

export function OnboardingWizard({
  open,
  repositorySetupNotice,
  isCurrent = ALWAYS_CURRENT,
  onComplete,
  onDismiss,
  user,
  client,
  onUpdateUser,
  onCheckAuth,
  allowClaudeOAuthSignIn = false,
  claudeOAuthCapability,
  initialStep,
  completionSlowThresholdMs = ONBOARDING_COMPLETION_SLOW_THRESHOLD_MS,
  connectOnly,
}: OnboardingWizardProps) {
  const { token } = useToken();
  const savedOnboarding = user?.preferences?.onboarding;
  const savedBoardId = savedOnboarding?.boardId;
  // Resume only from a board the current tenant-scoped store can actually see.
  // A stale/deleted preference must never be treated as a valid durable step.
  const savedBoard = useAgorStore((state) =>
    savedBoardId ? state.boardById.get(savedBoardId) : undefined
  );
  const onboardingAuthority = useAuthenticatedAuthorityScope(
    client,
    user ? `${user.user_id}:${user.role}` : null
  );

  // ── Token-derived styles (live, theme-aware) ────────────────────────────
  const PRIMARY = token.colorPrimary;
  const TEXT_PRIMARY = token.colorText;
  const TEXT_SECONDARY = token.colorTextSecondary;
  const TEXT_MUTED = token.colorTextTertiary;
  const SUCCESS_GREEN = token.colorSuccess;

  // ── Step state ──────────────────────────────────────────────────────────
  const [currentStep, setCurrentStep] = useState<WizardStep>(initialStep || 'workspace');

  const createdBoardIdRef = useRef<string | null>(null);

  // ── Step 2: LLM ─────────────────────────────────────────────────────────
  const [selectedAgent, setSelectedAgent] = useState<AgenticToolName | null>(null);
  const [apiKey, setApiKey] = useState('');
  const [authMethod, setAuthMethod] = useState<AuthMethod>('api-key');
  const [llmSaving, setLlmSaving] = useState(false);
  // A string is a validation hint; a failed save is formatted copy without the raw error.
  const [llmError, setLlmError] = useState<string | ActionErrorCopy | null>(null);
  const [llmAuthChecking, setLlmAuthChecking] = useState<AgenticToolName | null>(null);
  const [llmAuthVerified, setLlmAuthVerified] = useState<Partial<Record<AgenticToolName, boolean>>>(
    {}
  );
  const managedClaudeLoginAvailable = allowClaudeOAuthSignIn && hasManagedClaudeLogin(user);
  // A successful health response is cached for the app lifetime, so this
  // capability does not normally change while the wizard is mounted. Resolve
  // a stale local OAuth view synchronously anyway, keeping pane/header/action
  // selection total for isolated rerenders without a state-reset effect.
  const effectiveAuthMethod =
    authMethod === 'claude-oauth' && !allowClaudeOAuthSignIn ? 'api-key' : authMethod;

  // Set after a key passes its test: shows "Connected" for a beat, then moves on.
  const [llmJustConnected, setLlmJustConnected] = useState(false);

  // ── Step 1: workspace — meet the user's first AI teammate ─────────────────
  // The teammate's name/emoji also names the board the wizard creates for them,
  // which the teammate is later seeded onto (see App.handleOnboardingComplete).
  const [teammateName, setTeammateName] = useState<string>(DEFAULT_TEAMMATE_NAME);
  const [teammateEmoji, setTeammateEmoji] = useState<string>(DEFAULT_TEAMMATE_EMOJI);
  // Final completion owns the resumable board saga.
  const [boardError, setBoardError] = useState<string | null>(null);
  const [createdBoardId, setCreatedBoardId] = useState<string | null>(null);
  const boardCreationConfirmedRef = useRef(false);

  // ── Step 4: completion ────────────────────────────────────────────────────
  // True while the async onComplete (teammate creation + navigation) runs, so
  // the final step shows a spinner + copy instead of vanishing the modal.
  const [completing, setCompleting] = useState(false);
  const [completionSlow, setCompletionSlow] = useState(false);
  const completionInFlightRef = useRef(false);
  const completionAttemptGenerationRef = useRef(0);

  // ── Reset on open ────────────────────────────────────────────────────────
  // Reset wizard state when modal opens. Clears all local state so re-opens are
  // always fresh. Excludes `user` to avoid resetting mid-flow on live user refreshes.
  useEffect(() => {
    if (!open) return;
    setCurrentStep(initialStep || 'workspace');
    createdBoardIdRef.current = null;
    setSelectedAgent(null);
    setApiKey('');
    setAuthMethod('api-key');
    setLlmError(null);
    setLlmSaving(false);
    setLlmAuthChecking(null);
    setLlmAuthVerified({});
    setLlmJustConnected(false);
    setTeammateName(DEFAULT_TEAMMATE_NAME);
    setTeammateEmoji(DEFAULT_TEAMMATE_EMOJI);
    setBoardError(null);
    setCreatedBoardId(null);
    boardCreationConfirmedRef.current = false;
    setCompleting(false);
    setCompletionSlow(false);
    completionInFlightRef.current = false;
    completionAttemptGenerationRef.current += 1;
    // Force seed effect to re-run on every open for the same user
    userSeedRef.current = null;
    authCheckInFlightRef.current.clear();
  }, [open, initialStep]);

  // Guards parallel auth checks — prevents same agent being checked twice concurrently.
  const authCheckInFlightRef = useRef<Set<AgenticToolName>>(new Set());

  // Seed user-derived state once on open — runs after the reset above settles.
  // Separate from the reset effect so live user updates don't re-trigger resets.
  const userSeedRef = useRef<string | null>(null);
  useEffect(() => {
    if (!open) {
      userSeedRef.current = null;
      return;
    }
    const seedKey = `${user?.user_id ?? '__no_user__'}:${savedBoardId ?? ''}`;
    if (userSeedRef.current === seedKey) return;
    userSeedRef.current = seedKey;
    // Our own progress writes must not reseed an open wizard onto Ready.
    if (createdBoardId && createdBoardId === savedBoardId) return;
    // Pre-select the provider the user already has configured; Claude otherwise.
    let seededAgent: AgenticToolName = 'claude-code';
    const hasSavedAi = hasAnyLlmKey(user, managedClaudeLoginAvailable);
    if (hasSavedAi) {
      const codex = user?.agentic_tools?.codex;
      const gemini = user?.agentic_tools?.gemini;
      if (hasUsableClaudeCredential(user, managedClaudeLoginAvailable)) {
        seededAgent = 'claude-code';
      } else if (
        codex?.OPENAI_API_KEY ||
        user?.agentic_auth_methods?.codex === 'subscription' ||
        user?.env_vars?.OPENAI_API_KEY
      ) {
        seededAgent = 'codex';
      } else if (gemini?.GEMINI_API_KEY || user?.env_vars?.GEMINI_API_KEY) {
        seededAgent = 'gemini';
      }
    }
    setSelectedAgent(seededAgent);
    setAuthMethod(defaultAuthMethod(seededAgent, allowClaudeOAuthSignIn));
    // Dismissal saves selections even before the final step allocates a board.
    setTeammateName(savedOnboarding?.teammateDisplayName ?? DEFAULT_TEAMMATE_NAME);
    setTeammateEmoji(savedOnboarding?.teammateEmoji ?? savedBoard?.icon ?? DEFAULT_TEAMMATE_EMOJI);
    if (savedBoardId) {
      setCreatedBoardId(savedBoardId);
      createdBoardIdRef.current = savedBoardId;
      boardCreationConfirmedRef.current = !!savedBoard;
      if (!initialStep) {
        // Resuming skips the AI step, so only carry a provider that is connected.
        if (!hasSavedAi) setSelectedAgent(null);
        setCurrentStep('done');
      }
    }
  }, [
    open,
    user,
    savedBoard,
    savedBoardId,
    savedOnboarding,
    initialStep,
    managedClaudeLoginAvailable,
    allowClaudeOAuthSignIn,
    createdBoardId,
  ]);

  // ─── Derived values ──────────────────────────────────────────────────────

  useOnboardingViewAnalytics(user?.user_id, open && isCurrent(), currentStep);

  const stepIndex = STEPS.indexOf(currentStep);
  const meta = STEP_META[currentStep];
  const completionError = boardError;
  const displayName = teammateName.trim() || DEFAULT_TEAMMATE_NAME;

  const agentHasKey = useCallback(
    (agent: AgenticToolName): boolean => {
      if (!user) return false;
      const codex = user.agentic_tools?.codex;
      const gemini = user.agentic_tools?.gemini;
      if (agent === 'claude-code') {
        return hasUsableClaudeCredential(user, managedClaudeLoginAvailable);
      }
      if (agent === 'codex') {
        return !!(
          codex?.OPENAI_API_KEY ||
          user.agentic_auth_methods?.codex === 'subscription' ||
          user.env_vars?.OPENAI_API_KEY
        );
      }
      if (agent === 'gemini') return !!(gemini?.GEMINI_API_KEY || user.env_vars?.GEMINI_API_KEY);
      if (agent === 'opencode') {
        // Hosted OpenCode stores one key per provider id; local mode keeps none here.
        return Object.values(user.agentic_tools?.opencode ?? {}).some(Boolean);
      }
      return false;
    },
    [managedClaudeLoginAvailable, user]
  );

  const agentHasUsableStoredKey = useCallback(
    (agent: AgenticToolName) =>
      agentHasKey(agent) &&
      !(
        agent === 'claude-code' &&
        user?.agentic_credential_sources?.['claude-code'] === 'managed_oauth' &&
        llmAuthVerified['claude-code'] !== true
      ),
    [agentHasKey, user?.agentic_credential_sources?.['claude-code'], llmAuthVerified]
  );

  const agentIsVerifiedConnected = useCallback(
    (agent: AgenticToolName): boolean => {
      if (!agentHasUsableStoredKey(agent)) return false;
      // No auth checker available — trust the stored key
      if (!onCheckAuth) return true;
      const verified = llmAuthVerified[agent];
      if (verified === undefined) return false;
      return verified;
    },
    [agentHasUsableStoredKey, llmAuthVerified, onCheckAuth]
  );

  // Verify stored keys when entering the LLM step.
  // authCheckInFlightRef guards duplicate concurrent calls — llmAuthVerified is intentionally
  // excluded from deps because including it would re-fire on every resolution (infinite loop).
  useEffect(() => {
    if (currentStep !== 'llm' || !onCheckAuth) return;
    const agents: AgenticToolName[] = ['claude-code', 'codex', 'gemini', 'opencode'];
    for (const agent of agents) {
      if (!agentHasKey(agent) || authCheckInFlightRef.current.has(agent)) continue;
      authCheckInFlightRef.current.add(agent);
      setLlmAuthChecking(agent);
      onCheckAuth(agent)
        .then((result) => {
          // 'unknown' = couldn't verify (transient/transport). Never downgrade a
          // stored key to "broken". Persisted Codex and managed Claude
          // subscriptions are durable results of flows that already verified
          // their executor writes, so keep those successful registrations
          // usable without turning the onboarding button into "Checking…"
          // forever.
          if (result.status === 'unknown') {
            const hasVerifiedSubscription =
              (agent === 'codex' && user?.agentic_auth_methods?.codex === 'subscription') ||
              (agent === 'claude-code' &&
                managedClaudeLoginAvailable &&
                (user?.agentic_credential_sources?.['claude-code'] !== 'managed_oauth' ||
                  (result.managedOAuth?.saved === true && result.managedOAuth.usable)));
            if (hasVerifiedSubscription) {
              setLlmAuthVerified((prev) =>
                prev[agent] === true ? prev : { ...prev, [agent]: true }
              );
            }
            return;
          }
          setLlmAuthVerified((prev) => ({ ...prev, [agent]: result.authenticated }));
        })
        .catch(() => {
          // A thrown check is itself unknown — leave prior verification state intact.
        })
        .finally(() => {
          authCheckInFlightRef.current.delete(agent);
          if (authCheckInFlightRef.current.size === 0) setLlmAuthChecking(null);
        });
    }
  }, [
    currentStep,
    onCheckAuth,
    agentHasKey,
    user?.agentic_auth_methods?.codex,
    managedClaudeLoginAvailable,
    user?.agentic_credential_sources?.['claude-code'],
  ]);

  const primaryEnabled = useMemo(() => {
    switch (currentStep) {
      case 'llm': {
        if (!selectedAgent) return false;
        if (agentIsVerifiedConnected(selectedAgent)) return true;
        // Device sign-in and login-file import both complete inside their own
        // pane — no typed input to validate. They enable once the daemon
        // confirms the login (llmAuthVerified flips before the user record
        // refresh that agentIsVerifiedConnected depends on).
        if (
          selectedAgent === 'codex' &&
          (effectiveAuthMethod === 'codex-device-auth' || effectiveAuthMethod === 'codex-auth-json')
        )
          return llmAuthVerified.codex === true;
        if (selectedAgent === 'claude-code' && effectiveAuthMethod === 'claude-oauth') {
          return allowClaudeOAuthSignIn && llmAuthVerified['claude-code'] === true;
        }
        // Key stored, check still in progress — keep enabled so user isn't stuck
        if (agentHasUsableStoredKey(selectedAgent) && llmAuthVerified[selectedAgent] === undefined)
          return true;
        // Require a new key with valid format (stored key absent or broken)
        if (!sanitizeSecretValue(apiKey)) return false;
        // Subscription tokens have no fixed format — any non-empty string is
        // accepted (the daemon validates the token).
        if (effectiveAuthMethod === 'claude-subscription-token') return true;
        return validateLlmKeyPattern(selectedAgent, sanitizeSecretValue(apiKey)) === null;
      }
      case 'workspace':
        // The name also names the new board.
        return teammateName.trim().length > 0;
      case 'done':
        return true;
    }
  }, [
    currentStep,
    selectedAgent,
    agentIsVerifiedConnected,
    agentHasUsableStoredKey,
    llmAuthVerified,
    apiKey,
    effectiveAuthMethod,
    allowClaudeOAuthSignIn,
    teammateName,
  ]);

  const disabledReason = useMemo((): string | null => {
    if (llmSaving || completing) return null;
    switch (currentStep) {
      case 'llm': {
        if (!selectedAgent) return 'Choose an AI model first';
        if (agentIsVerifiedConnected(selectedAgent)) return null;
        if (selectedAgent === 'codex' && effectiveAuthMethod === 'codex-device-auth') {
          return llmAuthVerified.codex === true
            ? null
            : 'Approve the sign-in code in ChatGPT first';
        }
        if (selectedAgent === 'codex' && effectiveAuthMethod === 'codex-auth-json') {
          return llmAuthVerified.codex === true ? null : 'Import your Codex login to continue';
        }
        if (selectedAgent === 'claude-code' && effectiveAuthMethod === 'claude-oauth') {
          return allowClaudeOAuthSignIn && llmAuthVerified['claude-code'] === true
            ? null
            : 'Complete Claude sign-in to continue';
        }
        if (agentHasUsableStoredKey(selectedAgent) && llmAuthVerified[selectedAgent] === undefined)
          return null;
        if (!sanitizeSecretValue(apiKey)) {
          return 'Enter your API key to continue';
        }
        const err = validateLlmKeyPattern(selectedAgent, sanitizeSecretValue(apiKey));
        return err ?? null;
      }
      case 'workspace':
        return teammateName.trim().length === 0 ? 'Name your teammate to continue' : null;
      default:
        return null;
    }
  }, [
    currentStep,
    selectedAgent,
    agentIsVerifiedConnected,
    agentHasUsableStoredKey,
    llmAuthVerified,
    apiKey,
    effectiveAuthMethod,
    allowClaudeOAuthSignIn,
    teammateName,
    llmSaving,
    completing,
  ]);

  const primaryLabel = useMemo(() => {
    switch (currentStep) {
      case 'llm': {
        if (
          selectedAgent &&
          agentHasUsableStoredKey(selectedAgent) &&
          llmAuthVerified[selectedAgent] === undefined
        )
          return 'Checking…';
        if (selectedAgent && agentIsVerifiedConnected(selectedAgent)) return 'Continue';
        // Sign-in and auth.json panes carry their own action; the footer only
        // continues once they report success.
        if (paneForAuthMethod(effectiveAuthMethod) !== 'secret') return 'Continue';
        return llmError ? 'Try again' : 'Connect and test';
      }
      case 'workspace':
        return 'Continue';
      case 'done': {
        if (completing) return completionSlow ? 'Still finishing…' : 'Setting up…';
        return 'Try again';
      }
    }
  }, [
    currentStep,
    completing,
    completionSlow,
    selectedAgent,
    agentHasUsableStoredKey,
    llmAuthVerified,
    agentIsVerifiedConnected,
    effectiveAuthMethod,
    llmError,
  ]);

  // Setting up has no Back while it runs; after a failure the user may go back
  // and change the name or AI before trying again.
  const canGoBack = stepIndex > 0 && (currentStep !== 'done' || (!!completionError && !completing));
  const isSkippable = meta.skippable && currentStep !== 'done';

  // ─── Handlers ────────────────────────────────────────────────────────────

  const saveOnboardingProgress = useCallback(
    async (updates: Record<string, unknown>) => {
      if (!isCurrent()) return false;
      if (!user || !client) throw new Error('Not connected - try again when Agor reconnects.');
      // Preferences are a whole JSON object. Fetch immediately before the patch
      // so an unrelated settings write made while the wizard was open is not
      // replaced by the user snapshot captured at mount time.
      const latestUser = (await client.service('users').get(user.user_id)) as User;
      if (!isCurrent()) return false;
      const current = (latestUser.preferences?.onboarding ?? {}) as Record<string, unknown>;
      const prefs: UserPreferences = {
        ...latestUser.preferences,
        onboarding: { ...current, ...updates },
      } as UserPreferences;
      if (!isCurrent()) return false;
      await onUpdateUser(user.user_id, { preferences: prefs });
      return isCurrent();
    },
    [client, isCurrent, onUpdateUser, user]
  );

  const ensureBoard = useCallback(async () => {
    const name = teammateName.trim();
    if (!client || !isCurrent()) throw new Error('Reconnect to continue setup.');
    // This is a small resumable saga. Persist the client-generated id
    // BEFORE issuing create: a reload after a committed response was lost
    // must discover the same board instead of allocating another id.
    let boardId = createdBoardIdRef.current ?? createdBoardId ?? '';
    if (!boardId) {
      boardId = generateId();
      setCreatedBoardId(boardId);
      createdBoardIdRef.current = boardId;
    }
    const progressSaved = await saveOnboardingProgress({
      path: 'teammate',
      boardId,
      teammateDisplayName: name || undefined,
      teammateEmoji: name ? teammateEmoji : undefined,
    });
    if (!progressSaved || !isCurrent()) throw new Error('Setup was cancelled.');
    if (!boardCreationConfirmedRef.current) {
      let board: Board | undefined;
      try {
        board = await client.service('boards').create({
          board_id: boardId,
          name: name || (user?.name ? `${user.name}'s board` : 'My board'),
          icon: teammateEmoji,
          // The onboarding teammate's board opens on Chat.
          tab_order: [...TEAMMATE_BOARD_TAB_ORDER],
        });
      } catch (createError) {
        // The response can fail after the server committed. Resolve the
        // client-generated ID before offering retry, so an ambiguous
        // transport failure cannot create a second board.
        try {
          board = await client.service('boards').get(boardId);
        } catch {
          throw createError;
        }
      }
      if (!isCurrent()) throw new Error('Setup was cancelled.');
      if (board?.board_id !== boardId) {
        throw new Error('Board creation returned an unexpected ID - try again.');
      }
      boardCreationConfirmedRef.current = true;
    }
    if (!isCurrent()) throw new Error('Setup was cancelled.');
    return boardId;
  }, [
    client,
    isCurrent,
    createdBoardId,
    saveOnboardingProgress,
    teammateName,
    teammateEmoji,
    user,
  ]);

  // The "Connected" beat before setup; any step change cancels it.
  const connectedAdvanceTimerRef = useRef<number | null>(null);
  const goToStep = useCallback((step: WizardStep) => {
    if (connectedAdvanceTimerRef.current !== null) {
      window.clearTimeout(connectedAdvanceTimerRef.current);
      connectedAdvanceTimerRef.current = null;
    }
    setLlmJustConnected(false);
    setCurrentStep(step);
  }, []);

  // Stable handlers for the memoized device sign-in pane — identity-preserving
  // so its internal timers never force wizard-wide re-renders.
  const handleCodexDeviceVerified = useCallback(() => {
    setLlmAuthVerified((prev) => (prev.codex === true ? prev : { ...prev, codex: true }));
  }, []);

  const handleClaudeOAuthVerified = useCallback(() => {
    setLlmAuthVerified((prev) =>
      prev['claude-code'] === true ? prev : { ...prev, 'claude-code': true }
    );
  }, []);

  const handleCodexAuthMethodFallback = useCallback((target: CodexAuthFallback) => {
    setAuthMethod(target === 'import' ? 'codex-auth-json' : 'api-key');
    setApiKey('');
    setLlmError(null);
  }, []);

  // Login-file import completes inside its own pane; mirror the device flow by
  // marking codex verified so the primary button advances to the next step.
  const handleCodexImported = useCallback(() => {
    setLlmAuthVerified((prev) => (prev.codex === true ? prev : { ...prev, codex: true }));
    goToStep('done');
  }, [goToStep]);

  const handleBack = useCallback(() => {
    if (connectOnly && currentStep === 'llm') {
      connectOnly.onClose();
      return;
    }
    if (stepIndex > 0) goToStep(STEPS[stepIndex - 1]);
  }, [stepIndex, goToStep, connectOnly, currentStep]);

  const handleSkip = useCallback(() => {
    if (connectOnly) {
      connectOnly.onClose();
      return;
    }
    if (currentStep === 'done' || !isCurrent()) return;
    trackProductEvent(user?.user_id, {
      event: PRODUCT_ANALYTICS_EVENTS.ONBOARDING_STEP,
      step: currentStep,
      action: 'skipped',
    });
    // "Set up later" on the AI step is the only skip.
    // Skipping the LLM step must not leave a merely *highlighted* provider
    // behind. Selecting a card sets `selectedAgent` before any key is entered,
    // and completion reads a non-null agent as "there is a model to run on" —
    // which would bootstrap the teammate's first session with no credentials.
    // Clear it unless the provider is genuinely configured.
    if (currentStep === 'llm' && selectedAgent && !agentHasUsableStoredKey(selectedAgent)) {
      setSelectedAgent(null);
      setApiKey('');
      setLlmError(null);
    }
    goToStep(STEPS[stepIndex + 1]);
  }, [
    currentStep,
    stepIndex,
    goToStep,
    selectedAgent,
    agentHasUsableStoredKey,
    isCurrent,
    user?.user_id,
    connectOnly,
  ]);

  const handleDismiss = useCallback(() => {
    if (!onDismiss || !isCurrent()) return;
    trackProductEvent(user?.user_id, {
      event: PRODUCT_ANALYTICS_EVENTS.ONBOARDING_STEP,
      step: currentStep,
      action: 'deferred',
    });
    // Invalidate a provisioning continuation synchronously before the parent
    // closes the surface. App combines this fence with its authenticated owner.
    completionAttemptGenerationRef.current += 1;
    const name = teammateName.trim();
    onDismiss({
      ...(createdBoardId ? { boardId: createdBoardId } : {}),
      teammateDisplayName: name || undefined,
      teammateEmoji: name ? teammateEmoji : undefined,
    });
  }, [
    createdBoardId,
    onDismiss,
    teammateEmoji,
    teammateName,
    isCurrent,
    user?.user_id,
    currentStep,
  ]);

  const handlePrimary = useCallback(async () => {
    if (!isCurrent()) return;
    switch (currentStep) {
      case 'llm': {
        if (!selectedAgent) return;
        if (agentIsVerifiedConnected(selectedAgent)) {
          goToStep('done');
          return;
        }
        // Device sign-in and login-file import both complete inside their own
        // pane; the primary button only ever advances once the attempt
        // succeeded (button is disabled until then).
        if (
          selectedAgent === 'codex' &&
          (effectiveAuthMethod === 'codex-device-auth' || effectiveAuthMethod === 'codex-auth-json')
        ) {
          if (llmAuthVerified.codex === true) goToStep('done');
          return;
        }
        if (selectedAgent === 'claude-code' && effectiveAuthMethod === 'claude-oauth') {
          if (allowClaudeOAuthSignIn && llmAuthVerified['claude-code'] === true) goToStep('done');
          return;
        }
        // Key stored, auth check still running — proceed optimistically
        if (
          agentHasUsableStoredKey(selectedAgent) &&
          llmAuthVerified[selectedAgent] === undefined
        ) {
          goToStep('done');
          return;
        }
        if (!user || !sanitizeSecretValue(apiKey)) return;
        // Subscription tokens have no fixed format (see primaryEnabled/disabledReason
        // above, which already treat them as exempt) — only pattern-validate API keys.
        if (effectiveAuthMethod !== 'claude-subscription-token') {
          const patternErr = validateLlmKeyPattern(selectedAgent, sanitizeSecretValue(apiKey));
          if (patternErr) {
            setLlmError(patternErr);
            return;
          }
        }
        setLlmSaving(true);
        setLlmError(null);
        if (onCheckAuth) {
          try {
            const authResult = await onCheckAuth(selectedAgent, sanitizeSecretValue(apiKey));
            if (!isCurrent()) return;
            // Only block on a definitive rejection; 'unknown' (transient/transport
            // failure) proceeds to save rather than rejecting a possibly-valid key.
            if (authResult.status === 'unauthenticated') {
              setLlmError(
                keyRejectedCopy(selectedAgent, effectiveAuthMethod, allowClaudeOAuthSignIn)
              );
              setLlmSaving(false);
              return;
            }
          } catch {
            // auth check failure is non-fatal — proceed to save anyway
          }
        }
        if (!isCurrent()) return;
        const keyName = keyNameForAgent(selectedAgent, effectiveAuthMethod);
        try {
          await onUpdateUser(user.user_id, {
            agentic_tools: {
              [selectedAgent]: { [keyName]: sanitizeSecretValue(apiKey) },
            } as UpdateUserInput['agentic_tools'],
          });
          if (!isCurrent()) return;
          // Show "Connected" for a beat before moving on to setup.
          setLlmJustConnected(true);
          connectedAdvanceTimerRef.current = window.setTimeout(() => {
            connectedAdvanceTimerRef.current = null;
            if (isCurrent()) goToStep('done');
          }, 700);
        } catch (err) {
          if (isCurrent()) {
            // No raw error under Details: it can echo the submitted key.
            const { message } = describeActionError('save the API key', err, { idempotent: true });
            setLlmError({ message, raw: null });
          }
        } finally {
          if (isCurrent()) setLlmSaving(false);
        }
        break;
      }
      case 'workspace': {
        // Naming does not provision a workspace; final completion owns provisioning.
        goToStep('llm');
        break;
      }
      case 'done': {
        // React state does not update quickly enough to guard two native click
        // events delivered in the same turn. The ref is the authoritative
        // single-flight gate for board creation and completion.
        if (completionInFlightRef.current) return;
        completionInFlightRef.current = true;
        trackProductEvent(user?.user_id, {
          event: PRODUCT_ANALYTICS_EVENTS.ONBOARDING_STEP,
          step: 'done',
          action: 'completion_started',
        });
        completionAttemptGenerationRef.current += 1;
        const attemptGeneration = completionAttemptGenerationRef.current;
        const completionAttempt: OnboardingCompletionAttempt = {
          isCurrent: () =>
            isCurrent() && completionAttemptGenerationRef.current === attemptGeneration,
        };
        const name = teammateName.trim();
        // Keep the modal up in a loading state until creation + navigation
        // finish (onComplete may run async), then it closes from the parent.
        setCompleting(true);
        setCompletionSlow(false);
        setBoardError(null);
        try {
          if (!isCurrent()) return;
          if (!client) throw new Error('Not connected - try again when Agor reconnects.');

          const boardId = await ensureBoard();
          if (!completionAttempt.isCurrent()) return;
          await observeSlowCompletion(
            Promise.resolve(
              onComplete(
                {
                  branchId: '',
                  sessionId: '',
                  boardId,
                  path: 'teammate',
                  // Naming details for the first AI teammate, seeded on completion.
                  teammateName: name || undefined,
                  teammateEmoji,
                  agent: selectedAgent,
                },
                completionAttempt
              )
            ),
            completionSlowThresholdMs,
            () => {
              // A slow-operation warning cannot cancel already-issued daemon
              // writes. Keep this attempt single-flight until it really settles;
              // X and Escape remain available if the user wants to finish later.
              if (completionAttempt.isCurrent()) setCompletionSlow(true);
            }
          );
        } catch (err) {
          if (completionAttemptGenerationRef.current === attemptGeneration) {
            // A rejection retires this attempt before retry becomes available,
            // so a stale continuation cannot commit or navigate.
            completionAttemptGenerationRef.current += 1;
          }
          if (isCurrent()) {
            trackProductEvent(user?.user_id, {
              event: PRODUCT_ANALYTICS_EVENTS.ONBOARDING_STEP,
              step: 'done',
              action: 'completion_failed',
            });
            setCompletionSlow(false);
            setBoardError(err instanceof Error ? err.message : 'Failed to finish setup');
          }
        } finally {
          completionInFlightRef.current = false;
          if (isCurrent()) {
            setCompleting(false);
            setCompletionSlow(false);
          }
        }
        break;
      }
    }
  }, [
    currentStep,
    isCurrent,
    ensureBoard,
    selectedAgent,
    agentIsVerifiedConnected,
    agentHasUsableStoredKey,
    llmAuthVerified,
    user,
    apiKey,
    effectiveAuthMethod,
    allowClaudeOAuthSignIn,
    onCheckAuth,
    onUpdateUser,
    client,
    teammateName,
    teammateEmoji,
    onComplete,
    completionSlowThresholdMs,
    goToStep,
  ]);

  // A wizard step is a navigation event. Move focus to its heading after the
  // keyed transition mounts so keyboard and screen-reader users hear the new
  // context instead of remaining on the reused footer button.
  const stepHeadingRef = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (!open) return;
    const frame = window.requestAnimationFrame(() => {
      if (stepHeadingRef.current?.dataset.step === currentStep) {
        stepHeadingRef.current.focus();
      }
    });
    return () => window.cancelAnimationFrame(frame);
  }, [open, currentStep]);

  // Setting up runs by itself: entering `done` starts completion once. A failure
  // stays on the step with Try again; leaving and coming back re-arms it.
  const autoCompleteArmedRef = useRef(true);
  useEffect(() => {
    if (!open || currentStep !== 'done') {
      autoCompleteArmedRef.current = true;
      return;
    }
    if (!autoCompleteArmedRef.current || completionInFlightRef.current) return;
    autoCompleteArmedRef.current = false;
    if (connectOnly) {
      void connectOnly.onConnected(selectedAgent);
      return;
    }
    void handlePrimary();
  }, [open, currentStep, handlePrimary, connectOnly, selectedAgent]);

  // ─── Progress stepper ────────────────────────────────────────────────────

  const renderProgressDots = () => (
    <div style={{ textAlign: 'center', marginBottom: 4 }}>
      <ol
        aria-label="Setup progress"
        style={{
          display: 'inline-flex',
          alignItems: 'center',
          gap: 0,
          marginBottom: 10,
          listStyle: 'none',
          padding: 0,
        }}
      >
        {DOT_STEPS.map((step, index) => {
          const isCompleted = index < stepIndex;
          const isCurrent = index === stepIndex;
          const isLast = index === DOT_STEPS.length - 1;
          return (
            <li
              key={step}
              aria-current={isCurrent ? 'step' : undefined}
              style={{ display: 'flex', alignItems: 'center', gap: 8 }}
            >
              <span style={VISUALLY_HIDDEN_STYLE}>
                Step {index + 1} of {DOT_STEPS.length}: {STEP_META[step].label}.{' '}
                {isCompleted ? 'Completed' : isCurrent ? 'Current step' : 'Not started'}.
              </span>
              <span
                aria-hidden="true"
                style={{
                  width: 24,
                  height: 24,
                  borderRadius: '50%',
                  background: isCompleted
                    ? PRIMARY
                    : isCurrent
                      ? 'transparent'
                      : 'rgba(255,255,255,0.05)',
                  border: isCurrent
                    ? `2px solid ${PRIMARY}`
                    : isCompleted
                      ? 'none'
                      : '1px solid rgba(255,255,255,0.12)',
                  boxShadow: isCurrent
                    ? `0 0 0 3px rgba(46,154,146,0.2), 0 0 12px rgba(46,154,146,0.3)`
                    : undefined,
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  fontSize: 11,
                  fontWeight: 700,
                  color: isCompleted
                    ? token.colorTextLightSolid
                    : isCurrent
                      ? PRIMARY
                      : 'rgba(255,255,255,0.3)',
                  transition: 'all 0.25s ease',
                  flexShrink: 0,
                }}
              >
                {isCompleted ? <CheckOutlined style={{ fontSize: 10 }} /> : index + 1}
              </span>
              <span
                aria-hidden="true"
                style={{
                  fontSize: 12,
                  fontWeight: isCurrent ? 600 : 400,
                  color: isCurrent ? TEXT_PRIMARY : TEXT_MUTED,
                }}
              >
                {STEP_META[step].label}
              </span>
              {!isLast && (
                <span
                  aria-hidden="true"
                  style={{
                    height: 1,
                    width: 28,
                    margin: '0 10px 0 2px',
                    flexShrink: 0,
                    background: index < stepIndex ? PRIMARY : 'rgba(255,255,255,0.12)',
                    transition: 'background 0.3s ease',
                  }}
                />
              )}
            </li>
          );
        })}
      </ol>
    </div>
  );

  // ─── Step renderers ───────────────────────────────────────────────────────

  const renderStepBadge = (title: string) => (
    <div style={{ marginBottom: 8 }}>
      <Title
        ref={stepHeadingRef}
        data-step={currentStep}
        level={3}
        tabIndex={-1}
        style={{ color: TEXT_PRIMARY, margin: 0, outline: 'none' }}
      >
        {title}
      </Title>
    </div>
  );

  /** One-line status under the AI form: checking, connected, or a plain failure. */
  const renderLlmStatus = (option: LlmOption) => {
    const hasKey = agentHasKey(option.agent);
    const verified = llmAuthVerified[option.agent];
    const connected =
      llmJustConnected ||
      (hasKey && verified === true) ||
      (paneForAuthMethod(effectiveAuthMethod) !== 'secret' && verified === true);
    if (llmSaving) {
      return (
        <div role="status" style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <LoadingOutlined style={{ color: PRIMARY }} />
          <Text style={{ color: TEXT_SECONDARY }}>Checking that {displayName} can think…</Text>
        </div>
      );
    }
    if (llmAuthChecking === option.agent) {
      return (
        <div role="status" style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <LoadingOutlined style={{ color: TEXT_MUTED }} />
          <Text style={{ color: TEXT_MUTED }}>Checking your saved connection…</Text>
        </div>
      );
    }
    if (connected) {
      return (
        <div role="status" style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <CheckCircleFilled style={{ color: SUCCESS_GREEN }} />
          <Text style={{ color: SUCCESS_GREEN }}>Connected. {displayName} is ready to work.</Text>
        </div>
      );
    }
    if (typeof llmError === 'string') {
      return <Alert type="error" title={llmError} showIcon={false} style={{ fontSize: 13 }} />;
    }
    if (llmError) return <ActionErrorNotice error={llmError} />;
    return null;
  };

  const renderLlm = () => {
    const option = LLM_OPTIONS.find((o) => o.agent === selectedAgent) ?? LLM_OPTIONS[0];
    const hasKey = agentHasKey(option.agent);
    const isChecking = llmAuthChecking === option.agent;
    const isVerified = llmAuthVerified[option.agent];
    const keyBroken = hasKey && isVerified === false;
    // Codex "connected" may mean a subscription login (auth.json on the
    // server), not a stored key; a failed probe then means the login file is
    // gone, and API-key wording would mislead.
    const subscriptionBroken =
      keyBroken && option.agent === 'codex' && user?.agentic_auth_methods?.codex === 'subscription';
    const methodOptions = AUTH_METHOD_OPTIONS[option.agent]?.filter(
      (method) => method.value !== 'claude-oauth' || allowClaudeOAuthSignIn
    );
    const authPane = paneForAuthMethod(effectiveAuthMethod);
    const showForm = !isChecking && (!hasKey || keyBroken);

    return (
      <div>
        <div style={{ textAlign: 'center' }}>{renderStepBadge('Connect your AI')}</div>
        <Paragraph style={{ color: TEXT_SECONDARY, marginBottom: 20, textAlign: 'center' }}>
          {displayName} needs an AI to think with. We check it works before you go on.
        </Paragraph>

        <ConfigProvider theme={{ components: { Segmented: PROVIDER_SEGMENTS } }}>
          <Segmented
            block
            aria-label="AI provider"
            value={option.agent}
            onChange={(value) => {
              const agent = value as AgenticToolName;
              setSelectedAgent(agent);
              setApiKey('');
              setAuthMethod(defaultAuthMethod(agent, allowClaudeOAuthSignIn));
              setLlmError(null);
            }}
            options={LLM_OPTIONS.map((o) => ({
              value: o.agent,
              label: (
                <span
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 6,
                    padding: '4px 0',
                  }}
                >
                  <ToolIcon tool={o.agent} size={16} />
                  {o.title}
                </span>
              ),
            }))}
            style={{ border: GLASS_BORDER, padding: 3 }}
          />
        </ConfigProvider>
        <Text
          style={{
            display: 'block',
            color: TEXT_MUTED,
            fontSize: 13,
            margin: '8px 0 16px',
            textAlign: 'center',
          }}
        >
          <ToolBetaBadge tool={option.agent} />
          {option.caption}
        </Text>

        {showForm && (
          <div
            style={{
              background: METHOD_BOX_BG,
              border: METHOD_BOX_BORDER,
              borderRadius: 10,
              padding: 16,
              marginBottom: 14,
            }}
          >
            {keyBroken && (
              <Alert
                type="warning"
                title={
                  subscriptionBroken
                    ? "We can't find your ChatGPT sign-in on this server. Sign in again or use another way."
                    : 'Your saved key stopped working. Connect again below.'
                }
                showIcon
                style={{ marginBottom: 12, fontSize: 13 }}
              />
            )}

            {methodOptions && methodOptions.length > 1 && (
              <>
                <Text
                  style={{ display: 'block', color: TEXT_SECONDARY, fontSize: 12, marginBottom: 6 }}
                >
                  Connect with
                </Text>
                <ConfigProvider theme={{ components: { Segmented: METHOD_PILLS } }}>
                  <Segmented
                    size="small"
                    className="onb-auth-methods"
                    aria-label={`${option.title} connection method`}
                    value={effectiveAuthMethod}
                    onChange={(value) => {
                      setAuthMethod(value as AuthMethod);
                      setApiKey('');
                      setLlmError(null);
                    }}
                    options={methodOptions.map((m) => ({ value: m.value, label: m.label }))}
                    style={{ marginBottom: 14, border: GLASS_BORDER, padding: 3 }}
                  />
                </ConfigProvider>
              </>
            )}

            {authPane === 'claude-oauth' && (
              <div>
                <Text style={{ color: TEXT_SECONDARY, display: 'block', marginBottom: 10 }}>
                  {claudeOAuthCapability?.storage === 'backend'
                    ? CLAUDE_BACKEND_OAUTH_STORAGE_DESCRIPTION
                    : CLAUDE_OAUTH_STORAGE_DESCRIPTION}
                </Text>
                <ClaudeOAuthSignIn
                  storage={claudeOAuthCapability?.storage ?? 'local_file'}
                  client={client}
                  operationScope={onboardingAuthority.operationScope}
                  connected={managedClaudeLoginAvailable}
                  onVerified={handleClaudeOAuthVerified}
                />
              </div>
            )}
            {authPane === 'codex-device-auth' && (
              <CodexDeviceSignIn
                client={client}
                operationScope={onboardingAuthority.operationScope}
                onVerified={handleCodexDeviceVerified}
                onUseFallback={handleCodexAuthMethodFallback}
              />
            )}
            {authPane === 'codex-auth-json' && (
              <CodexImportAuthJson
                client={client}
                identityKey={onboardingAuthority.identityKey}
                operationScope={onboardingAuthority.operationScope}
                onImported={handleCodexImported}
              />
            )}

            {authPane === 'secret' && (
              <>
                {effectiveAuthMethod === 'claude-subscription-token' ? (
                  <Text style={{ display: 'block', color: TEXT_SECONDARY, marginBottom: 10 }}>
                    For Claude Pro or Max. Run <code>claude setup-token</code> in your terminal,
                    then paste the token here.{' '}
                    <Typography.Link
                      href="https://docs.claude.com/en/docs/claude-code/setup"
                      target="_blank"
                      rel="noopener noreferrer"
                    >
                      Need Claude Code?
                    </Typography.Link>
                  </Text>
                ) : null}
                <Input.Password
                  aria-label={getKeyLabel(option.agent, effectiveAuthMethod)}
                  placeholder={
                    effectiveAuthMethod === 'claude-subscription-token'
                      ? 'sk-ant-oat…'
                      : option.placeholder
                  }
                  value={apiKey}
                  onChange={(e) => {
                    setApiKey(e.target.value);
                    setLlmError(
                      effectiveAuthMethod === 'claude-subscription-token' || !selectedAgent
                        ? null
                        : validateLlmKeyPattern(selectedAgent, e.target.value)
                    );
                  }}
                  onPressEnter={() => {
                    if (primaryEnabled && !llmSaving) void handlePrimary();
                  }}
                  style={{
                    background: 'rgba(0,0,0,0.3)',
                    borderColor: 'rgba(255,255,255,0.12)',
                    fontFamily: 'monospace',
                    fontSize: 13,
                  }}
                />
                <Text style={{ fontSize: 12, color: TEXT_MUTED, marginTop: 8, display: 'block' }}>
                  {option.keyLink && effectiveAuthMethod === 'api-key' && (
                    <>
                      Find it at{' '}
                      <Typography.Link
                        href={option.keyLink}
                        target="_blank"
                        rel="noopener noreferrer"
                        style={{ fontSize: 12, color: PRIMARY }}
                      >
                        {option.keyLinkLabel}
                      </Typography.Link>
                      .{' '}
                    </>
                  )}
                  Stored encrypted. Never added to transcripts or logs.
                </Text>
              </>
            )}
          </div>
        )}

        {renderLlmStatus(option)}
      </div>
    );
  };

  const renderWorkspace = () => (
    <OnboardingTeammateStep
      firstName={user?.name?.trim().split(/\s+/)[0]}
      teammateName={teammateName}
      onTeammateNameChange={setTeammateName}
      teammateEmoji={teammateEmoji}
      onTeammateEmojiChange={setTeammateEmoji}
      headingRef={stepHeadingRef}
    />
  );

  const renderDone = () => {
    let headline: string;
    if (completionError) headline = `${displayName} needs one more try`;
    else if (repositorySetupNotice && !completing)
      headline = `${displayName} needs workspace setup`;
    else headline = `Setting up ${displayName}…`;

    return (
      // Vertically centered within the step body (see the `done` branch of the
      // step container): auto margins balance the hero above the footer.
      <div style={{ textAlign: 'center', padding: '6px 0', margin: 'auto 0' }}>
        <OnboardingTeammateHero emoji={teammateEmoji} />
        <div>
          <span
            style={{
              display: 'inline-block',
              color: PRIMARY,
              background: 'rgba(46,154,146,0.14)',
              border: '1px solid rgba(46,154,146,0.4)',
              borderRadius: 999,
              padding: '2px 12px',
              fontSize: 12,
              fontWeight: 600,
              marginBottom: 10,
            }}
          >
            Primary teammate
          </span>
        </div>
        <Title
          ref={stepHeadingRef}
          data-step={currentStep}
          level={3}
          tabIndex={-1}
          style={{ color: TEXT_PRIMARY, margin: '0 0 8px', outline: 'none' }}
        >
          {headline}
        </Title>
        {completionError && (
          <Paragraph style={{ color: TEXT_SECONDARY, maxWidth: 400, margin: '0 auto' }}>
            Nothing was lost. Try again, or close this and finish later.
          </Paragraph>
        )}
        {!completionError && <OnboardingSetupTips teammateName={displayName} />}

        {completionSlow && (
          <Alert
            type="warning"
            title="This is taking longer than usual. It keeps going, and you can close this and come back later."
            showIcon
            style={{ marginTop: 18, textAlign: 'left' }}
          />
        )}

        {repositorySetupNotice && !completionError && !completing && (
          <Alert
            type="warning"
            showIcon
            title="Your teammate workspace needs setup"
            description={repositorySetupNotice}
            style={{ marginTop: 18, textAlign: 'left' }}
          />
        )}
        {completionError && !completionSlow && (
          <Alert
            type="error"
            title={completionError}
            showIcon
            style={{ marginTop: 18, textAlign: 'left' }}
          />
        )}
      </div>
    );
  };

  // ─── Footer ───────────────────────────────────────────────────────────────

  const isPrimaryLoading = llmSaving || completing;
  const effectivePrimaryEnabled = primaryEnabled && !isPrimaryLoading;

  // Setting up runs on its own; the footer only returns to offer Back and Try again.
  const showFooter = currentStep !== 'done' || !!completionError;
  const footer = showFooter && (
    <div
      className="onb-footer"
      style={{
        display: 'flex',
        justifyContent: 'space-between',
        alignItems: 'center',
        flexWrap: 'wrap',
        gap: token.marginXS,
        padding: '8px clamp(16px, 4.6vw, 34px) 22px',
        position: 'relative',
        zIndex: 1,
      }}
    >
      {/* As in the prototype: Back and Set up later on the left, the next step on the right. */}
      <div style={{ display: 'flex', alignItems: 'center', gap: token.marginXS }}>
        {canGoBack && (
          <Button size="large" onClick={handleBack} disabled={completing}>
            Back
          </Button>
        )}
        {isSkippable && (
          <Button type="text" size="large" onClick={handleSkip} style={{ color: TEXT_MUTED }}>
            Set up later
          </Button>
        )}
      </div>
      <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: token.marginXS }}>
        <Tooltip title={!effectivePrimaryEnabled ? disabledReason : undefined}>
          <Button
            type="primary"
            size="large"
            disabled={!effectivePrimaryEnabled}
            onClick={handlePrimary}
            icon={
              isPrimaryLoading ? <Spin indicator={<LoadingOutlined />} size="small" /> : undefined
            }
          >
            {primaryLabel}
          </Button>
        </Tooltip>
      </div>
    </div>
  );

  // ─── Render ───────────────────────────────────────────────────────────────

  return (
    <>
      {/* The wizard is always mounted; only inject its step/celebration
          keyframes while open so a closed wizard adds nothing to the DOM. */}
      {open && <style>{ONB_ANIM_CSS}</style>}
      <Modal
        open={open}
        closable={false}
        mask={{ closable: false }}
        keyboard={Boolean(onDismiss)}
        onCancel={() => {
          handleDismiss();
        }}
        footer={null}
        width={730}
        // Vertically center instead of antd's default fixed top:100 so the
        // footer stays on-screen on shorter laptop viewports (the content
        // region's vh cap keeps header + grid + footer within the viewport).
        centered
        style={{
          background: MODAL_BG,
          borderRadius: 20,
          padding: 0,
          boxShadow: '0 48px 120px rgba(0,0,0,0.95), inset 0 1px 0 rgba(255,255,255,0.14)',
          overflow: 'hidden',
        }}
        styles={{
          mask: {
            backdropFilter: 'blur(8px)',
            WebkitBackdropFilter: 'blur(8px)',
            background: 'rgba(0,0,0,0.35)',
          },
          // The glass is the container itself; antd's elevated surface would cover it.
          container: {
            background: MODAL_BG,
            padding: 0,
            borderRadius: 20,
            boxShadow: '0 48px 120px rgba(0,0,0,0.95), inset 0 1px 0 rgba(255,255,255,0.14)',
            overflow: 'hidden',
          },
          body: { padding: 0 },
        }}
      >
        {/* Wrapper enables shared ambient highlights behind all content */}
        <div style={{ position: 'relative' }}>
          <GlassPanelHighlights intensity="strong" animated={open} />

          {/* Dismiss/defer is available on every step, including completion errors. */}
          {onDismiss && (
            <Button
              type="text"
              size="small"
              aria-label="Close"
              onClick={handleDismiss}
              icon={<CloseOutlined style={{ fontSize: 12 }} />}
              style={{
                position: 'absolute',
                top: 14,
                right: 14,
                zIndex: 10,
                background:
                  'linear-gradient(135deg, rgba(255,255,255,0.1) 0%, rgba(255,255,255,0.05) 100%)',
                border: '1px solid rgba(255,255,255,0.15)',
                backdropFilter: 'blur(12px)',
                WebkitBackdropFilter: 'blur(12px)',
                borderRadius: 8,
                width: 30,
                height: 30,
                paddingLeft: 0,
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                cursor: 'pointer',
                color: TEXT_MUTED,
                boxShadow: 'inset 0 1px 0 rgba(255,255,255,0.12)',
                transition: 'background 0.15s ease',
              }}
            />
          )}

          {/* Progress indicator */}
          <div
            className="onb-progress"
            style={{
              padding: '18px clamp(16px, 4.4vw, 32px) 0',
              position: 'relative',
              zIndex: 1,
            }}
          >
            {renderProgressDots()}
          </div>

          {/* Step content — keyed so it re-mounts + animates on step change */}
          <div
            key={currentStep}
            className="onb-step"
            style={{
              padding: '14px clamp(16px, 4.4vw, 32px) 18px',
              // The card fits its step, as in the prototype; the viewport cap and
              // scroll keep it usable on short and mobile viewports.
              boxSizing: 'border-box',
              maxHeight: 'calc(100dvh - 192px)',
              position: 'relative',
              zIndex: 1,
              // Done is a flex column so the hero can center vertically via auto
              // margins (and still scroll if it ever overflows). Every other step
              // scrolls as one block here.
              ...(currentStep === 'done'
                ? { display: 'flex', flexDirection: 'column', overflowY: 'auto' }
                : { overflowY: 'auto' }),
            }}
          >
            {currentStep === 'llm' && renderLlm()}
            {currentStep === 'workspace' && renderWorkspace()}
            {currentStep === 'done' && renderDone()}
          </div>

          {/* Footer */}
          {footer}
        </div>
      </Modal>
    </>
  );
}
