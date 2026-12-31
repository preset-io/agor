import type { TranscriptTruncation } from '@agor-live/client';
import { Typography } from 'antd';
import type { ReactNode } from 'react';
import { uiLocale, uiText } from '../../i18n';

export function TranscriptTruncationNotice({
  truncations,
  children,
}: {
  truncations: (TranscriptTruncation | undefined)[];
  children?: ReactNode;
}) {
  const fields = truncations.flatMap((truncation) => Object.entries(truncation ?? {}));
  if (fields.length === 0) return null;

  return (
    <Typography.Paragraph type="secondary" role="note">
      {children}
      {uiText('Transcript shortened:')}{' '}
      {fields
        .map(([field, size]) =>
          uiText(
            '{0} (originally {1} serialized bytes)',
            field,
            size.original_bytes.toLocaleString(uiLocale)
          )
        )
        .join(', ')}
      . {fields.some(([field]) => field === 'diff') && uiText('Diff too large to preview. ')}
      {uiText(
        'Full data for these fields is unavailable in the saved transcript. Shortened results are incomplete and may not be valid JSON; execution was not changed.'
      )}
    </Typography.Paragraph>
  );
}
