// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { PasscodeGate } from '../../src/client/components/PasscodeGate.js';
import { ApiError } from '../../src/client/lib/api.js';
import { QuizEditor, QuizEditorPage } from '../../src/client/pages/QuizEditor.js';
import type { QuizInput } from '../../src/domain/types.js';

describe('QuizEditor', () => {
  it('submits valid quiz payload with question options, correctIndex, and timeLimitSec without clientKey', async () => {
    const onSave = vi.fn<(input: QuizInput) => Promise<void>>().mockResolvedValue(undefined);
    render(<QuizEditor onSave={onSave} onCancel={() => {}} />);

    fireEvent.change(screen.getByLabelText(/quiz title/i), { target: { value: 'Friday Trivia' } });
    fireEvent.change(screen.getByLabelText(/question 1 prompt/i), { target: { value: 'Capital of Japan?' } });
    fireEvent.change(screen.getByLabelText(/question 1 option a/i), { target: { value: 'Seoul' } });
    fireEvent.change(screen.getByLabelText(/question 1 option b/i), { target: { value: 'Tokyo' } });
    fireEvent.click(screen.getByLabelText(/mark option b correct/i));
    fireEvent.click(screen.getByRole('button', { name: /save quiz/i }));

    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
    const submitted = onSave.mock.calls[0]![0];
    expect(submitted).toEqual({
      title: 'Friday Trivia',
      questions: [
        {
          prompt: 'Capital of Japan?',
          options: ['Seoul', 'Tokyo'],
          correctIndex: 1,
          timeLimitSec: 20,
        },
      ],
    });
    expect('clientKey' in submitted.questions[0]!).toBe(false);
  });

  it('adjusts correctIndex safely when removing options and enforces 2..4 option bounds', async () => {
    const onSave = vi.fn().mockResolvedValue(undefined);
    render(
      <QuizEditor
        initialQuiz={{
          title: 'Options Test',
          questions: [{ prompt: 'Pick C', options: ['One', 'Two', 'Three'], correctIndex: 2, timeLimitSec: 20 }],
        }}
        onSave={onSave}
        onCancel={() => {}}
      />,
    );

    // Add 4th option -> Add option button hides at 4
    fireEvent.click(screen.getByRole('button', { name: /add option/i }));
    expect(screen.queryByRole('button', { name: /add option/i })).toBeNull();
    fireEvent.change(screen.getByLabelText(/question 1 option d/i), { target: { value: 'Four' } });

    // Remove Option A (index 0) -> correctIndex 2 shifts down to 1
    fireEvent.click(screen.getByRole('button', { name: /remove option a from question 1/i }));
    fireEvent.click(screen.getByRole('button', { name: /save quiz/i }));

    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
    expect(onSave.mock.calls[0]![0].questions[0].correctIndex).toBe(1);

    // Now remove the currently selected correct option (Option B, index 1) -> resets correctIndex to 0
    fireEvent.click(screen.getByRole('button', { name: /remove option b from question 1/i }));
    // Only 2 options remain -> Remove buttons disabled
    expect(screen.getByRole('button', { name: /remove option a from question 1/i })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: /save quiz/i }));
    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(2));
    expect(onSave.mock.calls[1]![0].questions[0].correctIndex).toBe(0);
  });

  it('reorders questions with Move Up / Move Down while keeping typed values via stable clientKeys', async () => {
    const onSave = vi.fn().mockResolvedValue(undefined);
    render(
      <QuizEditor
        initialQuiz={{
          title: 'Order Quiz',
          questions: [
            { prompt: 'First', options: ['A1', 'B1'], correctIndex: 0, timeLimitSec: 15 },
            { prompt: '', options: ['A2', 'B2'], correctIndex: 1, timeLimitSec: 30 },
          ],
        }}
        onSave={onSave}
        onCancel={() => {}}
      />,
    );

    const q2Input = screen.getByLabelText(/question 2 prompt/i);
    fireEvent.change(q2Input, { target: { value: 'Typed Second' } });
    fireEvent.click(screen.getByRole('button', { name: /move question 2 up/i }));

    expect(screen.getByLabelText(/question 1 prompt/i)).toHaveValue('Typed Second');
    expect(screen.getByLabelText(/question 2 prompt/i)).toHaveValue('First');

    fireEvent.click(screen.getByRole('button', { name: /save quiz/i }));
    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
    expect(onSave.mock.calls[0]![0].questions.map((q: { prompt: string }) => q.prompt)).toEqual([
      'Typed Second',
      'First',
    ]);
  });

  it('marks field aria-invalid, focuses first invalid field, and shows error summary on Zod failure', async () => {
    const onSave = vi.fn();
    render(
      <QuizEditor
        initialQuiz={{
          title: 'Valid Title',
          questions: [
            { prompt: 'Q1', options: ['A', 'B'], correctIndex: 0, timeLimitSec: 20 },
            { prompt: 'Q2', options: ['', 'B2'], correctIndex: 0, timeLimitSec: 20 },
          ],
        }}
        onSave={onSave}
        onCancel={() => {}}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /save quiz/i }));
    expect(onSave).not.toHaveBeenCalled();

    const badOption = screen.getByLabelText(/question 2 option a/i);
    expect(badOption).toHaveAttribute('aria-invalid', 'true');
    expect(document.activeElement).toBe(badOption);
    expect(screen.getByText(/fix 1 problem before saving/i)).toBeInTheDocument();
  });

  it('preserves unsaved form state when 401 opens PasscodeGate overlay', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ passcodeRequired: false, authorized: true, publicBaseUrl: null }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );

    const onSave = vi.fn().mockImplementation(async () => {
      window.dispatchEvent(new CustomEvent('livequiz:passcode-required'));
      throw new ApiError(401, 'UNAUTHORIZED_HOST', 'Valid host passcode required');
    });

    render(
      <PasscodeGate>
        <QuizEditor onSave={onSave} onCancel={() => {}} />
      </PasscodeGate>,
    );

    await waitFor(() => expect(screen.getByLabelText(/quiz title/i)).toBeInTheDocument());
    fireEvent.change(screen.getByLabelText(/quiz title/i), { target: { value: 'Unsaved Draft' } });
    fireEvent.change(screen.getByLabelText(/question 1 prompt/i), { target: { value: 'Keep me?' } });
    fireEvent.change(screen.getByLabelText(/question 1 option a/i), { target: { value: 'Yes' } });
    fireEvent.change(screen.getByLabelText(/question 1 option b/i), { target: { value: 'No' } });

    fireEvent.click(screen.getByRole('button', { name: /save quiz/i }));
    await waitFor(() => expect(screen.getByLabelText(/^host passcode$/i)).toBeInTheDocument());
    expect(screen.getByLabelText(/quiz title/i)).toHaveValue('Unsaved Draft');
    expect(screen.getByLabelText(/question 1 prompt/i)).toHaveValue('Keep me?');

    fetchSpy.mockRestore();
  });

  it('shows a retryable load error in edit mode instead of an empty editor', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: { code: 'INTERNAL_ERROR', message: 'boom' } }), { status: 500 }),
      );
    render(<QuizEditorPage quizId="quiz-1" />);
    expect(await screen.findByRole('heading', { name: "Couldn't load this quiz." })).toBeInTheDocument();
    expect(screen.queryByLabelText(/quiz title/i)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
    fetchSpy.mockRestore();
  });

  it('keeps unsaved-changes protection when the save did not happen (quiz deleted elsewhere)', async () => {
    const onSave = vi.fn().mockResolvedValue('not_saved');
    const onCancel = vi.fn();
    render(<QuizEditor onSave={onSave} onCancel={onCancel} />);

    fireEvent.change(screen.getByLabelText(/quiz title/i), { target: { value: 'Draft' } });
    fireEvent.change(screen.getByLabelText(/question 1 prompt/i), { target: { value: 'Q?' } });
    fireEvent.change(screen.getByLabelText(/question 1 option a/i), { target: { value: 'Yes' } });
    fireEvent.change(screen.getByLabelText(/question 1 option b/i), { target: { value: 'No' } });
    fireEvent.click(screen.getByRole('button', { name: /save quiz/i }));
    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));

    // Still dirty: Cancel asks before discarding instead of leaving straight away.
    fireEvent.click(screen.getByRole('button', { name: /^cancel$/i }));
    expect(onCancel).not.toHaveBeenCalled();
    expect(screen.getByText(/discard changes\?/i)).toBeInTheDocument();
  });

  it('opens a spreadsheet import as an unsaved draft: summary, notes, problems highlighted, cancel asks first', async () => {
    const onSave = vi.fn().mockResolvedValue(undefined);
    const onCancel = vi.fn();
    render(
      <QuizEditor
        initialQuiz={{
          title: 'Imported',
          questions: [
            { prompt: '', options: ['Venus', 'Mars'], correctIndex: 0, timeLimitSec: 20 },
            { prompt: 'Ok?', options: ['Yes', 'No'], correctIndex: 1, timeLimitSec: Number.NaN },
          ],
        }}
        importInfo={{ fileName: 'space.csv', notes: ['Row 2: no correct answer given, so A is selected. Check it.'] }}
        onSave={onSave}
        onCancel={onCancel}
      />,
    );

    expect(screen.getByRole('heading', { name: /review import/i })).toBeInTheDocument();
    const summary = screen.getByRole('region', { name: /import summary/i });
    expect(summary).toHaveTextContent('Imported 2 questions from space.csv');
    expect(summary).toHaveTextContent('Row 2: no correct answer given');

    // Problems are flagged immediately, without pressing Save.
    await waitFor(() => expect(screen.getByLabelText(/question 1 prompt/i)).toHaveAttribute('aria-invalid', 'true'));
    expect(screen.getByText(/fix \d+ problems? before saving/i)).toBeInTheDocument();

    // Unsaved from the start: Cancel asks before throwing the import away.
    fireEvent.click(screen.getByRole('button', { name: /^cancel$/i }));
    expect(onCancel).not.toHaveBeenCalled();
    expect(screen.getByText(/discard changes\?/i)).toBeInTheDocument();
  });
});
