import {
  defaultsToPublicTeammateTemplate,
  isCanonicalTeammateFrameworkRepo,
  type Repo,
} from '@agor-live/client';
import { DownOutlined, InfoCircleOutlined, LoadingOutlined } from '@ant-design/icons';
import type { FormInstance } from 'antd';
import { Alert, Collapse, Form, Input, Select, Space, Tooltip, Typography, theme } from 'antd';
import type { TeammateGalleryCardId } from '@/utils/teammateTemplates';
import { uiText } from '../../i18n';
import { FormEmojiPickerInput } from '../EmojiPickerInput/EmojiPickerInput';
import { TeammateGallery } from '../TeammateGallery';

export interface TeammateFormFieldsProps {
  form: FormInstance;
  onTemplateChange: (id: TeammateGalleryCardId) => void;
  repos: Repo[];
  frameworkRepo: Repo | undefined;
  isCloning?: boolean;
  onDisplayNameChange: (e: React.ChangeEvent<HTMLInputElement>) => void;
  customRepoSelected: boolean;
  onCustomRepoChange: (selected: boolean) => void;
  /** Optional section inserted before the repo/branch advanced settings collapse. */
  extraBeforeAdvanced?: React.ReactNode;
  /** Board the teammate joins as primary; undefined creates a fresh board. */
  targetBoardName?: string;
}

/**
 * Shared teammate form fields used by the CreateDialog Teammate tab.
 *
 * Renders: Name + icon, teammate board advice Alert, Advanced collapse
 * (Framework Repository, Branch Name, Source Branch).
 * Does NOT render a <Form> wrapper — the parent owns the form instance.
 */
