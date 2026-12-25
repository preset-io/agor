import { Callout } from 'nextra/components';
import { SETUP_OFFER, type SetupOfferPlacement } from '../lib/setupOffer';
import { SetupHelpLink } from './SetupHelpLink';

/**
 * Docs callout for the free setup-call offer. The copy lives in
 * lib/setupOffer.ts, and the callout renders nothing once the offer ends.
 */
export function SetupOfferCallout({ placement }: { placement: SetupOfferPlacement }) {
  if (!SETUP_OFFER.active) return null;
  const { before, after } = SETUP_OFFER.callouts[placement];
  return (
    <Callout type="info">
      {before}
      <SetupHelpLink placement={placement}>
        <strong>{SETUP_OFFER.calloutLink}</strong>
      </SetupHelpLink>
      {after}
    </Callout>
  );
}
