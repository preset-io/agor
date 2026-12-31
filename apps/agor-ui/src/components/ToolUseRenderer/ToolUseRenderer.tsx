/**
 * ToolUseRenderer - Displays tool invocations and results
 *
 * Renders tool_use and tool_result content blocks with:
 * - Custom renderers for specific tools (via registry)
 * - Tool output/result
 * - Error states
 * - Collapsible input parameters
 *
 * Custom renderers are defined in ./renderers/index.ts
 *
 * Note: This component does NOT use ThoughtChain - parent components
 * (like AgentChain) are responsible for wrapping this in ThoughtChain items.
 */

import type {
  ContentBlock as CoreContentBlock,
  DiffEnrichment,
  TranscriptTruncation,
} from '@agor-live/client';
import { theme } from 'antd';
import type React from 'react';
import { uiText } from '../../i18n';
import { shouldUseAnsiRendering } from '../../utils/ansi';
import { toolResultToDisplayText } from '../../utils/toolResultToDisplayText';
import { CollapsibleText } from '../CollapsibleText';
import { CollapsibleAnsiText } from '../CollapsibleText/CollapsibleAnsiText';
import { ThemedSyntaxHighlighter } from '../ThemedSyntaxHighlighter';
import { getToolRenderer } from './renderers';
import { TranscriptTruncationNotice } from './TranscriptTruncationNotice';

interface ToolUseBlock {
  transcript_truncation?: TranscriptTruncation;
  type: 'tool_use';
  id: string;
  name: string;
  input: Record<string, unknown>;
}

interface ToolResultBlock {
  transcript_truncation?: TranscriptTruncation;
  type: 'tool_result';
  tool_use_id: string;
  content: string | CoreContentBlock[];
  is_error?: boolean;
  /** Executor-enriched diff data (best-effort, may not be present) */
  diff?: DiffEnrichment;
}

interface ToolUseRendererProps {
  /**
   * Tool use block with invocation details
   */
  toolUse: ToolUseBlock;

  /**
   * Optional tool result block
   */
  toolResult?: ToolResultBlock;
}

export const ToolUseRenderer: React.FC<ToolUseRendererProps> = ({ toolUse, toolResult }) => {
  const { token } = theme.useToken();
  const { input, name } = toolUse;
  const isError = toolResult?.is_error;

  const shortenedFields = [
    ...Object.entries(toolUse.transcript_truncation ?? {}),
    ...Object.entries(toolResult?.transcript_truncation ?? {}),
  ];
  const isProjected = shortenedFields.length > 0;
  const truncationNotice = (
    <TranscriptTruncationNotice
      truncations={[toolUse.transcript_truncation, toolResult?.transcript_truncation]}
    />
  );

  // A partial input/result is not valid input to a specialized renderer. In
  // particular, do not recompute an apparently complete diff from a projection.
  const invalidEditInput =
    ['Write', 'Edit'].includes(name) &&
    (typeof input.file_path !== 'string' || !input.file_path.trim());
  const CustomRenderer = isProjected || invalidEditInput ? undefined : getToolRenderer(name);

  // Shared collapsible input parameters block
  const inputParamsBlock = (
    <details style={{ marginTop: token.sizeUnit }}>
      <summary
        style={{
          cursor: 'pointer',
          fontSize: 11,
          color: token.colorTextTertiary,
          userSelect: 'none',
        }}
      >
        {uiText('Input parameters')}
      </summary>
      <ThemedSyntaxHighlighter
        language="json"
        PreTag="pre"
        customStyle={{
          marginTop: token.sizeUnit / 2,
          fontSize: 11,
          maxHeight: 300,
          overflow: 'auto',
        }}
      >
        {JSON.stringify(input, null, 2)}
      </ThemedSyntaxHighlighter>
    </details>
  );

  // If custom renderer exists, use it
  if (CustomRenderer) {
    return (
      <div>
        <CustomRenderer
          toolUseId={toolUse.id}
          input={input}
          result={
            toolResult
              ? {
                  content: toolResult.content,
                  is_error: toolResult.is_error,
                  diff: toolResult.diff,
                }
              : undefined
          }
        />
        {inputParamsBlock}
      </div>
    );
  }

  // Otherwise, use default generic renderer
  // Extract text content from tool result
  const getResultText = (): string => {
    if (!toolResult) return '';
    return toolResultToDisplayText(toolResult.content);
  };

  const resultText = getResultText();
  const hasContent = resultText.trim().length > 0;

  // Detect if we should use ANSI rendering for this tool output
  const useAnsi = shouldUseAnsiRendering(name, resultText);

  // Default generic content renderer (no ThoughtChain wrapper - that's handled by parent)
  return toolResult ? (
    <div>
      {truncationNotice}
      {/* Tool result */}
      <div
        style={{
          padding: token.sizeUnit,
          borderRadius: token.borderRadius,
          ...(isError && {
            background: token.colorErrorBg,
            border: `1px solid ${token.colorErrorBorder}`,
          }),
        }}
      >
        {useAnsi ? (
          <CollapsibleAnsiText
            style={{
              fontSize: token.fontSizeSM,
              margin: 0,
              color: token.colorTextSecondary,
              ...((!hasContent && {
                fontStyle: 'italic',
              }) as React.CSSProperties),
            }}
          >
            {hasContent ? resultText : uiText('(no output)')}
          </CollapsibleAnsiText>
        ) : (
          <CollapsibleText
            code
            preserveWhitespace
            style={{
              fontSize: token.fontSizeSM,
              margin: 0,
              color: token.colorTextSecondary,
              ...((!hasContent && {
                fontStyle: 'italic',
              }) as React.CSSProperties),
            }}
          >
            {hasContent ? resultText : uiText('(no output)')}
          </CollapsibleText>
        )}
      </div>

      {/* Tool input parameters (collapsible below result) */}
      {inputParamsBlock}
    </div>
  ) : (
    // No result yet — still show input parameters so users can see what's running
    <div>
      {truncationNotice}
      {inputParamsBlock}
    </div>
  );
};
