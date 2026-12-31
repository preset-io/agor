import type { AgorClient, Branch } from '@agor-live/client';
import { Form, Radio } from 'antd';
import { useState } from 'react';
import { teammateLabel } from '@/utils/teammateLabels';
import { uiText } from '../../i18n';
import { BranchSelect } from './BranchSelect';
import { GatewayNameInput } from './GatewayNameInput';

/** Creation-only presentation. Both modes still submit a target_branch_id. */
export function GatewayTargetFields({
  client,
  channelTypeLabel,
}: {
  client: AgorClient | null;
  channelTypeLabel: string;
}) {
  const form = Form.useFormInstance();
  const targetKind = Form.useWatch('target_kind', form) ?? 'teammate';
  const teammatesOnly = targetKind === 'teammate';
  const targetId = Form.useWatch('target_branch_id', form);
  const [selectedBranch, setSelectedBranch] = useState<Branch>();
  const targetName =
    selectedBranch && selectedBranch.branch_id === targetId
      ? teammatesOnly
        ? teammateLabel(selectedBranch)
        : selectedBranch.name || selectedBranch.ref || selectedBranch.branch_id
      : undefined;

  return (
    <>
      <Form.Item label={uiText('Route messages to')} name="target_kind" initialValue="teammate">
        <Radio.Group
          name="gateway-target-kind"
          aria-label={uiText('Route messages to')}
          onChange={() => {
            // Never silently carry a branch into the other mode. setFieldValue
            // also clears validation errors belonging to the previous choice.
            form.setFieldValue('target_branch_id', undefined);
          }}
          options={[
            { value: 'teammate', label: uiText('AI Teammate') },
            { value: 'branch', label: uiText('Specific branch') },
          ]}
        />
      </Form.Item>
      <Form.Item
        name="target_branch_id"
        rules={[
          {
            required: true,
            message: teammatesOnly
              ? uiText('Please select an AI Teammate')
              : uiText('Please select a target branch'),
          },
        ]}
      >
        <BranchSelect
          key={targetKind}
          aria-label={teammatesOnly ? uiText('AI Teammate') : uiText('Target Branch')}
          client={client}
          teammatesOnly={teammatesOnly}
          onChange={(_id, branch) => setSelectedBranch(branch)}
          emptyText={
            teammatesOnly
              ? uiText(
                  'No AI Teammates available. Create a teammate first, or choose Specific branch.'
                )
              : undefined
          }
          placeholder={teammatesOnly ? uiText('Select an AI Teammate') : uiText('Select a branch')}
        />
      </Form.Item>
      <Form.Item
        label={uiText('Channel name')}
        required={false}
        name="name"
        hidden={!targetId}
        rules={
          targetId
            ? [{ required: true, whitespace: true, message: uiText('Please enter a channel name') }]
            : []
        }
      >
        <GatewayNameInput
          targetName={targetName}
          channelTypeLabel={channelTypeLabel}
          onSuggest={(name) => form.setFieldValue('name', name)}
        />
      </Form.Item>
    </>
  );
}
