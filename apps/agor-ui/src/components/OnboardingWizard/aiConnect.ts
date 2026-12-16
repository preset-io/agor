import { TOOL_API_KEY_NAMES } from '@agor/agentic-tools';
import { getAgenticToolUIIntegration } from '@agor/agentic-tools/ui';
import type { AgenticToolName } from '@agor-live/client';
import { sanitizeSecretValue } from '@/utils/sanitizeSecret';

/** Ways to connect an AI, shared by the setup wizard and the composer's connect popover. */

const openCodeOnboarding = getAgenticToolUIIntegration('opencode').onboardingOption;

export type AuthMethod =
  | 'api-key'
  | 'claude-oauth'
  | 'claude-subscription-token'
  | 'codex-auth-json'
  | 'codex-device-auth';
export type AuthPane = 'secret' | 'claude-oauth' | 'codex-auth-json' | 'codex-device-auth';

export function paneForAuthMethod(method: AuthMethod): AuthPane {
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
export const AUTH_METHOD_OPTIONS: Partial<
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
export function defaultAuthMethod(
  agent: AgenticToolName,
  allowClaudeOAuthSignIn: boolean
): AuthMethod {
  if (agent === 'claude-code') return allowClaudeOAuthSignIn ? 'claude-oauth' : 'api-key';
  if (agent === 'codex') return 'codex-device-auth';
  return 'api-key';
}

/** Plain-words failure for a key or token the provider rejected. Never the raw error. */
export function keyRejectedCopy(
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

export interface LlmOption {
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

export const LLM_OPTIONS: LlmOption[] = [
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

export function validateLlmKeyPattern(agent: AgenticToolName, key: string): string | null {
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

export function keyNameForAgent(
  agent: AgenticToolName,
  authMethod: AuthMethod = 'api-key'
): string {
  if (agent === 'claude-code' && authMethod === 'claude-subscription-token') {
    return 'CLAUDE_CODE_OAUTH_TOKEN';
  }
  return TOOL_API_KEY_NAMES[agent] ?? 'ANTHROPIC_API_KEY';
}

export function getKeyLabel(agent: AgenticToolName, authMethod: AuthMethod): string {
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
