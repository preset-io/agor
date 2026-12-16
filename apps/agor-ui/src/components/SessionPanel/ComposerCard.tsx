import { ConfigProvider, Flex, theme } from 'antd';
import React from 'react';
import { usePrefersReducedMotion } from '../../hooks/usePrefersReducedMotion';
import { glassSurfaceStyle } from '../GlassSurface/glassStyles';

/** Side room around the chat column's composer: 16px when narrow, 24px from about 480px. */
export const CHAT_COMPOSER_SIDE = 'clamp(16px, 5%, 24px)';

interface ComposerCardProps {
  /** The text field. */
  input: React.ReactNode;
  /** The row under it: "+", pins, chips, then the round send control at the end. */
  row: React.ReactNode;
  /** Whether the text field (not a row control) holds focus; phones lift the card for the keyboard. */
  onTextFocusChange?: (focused: boolean) => void;
}

/** The composer's one rounded card, shared by an open conversation and the empty chat. */
export const ComposerCard = React.forwardRef<HTMLDivElement, ComposerCardProps>(
  ({ input, row, onTextFocusChange }, ref) => {
    const { token } = theme.useToken();
    const reducedMotion = usePrefersReducedMotion();
    const [focused, setFocused] = React.useState(false);
    return (
      <div
        ref={ref}
        data-testid="composer-card"
        onFocus={(event) => {
          setFocused(true);
          onTextFocusChange?.(event.target instanceof HTMLTextAreaElement);
        }}
        onBlur={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
            setFocused(false);
            onTextFocusChange?.(false);
          }
        }}
        style={{
          ...glassSurfaceStyle(token, 0.7),
          display: 'flex',
          flexDirection: 'column',
          gap: token.sizeXXS,
          minWidth: 0,
          borderRadius: token.borderRadius * 2,
          borderWidth: token.lineWidth,
          borderStyle: token.lineType,
          borderColor: focused ? token.colorPrimary : token.colorBorder,
          boxShadow: focused
            ? `0 0 0 ${token.controlOutlineWidth}px ${token.controlOutline}`
            : undefined,
          padding: `${token.paddingXXS + 2}px ${token.paddingXXS + 2}px ${token.paddingXXS + 2}px ${token.paddingSM}px`,
          transition: reducedMotion ? undefined : `border-color ${token.motionDurationFast}`,
        }}
      >
        <Flex vertical gap={token.sizeXS} style={{ minWidth: 0 }}>
          {input}
        </Flex>
        {/* The row reads as secondary to the prompt: 12px, secondary text, full text on hover. */}
        <ConfigProvider
          theme={{
            components: {
              Button: {
                textTextColor: token.colorTextSecondary,
                textTextHoverColor: token.colorText,
                textTextActiveColor: token.colorText,
              },
            },
          }}
        >
          <Flex align="center" gap={token.sizeXXS} style={{ minWidth: 0 }}>
            {row}
          </Flex>
        </ConfigProvider>
      </div>
    );
  }
);
ComposerCard.displayName = 'ComposerCard';
