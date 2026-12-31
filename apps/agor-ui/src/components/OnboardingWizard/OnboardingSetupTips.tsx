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
import { uiText } from '../../i18n';

const FILE_ACCESS_NOTE = uiText(
  'Under the filesystem sandbox or delegated execution, they also need file access.'
);

/** Shown while completion runs. `name` is mid-sentence, `Name` starts a sentence. */
const SETUP_TIPS = [
  {
    icon: SlackOutlined,
    title: uiText('Chat in Slack'),
    line: (name: string) =>
      uiText(
        'Connect a Slack channel and give your team Collaborator access to {0} so they can ask for help right there. {1}',
        name,
        FILE_ACCESS_NOTE
      ),
  },
  {
    icon: BarChartOutlined,
    title: uiText('Build live apps and charts'),
    line: (_: string, Name: string) =>
      uiText(
        'Ask for a dashboard, a prototype or a report. {0} builds it as an artifact on your board.',
        Name
      ),
  },
  {
    icon: FieldTimeOutlined,
    title: uiText('Put work on repeat'),
    line: (name: string) =>
      uiText('Schedule {0} to send a morning summary or check on things every day.', name),
  },
  {
    icon: ApiOutlined,
    title: uiText('Connect your tools'),
    line: (name: string) =>
      uiText('Ask {0} to help you connect GitHub, Notion and more from the Catalog.', name),
  },
  {
    icon: BookOutlined,
    title: uiText('No need to repeat yourself'),
    line: (_: string, Name: string) =>
      uiText('{0} saves notes and decisions to Knowledge and picks up where you left off.', Name),
  },
  {
    icon: TeamOutlined,
    title: uiText('Work as a team'),
    line: (name: string) =>
      uiText(
        'Share your board and give your team Collaborator access so they can work with {0}. {1}',
        name,
        FILE_ACCESS_NOTE
      ),
  },
];

export function OnboardingSetupTips({ teammateName }: { teammateName?: string }) {
  const { token } = theme.useToken();
  const reducedMotion = usePrefersReducedMotion();
  // Slick's pauseOnFocus ignores the dots, so pause while anything inside has focus.
  const [focused, setFocused] = useState(false);
  const name = teammateName || uiText('your teammate');
  const Name = teammateName || uiText('Your teammate');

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
