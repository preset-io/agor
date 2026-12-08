'use client';

import { type ReactNode, useState } from 'react';
import { createPortal } from 'react-dom';
import { HubSpotMeetingModal } from '../HubSpotMeetingModal';

/** Opens the HubSpot meeting scheduler; the modal is portaled out of its section's styles. */
export function DemoButton({
  className,
  placement,
  children,
}: {
  className?: string;
  /** Reported with the scheduler events, e.g. `landing-hero` (lib/meetingTracking.ts). */
  placement: string;
  children: ReactNode;
}) {
  const [isOpen, setIsOpen] = useState(false);
  return (
    <>
      <button type="button" className={className} onClick={() => setIsOpen(true)}>
        {children}
      </button>
      {isOpen &&
        createPortal(
          <HubSpotMeetingModal isOpen placement={placement} onClose={() => setIsOpen(false)} />,
          document.body
        )}
    </>
  );
}
