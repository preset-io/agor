import type { AgorClient } from '@agor-live/client';
import { DollarOutlined } from '@ant-design/icons';
import { Alert, Button, Descriptions, Popover, Space, Spin, Typography } from 'antd';
import { useState } from 'react';
import { useSessionUsage } from '../../hooks/useSessionUsage';
import { formatSessionCost, uiLocale, uiText } from '../../i18n';
import { Tag } from '../Tag';

export function SessionUsagePopover({
  client,
  sessionId,
  userId,
}: {
  client: AgorClient | null;
  sessionId: string;
  userId?: string;
}) {
  const [open, setOpen] = useState(false);
  const { usage, error, loading, retry } = useSessionUsage(client, sessionId, open, userId);
  return (
    <Popover
      trigger="click"
      open={open}
      onOpenChange={setOpen}
      title={uiText('Session usage')}
      content={
        !client ? (
          <Alert type="info" title={uiText('Connect to load session usage.')} />
        ) : loading ? (
          <Spin aria-label={uiText('Loading usage')} />
        ) : error ? (
          <Space orientation="vertical">
            <Alert type="error" title={error} />
            <Button size="small" onClick={retry}>
              {uiText('Retry')}
            </Button>
          </Space>
        ) : usage ? (
          <Space orientation="vertical">
            <Descriptions
              size="small"
              column={1}
              items={[
                {
                  key: 'cost',
                  label: uiText('Estimated cost'),
                  children: formatSessionCost(usage.cost),
                },
                {
                  key: 'total',
                  label: uiText('Total tokens'),
                  children: usage.total.toLocaleString(uiLocale),
                },
                {
                  key: 'input',
                  label: uiText('Input'),
                  children: usage.input.toLocaleString(uiLocale),
                },
                {
                  key: 'output',
                  label: uiText('Output'),
                  children: usage.output.toLocaleString(uiLocale),
                },
                {
                  key: 'read',
                  label: uiText('Cache read'),
                  children: usage.cacheRead.toLocaleString(uiLocale),
                },
                {
                  key: 'creation',
                  label: uiText('Cache creation'),
                  children: usage.cacheCreation.toLocaleString(uiLocale),
                },
              ]}
            />
            <Typography.Text type="secondary">
              {uiText('Snapshot at opening. Reopen to refresh.')}
            </Typography.Text>
          </Space>
        ) : null
      }
    >
      <Tag
        color="default"
        role="button"
        tabIndex={0}
        aria-label={uiText('Show session usage')}
        aria-expanded={open}
        title={uiText('Session usage')}
        style={{ cursor: 'pointer', height: 22, display: 'inline-flex', alignItems: 'center' }}
        onKeyDown={(event) => {
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            setOpen((value) => !value);
          }
        }}
      >
        <DollarOutlined />
      </Tag>
    </Popover>
  );
}
