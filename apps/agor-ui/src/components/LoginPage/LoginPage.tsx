/**
 * Login Page Component
 *
 * Beautiful authentication page with Ant Design components
 */

import { LockOutlined, MailOutlined } from '@ant-design/icons';
import { Alert, Button, Divider, Form, Input, Space, Typography, theme } from 'antd';
import { useState } from 'react';
import { uiText } from '../../i18n';
import { LanguagePicker } from '../../i18n/LanguagePicker';
import { LAUNCH_SIGN_IN_FAILURE, loginErrorText } from '../../i18n/login';
import { buildLaunchInitUrl } from '../../utils/launchInitUrl';
import { isDarkTheme } from '../../utils/theme';
import { BrandLogo } from '../BrandLogo';
import { BrandMark } from '../BrandMark';
import { GlassPanel } from '../GlassSurface/GlassPanel';
import { GradientBackdrop } from '../GradientBackdrop/GradientBackdrop';

const { Text } = Typography;

interface LoginPageProps {
  onLogin: (email: string, password: string) => Promise<boolean>;
  loading?: boolean;
  error?: string | null;
  externalLaunchLoginRedirectUrl?: string;
  externalLaunchReturnHostParam?: string;
  localLoginEnabled?: boolean;
}

export function LoginPage({
  onLogin,
  loading = false,
  error,
  externalLaunchLoginRedirectUrl,
  externalLaunchReturnHostParam,
  localLoginEnabled = true,
}: LoginPageProps) {
  const [form] = Form.useForm();
  const [submitting, setSubmitting] = useState(false);
  const [showLocalLogin, setShowLocalLogin] = useState(false);
  const { token } = theme.useToken();
  const useExternalLaunch = !!externalLaunchLoginRedirectUrl;
  const externalLaunchHref = externalLaunchLoginRedirectUrl
    ? buildLaunchInitUrl(externalLaunchLoginRedirectUrl, externalLaunchReturnHostParam)
    : undefined;
  const showLoginForm = localLoginEnabled && (!useExternalLaunch || showLocalLogin);
  const isLaunchError = error === LAUNCH_SIGN_IN_FAILURE;

  const handleSubmit = async (values: { email: string; password: string }) => {
    setSubmitting(true);
    try {
      await onLogin(values.email, values.password);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      style={{
        minHeight: '100dvh', // Dynamic viewport height for mobile
        width: '100%',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        background: token.colorBgLayout,
        padding: 'clamp(12px, 3vw, 24px)',
        boxSizing: 'border-box',
        position: 'relative',
        overflow: 'auto',
      }}
    >
      <GradientBackdrop />

      <GlassPanel
        surfaceAlpha={isDarkTheme(token) ? 0.68 : 0.82}
        highlights={{ intensity: 'subtle' }}
        style={{
          width: '100%',
          maxWidth: 420,
          borderRadius: token.borderRadiusLG,
          boxShadow: token.boxShadowSecondary,
          border: `1px solid ${token.colorBorderSecondary}`,
          zIndex: 1,
          margin: 'auto',
        }}
        variant="borderless"
      >
        {/* Header */}
        <Space orientation="vertical" size="large" style={{ width: '100%', marginBottom: 24 }}>
          <div style={{ textAlign: 'center' }}>
            <BrandMark size={72} style={{ margin: '0 auto 16px' }} />
            <div style={{ display: 'flex', justifyContent: 'center', marginBottom: 12 }}>
              <BrandLogo level={1} />
            </div>
            <div>
              <Text type="secondary">{uiText('Team command center for all things agentic')}</Text>
            </div>
            <Divider style={{ margin: '16px 0 0 0' }} />
          </div>
        </Space>

        <LanguagePicker />
        {/* Error Alert */}
        {error && (
          <Alert
            type="error"
            title={isLaunchError ? uiText('Launch sign-in failed') : uiText('Login Failed')}
            description={loginErrorText(error)}
            showIcon
            closable
            style={{ marginBottom: 24 }}
          />
        )}

        {useExternalLaunch && (
          <Space orientation="vertical" size="middle" style={{ width: '100%', marginBottom: 24 }}>
            {!error && <Alert type="info" title={uiText('Sign in to open Agor')} showIcon />}
            <Button
              type="primary"
              href={externalLaunchHref}
              block
              data-testid="external-launch-return"
            >
              {uiText('Sign in')}
            </Button>
            {localLoginEnabled && !showLocalLogin && (
              <Button type="link" block onClick={() => setShowLocalLogin(true)}>
                {uiText('Use local login instead')}
              </Button>
            )}
          </Space>
        )}

        {!localLoginEnabled && !useExternalLaunch && (
          <Alert
            type="info"
            title={uiText('Sign-in is managed by your workspace')}
            description={uiText('Open Agor from your workspace to start a new session.')}
            showIcon
          />
        )}

        {/* Login Form */}
        {showLoginForm && (
          <>
            {useExternalLaunch && (
              <Divider style={{ margin: '0 0 24px 0' }}>{uiText('Local login')}</Divider>
            )}
            <Form
              form={form}
              name="login"
              layout="vertical"
              onFinish={handleSubmit}
              autoComplete="off"
            >
              <Form.Item
                name="email"
                rules={[
                  { required: true, message: uiText('Please enter your email') },
                  { type: 'email', message: uiText('Please enter a valid email') },
                ]}
              >
                <Input
                  prefix={<MailOutlined style={{ color: token.colorTextQuaternary }} />}
                  placeholder={uiText('Email address')}
                  autoComplete="email"
                />
              </Form.Item>

              <Form.Item
                name="password"
                rules={[{ required: true, message: uiText('Please enter your password') }]}
              >
                <Input.Password
                  prefix={<LockOutlined style={{ color: token.colorTextQuaternary }} />}
                  placeholder={uiText('Password')}
                  autoComplete="current-password"
                />
              </Form.Item>

              <Form.Item style={{ marginBottom: 8 }}>
                <Button type="primary" htmlType="submit" loading={submitting || loading} block>
                  {uiText('Sign In')}
                </Button>
              </Form.Item>
            </Form>
          </>
        )}
      </GlassPanel>
    </div>
  );
}
