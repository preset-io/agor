import { renderHook } from '@testing-library/react';
import { createElement } from 'react';
import { BrowserRouter, useLocation } from 'react-router-dom';
import { afterEach, describe, expect, it } from 'vitest';
import { readUserSettingsDeepLink, useUserSettingsDeepLink } from './useUserSettingsDeepLink';

describe('readUserSettingsDeepLink', () => {
  it('reads the requested panel alongside other parameters', () => {
    expect(readUserSettingsDeepLink('?board=b1&user_settings=codex')).toBe('codex');
    expect(readUserSettingsDeepLink('?user_settings=%20gemini%20')).toBe('gemini');
  });

  it('ignores a missing, empty, or overlong value', () => {
    expect(readUserSettingsDeepLink('?board=b1')).toBeNull();
    expect(readUserSettingsDeepLink('?user_settings=')).toBeNull();
    expect(readUserSettingsDeepLink(`?user_settings=${'x'.repeat(65)}`)).toBeNull();
  });
});

describe('useUserSettingsDeepLink', () => {
  afterEach(() => window.history.replaceState({}, '', '/ui/'));

  function renderDeepLink(authenticated: boolean) {
    let routerLocation: ReturnType<typeof useLocation> | undefined;
    const hook = renderHook(
      ({ authenticated: signedIn }) => {
        routerLocation = useLocation();
        return useUserSettingsDeepLink(signedIn);
      },
      {
        initialProps: { authenticated },
        wrapper: ({ children }) => createElement(BrowserRouter, { basename: '/ui' }, children),
      }
    );
    return { ...hook, location: () => routerLocation };
  }

  it('keeps the parameter for the sign-in round trip and removes it once signed in', () => {
    window.history.replaceState(
      { usr: { from: 'k1' }, key: 'k1', idx: 0 },
      '',
      '/ui/w/0193abcd/?user_settings=codex&board=b1#panel'
    );
    const { result, rerender, location } = renderDeepLink(false);
    expect(result.current).toBe('codex');
    expect(window.location.search).toBe('?user_settings=codex&board=b1');

    rerender({ authenticated: true });
    expect(result.current).toBe('codex');
    expect(window.location.pathname).toBe('/ui/w/0193abcd/');
    expect(window.location.search).toBe('?board=b1');
    expect(window.location.hash).toBe('#panel');
    expect(window.history.state).toMatchObject({ usr: { from: 'k1' }, idx: 0 });
    expect(location()).toMatchObject({
      pathname: '/w/0193abcd/',
      search: '?board=b1',
      hash: '#panel',
      state: { from: 'k1' },
    });
  });

  it('does not restore a parameter another owner already removed from the live address', () => {
    window.history.replaceState({}, '', '/ui/?user_settings=codex&launch_code=one-time');
    const { rerender, location } = renderDeepLink(false);
    window.history.replaceState(window.history.state, '', '/ui/?user_settings=codex');

    rerender({ authenticated: true });
    expect(window.location.search).toBe('');
    expect(location()?.search).toBe('');
  });
});
