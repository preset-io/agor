/**
 * AudioSettingsTab - Configure task completion chime settings
 */

import { InfoCircleOutlined, PlayCircleOutlined } from '@ant-design/icons';
import {
  Alert,
  Button,
  Card,
  Form,
  InputNumber,
  Select,
  Slider,
  Space,
  Switch,
  Typography,
  theme,
} from 'antd';
import { useEffect, useState } from 'react';
import { uiText } from '../../i18n';
import {
  checkAudioPermission,
  getAvailableChimes,
  getChimeDisplayName,
  MIN_DURATION_MAX,
  MIN_DURATION_MIN,
  previewChimeSound,
} from '../../utils/audio';
import { useThemedMessage } from '../../utils/message';
import { FieldRow } from './panelPrimitives';

const { Text, Paragraph } = Typography;

interface AudioSettingsTabProps {
  form: ReturnType<typeof Form.useForm>[0];
  /** Fired when the user edits an audio control (used to track a dirty panel). */
  onValuesChange?: () => void;
}

export const AudioSettingsTab: React.FC<AudioSettingsTabProps> = ({ form, onValuesChange }) => {
  const { token } = theme.useToken();
  const { showInfo } = useThemedMessage();
  const [isPlaying, setIsPlaying] = useState(false);
  const [audioBlocked, setAudioBlocked] = useState<boolean | null>(null);
  const [showPermissionAlert, setShowPermissionAlert] = useState(false);
  const [previewFailed, setPreviewFailed] = useState(false);

  // Check audio permission on mount
  useEffect(() => {
    checkAudioPermission().then(setAudioBlocked);
  }, []);

  const handlePreview = async () => {
    const chime = form.getFieldValue('chime');
    const volume = form.getFieldValue('volume');

    setIsPlaying(true);
    setShowPermissionAlert(false);
    try {
      await previewChimeSound(chime, volume);
      // If preview works, update permission status
      setAudioBlocked(false);
    } catch (_error) {
      setAudioBlocked(true);
      setPreviewFailed(true);
      setShowPermissionAlert(true);
    } finally {
      // Reset after a short delay (chimes are ~1-2 seconds)
      setTimeout(() => setIsPlaying(false), 2000);
    }
  };

  const handleEnableToggle = async (enabled: boolean) => {
    if (enabled) {
      // Check permission when enabling
      const blocked = await checkAudioPermission();
      setAudioBlocked(blocked);
      if (blocked) {
        setPreviewFailed(false);
        setShowPermissionAlert(true);
      } else {
        showInfo(uiText('Audio notifications enabled. Use the preview button to test.'));
      }
    } else {
      setShowPermissionAlert(false);
    }
  };

  return (
    <div>
      <div style={{ marginBottom: 16 }}>
        <Text strong style={{ fontSize: token.fontSizeLG }}>
          {uiText('Task completion chimes')}
        </Text>
        <Paragraph type="secondary" style={{ marginTop: 8, marginBottom: 0 }}>
          {uiText('Play a sound when an agent task finishes, so you can move on while it works.')}
        </Paragraph>
      </div>

      {/* Browser Permission Alert */}
      {showPermissionAlert && audioBlocked && (
        <Alert
          type="warning"
          showIcon
          icon={<InfoCircleOutlined />}
          title={
            previewFailed
              ? uiText(
                  "Couldn't play the sound, because your browser may be blocking it. Follow the steps below."
                )
              : uiText('Your browser may block sounds. Use Preview to check.')
          }
          description={
            <div>
              <p style={{ marginBottom: 8 }}>{uiText('To allow sounds:')}</p>
              <ol style={{ marginLeft: 16, marginBottom: 8 }}>
                <li>
                  {uiText('Click the')} <strong>{uiText('lock icon')}</strong> {uiText('(🔒) or')}{' '}
                  <strong>{uiText('site info icon')}</strong>{' '}
                  {uiText("in your browser's address bar")}
                </li>
                <li>
                  {uiText('Find')} <strong>{uiText('"Sound"')}</strong> {uiText('or')}{' '}
                  <strong>{uiText('"Autoplay"')}</strong> {uiText('permissions')}
                </li>
                <li>
                  {uiText('Change the setting to')} <strong>{uiText('"Allow"')}</strong>
                </li>
                <li>{uiText('Refresh the page and click the Preview button again')}</li>
              </ol>
              <p style={{ marginBottom: 0, fontSize: token.fontSizeSM, opacity: 0.8 }}>
                <strong>Chrome/Edge:</strong>{' '}
                {uiText('Click lock icon → Site settings → Sound → Allow')}
                <br />
                <strong>{uiText('Firefox:')}</strong>{' '}
                {uiText('Click lock icon → Permissions → Autoplay → Allow Audio and Video')}
                <br />
                <strong>{uiText('Safari:')}</strong>{' '}
                {uiText('Safari → Settings for this Website → Auto-Play → Allow All Auto-Play')}
              </p>
            </div>
          }
          closable={{ onClose: () => setShowPermissionAlert(false) }}
          style={{ marginBottom: 16 }}
        />
      )}

      {/* Values are seeded by the parent modal's shared-form hydration. */}
      <Form form={form} layout="vertical" onValuesChange={onValuesChange}>
        <FieldRow label={uiText('Enable chimes')} name="enabled" valuePropName="checked">
          <Switch onChange={handleEnableToggle} />
        </FieldRow>

        <Form.Item noStyle shouldUpdate={(prev, curr) => prev.enabled !== curr.enabled}>
          {() => (
            <FieldRow label={uiText('Volume')}>
              <Form.Item name="volume" noStyle>
                <Slider
                  min={0}
                  max={1}
                  step={0.1}
                  disabled={!form.getFieldValue('enabled')}
                  tooltip={{ formatter: (value) => `${Math.round((value || 0) * 100)}%` }}
                  style={{ maxWidth: 360 }}
                />
              </Form.Item>
            </FieldRow>
          )}
        </Form.Item>

        <Form.Item noStyle shouldUpdate={(prev, curr) => prev.enabled !== curr.enabled}>
          {() => {
            const enabled = form.getFieldValue('enabled');
            return (
              <FieldRow label={uiText('Chime sound')}>
                <Space.Compact style={{ width: '100%', maxWidth: 360 }}>
                  <Form.Item name="chime" noStyle>
                    <Select
                      style={{ flex: 1 }}
                      disabled={!enabled}
                      options={getAvailableChimes()
                        .map((chime) => ({
                          label: getChimeDisplayName(chime),
                          value: chime,
                        }))
                        .sort((a, b) => a.label.localeCompare(b.label))}
                    />
                  </Form.Item>
                  <Button
                    icon={<PlayCircleOutlined />}
                    onClick={handlePreview}
                    disabled={!enabled || isPlaying}
                    loading={isPlaying}
                  >
                    {uiText('Preview')}
                  </Button>
                </Space.Compact>
              </FieldRow>
            );
          }}
        </Form.Item>

        <Form.Item noStyle shouldUpdate={(prev, curr) => prev.enabled !== curr.enabled}>
          {() => (
            <FieldRow
              label={uiText('Only play for tasks longer than')}
              tooltip={uiText(
                'Set to 0 to always play. Chimes never play for tasks you stop manually.'
              )}
            >
              <Form.Item name="minDurationSeconds" noStyle>
                <InputNumber
                  min={MIN_DURATION_MIN}
                  max={MIN_DURATION_MAX}
                  step={1}
                  suffix={uiText('seconds')}
                  disabled={!form.getFieldValue('enabled')}
                  style={{ width: 220 }}
                />
              </Form.Item>
            </FieldRow>
          )}
        </Form.Item>
      </Form>

      <Card type="inner" size="small">
        <Text type="secondary">
          <strong>{uiText('Note:')}</strong>{' '}
          {uiText(
            'chimes only play for tasks that complete naturally (finished or failed), not for tasks you manually stop. Click Preview to confirm your browser allows audio playback.'
          )}
        </Text>
      </Card>
    </div>
  );
};
