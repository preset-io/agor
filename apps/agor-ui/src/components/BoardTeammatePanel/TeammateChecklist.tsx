import type { Branch, Session } from '@agor-live/client';
import type React from 'react';
import { useUserLocalStorage } from '../../hooks/useUserLocalStorage';
import { agorStore, shallow, useStoreWithEqualityFn } from '../../store/agorStore';
import { teammateLabel } from '../../utils/teammateLabels';
import { OnboardingCard, type OnboardingStep } from '../HomePage/OnboardingCard';

/**
 * "Get <name> ready": the teammate's first steps. It ticks itself from what
 * the board already shows and never asks for anything; × hides it for this
 * person and teammate.
 */
export const TeammateChecklist: React.FC<{
  teammate: Branch;
  sessions: Session[];
  userId: string | undefined;
}> = ({ teammate, sessions, userId }) => {
  const [hidden, setHidden] = useUserLocalStorage<boolean>(
    userId,
    `teammate-checklist:hidden:${teammate.branch_id}`,
    false
  );
  const connected = useStoreWithEqualityFn(
    agorStore,
    (s) => ({ tool: s.mcpServerById.size > 0, slack: s.gatewayChannelById.size > 0 }),
    shallow
  );
  // A turn ran, so an AI is connected; a second turn (or conversation) is a job handed over.
  const turns = sessions.reduce((sum, session) => sum + (session.tasks?.length ?? 0), 0);
  const steps: OnboardingStep[] = [
    { id: 'name', label: 'Name your teammate', done: true },
    { id: 'ai', label: 'Connect AI', done: turns > 0 },
    { id: 'job', label: 'Hand over a first job', done: turns > 1 },
    { id: 'tool', label: 'Connect a tool', hint: 'when a job needs one', done: connected.tool },
    {
      id: 'slack',
      label: 'Add to Slack',
      hint: 'so your team can ask too',
      done: connected.slack,
    },
  ];
  if (hidden || steps.every((step) => step.done)) return null;
  return (
    <OnboardingCard
      title={`Get ${teammateLabel(teammate)} ready`}
      steps={steps}
      dismiss="close"
      onDismiss={() => setHidden(true)}
    />
  );
};
