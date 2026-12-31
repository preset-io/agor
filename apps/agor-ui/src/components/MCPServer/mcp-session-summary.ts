import type { MCPServer } from '@agor-live/client';
import { uiCount, uiText } from '../../i18n';
import { mcpServerNeedsAuth } from '../../utils/mcpAuth';

export interface SessionMcpSummary {
  attachedCount: number;
  missingCount: number;
  needsAuthCount: number;
  healthyCount: number;
  tone: 'default' | 'warning' | 'error';
  label: string;
  tooltip: string;
}

export function summarizeSessionMcpServers(
  serverIds: string[],
  mcpServerById: Map<string, MCPServer>,
  userAuthenticatedMcpServerIds: Set<string>
): SessionMcpSummary {
  let missingCount = 0;
  let needsAuthCount = 0;

  for (const serverId of serverIds) {
    const server = mcpServerById.get(serverId);
    if (!server) {
      missingCount += 1;
      continue;
    }
    if (mcpServerNeedsAuth(server, userAuthenticatedMcpServerIds)) {
      needsAuthCount += 1;
    }
  }

  const attachedCount = serverIds.length;
  const healthyCount = Math.max(0, attachedCount - missingCount - needsAuthCount);
  const problemCount = missingCount + needsAuthCount;
  // Not-connected / needs-auth is a nudge, not an alarm: the user just has to
  // reconnect. It reads as a warning (amber) everywhere it drives color, so the
  // badge, banner, and pill stay consistent. `error` is reserved for a genuine
  // failure state, which this summary does not currently model.
  const tone: SessionMcpSummary['tone'] =
    missingCount > 0 || needsAuthCount > 0 ? 'warning' : 'default';

  return {
    attachedCount,
    missingCount,
    needsAuthCount,
    healthyCount,
    tone,
    label: uiText('MCP ({0})', attachedCount),
    tooltip:
      problemCount > 0
        ? uiCount('MCP server needing attention', problemCount)
        : attachedCount > 0
          ? uiCount('attached MCP server', attachedCount)
          : uiText('No MCP servers attached'),
  };
}
