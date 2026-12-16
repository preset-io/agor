import { CheckOutlined, CloseOutlined } from '@ant-design/icons';
import { Button, Progress, Tooltip, Typography, theme } from 'antd';
import type React from 'react';
import { glassCardStyle } from '../GlassSurface/glassStyles';
import { HomeLink } from './HomeSection';

const { Text } = Typography;

export interface OnboardingStep {
  id: string;
  label: string;
  done: boolean;
  cta?: string;
  /** A short line after the label while the step is open. */
  hint?: string;
  href?: string;
  onClick?: () => void;
}

interface OnboardingCardProps {
  steps: OnboardingStep[];
  onDismiss: () => void;
  /** Defaults to "Get started with Agor". */
  title?: string;
  /** `close` puts an × in the header (Hide checklist) instead of the footer link. */
  dismiss?: 'footer' | 'close';
}

export const OnboardingCard: React.FC<OnboardingCardProps> = ({
  steps,
  onDismiss,
  title = 'Get started with Agor',
  dismiss = 'footer',
}) => {
  const { token } = theme.useToken();
  const doneCount = steps.filter((s) => s.done).length;
  // The first open step is the one to do next.
  const nextId = steps.find((s) => !s.done)?.id;
  const percent = steps.length === 0 ? 0 : Math.round((doneCount / steps.length) * 100);

  return (
    <div
      style={{
        border: `${token.lineWidth}px ${token.lineType} ${token.colorBorderSecondary}`,
        borderRadius: token.borderRadiusLG,
        padding: '16px 20px',
        ...glassCardStyle(token, 0.3),
      }}
    >
      {/* Header row */}
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: 12,
          marginBottom: 12,
        }}
      >
        <Text strong style={{ fontSize: 14, flex: 1 }}>
          {title}
        </Text>
        <Text type="secondary" style={{ fontSize: 12, flexShrink: 0 }}>
          {doneCount}/{steps.length}
        </Text>
        <Progress
          percent={percent}
          showInfo={false}
          style={{ width: 60, margin: 0, flexShrink: 0 }}
          size="small"
          strokeColor={token.colorPrimary}
        />
        {dismiss === 'close' && (
          <Tooltip title="Hide checklist">
            <Button
              type="text"
              size="small"
              aria-label="Hide checklist"
              icon={<CloseOutlined />}
              onClick={onDismiss}
            />
          </Tooltip>
        )}
      </div>

      {/* Steps */}
      <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
        {steps.map((step) => {
          const next = step.id === nextId;
          return (
            <div key={step.id} style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
              {/* Check circle */}
              <span
                style={{
                  width: 16,
                  height: 16,
                  borderRadius: '50%',
                  flexShrink: 0,
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  background: step.done ? token.colorPrimary : 'transparent',
                  border: step.done ? 'none' : `1.5px solid ${token.colorBorder}`,
                }}
              >
                {step.done && (
                  <CheckOutlined style={{ fontSize: 9, color: token.colorTextLightSolid }} />
                )}
              </span>

              {/* Label */}
              <Text
                style={{
                  fontSize: 14,
                  flex: 1,
                  color: step.done ? token.colorTextTertiary : token.colorText,
                  fontWeight: next ? token.fontWeightStrong : undefined,
                  textDecoration: step.done ? 'line-through' : 'none',
                }}
              >
                {step.label}
                {step.hint && !step.done && (
                  <Text type="secondary" style={{ display: 'block', fontSize: 12 }}>
                    {step.hint}
                  </Text>
                )}
              </Text>

              {/* CTA (only when not done) */}
              {!step.done && (step.onClick || step.href) && (
                <HomeLink
                  href={step.onClick ? undefined : step.href}
                  onClick={step.onClick}
                  style={{ padding: 0, fontSize: 12, height: 'auto' }}
                >
                  {step.cta}
                </HomeLink>
              )}
            </div>
          );
        })}
      </div>

      {/* Footer */}
      {dismiss === 'footer' && (
        <div style={{ marginTop: 12 }}>
          <Button
            type="text"
            size="small"
            onClick={onDismiss}
            style={{
              padding: 0,
              fontSize: 12,
              color: token.colorTextQuaternary,
              height: 'auto',
            }}
          >
            Don't show again
          </Button>
        </div>
      )}
    </div>
  );
};
