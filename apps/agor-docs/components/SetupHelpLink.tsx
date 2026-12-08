'use client';

import Link from 'next/link';
import type { ReactNode } from 'react';
import { trackEvent } from '../lib/analytics';

const SETUP_HELP_HREF = '/get-started-with-agor';

/**
 * Inline link to the free setup-help page for docs callouts, reported as a
 * nav_click with its placement (e.g. `docs-first-teammate`).
 */
export function SetupHelpLink({ placement, children }: { placement: string; children: ReactNode }) {
  return (
    <Link
      href={SETUP_HELP_HREF}
      onClick={() => trackEvent('nav_click', { target: SETUP_HELP_HREF, placement })}
    >
      {children}
    </Link>
  );
}
