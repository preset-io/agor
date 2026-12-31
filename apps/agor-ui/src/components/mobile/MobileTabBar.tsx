import {
  AppstoreOutlined,
  EditOutlined,
  HomeOutlined,
  MenuOutlined,
  ShopOutlined,
} from '@ant-design/icons';
import { Badge, Button, Flex, theme } from 'antd';
import { uiText } from '../../i18n';
import { MOBILE_TOUCH_TARGET as TOUCH_TARGET } from '../../utils/deviceDetection';
import { glassSurfaceStyle } from '../GlassSurface/glassStyles';

export type MobileTab = 'home' | 'board' | 'ask' | 'marketplace' | 'more';

export interface MobileTabBarProps {
  activeTab: MobileTab | null;
  onSelect: (tab: MobileTab) => void;
  /** Home's "need you" count (0 hides the badge). */
  homeBadge?: number;
  /** Unread comments and mentions, shown on More (0 hides the badge). */
  moreBadge?: number;
  /** Ask is creating a session; the action shows it and refuses a repeated tap. */
  askPending?: boolean;
}

interface TabDef {
  key: Exclude<MobileTab, 'ask'>;
  label: string;
  icon: React.ReactNode;
  badge?: number;
}

/**
 * Full-width bottom tab bar (thumb zone), docked under the shell content: Home . Board . [Ask primary assistant]
 * . Marketplace . More. Icon-only: the active destination is marked by a rounded
 * highlight behind its icon plus colorPrimary (not text), so no label can wrap.
 * Ask is the flat solid-teal center action. Safe-area aware; every tab keeps an
 * aria-label and the active one aria-current so names are still announced.
 */
export const MobileTabBar: React.FC<MobileTabBarProps> = ({
  activeTab,
  onSelect,
  homeBadge,
  moreBadge,
  askPending,
}) => {
  const { token } = theme.useToken();

  const leftTabs: TabDef[] = [
    { key: 'home', label: uiText('Home'), icon: <HomeOutlined />, badge: homeBadge },
    { key: 'board', label: uiText('Board'), icon: <AppstoreOutlined /> },
  ];
  const rightTabs: TabDef[] = [
    { key: 'marketplace', label: uiText('Marketplace'), icon: <ShopOutlined /> },
    { key: 'more', label: uiText('More'), icon: <MenuOutlined />, badge: moreBadge },
  ];

  const renderTab = (tab: TabDef) => {
    const active = activeTab === tab.key;
    return (
      <button
        key={tab.key}
        type="button"
        aria-label={tab.label}
        aria-current={active ? 'page' : undefined}
        onClick={() => onSelect(tab.key)}
        style={{
          // Icon-only: every slot is an equal-width tap target (>=44px), so no
          // label can wrap or unbalance the row. Screen readers still get the
          // name via aria-label + aria-current.
          flex: 1,
          minWidth: TOUCH_TARGET,
          minHeight: TOUCH_TARGET,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          padding: 0,
          border: 'none',
          background: 'transparent',
          cursor: 'pointer',
        }}
      >
        {/* Badge rides the icon corner. */}
        <Badge count={tab.badge ?? 0} size="small" offset={[2, -2]}>
          {/* Fixed rounded-square highlight behind the active icon (icon-sized,
              not label-width) so the active state reads without any text. */}
          <span
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              width: token.controlHeightLG,
              height: token.controlHeightLG,
              borderRadius: token.borderRadius,
              background: active ? token.colorPrimaryBg : 'transparent',
              color: active ? token.colorPrimary : token.colorTextSecondary,
              fontSize: token.fontSizeHeading5,
              lineHeight: 1,
            }}
          >
            {tab.icon}
          </span>
        </Badge>
      </button>
    );
  };

  return (
    <nav
      aria-label={uiText('Primary')}
      style={{
        flexShrink: 0,
        ...glassSurfaceStyle(token, 0.8),
        borderTop: `${token.lineWidth}px solid ${token.colorBorderSecondary}`,
        paddingInline: token.paddingXS,
        paddingTop: token.paddingXXS,
        paddingBottom: `calc(${token.paddingXXS}px + env(safe-area-inset-bottom))`,
      }}
    >
      <Flex align="center" style={{ minHeight: TOUCH_TARGET + token.paddingXS }}>
        {leftTabs.map(renderTab)}

        <div
          style={{
            flex: 1,
            minWidth: 0,
            display: 'flex',
            justifyContent: 'center',
            alignItems: 'center',
          }}
        >
          {/* Variant B: a flat solid-teal compose button that sits flush in the
              bar (no lift, no shadow). The fill marks it as the primary action. */}
          <Button
            type="primary"
            shape="circle"
            aria-label={uiText('Ask your primary assistant')}
            onClick={() => onSelect('ask')}
            loading={askPending}
            icon={<EditOutlined style={{ color: token.colorTextLightSolid }} />}
            style={{
              width: TOUCH_TARGET,
              height: TOUCH_TARGET,
              boxShadow: 'none',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
            }}
          />
        </div>

        {rightTabs.map(renderTab)}
      </Flex>
    </nav>
  );
};
