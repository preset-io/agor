import { extractSlugFromUrl } from '@agor-live/client';
import type { FormInstance, RadioChangeEvent } from 'antd';
import { Form, Input, Radio, Typography } from 'antd';
import { extractSlugFromPath } from '@/utils/repoSlug';
import { uiText } from '../../i18n';
import { FIELD_WIDTHS } from '../SettingsModal/panelPrimitives';
import { RepoCleanupPolicyFields } from './RepoCleanupPolicyFields';

export interface RepoFormFieldsProps {
  form: FormInstance;
  canConfigureCleanup?: boolean;
  mode: 'create' | 'edit';
  repoMode: 'remote' | 'local';
  onRepoModeChange: (e: RadioChangeEvent) => void;
}

/**
 * Shared repo form fields used in both the CreateDialog RepoTab
 * and the SettingsModal ReposTable create/edit modal.
 *
 * Renders: Repository Type radio, URL/Path input, Slug, Default Branch.
 * Does NOT render a <Form> wrapper — the parent owns the form instance.
 */
export const RepoFormFields: React.FC<RepoFormFieldsProps> = ({
  form,
  canConfigureCleanup = false,
  mode,
  repoMode,
  onRepoModeChange,
}) => {
  const isEditing = mode === 'edit';
  const isLocal = repoMode === 'local';

  const handleUrlChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const url = e.target.value;
    if (!url) return;
    try {
      const slug = extractSlugFromUrl(url);
      if (slug) form.setFieldsValue({ slug });
    } catch {
      // Partial/invalid URL while typing — leave slug untouched.
    }
  };

  const handlePathChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const path = e.target.value;
    if (path) {
      const slug = extractSlugFromPath(path);
      if (slug) form.setFieldsValue({ slug });
    }
  };

  return (
    <>
      <Form.Item label={uiText('Repository Type')}>
        <Radio.Group
          value={repoMode}
          onChange={onRepoModeChange}
          disabled={isEditing}
          buttonStyle="solid"
        >
          <Radio.Button value="remote">{uiText('Remote (clone)')}</Radio.Button>
          <Radio.Button value="local">{uiText('Local (existing)')}</Radio.Button>
        </Radio.Group>
      </Form.Item>

      {!isEditing && !isLocal && (
        <Form.Item
          label={uiText('Repository URL')}
          name="url"
          rules={[
            { required: true, message: uiText('Please enter a git repository URL') },
            {
              pattern:
                /^((ssh:\/\/)?git@[\w.-]+(:\d+)?[:/][\w./-]+|https?:\/\/[\w.-]+(:\d+)?\/[\w./-]+)$/,
              message: uiText('Please enter a valid git URL'),
            },
          ]}
          tooltip={uiText('HTTPS or SSH URL (e.g., git@github.com:org/repo.git)')}
          style={FIELD_WIDTHS.medium}
        >
          <Input
            placeholder="https://github.com/apache/superset.git"
            onChange={handleUrlChange}
            autoFocus
          />
        </Form.Item>
      )}

      {!isEditing && isLocal && (
        <Form.Item
          label={uiText('Local Repository Path')}
          name="path"
          rules={[{ required: true, message: uiText('Please enter an absolute path') }]}
          tooltip={uiText('Absolute path on this machine (supports ~/ expansion)')}
          style={FIELD_WIDTHS.medium}
        >
          <Input placeholder="~/code/my-app" onChange={handlePathChange} autoFocus />
        </Form.Item>
      )}

      <Form.Item
        label={uiText('Repository Slug')}
        name="slug"
        rules={[
          { required: !isLocal || isEditing, message: uiText('Please enter a slug') },
          {
            pattern: /^[a-zA-Z0-9._-]+\/[a-zA-Z0-9._-]+$/,
            message: uiText('Slug must be in org/repo format'),
          },
        ]}
        tooltip={
          isLocal
            ? uiText('Provide org/repo format (e.g., local/myapp)')
            : uiText('Auto-detected from URL (editable)')
        }
        style={FIELD_WIDTHS.short}
      >
        <Input placeholder="apache/superset" disabled={isEditing} />
      </Form.Item>

      {!isLocal && (
        <Form.Item
          label={uiText('Default Branch')}
          name="default_branch"
          rules={[{ required: true, message: uiText('Please enter the default branch') }]}
          tooltip={uiText('The main branch to base new branches on')}
          style={FIELD_WIDTHS.short}
        >
          <Input placeholder="main" />
        </Form.Item>
      )}

      {isEditing && canConfigureCleanup && <RepoCleanupPolicyFields />}

      {!isEditing && (
        <Typography.Text type="secondary" style={{ fontSize: 12 }}>
          {isLocal
            ? uiText('Link an existing git clone on this machine.')
            : uiText('The repository will be cloned to the server.')}
        </Typography.Text>
      )}
    </>
  );
};
