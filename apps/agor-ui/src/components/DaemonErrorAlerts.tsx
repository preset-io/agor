import { Alert, Button } from 'antd';
import { uiText } from '../i18n';

/** Messages come from useAgorClient's safe UI copy, never raw transport errors. */
export function DaemonConnectionAlert({ message }: { message: string }) {
  return <Alert type="error" title={message} showIcon />;
}

/** Keep raw health-fetch errors (which may contain URLs) out of the alert. */
export function DaemonConfigurationAlert({
  unsupportedIdentityContract,
  onRetry,
}: {
  unsupportedIdentityContract: boolean;
  onRetry: () => void;
}) {
  return (
    <Alert
      type="warning"
      title={
        unsupportedIdentityContract
          ? uiText('Incompatible daemon configuration contract')
          : uiText('Could not fetch daemon configuration')
      }
      description={
        unsupportedIdentityContract
          ? uiText('Deploy compatible Agor UI and daemon versions, then retry.')
          : uiText('Please try again.')
      }
      action={<Button onClick={onRetry}>{uiText('Retry')}</Button>}
      showIcon
    />
  );
}
