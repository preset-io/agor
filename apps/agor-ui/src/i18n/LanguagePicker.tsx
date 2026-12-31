import { GlobalOutlined } from '@ant-design/icons';
import { Alert, Button, Flex, Select } from 'antd';
import { useState } from 'react';
import { type Language, languageKey, uiLanguage, uiText } from './index';

export function LanguagePicker({
  reload = () => window.location.reload(),
}: {
  reload?: () => void;
}) {
  const [language, setLanguage] = useState<Language>(uiLanguage);
  const [failed, setFailed] = useState(false);

  function apply() {
    try {
      localStorage.setItem(languageKey, language);
    } catch {
      setFailed(true);
      return;
    }
    reload();
  }

  return (
    <Flex vertical gap="small" style={{ marginBottom: 16 }}>
      <Flex wrap align="center" gap="small">
        <Select<Language>
          aria-label={uiText('Interface language')}
          prefix={<GlobalOutlined />}
          value={language}
          onChange={(next) => {
            setFailed(false);
            setLanguage(next);
          }}
          options={[
            { value: 'en', label: <span lang="en">English</span> },
            { value: 'pl', label: <span lang="pl">Polski</span> },
          ]}
        />
        {language !== uiLanguage && <Button onClick={apply}>{uiText('Apply and reload')}</Button>}
      </Flex>
      {language !== uiLanguage && (
        <Alert type="warning" title={uiText('Save your changes before reloading.')} />
      )}
      {failed && <Alert type="error" title={uiText('Your browser blocked saving the language.')} />}
    </Flex>
  );
}
