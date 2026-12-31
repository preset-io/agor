import type { Branch } from '@agor-live/client';
import { DownOutlined } from '@ant-design/icons';
import { Button, Dropdown, Space, Tooltip } from 'antd';
import { useCanHover } from '../../hooks/useCanHover';
import { uiText } from '../../i18n';
import { teammateLabel } from '../../utils/teammateLabels';
import type { ComposeSendMode } from './usePrimaryAssistantSend';

interface ComposeSendButtonsProps {
  branch: Branch | null;
  submitting: ComposeSendMode | null;
  disabled?: boolean;
  /** A split "Send" (background) with "Send & open" in its menu, for narrow layouts. */
  compact?: boolean;
  onSend: (mode: ComposeSendMode) => void;
}

/** The two quick-compose actions shared by the navbar composer and Home's ask box. */
export const ComposeSendButtons: React.FC<ComposeSendButtonsProps> = ({
  branch,
  submitting,
  disabled,
  compact,
  onSend,
}) => {
  const board = branch
    ? uiText("{0}'s board", teammateLabel(branch))
    : uiText("your primary assistant's board");
  const inactive = disabled || submitting !== null;
  // Hover tooltips stick after a tap on touch screens, so skip them there.
  const canHover = useCanHover();
  const background = (
    <Tooltip
      title={
        canHover
          ? uiText('Starts the session in the background on {0}. Check on it anytime.', board)
          : undefined
      }
    >
      <Button
        type="primary"
        aria-label={compact ? uiText('Send in background') : undefined}
        loading={submitting === 'background'}
        disabled={inactive}
        onClick={() => onSend('background')}
      >
        {compact ? uiText('Send') : uiText('Send in background')}
      </Button>
    </Tooltip>
  );
  if (compact) {
    return (
      <Space.Compact>
        {background}
        <Dropdown
          trigger={['click']}
          disabled={inactive}
          menu={{
            items: [{ key: 'open', label: uiText('Send & open') }],
            onClick: () => onSend('open'),
          }}
        >
          <Button
            type="primary"
            icon={<DownOutlined />}
            aria-label={uiText('More send options')}
            loading={submitting === 'open'}
            disabled={inactive}
          />
        </Dropdown>
      </Space.Compact>
    );
  }
  // Primary last, so it sits on the right.
  return (
    <>
      <Tooltip
        title={
          canHover ? uiText('Starts the session and takes you there now on {0}.', board) : undefined
        }
      >
        <Button loading={submitting === 'open'} disabled={inactive} onClick={() => onSend('open')}>
          {uiText('Send & open')}
        </Button>
      </Tooltip>
      {background}
    </>
  );
};
