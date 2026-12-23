'use client';

import { type ReactNode, useState } from 'react';
import { createPortal } from 'react-dom';
import { HubSpotMeetingModal } from '../HubSpotMeetingModal';

/** Opens the HubSpot meeting scheduler; the modal is portaled out of its section's styles. */
export function DemoButton({
  className,
  title,
  showIntro,
  children,
}: {
  className?: string;
  /** Modal title; defaults to "Book a demo". */
  title?: string;
  /** Show the setup-offer line above the calendar. */
  showIntro?: boolean;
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
          <HubSpotMeetingModal
            isOpen
            title={title}
            showIntro={showIntro}
            onClose={() => setIsOpen(false)}
          />,
          document.body
        )}
    </>
  );
}
