/**
 * Reusable Branch Form Fields
 *
 * Shared form fields for creating branches in both:
 * - NewSessionModal (create session with new branch)
 * - BranchesTable (create standalone branch)
 */

import type { Board, Repo } from '@agor-live/client';
import {
  Checkbox,
  Form,
  Input,
  InputNumber,
  Radio,
  Select,
  Space,
  Tooltip,
  Typography,
} from 'antd';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useAgorStore } from '@/store/agorStore';
import { selectBranchById } from '@/store/selectors';
import {
  BRANCH_STORAGE_MODES,
  type BranchStorageConfig,
  type BranchStorageMode,
  getStorageModeLabel,
  resolveUiBranchStorageConfig,
} from '@/utils/branchStorage';
import { mapToArray } from '@/utils/mapHelpers';
import { uiText } from '../../i18n';
import { boardSelectFilter, boardSelectOptions } from '../BoardTile';

/**
 * Default depth pre-filled into the "Depth" input when the user selects
 * Branch storage. A small positive number is the right default: shallow
 * clones drop a lot of disk overhead with negligible UX cost for typical
 * feature branches. The user can clear the field for a full clone or set
 * a different positive integer.
 */
const DEFAULT_CLONE_DEPTH = 100;

export interface BranchFormFieldsProps {
  repoById: Map<string, Repo>;
  boardById?: Map<string, Board>;
  selectedRepoId: string | null;
  onRepoChange: (repoId: string) => void;
  defaultBranch: string;
  /** Field name prefix (e.g., 'newBranch_' for NewSessionModal) */
  fieldPrefix?: string;
  /** Show URL fields for issue/PR tracking */
  showUrlFields?: boolean;
  /** Show board selector */
  showBoardSelector?: boolean;
  /** Require a board selection when the selector is shown */
  requireBoard?: boolean;
  /** Callback when form values change */
  onFormChange?: () => void;
  /** Controlled checkbox state */
  useSameBranchName?: boolean;
  /** Callback when checkbox changes */
  onUseSameBranchNameChange?: (checked: boolean) => void;
  /** Resolved server branch storage policy from /health features.branchStorage. */
  branchStorageConfig?: BranchStorageConfig;
}

