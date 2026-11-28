import type { Question } from '@app/shared';

export type QuestionState = { selected: string[]; otherOpen: boolean; other: string };

export function initialQuestionState(): QuestionState {
  return { selected: [], otherOpen: false, other: '' };
}

/** One answer per question: a label, free text, or a list for multi-select. */
export function valueFor(question: Question, state: QuestionState): string | string[] | undefined {
  const other = state.otherOpen && state.other.trim() ? state.other.trim() : undefined;
  if (question.multiSelect) {
    const values = [...state.selected, ...(other ? [other] : [])];
    return values.length > 0 ? values : undefined;
  }
  if (other) return other;
  return state.selected[0];
}

/** Exactly one entry per question, in order; null when any is unanswered. */
export function buildAnswers(
  questions: Question[],
  states: Record<number, QuestionState>,
): (string | string[])[] | null {
  const answers = questions.map((question, index) =>
    valueFor(question, states[index] ?? initialQuestionState()),
  );
  return answers.some((value) => value === undefined) ? null : (answers as (string | string[])[]);
}
