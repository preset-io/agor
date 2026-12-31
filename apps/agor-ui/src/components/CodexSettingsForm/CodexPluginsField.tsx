import { Form, Switch } from 'antd';
import { uiText } from '../../i18n';

/** Shared binding and help for full and standalone Codex configuration forms. */
export function CodexPluginsField({ showHelpText = true }: { showHelpText?: boolean }) {
  return (
    <Form.Item
      name="codexIncludePlugins"
      label={uiText('Include native Codex plugins')}
      valuePropName="checked"
      help={
        showHelpText
          ? uiText(
              'Off by default. When on, native Codex settings decide which plugins load. Direct MCP connections and standalone skills are unaffected. Existing caches are retained.'
            )
          : undefined
      }
    >
      <Switch />
    </Form.Item>
  );
}
