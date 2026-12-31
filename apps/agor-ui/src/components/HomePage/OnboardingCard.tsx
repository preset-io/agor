import { CheckOutlined } from '@ant-design/icons';
import { Button, Progress, Typography, theme } from 'antd';
import type React from 'react';
import { uiText } from '../../i18n';
import { glassCardStyle } from '../GlassSurface/glassStyles';
import { HomeLink } from './HomeSection';

const { Text } = Typography;

export interface OnboardingStep {
  id: string;
  label: string;
  done: boolean;
  cta: string;
  href?: string;
  onClick?: () => void;
}

interface OnboardingCardProps {
  steps: OnboardingStep[];
  onDismiss: () => void;
}

export const OnboardingCard: React.FC<OnboardingCardProps> = ({ steps, onDismiss }) => {
  const { token } = theme.useToken();
  const doneCount = steps.filter((s) => s.done).length;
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
          {uiText('Get started with Agor')}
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
      </div>

      {/* Steps */}
      <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
        {steps.map((step) => (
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
                textDecoration: step.done ? 'line-through' : 'none',
              }}
            >
              {step.label}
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
        ))}
      </div>

      {/* Footer */}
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
          {uiText("Don't show again")}
        </Button>
      </div>
    </div>
  );
};
