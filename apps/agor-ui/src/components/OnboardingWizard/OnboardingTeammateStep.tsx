// biome-ignore-all lint/plugin/noHardcodedColorLiteral: intentional dark-glass onboarding input treatment, matching the owning wizard surface
import { Button, Flex, Input, Typography, theme } from 'antd';
import { type Ref, useEffect, useState } from 'react';
import { usePrefersReducedMotion } from '../../hooks/usePrefersReducedMotion';
import { OnboardingTeammateHero } from './OnboardingTeammateHero';

const { Text, Title } = Typography;

/** Name suggestions; the first one is the default. */
export const TEAMMATE_NAME_PICKS = ['Pip', 'Juniper', 'Nova'] as const;
/** Looks; the first one is the default. */
export const TEAMMATE_LOOKS = ['🦊', '🐙', '🦉', '🐝', '🐧', '🌿'] as const;
export const DEFAULT_TEAMMATE_NAME = TEAMMATE_NAME_PICKS[0];
export const DEFAULT_TEAMMATE_EMOJI = TEAMMATE_LOOKS[0];

/** Example jobs shown under the heading, one at a time: "<Name> <job>". */
const EXAMPLE_JOBS = [
  'follows up with people after a meeting',
  'writes your Monday update from last week',
  'drafts replies for you to approve',
  'turns a messy doc into a one-page brief',
  'briefs you on a company before a call',
];
const TICKER_MS = 2300;

interface OnboardingTeammateStepProps {
  /** Signed-in user's first name for the heading. */
  firstName?: string;
  teammateName: string;
  onTeammateNameChange: (name: string) => void;
  teammateEmoji: string;
  onTeammateEmojiChange: (emoji: string) => void;
  headingRef: Ref<HTMLHeadingElement>;
}

/** Step 1: meet your teammate. Name and look only; no templates. */
export function OnboardingTeammateStep({
  firstName,
  teammateName,
  onTeammateNameChange,
  teammateEmoji,
  onTeammateEmojiChange,
  headingRef,
}: OnboardingTeammateStepProps) {
  const { token } = theme.useToken();
  const reducedMotion = usePrefersReducedMotion();
  const [jobIndex, setJobIndex] = useState(0);
  // Bumped on a deliberate pick so the hero replays its burst; typing does not.
  const [burst, setBurst] = useState(0);
  const name = teammateName.trim() || DEFAULT_TEAMMATE_NAME;

  useEffect(() => {
    if (reducedMotion) return;
    const timer = window.setInterval(
      () => setJobIndex((i) => (i + 1) % EXAMPLE_JOBS.length),
      TICKER_MS
    );
    return () => window.clearInterval(timer);
  }, [reducedMotion]);

  return (
    <Flex vertical style={{ textAlign: 'center' }}>
      <OnboardingTeammateHero emoji={teammateEmoji} burstKey={`${burst}`} />
      <div>
        <span
          style={{
            display: 'inline-block',
            color: token.colorPrimary,
            background: 'rgba(46,154,146,0.14)',
            border: '1px solid rgba(46,154,146,0.4)',
            borderRadius: 999,
            padding: '2px 12px',
            fontSize: token.fontSizeSM,
            fontWeight: 600,
            marginBottom: token.marginXS,
          }}
        >
          Your new teammate
        </span>
      </div>
      <Title
        ref={headingRef}
        data-step="workspace"
        level={3}
        tabIndex={-1}
        style={{ color: token.colorText, margin: 0, outline: 'none' }}
      >
        Hi {firstName || 'there'}, meet {name}
      </Title>
      <div
        aria-hidden="true"
        style={{ height: 24, marginTop: token.marginXXS, overflow: 'hidden' }}
      >
        <Text
          key={jobIndex}
          className="onb-step"
          style={{ color: token.colorTextSecondary, display: 'inline-block' }}
        >
          <Text strong style={{ color: token.colorText }}>
            {name}
          </Text>{' '}
          {EXAMPLE_JOBS[jobIndex]}
        </Text>
      </div>

      <div style={{ textAlign: 'left', marginTop: token.marginLG }}>
        <Text
          strong
          style={{ display: 'block', marginBottom: token.marginXS, color: token.colorText }}
        >
          Name
        </Text>
        <Flex gap={token.marginXS} wrap align="center">
          <Input
            aria-label="Teammate name"
            placeholder={DEFAULT_TEAMMATE_NAME}
            maxLength={24}
            value={teammateName}
            onChange={(event) => onTeammateNameChange(event.target.value)}
            style={{
              background: 'rgba(0,0,0,0.3)',
              borderColor: 'rgba(255,255,255,0.12)',
              flex: '1 1 160px',
              minWidth: 0,
            }}
          />
          {TEAMMATE_NAME_PICKS.map((pick) => {
            const on = teammateName.trim() === pick;
            return (
              <Button
                key={pick}
                shape="round"
                type={on ? 'primary' : 'default'}
                ghost={on}
                aria-pressed={on}
                onClick={() => {
                  onTeammateNameChange(pick);
                  setBurst((b) => b + 1);
                }}
              >
                {pick}
              </Button>
            );
          })}
        </Flex>

        <Text
          strong
          style={{
            display: 'block',
            marginTop: token.marginMD,
            marginBottom: token.marginXS,
            color: token.colorText,
          }}
        >
          Look
        </Text>
        <Flex gap={token.marginXS} wrap role="radiogroup" aria-label="Teammate look">
          {TEAMMATE_LOOKS.map((look) => {
            const on = teammateEmoji === look;
            return (
              <Button
                key={look}
                role="radio"
                aria-checked={on}
                aria-label={`Look ${look}`}
                onClick={() => {
                  onTeammateEmojiChange(look);
                  setBurst((b) => b + 1);
                }}
                style={{
                  width: 44,
                  height: 44,
                  fontSize: 22,
                  padding: 0,
                  background: on ? 'rgba(46,154,146,0.18)' : 'rgba(255,255,255,0.04)',
                  borderColor: on ? token.colorPrimary : 'rgba(255,255,255,0.14)',
                  boxShadow: on ? '0 0 0 3px rgba(46,154,146,0.25)' : undefined,
                }}
              >
                {look}
              </Button>
            );
          })}
        </Flex>

        <Text
          style={{
            display: 'block',
            marginTop: token.marginMD,
            color: token.colorTextTertiary,
            fontSize: token.fontSizeSM,
          }}
        >
          Name and look are just for you and your team. You can change both later.
        </Text>
      </div>
    </Flex>
  );
}
