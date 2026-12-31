/**
 * DiffBlock — Renders a syntax-highlighted diff view for file edits.
 *
 * Two rendering tiers:
 * 1. Rich: With structuredPatch from executor (line numbers + context)
 * 2. Fallback: Client-side diffLines from bounded raw old/new strings. Complete
 *    files have line numbers; unknown-position fragments do not.
 *
 * Collapsed by default for large diffs (>10 lines), expanded for small ones.
 */

import { CopyOutlined, DownOutlined, RightOutlined } from '@ant-design/icons';
import { Alert, Button, Tooltip, Typography, theme } from 'antd';
import { createPatch } from 'diff';
import type React from 'react';
import { useState } from 'react';
import { copyToClipboard } from '@/utils/clipboard';
import { useThemedMessage } from '@/utils/message';
import { isDarkTheme } from '@/utils/theme';
import { uiText } from '../../../../i18n';
import { getDiffPalette } from './diffPalette';
import {
  type DiffLine,
  RAW_DIFF_LIMITS,
  type RawContentKind,
  type StructuredPatchHunk,
  useDiff,
  type WordSegment,
} from './useDiff';

/** Lines of diff output before we collapse by default */
const COLLAPSE_THRESHOLD = 10;
/** Lines shown in truncated view for very large diffs */
const TRUNCATE_THRESHOLD = 50;
const TRUNCATE_SHOW_LINES = 20;

export interface DiffBlockProps {
  filePath: string;
  operationType: 'edit' | 'create' | 'delete';
  oldContent?: string;
  newContent?: string;
  structuredPatch?: StructuredPatchHunk[];
  isError?: boolean;
  errorMessage?: string;
  /** Override the default expand/collapse heuristic */
  forceExpanded?: boolean;
  /** Whether raw old/new strings are complete files or unknown-position fragments. */
  rawContentKind?: RawContentKind;
}

/** Shorten an absolute file path for display */
const shortenPath = (filePath: string): string => {
  // Strip common branch prefixes
  const markers = ['/branches/', '/home/', '/Users/'];
  for (const marker of markers) {
    const idx = filePath.indexOf(marker);
    if (idx !== -1) {
      // Find the repo/project root after the marker
      const afterMarker = filePath.slice(idx + marker.length);
      const parts = afterMarker.split('/');
      // Skip user/branch name segments, show from project root
      if (parts.length > 3) {
        return parts.slice(parts.length > 5 ? -4 : 2).join('/');
      }
      return afterMarker;
    }
  }
  // Fallback: last 4 segments
  const parts = filePath.split('/');
  return parts.length > 4 ? parts.slice(-4).join('/') : filePath;
};

const operationLabel = (type: string) => {
  switch (type) {
    case 'create':
      return uiText('Create');
    case 'delete':
      return uiText('Delete');
    default:
      return uiText('Update');
  }
};

