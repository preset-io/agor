# Onboarding Design

House rules for the first-run wizard
([`OnboardingWizard.tsx`](../../apps/agor-ui/src/components/OnboardingWizard/OnboardingWizard.tsx))
and the teammate's first chat. Read this before changing either.

## Flow: Teammate, AI, then the chat

**Teammate → AI → Setting up → the teammate's chat.** No goal, role or persona questions, no
template gallery, no tools wall: Agor can't guess which tools a user has, so tools are connected
when a job needs one, with the teammate's help. Legacy `preferences.onboarding.goals` and `persona`
stay untouched: no migration, never read.

## Teammate step

- "Hi {first name}, meet {name}" over a line saying what the teammate does. Name input with three
  suggested names as chips; a Look row of six emoji; one hint line that both can change later.
- Continue needs a name. Nothing is created until setting up starts.

## AI step

- "Connect your AI": provider as a `Segmented`, a "Connect with" method picker only when the
  provider has more than one, the key input with a note on where it is kept.
- "Connect and test" checks the connection before going on. Never open a chat with a broken AI: a
  failure stays on the AI step as a plain sentence with a next step, never a raw error.
- "Set up later" is the only skip; it never leaves a merely highlighted provider behind.

## Setting up

- Starts by itself on entering the step: "Setting up {name}…" with rotating tips
  (`OnboardingSetupTips`; every tip is a feature that exists today), then "{name} is ready".
- Branch creation is silent (no "Branch created" toast). The teammate's branch is
  `private-<name>-<user suffix>` so two people keeping a suggested name don't collide.

## The first chat

- The teammate's board opens with the conversation alone (`TEAMMATE_BOARD_TAB_ORDER`, Chat first).
- **The setup prompt is never shown.** Onboarding (and the create-teammate dialog) mark the first
  session with `custom_context.teammate_intro` (`utils/teammateIntro.ts`). Its first turn is the
  setup prompt, hidden from the transcript, not stored as the session description, and written to
  set up silently: no greeting, no questions, no waiting for input.
- **The first messages are written into the product** (`TeammateIntro`) and show at once: the
  intro, three facts, "What's one thing on your list I could take off your plate?" and three first
  jobs. A pick sends it as the person's first job; the jobs go once one is handed over. While the
  setup turn runs, a "Working…" line sits under them.
- Ask for a job before any connection; when a job needs a tool, offer one at a time.

## Skipped AI

- The session is still created, but its setup prompt is kept aside (localStorage, per person and
  session), never in the composer.
- The chat shows "No AI connected yet. {name} can't start work until you connect one." with
  Connect AI, the intro's "I need an AI to think with…" variant, and a disabled composer
  ("Connect an AI to start").
- Connect AI reopens the wizard's AI step alone (`connectOnly`). Once connected, the still-empty
  session switches to that provider and the kept setup prompt goes out as the hidden first turn.
- The app-wide banner keeps its generic "{tool} isn't connected." nudge for other surfaces.

## Copy

The product noun is **teammate**. Plain, second person, sentence case, no em dashes in UI copy.
The voice source is the KB doc `marketing/messaging-and-positioning.md`.
