import { Button, Flex, Typography, theme } from 'antd';
import type React from 'react';
import { TEAMMATE_INTRO_JOBS } from '../../utils/teammateIntro';

const FACTS = [
  { icon: '💻', text: "I work on my own computer, so I keep going while you're away." },
  { icon: '✋', text: 'I only use your tools when you say so.' },
  { icon: '🧠', text: 'I remember what you teach me, so you only explain things once.' },
];

interface TeammateIntroProps {
  name: string;
  emoji?: string;
  /** The person's first name, when known. */
  userFirstName?: string;
  /** Without an AI the teammate says so and offers no jobs. */
  aiConnected: boolean;
  /** Offered until the person hands over a first job. */
  onPickJob?: (prompt: string) => void;
}

/** One message from the teammate: its emoji beside the text. */
const TeammateMessage: React.FC<{ emoji?: string; children: React.ReactNode }> = ({
  emoji,
  children,
}) => {
  const { token } = theme.useToken();
  return (
    <Flex gap={token.marginSM} align="flex-start">
      <span aria-hidden style={{ fontSize: 20, lineHeight: '24px', width: 24, flexShrink: 0 }}>
        {emoji ?? '🤖'}
      </span>
      <div style={{ flex: 1, minWidth: 0, fontSize: token.fontSize, lineHeight: 1.6 }}>
        {children}
      </div>
    </Flex>
  );
};

/**
 * A new teammate's first messages, written into the product so they show at
 * once while the teammate sets itself up underneath.
 */
export const TeammateIntro: React.FC<TeammateIntroProps> = ({
  name,
  emoji,
  userFirstName,
  aiConnected,
  onPickJob,
}) => {
  const { token } = theme.useToken();
  const hey = userFirstName ? `Hey ${userFirstName}` : 'Hey';
  if (!aiConnected) {
    return (
      <Flex vertical gap={token.marginMD} style={{ padding: `${token.paddingSM}px 0` }}>
        <TeammateMessage emoji={emoji}>
          <Typography.Paragraph style={{ margin: 0 }}>
            {hey}, I'm {name}, your new teammate. I take work off your plate, for you and your team.
          </Typography.Paragraph>
          <Typography.Paragraph style={{ margin: `${token.marginXS}px 0 0` }}>
            I need an AI to think with before I can start. Connect one and I'll pick up right here.
          </Typography.Paragraph>
        </TeammateMessage>
      </Flex>
    );
  }
  return (
    <Flex vertical gap={token.marginMD} style={{ padding: `${token.paddingSM}px 0` }}>
      <TeammateMessage emoji={emoji}>
        <Typography.Paragraph style={{ margin: 0 }}>
          {hey} 👋 I'm {name}, your new teammate. I take work off your plate, for you and your team.
        </Typography.Paragraph>
      </TeammateMessage>
      <TeammateMessage emoji={emoji}>
        <Typography.Paragraph style={{ margin: `0 0 ${token.marginXS}px` }}>
          A few things to know about me:
        </Typography.Paragraph>
        <Flex
          vertical
          gap={token.marginXS}
          style={{
            display: 'inline-flex',
            padding: `${token.paddingSM}px ${token.padding}px`,
            borderRadius: token.borderRadiusLG,
            border: `${token.lineWidth}px ${token.lineType} ${token.colorBorderSecondary}`,
            background: token.colorFillQuaternary,
          }}
        >
          {FACTS.map((fact) => (
            <Flex key={fact.icon} gap={token.marginSM} align="baseline">
              <span aria-hidden>{fact.icon}</span>
              <Typography.Text type="secondary">{fact.text}</Typography.Text>
            </Flex>
          ))}
        </Flex>
      </TeammateMessage>
      <TeammateMessage emoji={emoji}>
        <Typography.Paragraph style={{ margin: 0 }}>
          What's one thing on your list I could take off your plate?
        </Typography.Paragraph>
      </TeammateMessage>
      {onPickJob && (
        <Flex wrap gap={token.marginXS} style={{ paddingInlineStart: 24 + token.marginSM }}>
          {TEAMMATE_INTRO_JOBS.map((job) => (
            <Button key={job.key} shape="round" onClick={() => onPickJob(job.prompt)}>
              {job.label}
            </Button>
          ))}
        </Flex>
      )}
    </Flex>
  );
};
