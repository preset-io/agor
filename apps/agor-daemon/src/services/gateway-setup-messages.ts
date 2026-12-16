import { AGENTIC_TOOL_DISPLAY_NAMES } from '@agor/agentic-tools';
import type { AgenticToolName, ProviderResolutionPolicy } from '@agor/core/types';

/** Reply for a sender without an account, where opening the workspace is what creates it. */
export function noAccountSetupReply(email: string, setupUrl: string | null): string {
  const open = setupUrl ? `[Set up Agor](${setupUrl})` : 'Open this workspace in your browser';
  return `You need to open Agor once as ${email} before I can help you here. ${open}, then mention me again. If you can't get in, accept your invite email first, or ask a workspace admin to invite you.`;
}

/** Reply for a turn that failed because no AI credential was available for the Session's tool. */
export function missingAiAccessReply(options: {
  tool: AgenticToolName;
  policy: ProviderResolutionPolicy;
  /** False when the channel runs every message as one fixed user. */
  runsAsSender: boolean;
  settingsUrl: string | null;
  /** OpenCode only: the provider whose key is missing. Other providers may already be set up. */
  openCodeProvider?: string;
}): string {
  const toolName = AGENTIC_TOOL_DISPLAY_NAMES[options.tool];
  if (options.policy === 'tenant_required') {
    return `I run on ${toolName}, and it isn't connected for this workspace yet. Ask a workspace admin to connect it, then mention me again.`;
  }
  if (!options.runsAsSender) {
    return `I run on ${toolName}, and it isn't connected for this channel yet. Ask a workspace admin to connect it, then mention me again.`;
  }
  if (options.openCodeProvider) {
    const add = options.settingsUrl
      ? `[Add an API key](${options.settingsUrl})`
      : `Add one in Agor under User Settings → AI Providers → ${toolName}`;
    return `I run on ${toolName} with ${options.openCodeProvider}, and you haven't added an API key for it yet. ${add}, then mention me again.`;
  }
  const connect = options.settingsUrl
    ? `[Connect ${toolName}](${options.settingsUrl})`
    : `Connect it in Agor under User Settings → AI Providers → ${toolName}`;
  return `I run on ${toolName}, and you haven't connected an account yet. ${connect}, then mention me again.`;
}
