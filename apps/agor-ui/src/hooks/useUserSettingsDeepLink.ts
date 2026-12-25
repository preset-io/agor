import { USER_SETTINGS_QUERY_PARAM } from '@agor/core/utils/url';
import { useEffect, useState } from 'react';
import { useHref, useNavigate } from 'react-router-dom';

const MAX_PANEL_LENGTH = 64;

/** The User Settings panel a `?user_settings=` link asks for, or null. */
export function readUserSettingsDeepLink(search: string): string | null {
  const value = new URLSearchParams(search).get(USER_SETTINGS_QUERY_PARAM)?.trim();
  return value && value.length <= MAX_PANEL_LENGTH ? value : null;
}

function readInitialUserSettingsDeepLink(): string | null {
  return typeof window === 'undefined' ? null : readUserSettingsDeepLink(window.location.search);
}

/** The `?user_settings=` panel captured at mount; kept in the URL until sign-in so `return_to` carries it. */
export function useUserSettingsDeepLink(authenticated: boolean): string | null {
  const [panel] = useState(readInitialUserSettingsDeepLink);
  const navigate = useNavigate();
  const basePrefix = useHref('/').replace(/\/$/, '');
  useEffect(() => {
    if (!authenticated || panel === null) return;
    // Rebuild from the live address so earlier raw history edits (the launch code) are not undone.
    const url = new URL(window.location.href);
    if (!url.searchParams.has(USER_SETTINGS_QUERY_PARAM)) return;
    if (basePrefix && url.pathname !== basePrefix && !url.pathname.startsWith(`${basePrefix}/`)) {
      return;
    }
    url.searchParams.delete(USER_SETTINGS_QUERY_PARAM);
    const pathname = url.pathname.slice(basePrefix.length) || '/';
    navigate(
      { pathname, search: url.search, hash: url.hash },
      { replace: true, state: window.history.state?.usr }
    );
  }, [authenticated, panel, basePrefix, navigate]);
  return panel;
}
