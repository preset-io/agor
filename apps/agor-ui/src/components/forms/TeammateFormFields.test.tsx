import type { Repo } from '@agor-live/client';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { Form } from 'antd';
import { vi } from 'vitest';
import { useTeammateForm } from '../../hooks/useTeammateForm';
import { TeammateFormFields } from './TeammateFormFields';

vi.mock('../EmojiPickerInput/AgorEmojiPickerInner', () => ({
  default: ({ onEmojiClick }: { onEmojiClick: (data: { emoji: string }) => void }) => (
    <button type="button" onClick={() => onEmojiClick({ emoji: '🐙' })}>
      Choose octopus
    </button>
  ),
}));

it('shows personas before Advanced and carries explicit selection; custom refs and Blank clear public source', async () => {
  const repo = {
    repo_id: 'private-repo',
    default_branch: 'trunk',
    remote_url: 'https://github.com/acme/agor-teammate-private.git',
  } as Repo;
  let fields: ReturnType<typeof useTeammateForm>;
  function Harness() {
    fields = useTeammateForm(repo);
    return (
      <Form
        form={fields.form}
        onFieldsChange={fields.validateForm}
        onValuesChange={fields.handleValuesChange}
      >
        <TeammateFormFields
          form={fields.form}
          repos={[repo]}
          frameworkRepo={repo}
          onTemplateChange={fields.handleTemplateChange}
          onDisplayNameChange={fields.handleDisplayNameChange}
          customRepoSelected={false}
          onCustomRepoChange={fields.setCustomRepoSelected}
        />
      </Form>
    );
  }
  render(<Harness />);
  expect(screen.getByText('Builder')).toBeInTheDocument();
  fireEvent.click(screen.getByText('Builder'));
  await waitFor(() =>
    expect(fields.form.getFieldsValue(true)).toMatchObject({
      templateId: 'builder',
      sourceBranch: 'template/builder',
      sourceRemoteUrl: 'https://github.com/preset-io/agor-teammate.git',
      emoji: '🛠️',
    })
  );
  await expect(
    fields!.form.validateFields(['templateId', 'sourceBranch', 'sourceRemoteUrl'])
  ).resolves.toMatchObject({
    templateId: 'builder',
    sourceBranch: 'template/builder',
    sourceRemoteUrl: 'https://github.com/preset-io/agor-teammate.git',
  });
  fireEvent.click(screen.getByLabelText('Choose emoji'));
  fireEvent.click(await screen.findByText('Choose octopus'));
  expect(screen.getByLabelText('Choose emoji')).toHaveTextContent('🐙');
  fireEvent.click(screen.getByText('Advanced Teammate Settings'));
  fireEvent.change(await screen.findByPlaceholderText('Public template default'), {
    target: { value: 'my-custom-ref' },
  });
  expect(fields!.form.getFieldsValue(true)).toMatchObject({
    templateId: null,
    sourceBranch: 'my-custom-ref',
    sourceRemoteUrl: undefined,
  });
  fireEvent.click(screen.getByText('Start from scratch'));
  await expect(
    fields!.form.validateFields(['templateId', 'emoji', 'sourceBranch'])
  ).resolves.toMatchObject({
    templateId: 'blank',
    sourceBranch: undefined,
    emoji: '🐙',
  });
  expect(fields!.form.getFieldValue('sourceRemoteUrl')).toBeUndefined();
});

it('shows the repository default branch as the source placeholder for a non-fork repo', async () => {
  const repo = {
    repo_id: 'own-repo',
    default_branch: 'trunk',
    remote_url: 'https://github.com/acme/handbook.git',
  } as Repo;
  function Harness() {
    const fields = useTeammateForm(repo);
    return (
      <Form form={fields.form}>
        <TeammateFormFields
          form={fields.form}
          repos={[repo]}
          frameworkRepo={repo}
          onTemplateChange={fields.handleTemplateChange}
          onDisplayNameChange={fields.handleDisplayNameChange}
          customRepoSelected={false}
          onCustomRepoChange={fields.setCustomRepoSelected}
        />
      </Form>
    );
  }
  render(<Harness />);
  fireEvent.click(screen.getByText('Advanced Teammate Settings'));
  expect(await screen.findByPlaceholderText('trunk')).toBeInTheDocument();
});
