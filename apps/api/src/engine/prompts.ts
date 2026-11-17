import type { PermissionMode, PermissionResult } from '@anthropic-ai/claude-agent-sdk';
import type { Prompt, PromptAnswer, PromptOutcome, Question } from '@app/shared';

export class AnswerError extends Error {}

const MAX_PROMPT_TEXT = 400;

/** Collapses whitespace: titles, prompt lines and one-line event text. */
export function clipOneLine(text: string, max = MAX_PROMPT_TEXT): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/** Keeps line breaks, for Claude's Markdown and turn results. */
export function clipText(text: string, max = 20_000): string {
  const trimmed = text.trim();
  return trimmed.length > max ? `${trimmed.slice(0, max - 1)}…` : trimmed;
}

export function buildPrompt(
  base: Pick<Prompt, 'id' | 'sessionId' | 'project'>,
  toolName: string,
  input: Record<string, unknown>,
  reason: string | undefined,
): Prompt {
  const createdAt = new Date().toISOString();
  if (toolName === 'AskUserQuestion') {
    const questions = parseQuestions(input);
    const text = questions
      .map(
        (question) =>
          `${question.question} Options: ${question.options.map((option) => option.label).join('; ')}.`,
      )
      .join(' ');
    return {
      ...base,
      kind: 'question',
      createdAt,
      text: clipOneLine(text),
      questions,
      answerWith:
        '{"answers": ["<option label or free text>", ...one per question]} or {"text": "<free reply>"} or {"allow": false, "message": "<why>"}',
    };
  }
  return {
    ...base,
    kind: 'permission',
    createdAt,
    text: clipOneLine(`Claude wants to ${describeTool(toolName, input)}`),
    tool: toolName,
    input,
    ...(reason ? { reason: clipOneLine(reason, 1000) } : {}),
    answerWith: '{"allow": true} or {"allow": false, "message": "<why, or what to do instead>"}',
  };
}

/** Turns an answer into what canUseTool returns. Throws AnswerError on a bad body. */
export function toPermissionResult(
  prompt: Prompt,
  input: Record<string, unknown>,
  answer: PromptAnswer,
): PermissionResult {
  if (answer.message !== undefined && typeof answer.message !== 'string') {
    throw new AnswerError('"message" must be a string.');
  }
  if (answer.allow === false) {
    return { behavior: 'deny', message: answer.message?.trim() || 'The user declined.' };
  }

  if (prompt.kind === 'permission') {
    if (answer.allow !== true) {
      throw new AnswerError(
        'Send {"allow": true} or {"allow": false, "message": "..."} for a permission prompt.',
      );
    }
    return { behavior: 'allow', updatedInput: input };
  }

  const questions = prompt.questions ?? [];
  if (typeof answer.text === 'string' && answer.text.trim()) {
    // A free reply instead of picking options; Claude reads it as the answer.
    return { behavior: 'allow', updatedInput: { ...input, response: answer.text.trim() } };
  }
  if (!Array.isArray(answer.answers) || answer.answers.length !== questions.length) {
    throw new AnswerError(
      `Send "answers" with exactly ${questions.length} item(s), one per question, or "text" for a free reply.`,
    );
  }
  const answers: Record<string, string> = {};
  questions.forEach((question, index) => {
    const value = answer.answers?.[index];
    const parts = Array.isArray(value) ? value : [value];
    if (parts.length === 0 || parts.some((part) => typeof part !== 'string' || !part.trim())) {
      throw new AnswerError(
        `answers[${index}] must be a non-empty string (or strings for a multi-select question).`,
      );
    }
    answers[question.question] = (parts as string[]).map((part) => part.trim()).join(', ');
  });
  return { behavior: 'allow', updatedInput: { ...input, answers } };
}

/** One readable line for the event log and the webhook. */
export function describeAnswer(prompt: Prompt, answer: PromptAnswer, outcome: PromptOutcome): string {
  if (outcome === 'timeout') return 'No answer in time, declined';
  if (outcome === 'stopped') return 'Stopped';
  if (outcome === 'interrupted') return 'Interrupted';
  if (answer.allow === false || outcome === 'declined') {
    return answer.message?.trim() ? `You declined: ${clipOneLine(answer.message, 500)}` : 'You declined it';
  }
  if (typeof answer.text === 'string' && answer.text.trim()) {
    return `You answered: ${clipOneLine(answer.text, 500)}`;
  }
  if (Array.isArray(answer.answers)) {
    const labels = answer.answers
      .map((value) => (Array.isArray(value) ? value.join(', ') : value))
      .join(' / ');
    return `You answered: ${clipOneLine(labels, 500)}`;
  }
  if (prompt.kind === 'permission') return 'You allowed it';
  return 'You answered';
}

/** "run: docker ps (List containers)", "edit /path/file.ts", ... */
export function describeTool(toolName: string, input: Record<string, unknown>): string {
  const s = (key: string) => (typeof input[key] === 'string' ? (input[key] as string) : '');
  switch (toolName) {
    case 'Bash':
      return `run: ${s('command')}${s('description') ? ` (${s('description')})` : ''}`;
    case 'Edit':
    case 'MultiEdit':
    case 'Write':
    case 'NotebookEdit':
      return `${toolName === 'Write' ? 'write' : 'edit'} ${s('file_path') || s('notebook_path')}`;
    case 'Read':
      return `read ${s('file_path')}`;
    case 'WebFetch':
      return `fetch ${s('url')}`;
    case 'WebSearch':
      return `search the web for "${s('query')}"`;
    default:
      return `use ${toolName} ${clipOneLine(JSON.stringify(input), 200)}`;
  }
}

function parseQuestions(input: Record<string, unknown>): Question[] {
  const raw = Array.isArray(input.questions) ? input.questions : [];
  return raw.map((question: Record<string, unknown>) => ({
    question: String(question?.question ?? ''),
    header: String(question?.header ?? ''),
    multiSelect: question?.multiSelect === true,
    options: (Array.isArray(question?.options) ? question.options : []).map(
      (option: Record<string, unknown>) => ({
        label: String(option?.label ?? ''),
        description: String(option?.description ?? ''),
      }),
    ),
  }));
}

/** What an answer means for the bus and webhook. */
export function answerOutcome(prompt: Prompt, answer: PromptAnswer): PromptOutcome {
  if (answer.allow === false) return 'declined';
  if (prompt.kind === 'permission') return answer.allow === true ? 'answered' : 'declined';
  if (typeof answer.text === 'string' && answer.text.trim()) return 'answered';
  return Array.isArray(answer.answers) ? 'answered' : 'declined';
}

export type { PermissionMode };
