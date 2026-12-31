import type { MCPServer } from '@agor-live/client';
import { Form } from 'antd';
import { mapToArray } from '@/utils/mapHelpers';
import { uiText } from '../../i18n';
import { MCPServerSelect } from './MCPServerSelect';

export interface SessionMcpServersFieldProps {
  mcpServerById: Map<string, MCPServer>;
  showHelpText?: boolean;
  inheritedMcpServerIds?: string[];
}

/**
 * MCP servers picker as a first-class form field.
 *
 * Bundles the `Form.Item` shell so callers (NewSessionModal,
 * AgenticToolConfigForm, …)
 * can drop a single component wherever they need MCP selection — primary
 * zone or collapsed advanced section — without duplicating the gate.
 */
export const SessionMcpServersField: React.FC<SessionMcpServersFieldProps> = ({
  mcpServerById,
  showHelpText = false,
  inheritedMcpServerIds,
}) => {
  return (
    <Form.Item
      name="mcpServerIds"
      label={uiText('MCP Servers')}
      getValueProps={(value) => ({ value: value ?? inheritedMcpServerIds })}
      help={
        showHelpText ? uiText('Select MCP servers to make available in this session') : undefined
      }
    >
      <MCPServerSelect
        mcpServers={mapToArray(mcpServerById)}
        placeholder={uiText('No MCP servers attached')}
      />
    </Form.Item>
  );
};