export const DiffBlock: React.FC<DiffBlockProps> = ({
  filePath,
  operationType,
  oldContent,
  newContent,
  structuredPatch,
  isError,
  errorMessage,
  forceExpanded,
  rawContentKind,
}) => {
  const { token } = theme.useToken();
  const { showSuccess, showWarning } = useThemedMessage();
  const isDark = isDarkTheme(token);
  const diff = useDiff(oldContent, newContent, structuredPatch, rawContentKind);

  const defaultExpanded =
    forceExpanded ??
    (diff.limited || (diff.totalLines <= COLLAPSE_THRESHOLD && diff.totalLines > 0));
  const [expanded, setExpanded] = useState(defaultExpanded);
  const [showAll, setShowAll] = useState(false);

  const { addBg, removeBg, addColor, removeColor, addWordBg, removeWordBg } =
    getDiffPalette(isDark);
  const contextColor = token.colorTextTertiary;
  const lineNumColor = token.colorTextQuaternary;
  const separatorColor = token.colorBorderSecondary;

  if (isError) {
    return (
      <div
        style={{
          padding: token.sizeUnit,
          borderRadius: token.borderRadius,
          background: token.colorErrorBg,
          border: `1px solid ${token.colorErrorBorder}`,
        }}
      >
        <Typography.Text type="danger" style={{ fontSize: token.fontSizeSM }}>
          {errorMessage || uiText('Edit failed')}
        </Typography.Text>
      </div>
    );
  }

  if (diff.totalLines === 0 && !diff.limited) return null;

  const handleCopyDiff = async () => {
    let diffText: string;
    if (oldContent !== undefined && newContent !== undefined) {
      const patch = createPatch(filePath, oldContent, newContent, undefined, undefined, {
        ...RAW_DIFF_LIMITS,
      });
      if (!patch) {
        showWarning(uiText('This diff is too complex to copy.'));
        return;
      }
      diffText = patch;
    } else if (newContent !== undefined) {
      const patch = createPatch(filePath, '', newContent, undefined, undefined, {
        ...RAW_DIFF_LIMITS,
      });
      if (!patch) {
        showWarning(uiText('This diff is too complex to copy.'));
        return;
      }
      diffText = patch;
    } else {
      // Reconstruct from lines
      diffText = diff.lines
        .map((l) => {
          if (l.type === 'add') return `+${l.content}`;
          if (l.type === 'remove') return `-${l.content}`;
          return ` ${l.content}`;
        })
        .join('\n');
    }
    await copyToClipboard(diffText);
    showSuccess(uiText('Diff copied'));
  };

  const needsTruncation = diff.totalLines > TRUNCATE_THRESHOLD && !showAll;
  const visibleLines = needsTruncation ? diff.lines.slice(0, TRUNCATE_SHOW_LINES) : diff.lines;

  const renderWordSegments = (segments: WordSegment[], highlightBg: string) => {
    // Merge adjacent unchanged segments to minimize DOM nodes, then render
    const merged: { text: string; changed: boolean }[] = [];
    for (const seg of segments) {
      const isChanged = seg.type === 'changed';
      const last = merged[merged.length - 1];
      if (last && last.changed === isChanged) {
        last.text += seg.text;
      } else {
        merged.push({ text: seg.text, changed: isChanged });
      }
    }
    return merged.map((seg) =>
      seg.changed ? (
        <span key={seg.text} style={{ background: highlightBg, borderRadius: 2 }}>
          {seg.text}
        </span>
      ) : (
        seg.text
      )
    );
  };

  const renderLine = (line: DiffLine, index: number) => {
    const isSeparator = line.type === 'context' && line.content === '...';

    if (isSeparator) {
      return (
        <div
          key={index}
          style={{
            padding: '2px 8px',
            color: separatorColor,
            fontSize: token.fontSizeSM,
            fontStyle: 'italic',
            borderTop: `1px dashed ${separatorColor}`,
            borderBottom: `1px dashed ${separatorColor}`,
          }}
        >
          ...
        </div>
      );
    }

    const bg = line.type === 'add' ? addBg : line.type === 'remove' ? removeBg : undefined;
    const color =
      line.type === 'add' ? addColor : line.type === 'remove' ? removeColor : contextColor;
    const prefix = line.type === 'add' ? '+' : line.type === 'remove' ? '-' : ' ';
    const lineNum = line.type === 'remove' ? line.oldLineNumber : line.newLineNumber;

    return (
      <div
        key={index}
        style={{
          display: 'flex',
          background: bg,
          fontFamily: 'Monaco, Menlo, Ubuntu Mono, Consolas, source-code-pro, monospace',
          fontSize: token.fontSizeSM,
          lineHeight: '20px',
          minHeight: 20,
        }}
      >
        {/* Line number gutter */}
        {diff.hasLineNumbers && (
          <span
            style={{
              width: 48,
              minWidth: 48,
              textAlign: 'right',
              paddingRight: 8,
              color: lineNumColor,
              userSelect: 'none',
              flexShrink: 0,
            }}
          >
            {lineNum ?? ''}
          </span>
        )}
        {/* Prefix (+/-/space) */}
        <span
          style={{
            width: 16,
            minWidth: 16,
            textAlign: 'center',
            color,
            userSelect: 'none',
            flexShrink: 0,
            fontWeight: line.type !== 'context' ? 600 : undefined,
          }}
        >
          {prefix}
        </span>
        {/* Content */}
        <span
          style={{
            color: line.type === 'context' ? contextColor : color,
            whiteSpace: 'pre-wrap',
            wordBreak: 'break-all',
            flex: 1,
            paddingRight: 8,
          }}
        >
          {line.wordSegments
            ? renderWordSegments(line.wordSegments, line.type === 'add' ? addWordBg : removeWordBg)
            : line.content || ' '}
        </span>
      </div>
    );
  };

  return (
    <div>
      {/* Header — always visible, clickable to expand/collapse */}
      <Button
        type="text"
        aria-expanded={expanded}
        aria-label={uiText(
          '{0} diff {1}',
          expanded ? uiText('Collapse') : uiText('Expand'),
          filePath
        )}
        onClick={() => setExpanded(!expanded)}
        style={{
          display: 'flex',
          width: '100%',
          height: 'auto',
          alignItems: 'center',
          gap: 6,
          minWidth: 0,
          padding: `${token.sizeUnit * 0.75}px ${token.sizeUnit}px`,
          cursor: 'pointer',
          borderRadius: expanded
            ? `${token.borderRadius}px ${token.borderRadius}px 0 0`
            : token.borderRadius,
          background: token.colorBgLayout,
          border: `1px solid ${token.colorBorderSecondary}`,
          borderBottom: expanded ? 'none' : undefined,
          fontSize: token.fontSizeSM,
          userSelect: 'none',
        }}
      >
        {expanded ? (
          <DownOutlined style={{ fontSize: 10, color: token.colorTextSecondary }} />
        ) : (
          <RightOutlined style={{ fontSize: 10, color: token.colorTextSecondary }} />
        )}

        <Tooltip title={operationLabel(operationType)}>
          <Typography.Text
            strong
            style={{
              fontSize: token.fontSizeSM,
              maxWidth: 96,
              minWidth: 0,
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
              flexShrink: 0,
            }}
          >
            {operationLabel(operationType)}
          </Typography.Text>
        </Tooltip>

        <Tooltip title={filePath}>
          <Typography.Text
            code
            style={{
              fontSize: token.fontSizeSM - 1,
              minWidth: 0,
              flex: '1 1 auto',
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
            }}
          >
            {shortenPath(filePath)}
          </Typography.Text>
        </Tooltip>

        <span style={{ flex: 1 }} />

        {/* Stats */}
        {diff.stats.additions > 0 && (
          <span style={{ color: addColor, fontWeight: 600, fontSize: 11 }}>
            +{diff.stats.additions}
          </span>
        )}
        {diff.stats.deletions > 0 && (
          <span style={{ color: removeColor, fontWeight: 600, fontSize: 11 }}>
            -{diff.stats.deletions}
          </span>
        )}
      </Button>

      {/* Diff body */}
      {expanded && (
        <div
          style={{
            border: `1px solid ${token.colorBorderSecondary}`,
            borderTop: 'none',
            borderRadius: `0 0 ${token.borderRadius}px ${token.borderRadius}px`,
            overflow: 'hidden',
          }}
        >
          {diff.limited ? (
            <Alert
              type="warning"
              showIcon
              title={uiText('Diff preview limited')}
              description={uiText(
                'This change is too complex to compute safely in the browser. Open the file or use local Git to inspect the complete diff.'
              )}
              style={{ borderRadius: 0 }}
            />
          ) : (
            <div style={{ overflowX: 'auto' }}>{visibleLines.map(renderLine)}</div>
          )}

          {/* Truncation notice */}
          {needsTruncation && (
            <Button
              type="text"
              block
              onClick={(e) => {
                e.stopPropagation();
                setShowAll(true);
              }}
              style={{
                padding: `${token.sizeUnit * 0.75}px ${token.sizeUnit}px`,
                textAlign: 'center',
                cursor: 'pointer',
                color: token.colorPrimary,
                fontSize: token.fontSizeSM,
                borderTop: `1px dashed ${separatorColor}`,
                background: token.colorBgLayout,
              }}
            >
              {uiText('Show')} {diff.totalLines - TRUNCATE_SHOW_LINES} {uiText('more lines')}
            </Button>
          )}

          {/* Actions bar */}
          {!diff.limited && (
            <div
              style={{
                display: 'flex',
                justifyContent: 'flex-end',
                padding: `3px ${token.sizeUnit}px`,
                borderTop: `1px solid ${token.colorBorderSecondary}`,
                background: token.colorBgLayout,
              }}
            >
              <Tooltip title={uiText('Copy diff')}>
                <Button
                  type="text"
                  size="small"
                  aria-label={uiText('Copy diff')}
                  icon={<CopyOutlined />}
                  onClick={(e) => {
                    e.stopPropagation();
                    handleCopyDiff();
                  }}
                  style={{
                    color: token.colorTextTertiary,
                  }}
                />
              </Tooltip>
            </div>
          )}
        </div>
      )}
    </div>
  );
};
