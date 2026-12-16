import {
  ApiOutlined,
  BarChartOutlined,
  BookOutlined,
  FieldTimeOutlined,
  SlackOutlined,
  TeamOutlined,
} from '@ant-design/icons';
import { Card, Carousel, ConfigProvider, Flex, Typography, theme } from 'antd';
import { useState } from 'react';
import { usePrefersReducedMotion } from '../../hooks/usePrefersReducedMotion';

/** Shown while setup runs. `name` is mid-sentence, `Name` starts a sentence. */
const SETUP_TIPS = [
  {
    icon: BarChartOutlined,
    title: 'Build live apps and charts',
    line: () => 'Ask for a dashboard or a report. It shows up on your board.',
  },
  {
    icon: FieldTimeOutlined,
    title: 'Put work on repeat',
    line: () => 'Schedule a morning summary or a daily check.',
  },
  {
    icon: ApiOutlined,
    title: 'Connect your tools',
    line: () => 'Only when a job needs one. It tells you why first.',
  },
  {
    icon: BookOutlined,
    title: 'No need to repeat yourself',
    line: (_: string, Name: string) =>
      `${Name} saves notes and decisions and picks up where you left off.`,
  },
  {
    icon: TeamOutlined,
    title: 'Work as a team',
    line: (name: string) => `Share your board so your team can work with ${name} too.`,
  },
  {
    icon: SlackOutlined,
    title: 'Chat in Slack',
    line: (name: string) => `Add ${name} to a Slack channel so your team can ask there.`,
  },
];

export function OnboardingSetupTips({ teammateName }: { teammateName?: string }) {
  const { token } = theme.useToken();
  const reducedMotion = usePrefersReducedMotion();
  // Slick's pauseOnFocus ignores the dots, so pause while anything inside has focus.
  const [focused, setFocused] = useState(false);
  const name = teammateName || 'your teammate';
  const Name = teammateName || 'Your teammate';

  return (
    <Card
      size="small"
      style={{ maxWidth: 400, margin: `${token.marginLG}px auto 0`, textAlign: 'left' }}
      styles={{ body: { padding: `${token.paddingSM}px ${token.padding}px 0` } }}
    >
      {/* Carousel dots paint with colorBgContainer, invisible on a dark card. */}
      <ConfigProvider theme={{ components: { Carousel: { colorBgContainer: token.colorText } } }}>
        <div
          onFocus={() => setFocused(true)}
          onBlur={(event) => {
            if (!event.currentTarget.contains(event.relatedTarget)) setFocused(false);
          }}
        >
          <Carousel
            effect="fade"
            autoplay={!reducedMotion && !focused}
            autoplaySpeed={6000}
            speed={reducedMotion ? 0 : 500}
            pauseOnHover
            pauseOnDotsHover
          >
            {SETUP_TIPS.map(({ icon: Icon, title, line }) => (
              <div key={title}>
                <Flex
                  gap={token.marginSM}
                  align="flex-start"
                  style={{ paddingBottom: token.paddingXL }}
                >
                  <Icon
                    aria-hidden
                    style={{
                      fontSize: token.fontSizeLG,
                      color: token.colorPrimary,
                      // Center on the title's first line.
                      marginTop: (token.fontSize * token.lineHeight - token.fontSizeLG) / 2,
                    }}
                  />
                  <Flex vertical>
                    <Typography.Text strong>{title}</Typography.Text>
                    <Typography.Text type="secondary">{line(name, Name)}</Typography.Text>
                  </Flex>
                </Flex>
              </div>
            ))}
          </Carousel>
        </div>
      </ConfigProvider>
    </Card>
  );
}