export const BranchFormFields: React.FC<BranchFormFieldsProps> = ({
  repoById,
  boardById = new Map(),
  selectedRepoId,
  onRepoChange,
  defaultBranch,
  fieldPrefix = '',
  showUrlFields = false,
  showBoardSelector = false,
  requireBoard = false,
  onFormChange,
  useSameBranchName: controlledUseSameBranchName,
  onUseSameBranchNameChange,
  branchStorageConfig,
}) => {
  const [internalUseSameBranchName, setInternalUseSameBranchName] = useState(true);
  const [refType, setRefType] = useState<'branch' | 'tag'>('branch');
  const branchById = useAgorStore(selectBranchById);

  // Use controlled or internal state
  const useSameBranchName = controlledUseSameBranchName ?? internalUseSameBranchName;
  const setUseSameBranchName = onUseSameBranchNameChange ?? setInternalUseSameBranchName;

  const form = Form.useFormInstance();
  const storageFieldName = `${fieldPrefix}storage_mode`;
  const {
    defaultMode: defaultStorageMode,
    allowedModes: allowedStorageModes,
    allowShallowClones,
  } = useMemo(() => resolveUiBranchStorageConfig(branchStorageConfig), [branchStorageConfig]);
  const previousDefaultStorageMode = useRef<BranchStorageMode | undefined>(undefined);

  useEffect(() => {
    const current = form.getFieldValue(storageFieldName) as BranchStorageMode | undefined;
    const previousDefault = previousDefaultStorageMode.current;
    if (
      !current ||
      !allowedStorageModes.includes(current) ||
      (previousDefault !== undefined &&
        current === previousDefault &&
        current !== defaultStorageMode)
    ) {
      form.setFieldValue(storageFieldName, defaultStorageMode);
    }
    previousDefaultStorageMode.current = defaultStorageMode;
  }, [allowedStorageModes, defaultStorageMode, form, storageFieldName]);

  useEffect(() => {
    if (!allowShallowClones) {
      form.setFieldValue(`${fieldPrefix}clone_depth`, undefined);
    }
  }, [allowShallowClones, fieldPrefix, form]);

  const handleCheckboxChange = (checked: boolean) => {
    setUseSameBranchName(checked);
    // Clear branch name field when checkbox is checked
    if (checked) {
      form.setFieldValue(`${fieldPrefix}branchName`, undefined);
    }
    onFormChange?.();
  };

  return (
    <>
      <Form.Item
        name={`${fieldPrefix}repoId`}
        label={uiText('Repository')}
        rules={[{ required: true, message: uiText('Please select a repository') }]}
        validateTrigger={['onBlur', 'onChange']}
      >
        <Select
          placeholder={uiText('Select repository...')}
          showSearch
          filterOption={(input, option) =>
            String(option?.label ?? '')
              .toLowerCase()
              .includes(input.toLowerCase())
          }
          options={mapToArray(repoById)
            .sort((a, b) => (a.name || a.slug).localeCompare(b.name || b.slug))
            .map((repo: Repo) => ({
              value: repo.repo_id,
              label: repo.name || repo.slug,
            }))}
          onChange={onRepoChange}
        />
      </Form.Item>

      {showBoardSelector && (
        <Form.Item
          name={`${fieldPrefix}boardId`}
          label={uiText('Board')}
          tooltip={uiText(
            "Branches are created on a board and align with that board's default permissions"
          )}
          rules={
            requireBoard
              ? [{ required: true, message: uiText('Please select a board') }]
              : undefined
          }
          validateTrigger={['onBlur', 'onChange']}
        >
          <Select
            placeholder={uiText('Select board...')}
            allowClear={!requireBoard}
            showSearch
            filterOption={boardSelectFilter}
            options={boardSelectOptions(mapToArray(boardById), branchById)}
            onChange={onFormChange}
          />
        </Form.Item>
      )}

      <Form.Item name={`${fieldPrefix}refType`} label={uiText('Source Type')} initialValue="branch">
        <Radio.Group
          onChange={(e) => {
            setRefType(e.target.value);
            // Clear sourceBranch when switching to tag
            if (e.target.value === 'tag') {
              form.setFieldValue(`${fieldPrefix}sourceBranch`, undefined);
            } else {
              form.setFieldValue(`${fieldPrefix}sourceBranch`, defaultBranch);
            }
            onFormChange?.();
          }}
        >
          <Radio value="branch">{uiText('Branch')}</Radio>
          <Radio value="tag">{uiText('Tag')}</Radio>
        </Radio.Group>
      </Form.Item>

      <Form.Item
        name={`${fieldPrefix}sourceBranch`}
        label={refType === 'branch' ? uiText('Source Branch') : uiText('Source Tag')}
        rules={[
          {
            required: true,
            message: uiText(
              refType === 'tag' ? 'Please enter source tag' : 'Please enter source branch'
            ),
          },
        ]}
        validateTrigger={['onBlur', 'onChange']}
        tooltip={uiText(
          refType === 'tag'
            ? 'tag to use as base for the new branch'
            : 'branch to use as base for the new branch'
        )}
        initialValue={defaultBranch}
      >
        <Input placeholder={refType === 'branch' ? defaultBranch : 'v1.0.0'} />
      </Form.Item>

      <Form.Item
        name={`${fieldPrefix}name`}
        label={uiText('Branch Name')}
        rules={[
          { required: true, message: uiText('Please enter a branch name') },
          {
            pattern: /^[a-z0-9-]+$/,
            message: uiText('Only lowercase letters, numbers, and hyphens allowed'),
          },
        ]}
        validateTrigger={['onBlur', 'onChange']}
        tooltip={uiText("URL-friendly name (e.g., 'feat-auth', 'fix-cors')")}
      >
        <Input placeholder="feat-auth" autoFocus />
      </Form.Item>

      <Form.Item>
        <Checkbox
          checked={useSameBranchName}
          onChange={(e) => handleCheckboxChange(e.target.checked)}
        >
          {refType === 'tag'
            ? uiText('Use the same name for the git branch (new branch from tag)')
            : uiText('Use the same name for the git branch')}
        </Checkbox>
      </Form.Item>

      {!useSameBranchName && (
        <Form.Item
          name={`${fieldPrefix}branchName`}
          label={uiText('Git Branch Name')}
          rules={[{ required: true, message: uiText('Please enter a git branch name') }]}
          validateTrigger={['onBlur', 'onChange']}
        >
          <Input placeholder="feature/auth" />
        </Form.Item>
      )}

      <Form.Item
        name={storageFieldName}
        label={uiText('Storage')}
        initialValue={defaultStorageMode}
        tooltip={
          uiText('How the branch is materialised on disk. ') +
          uiText('"Worktree" uses git\'s native shared-base model (legacy default). ') +
          uiText('"Clone" gives this branch its own .git/ directory via a real ') +
          uiText('git clone — credentials and config are isolated from sibling branches.')
        }
        extra={
          allowedStorageModes.length === 1
            ? uiText(
                '{0} is the only storage mode enabled on this Agor instance. Administrators configure this with execution.branch_storage.allowed_modes.',
                getStorageModeLabel(allowedStorageModes[0])
              )
            : uiText('Default on this Agor instance: {0}.', getStorageModeLabel(defaultStorageMode))
        }
      >
        <Radio.Group onChange={() => onFormChange?.()}>
          {BRANCH_STORAGE_MODES.map((mode) => {
            const disabled = !allowedStorageModes.includes(mode);
            const defaultSuffix = mode === defaultStorageMode ? ' (default)' : '';
            const label = `${getStorageModeLabel(mode)}${defaultSuffix}`;
            return (
              <Tooltip
                key={mode}
                title={
                  disabled
                    ? uiText(
                        '{0} storage is disabled on this Agor instance by execution.branch_storage.allowed_modes.',
                        getStorageModeLabel(mode)
                      )
                    : undefined
                }
              >
                <span>
                  <Radio value={mode} disabled={disabled}>
                    {label}
                  </Radio>
                </span>
              </Tooltip>
            );
          })}
        </Radio.Group>
      </Form.Item>

      {/*
        Depth input: only visible when "Clone" is selected. Pre-fills with
        DEFAULT_CLONE_DEPTH on render so the common shallow case is one click
        away; clearing the field means "full clone" (no --depth flag). Uses
        `shouldUpdate` so the parent form only re-renders this branch when
        the storage_mode field actually changes.
      */}
      <Form.Item
        shouldUpdate={(prev, curr) =>
          prev[`${fieldPrefix}storage_mode`] !== curr[`${fieldPrefix}storage_mode`]
        }
        noStyle
      >
        {({ getFieldValue }) =>
          getFieldValue(`${fieldPrefix}storage_mode`) === 'clone' ? (
            <Form.Item
              name={`${fieldPrefix}clone_depth`}
              label={uiText('Depth')}
              initialValue={allowShallowClones ? DEFAULT_CLONE_DEPTH : undefined}
              tooltip={
                allowShallowClones
                  ? uiText('Number of commits to keep (`git clone --depth N`). ') +
                    uiText('Defaults to 100 — usually plenty for a feature branch. ') +
                    uiText('Leave empty for a full clone with complete history.')
                  : uiText(
                      'Full clone history is required by execution.branch_storage.allow_shallow_clones.'
                    )
              }
              extra={
                allowShallowClones
                  ? undefined
                  : uiText('Full clone history is required on this Agor instance.')
              }
              rules={[
                {
                  validator: (_rule, value) => {
                    // Empty / null → full clone (handled at submit time).
                    if (value === undefined || value === null || value === '') {
                      return Promise.resolve();
                    }
                    if (Number.isInteger(value) && value > 0) {
                      return Promise.resolve();
                    }
                    return Promise.reject(
                      new Error(
                        uiText('Depth must be a positive integer, or empty for a full clone')
                      )
                    );
                  },
                },
              ]}
            >
              <InputNumber
                min={1}
                placeholder={allowShallowClones ? '100' : uiText('Full clone')}
                disabled={!allowShallowClones}
                style={{ width: 160 }}
                onChange={() => onFormChange?.()}
              />
            </Form.Item>
          ) : null
        }
      </Form.Item>

      {showUrlFields && (
        <Space orientation="vertical" style={{ width: '100%' }}>
          <Form.Item
            name={`${fieldPrefix}issue_url`}
            label={uiText('Issue URL (optional)')}
            rules={[
              {
                type: 'url',
                message: uiText('Please enter a valid URL'),
              },
            ]}
            validateTrigger={['onBlur', 'onChange']}
          >
            <Input placeholder="https://github.com/org/repo/issues/123" />
          </Form.Item>

          <Form.Item
            name={`${fieldPrefix}pull_request_url`}
            label={uiText('Pull Request URL (optional)')}
            rules={[
              {
                type: 'url',
                message: uiText('Please enter a valid URL'),
              },
            ]}
            validateTrigger={['onBlur', 'onChange']}
          >
            <Input placeholder="https://github.com/org/repo/pull/123" />
          </Form.Item>
        </Space>
      )}

      <Typography.Paragraph type="secondary" style={{ marginTop: 16 }}>
        <strong>{uiText('What will happen:')}</strong>
        <br />
        {uiText('• Fetch latest from origin')}
        <br />
        {uiText('• Create new branch')}{' '}
        <Typography.Text code>{useSameBranchName ? '<name>' : '<git-branch-name>'}</Typography.Text>{' '}
        {uiText(refType === 'tag' ? 'based on tag' : 'based on branch')}{' '}
        <Typography.Text code>
          {form.getFieldValue(`${fieldPrefix}sourceBranch`) ||
            (refType === 'tag' ? '<tag-name>' : defaultBranch)}
        </Typography.Text>
        <br />
        {uiText('• Branch location:')}{' '}
        <Typography.Text code>
          ~/.agor/worktrees/{'<repo>'}/<Typography.Text italic>{'<name>'}</Typography.Text>
        </Typography.Text>
      </Typography.Paragraph>
    </>
  );
};

// Export helper hook to get the branch name from form values
export const useBranchBranchName = (fieldPrefix = '') => {
  const form = Form.useFormInstance();
  const [useSameBranchName, setUseSameBranchName] = useState(true);

  const getBranchName = () => {
    const values = form.getFieldsValue();
    const name = values[`${fieldPrefix}name`];
    const branchName = values[`${fieldPrefix}branchName`];
    return useSameBranchName ? name : branchName;
  };

  return { useSameBranchName, setUseSameBranchName, getBranchName };
};
