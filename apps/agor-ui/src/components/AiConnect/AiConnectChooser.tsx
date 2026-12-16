import type { AgenticToolName, AgorClient, TenantAgenticToolName } from '@agor-live/client';
import { LeftOutlined } from '@ant-design/icons';
import { Button, Flex, Typography, theme } from 'antd';
import { useState } from 'react';
import { useAgorStore } from '../../store/agorStore';
import { AVAILABLE_AGENTS } from '../AgentSelectionGrid';
import { type AiConnectOptions, AiConnectPanel } from './AiConnectPanel';

interface AiConnectChooserProps {
  client: AgorClient | null;
  identityKey: string | null;
  options: AiConnectOptions;
  onConnected: (tool: AgenticToolName) => void;
}

/** Choose AI with none connected: pick one of the workspace's AIs, then connect it here. */
export const AiConnectChooser: React.FC<AiConnectChooserProps> = ({
  client,
  identityKey,
  options,
  onConnected,
}) => {
  const { token } = theme.useToken();
  const toolSettings = useAgorStore((s) => s.agenticToolSettingsByName);
  const enabled = AVAILABLE_AGENTS.filter(
    (agent) => toolSettings.get(agent.id as TenantAgenticToolName)?.enabled !== false
  );
  const [tool, setTool] = useState<AgenticToolName | null>(null);
  const picked = enabled.find((agent) => agent.id === tool);

  if (picked) {
    return (
      <Flex vertical>
        <Button
          type="text"
          size="small"
          icon={<LeftOutlined />}
          onClick={() => setTool(null)}
          style={{ alignSelf: 'flex-start' }}
        >
          All AIs
        </Button>
        <AiConnectPanel
          key={picked.id}
          tool={picked.id as AgenticToolName}
          toolName={picked.name}
          client={client}
          identityKey={identityKey}
          options={options}
          onConnected={onConnected}
        />
      </Flex>
    );
  }
  return (
    <Flex vertical gap={token.sizeXXS} style={{ padding: token.paddingXS }}>
      <Typography.Text type="secondary" style={{ fontSize: token.fontSizeSM }}>
        Choose the AI your teammate thinks with
      </Typography.Text>
      {enabled.map((agent) => (
        <Button
          key={agent.id}
          type="text"
          onClick={() => setTool(agent.id as AgenticToolName)}
          style={{ justifyContent: 'flex-start' }}
        >
          {agent.name}
        </Button>
      ))}
    </Flex>
  );
};
