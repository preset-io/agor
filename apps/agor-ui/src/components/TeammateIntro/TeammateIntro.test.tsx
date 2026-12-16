import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { isTeammateIntroSession, teammateIntroContext } from '../../utils/teammateIntro';
import { TeammateIntro } from './TeammateIntro';

afterEach(cleanup);

describe('TeammateIntro', () => {
  it('introduces the teammate, the three facts and the first jobs', () => {
    const onPickJob = vi.fn();
    render(
      <TeammateIntro
        name="Pip"
        emoji="🦊"
        userFirstName="Kasia"
        aiConnected
        onPickJob={onPickJob}
      />
    );
    expect(
      screen.getByText(
        "Hey Kasia 👋 I'm Pip, your new teammate. I take work off your plate, for you and your team."
      )
    ).toBeInTheDocument();
    expect(screen.getByText('I only use your tools when you say so.')).toBeInTheDocument();
    expect(
      screen.getByText("What's one thing on your list I could take off your plate?")
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Write my Monday update' }));
    expect(onPickJob).toHaveBeenCalledWith(
      "Can you write my Monday update from last week's notes?"
    );
  });

  it('shows the teammate working while its setup turn runs', () => {
    const { rerender } = render(<TeammateIntro name="Pip" aiConnected working />);
    expect(screen.getByRole('status')).toHaveTextContent('Working…');
    rerender(<TeammateIntro name="Pip" aiConnected working={false} />);
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('offers no jobs once one is handed over', () => {
    render(<TeammateIntro name="Pip" aiConnected />);
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('says it needs an AI when none is connected', () => {
    render(<TeammateIntro name="Pip" userFirstName="Kasia" aiConnected={false} />);
    expect(
      screen.getByText(
        "I need an AI to think with before I can start. Connect one and I'll pick up right here."
      )
    ).toBeInTheDocument();
    expect(screen.queryByText(/A few things to know/)).toBeNull();
  });

  it('marks only intro sessions', () => {
    expect(isTeammateIntroSession({ custom_context: teammateIntroContext() })).toBe(true);
    expect(isTeammateIntroSession({ custom_context: {} })).toBe(false);
    expect(isTeammateIntroSession({})).toBe(false);
  });
});
