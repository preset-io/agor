import { uiText } from '../../i18n';
import type { ActionErrorCopy } from '../../utils/connectionErrors';
import { CompactNotice, type CompactNoticeAction, type CompactNoticeProps } from './CompactNotice';

interface ActionErrorNoticeProps extends Omit<CompactNoticeProps, 'type' | 'message' | 'details'> {
  error: ActionErrorCopy;
  action?: CompactNoticeAction;
}

/** A failed save inside a form: the formatter's copy, with the raw error under Details. */
export function ActionErrorNotice({ error, action, ...rest }: ActionErrorNoticeProps) {
  return (
    <CompactNotice
      type="error"
      role="alert"
      message={error.message}
      details={error.raw ? [{ label: uiText('Error'), value: error.raw, code: true }] : undefined}
      actions={action ? [action] : undefined}
      {...rest}
    />
  );
}
