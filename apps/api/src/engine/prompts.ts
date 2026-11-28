import type { Prompt, PromptAnswer, PromptOutcome } from '@app/shared';
import type { HarnessPromptAnswer, HarnessPromptRequest } from './harness/types.ts';

export class AnswerError extends Error {}

const MAX_PROMPT_TEXT = 400;

/** Collapses whitespace: titles, prompt lines and one-line event text. */
export function clipOneLine(text: string, max = MAX_PROMPT_TEXT): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/** Keeps line breaks, for Markdown and turn results. */
export function clipText(text: string, max = 20_000): string {
  const trimmed = text.trim();
  return trimmed.length > max ? `${trimmed.slice(0, max - 1)}…` : trimmed;
}

/**
 * Builds a neutral prompt from a harness request. The harness label stands in
 * for the agent, so a permission reads "<label> wants to run: …" whatever the
 * harness behind it is.
 */
export function buildPrompt(
  base: Pick<Prompt, 'id' | 'sessionId' | 'project'>,
  request: HarnessPromptRequest,
  label: string,
): Prompt {
  const createdAt = new Date().toISOString();
  if (request.kind === 'question') {
    const questions = request.questions;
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
    text: clipOneLine(`${label} wants to ${describeTool(request.tool, request.input)}`),
    tool: request.tool,
    input: request.input,
    ...(request.reason ? { reason: clipOneLine(request.reason, 1000) } : {}),
    answerWith: '{"allow": true} or {"allow": false, "message": "<why, or what to do instead>"}',
  };
}

/**
 * Validates an answer and turns it into the neutral answer a harness translates
 * into its own reply. Throws AnswerError on a bad body (the service maps it to a
 * 400 validation error).
 */
export function answerToPrompt(prompt: Prompt, answer: PromptAnswer): HarnessPromptAnswer {
  if (answer.message !== undefined && typeof answer.message !== 'string') {
    throw new AnswerError('"message" must be a string.');
  }
  if (answer.allow === false) {
    return { kind: 'deny', message: answer.message?.trim() || 'The user declined.' };
  }

  if (prompt.kind === 'permission') {
    if (answer.allow !== true) {
      throw new AnswerError(
        'Send {"allow": true} or {"allow": false, "message": "..."} for a permission prompt.',
      );
    }
    return { kind: 'allow' };
  }

  const questions = prompt.questions ?? [];
  if (typeof answer.text === 'string' && answer.text.trim()) {
    return { kind: 'text', text: answer.text.trim() };
  }
  if (!Array.isArray(answer.answers) || answer.answers.length !== questions.length) {
    throw new AnswerError(
      `Send "answers" with exactly ${questions.length} item(s), one per question, or "text" for a free reply.`,
    );
  }
  const answers: (string | string[])[] = [];
  questions.forEach((_question, index) => {
    const value = answer.answers?.[index];
    const parts = Array.isArray(value) ? value : [value];
    if (parts.length === 0 || parts.some((part) => typeof part !== 'string' || !part.trim())) {
      throw new AnswerError(
        `answers[${index}] must be a non-empty string (or strings for a multi-select question).`,
      );
    }
    const trimmed = (parts as string[]).map((part) => part.trim());
    // Single-select keeps a string; multi-select keeps the list. The harness joins.
    answers.push(Array.isArray(value) ? trimmed : (trimmed[0] as string));
  });
  return { kind: 'answers', answers };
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

/** What an answer means for the bus and webhook. */
export function answerOutcome(prompt: Prompt, answer: PromptAnswer): PromptOutcome {
  if (answer.allow === false) return 'declined';
  if (prompt.kind === 'permission') return answer.allow === true ? 'answered' : 'declined';
  if (typeof answer.text === 'string' && answer.text.trim()) return 'answered';
  return Array.isArray(answer.answers) ? 'answered' : 'declined';
}
