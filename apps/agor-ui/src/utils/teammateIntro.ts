import type { Session, Task } from '@agor-live/client';
import { TEAMMATE_SETUP_PROMPT_HEADER } from './teammateBootstrapPrompt';

/**
 * Set in a teammate's first session's `custom_context` when onboarding creates
 * it. That session's first turn is the setup prompt, which the transcript
 * never shows; the product writes the teammate's first messages instead.
 */
export const TEAMMATE_INTRO_CONTEXT_KEY = 'teammate_intro';

export const teammateIntroContext = () => ({ [TEAMMATE_INTRO_CONTEXT_KEY]: true });

export const isTeammateIntroSession = (session: Pick<Session, 'custom_context'>) =>
  session.custom_context?.[TEAMMATE_INTRO_CONTEXT_KEY] === true;

/** The first jobs offered under the intro, and what picking one sends. */
export const TEAMMATE_INTRO_JOBS = [
  {
    key: 'webinar',
    label: "Follow up with everyone from last week's webinar",
    prompt:
      'Can you follow up with everyone who came to our webinar last Thursday? I keep putting it off.',
  },
  {
    key: 'monday',
    label: 'Write my Monday update',
    prompt: "Can you write my Monday update from last week's notes?",
  },
  {
    key: 'brief',
    label: 'Brief me on a competitor before a call',
    prompt: 'Can you brief me on a competitor before my next call?',
  },
] as const;

const pendingSetupKey = (ownerId: string, sessionId: string) =>
  `agor:user:${ownerId}:teammate-setup:${sessionId}`;

/**
 * Keeps a teammate's setup prompt, never shown, until an AI is connected and
 * it can be sent as the session's hidden first turn.
 */
export function stagePendingTeammateSetup(ownerId: string, sessionId: string, prompt: string) {
  try {
    localStorage.setItem(pendingSetupKey(ownerId, sessionId), prompt);
  } catch {
    // localStorage unavailable: the teammate starts without its setup prompt.
  }
}

export function readPendingTeammateSetup(ownerId: string, sessionId: string): string | null {
  try {
    return localStorage.getItem(pendingSetupKey(ownerId, sessionId));
  } catch {
    return null;
  }
}

export function clearPendingTeammateSetup(ownerId: string, sessionId: string) {
  try {
    localStorage.removeItem(pendingSetupKey(ownerId, sessionId));
  } catch {
    // nothing to clear
  }
}

/** A teammate's setup turn (the first one, or a retry): never shown in the transcript. */
export const isTeammateSetupTask = (task: Pick<Task, 'full_prompt'>) =>
  typeof task.full_prompt === 'string' && task.full_prompt.startsWith(TEAMMATE_SETUP_PROMPT_HEADER);
