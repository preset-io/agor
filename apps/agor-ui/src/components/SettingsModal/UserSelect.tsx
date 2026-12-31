import type { DirectoryUser } from '@agor-live/client';
import { Select, type SelectProps } from 'antd';
import { uiText } from '../../i18n';

/** Searchable Agor-user picker used by the gateway channel forms. */
export const UserSelect: React.FC<
  SelectProps<string> & { userById: Map<string, DirectoryUser> }
> = ({ userById, placeholder = uiText('Select a user'), ...selectProps }) => (
  <Select {...selectProps} placeholder={placeholder} showSearch optionFilterProp="children">
    {Array.from(userById.values())
      .sort((a, b) =>
        (a.name || a.email || a.user_id).localeCompare(b.name || b.email || b.user_id)
      )
      .map((u) => (
        <Select.Option key={u.user_id} value={u.user_id}>
          {u.name || u.email || u.user_id}
        </Select.Option>
      ))}
  </Select>
);
