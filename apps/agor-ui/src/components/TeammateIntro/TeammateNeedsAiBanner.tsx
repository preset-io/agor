import { Alert, Button } from 'antd';

/** A teammate set up without an AI: shown above its chat until one is connected. */
export const TeammateNeedsAiBanner: React.FC<{ name: string; onConnect?: () => void }> = ({
  name,
  onConnect,
}) => (
  <Alert
    banner
    type="warning"
    title={`No AI connected yet. ${name} can't start work until you connect one.`}
    action={
      onConnect && (
        <Button type="primary" size="small" onClick={onConnect}>
          Connect AI
        </Button>
      )
    }
  />
);
