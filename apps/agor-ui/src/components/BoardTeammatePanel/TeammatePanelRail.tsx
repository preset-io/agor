import { RightOutlined, RobotOutlined, SearchOutlined } from '@ant-design/icons';
import { Button, Flex, Tooltip, theme } from 'antd';
import type React from 'react';
import { memo } from 'react';
import type { BoardTeammatePanelTab } from './BoardTeammatePanel';

export interface TeammatePanelRailProps {
  onSelectTab: (tab: BoardTeammatePanelTab) => void;
  /** The primary teammate's emoji; a robot without one. */
  teammateEmoji?: string;
  teammateName?: string;
}

/**
 * The collapsed left panel: never hidden, just icons. The teammate, session
 * search, and a way to open the panel again.
 */
const TeammatePanelRailComponent: React.FC<TeammatePanelRailProps> = ({
  onSelectTab,
  teammateEmoji,
  teammateName,
}) => {
  const { token } = theme.useToken();
  const teammateLabel = teammateName ?? 'Teammate';
  return (
    <nav
      aria-label="Teammate panel, collapsed"
      style={{
        height: '100%',
        padding: token.paddingXS,
        // Collapsed there is no resize handle: 4px here plus the area's 4px keep the 8px gap.
        paddingInlineEnd: token.paddingXXS,
        background: token.colorBgLayout,
      }}
    >
      <Flex
        vertical
        align="center"
        gap={token.marginXS}
        style={{
          height: '100%',
          width: '100%',
          paddingTop: token.paddingSM,
          background: token.colorBgContainer,
          borderRadius: token.borderRadiusLG,
          border: `${token.lineWidth}px ${token.lineType} ${token.colorBorderSecondary}`,
        }}
      >
        <Tooltip title={teammateLabel} placement="right">
          <Button
            type="text"
            aria-label={teammateLabel}
            onClick={() => onSelectTab('teammate')}
            icon={
              teammateEmoji ? (
                <span style={{ fontSize: token.fontSizeXL, lineHeight: 1 }}>{teammateEmoji}</span>
              ) : (
                <RobotOutlined />
              )
            }
          />
        </Tooltip>
        <Tooltip title="Search sessions" placement="right">
          <Button
            type="text"
            aria-label="Search sessions"
            icon={<SearchOutlined />}
            onClick={() => onSelectTab('all-sessions')}
          />
        </Tooltip>
        <Tooltip title="Expand panel" placement="right">
          <Button
            type="text"
            size="small"
            aria-label="Expand panel"
            icon={<RightOutlined />}
            onClick={() => onSelectTab('teammate')}
          />
        </Tooltip>
      </Flex>
    </nav>
  );
};

export const TeammatePanelRail = memo(TeammatePanelRailComponent);

export default TeammatePanelRail;
