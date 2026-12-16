import {
  AppstoreOutlined,
  FileTextOutlined,
  FolderOutlined,
  UnorderedListOutlined,
} from '@ant-design/icons';
import { Badge, Button, Flex, Tooltip, theme } from 'antd';
import type React from 'react';

export type WorkPaneRailKey = 'board' | 'files' | 'preview' | 'sessions';

const RAIL_ITEMS: { key: WorkPaneRailKey; label: string; icon: React.ReactNode }[] = [
  { key: 'board', label: 'Board', icon: <AppstoreOutlined /> },
  { key: 'files', label: 'Files', icon: <FolderOutlined /> },
  { key: 'preview', label: 'Preview', icon: <FileTextOutlined /> },
  { key: 'sessions', label: 'Sessions', icon: <UnorderedListOutlined /> },
];

export const WORK_PANE_RAIL_WIDTH = 48;

interface WorkPaneRailProps {
  /** What changed since the pane closed, by rail item, with a line for the tooltip. */
  news: Partial<Record<WorkPaneRailKey, string>>;
  /** Preview is greyed out while nothing is open in the pane. */
  hasPreview: boolean;
  onOpen: (key: WorkPaneRailKey) => void;
}

/**
 * The closed work pane, on the right edge: Board, Files, Preview and Sessions,
 * each with a dot when something new arrived since it closed.
 */
export const WorkPaneRail: React.FC<WorkPaneRailProps> = ({ news, hasPreview, onOpen }) => {
  const { token } = theme.useToken();
  return (
    <nav aria-label="Work pane, closed" style={{ height: '100%' }}>
      <Flex
        vertical
        align="center"
        gap={token.marginXS}
        style={{
          width: WORK_PANE_RAIL_WIDTH,
          height: '100%',
          paddingTop: token.paddingSM,
          background: token.colorBgContainer,
          marginInlineStart: token.marginXS,
          borderRadius: token.borderRadiusLG,
          border: `${token.lineWidth}px ${token.lineType} ${token.colorBorderSecondary}`,
        }}
      >
        {RAIL_ITEMS.map((item) => {
          const news_ = news[item.key];
          // aria-disabled rather than `disabled`: the button keeps its tooltip and focus.
          const unavailable = item.key === 'preview' && !hasPreview;
          return (
            <Tooltip
              key={item.key}
              placement="left"
              title={
                news_ ? (
                  <>
                    {item.label}
                    <br />
                    {news_}
                  </>
                ) : unavailable ? (
                  'Preview: nothing open yet'
                ) : (
                  item.label
                )
              }
            >
              <Badge dot={!!news_} offset={[-6, 6]}>
                <Button
                  type="text"
                  aria-label={news_ ? `${item.label}, ${news_}` : item.label}
                  aria-disabled={unavailable || undefined}
                  icon={item.icon}
                  style={
                    unavailable
                      ? { color: token.colorTextDisabled, cursor: 'not-allowed' }
                      : undefined
                  }
                  onClick={() => {
                    if (!unavailable) onOpen(item.key);
                  }}
                />
              </Badge>
            </Tooltip>
          );
        })}
      </Flex>
    </nav>
  );
};
