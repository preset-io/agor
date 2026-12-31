import { uiText } from './index';

// Keep the authentication layer's error contract independent of display language.
export const LAUNCH_SIGN_IN_FAILURE =
  'Launch sign-in failed. The one-time launch code may have expired or already been used.';

export function loginErrorText(error: string): string {
  switch (error) {
    case LAUNCH_SIGN_IN_FAILURE:
    case 'Invalid login':
    case 'Invalid email or password':
    case 'Invalid credentials':
      return uiText(error);
    default:
      return error;
  }
}
