import {
  type PasswordPolicyRequirements,
  SECURE_PASSWORD_POLICY_REQUIREMENTS,
} from '@agor/core/config/browser';
import type { FormItemProps } from 'antd';
import { uiText } from '../i18n';

export function passwordPolicyRequirements(
  advertised?: PasswordPolicyRequirements
): PasswordPolicyRequirements {
  return advertised ?? { ...SECURE_PASSWORD_POLICY_REQUIREMENTS };
}

export function passwordPolicyHelp(requirements: PasswordPolicyRequirements): string {
  return uiText(
    'Use at least {0} characters (maximum {1} UTF-8 bytes). Common passwords are rejected; spaces and all character types are allowed.',
    requirements.min_length,
    requirements.max_utf8_bytes
  );
}

export function passwordRules(
  advertised: PasswordPolicyRequirements | undefined,
  options: { required: boolean }
): NonNullable<FormItemProps['rules']> {
  const requirements = passwordPolicyRequirements(advertised);
  return [
    ...(options.required ? [{ required: true, message: uiText('Please enter a password') }] : []),
    {
      validator: async (_rule: unknown, value: unknown) => {
        if (!options.required && (value === undefined || value === '')) return;
        if (typeof value !== 'string' || value.length === 0) {
          throw new Error(uiText('Please enter a password'));
        }
        if (Array.from(value).length < requirements.min_length) {
          throw new Error(
            uiText('Password must be at least {0} characters', requirements.min_length)
          );
        }
        if (new TextEncoder().encode(value).byteLength > requirements.max_utf8_bytes) {
          throw new Error(
            uiText('Password must be at most {0} UTF-8 bytes', requirements.max_utf8_bytes)
          );
        }
      },
    },
  ];
}