export const TeammateFormFields: React.FC<TeammateFormFieldsProps> = ({
  form,
  onTemplateChange,
  repos,
  frameworkRepo,
  isCloning,
  onDisplayNameChange,
  customRepoSelected,
  onCustomRepoChange,
  extraBeforeAdvanced,
  targetBoardName,
}) => {
  const { token } = theme.useToken();
  const repoId = Form.useWatch('repoId', form);
  const selectedRepo = repos.find((repo) => repo.repo_id === repoId) ?? frameworkRepo;
  const repoPlaceholder = frameworkRepo
    ? uiText('{0} (default)', frameworkRepo.name || frameworkRepo.slug)
    : isCloning
      ? uiText('Setting up framework repository...')
      : uiText('No framework repository found');

  return (
    <>
      <Form.Item
        label={uiText('Name')}
        required
        tooltip={uiText('Human-friendly name and icon for this AI teammate')}
      >
        <Space.Compact style={{ display: 'flex' }}>
          <FormEmojiPickerInput fieldName="emoji" defaultEmoji="🤖" />
          <Form.Item
            name="displayName"
            noStyle
            rules={[{ required: true, message: uiText('Please enter a name') }]}
          >
            <Input
              placeholder={uiText('e.g. PR Reviewer, Command Center')}
              autoFocus
              onChange={onDisplayNameChange}
              style={{ flex: 1 }}
            />
          </Form.Item>
        </Space.Compact>
      </Form.Item>

      <Form.Item name="templateId" label={uiText('Starter persona')}>
        <TeammateGallery onChange={onTemplateChange} value={null} />
      </Form.Item>
      <Form.Item name="sourceRemoteUrl" hidden>
        <Input />
      </Form.Item>
      {selectedRepo && isCanonicalTeammateFrameworkRepo(selectedRepo) && (
        <Typography.Paragraph type="secondary">
          {uiText(
            'Home files stay on this installation, without private backup. Memory lives in Knowledge.'
          )}
        </Typography.Paragraph>
      )}

      <Form.Item
        name="description"
        label={uiText('Description')}
        tooltip={uiText('What does this AI teammate do? Visible to other agents via MCP.')}
      >
        <Input.TextArea
          placeholder={uiText('e.g. Reviews PRs and provides feedback, Monitors CI/CD pipelines')}
          rows={2}
        />
      </Form.Item>

      <Alert
        type="info"
        showIcon={false}
        style={{ marginBottom: 16 }}
        title={
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            {targetBoardName !== undefined
              ? uiText(
                  'This AI teammate becomes the primary teammate of {0}.',
                  targetBoardName || uiText('this board')
                )
              : uiText(
                  "Each AI teammate gets a fresh board and becomes that board's primary teammate."
                )}
          </Typography.Text>
        }
      />

      {extraBeforeAdvanced}

      {isCloning && !frameworkRepo && (
        <Alert
          type="info"
          showIcon
          icon={<LoadingOutlined />}
          style={{ marginBottom: 16 }}
          title={uiText('Setting up framework repository')}
          description={
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              {uiText('Cloning preset-io/agor-teammate. This usually takes 10-30 seconds.')}
            </Typography.Text>
          }
        />
      )}

      <Collapse
        ghost
        size="small"
        destroyOnHidden={false}
        expandIcon={({ isActive }) => <DownOutlined rotate={isActive ? 180 : 0} />}
        items={[
          {
            key: 'advanced',
            forceRender: true,
            label: (
              <Space size={6}>
                <Typography.Text type="secondary">
                  {uiText('Advanced Teammate Settings')}
                </Typography.Text>
                <Tooltip
                  title={uiText(
                    'Teammates live in an Agor branch. These settings control the framework repository, branch name, and source branch used to create that teammate branch.'
                  )}
                >
                  <InfoCircleOutlined style={{ color: token.colorTextTertiary }} />
                </Tooltip>
              </Space>
            ),
            children: (
              <>
                <Form.Item name="repoId" label={uiText('Framework Repository')}>
                  <Select
                    placeholder={repoPlaceholder}
                    allowClear
                    showSearch
                    disabled={isCloning && !frameworkRepo}
                    filterOption={(input, option) =>
                      String(option?.label ?? '')
                        .toLowerCase()
                        .includes(input.toLowerCase())
                    }
                    options={[...repos]
                      .sort((a, b) => (a.name || a.slug).localeCompare(b.name || b.slug))
                      .map((repo: Repo) => ({
                        value: repo.repo_id,
                        label: `${repo.name || repo.slug}${repo.repo_id === frameworkRepo?.repo_id ? ' (default)' : ''}`,
                      }))}
                    onChange={(value) => {
                      onCustomRepoChange(!!value && value !== frameworkRepo?.repo_id);
                    }}
                    onClear={() => onCustomRepoChange(false)}
                  />
                </Form.Item>

                {customRepoSelected && (
                  <Alert
                    type="warning"
                    showIcon
                    icon={<InfoCircleOutlined />}
                    style={{ marginBottom: 16 }}
                    title={uiText('Custom repository selected')}
                    description={
                      <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                        {uiText(
                          'The repository should be preset-io/agor-teammate or a fork/derivative. It contains an OpenClaw-inspired agent framework adapted for Agor that your teammate needs to operate. Legacy agor-assistant forks are still detected.'
                        )}
                      </Typography.Text>
                    }
                  />
                )}

                <Form.Item
                  name="name"
                  label={uiText('Branch Name')}
                  rules={[
                    {
                      pattern: /^[a-z0-9-]+$/,
                      message: uiText('Only lowercase letters, numbers, and hyphens allowed'),
                    },
                  ]}
                  tooltip={uiText('Auto-generated from display name. Override if needed.')}
                >
                  <Input placeholder="private-my-teammate" />
                </Form.Item>

                <Form.Item name="sourceBranch" label={uiText('Source Branch')}>
                  <Input
                    placeholder={
                      selectedRepo && defaultsToPublicTeammateTemplate(selectedRepo)
                        ? uiText('Public template default')
                        : selectedRepo?.default_branch || uiText('Repository default')
                    }
                    onChange={() => {
                      form.setFieldsValue({ templateId: null, sourceRemoteUrl: undefined });
                    }}
                  />
                </Form.Item>
              </>
            ),
          },
        ]}
      />
    </>
  );
};
