import { z } from 'zod';

export const questionSchema = z.object({
  question: z.string(),
  header: z.string(),
  multiSelect: z.boolean(),
  options: z.array(z.object({ label: z.string(), description: z.string() })),
});
export type Question = z.infer<typeof questionSchema>;

export const PROMPT_KINDS = ['permission', 'question'] as const;
export const promptKindSchema = z.enum(PROMPT_KINDS);
export type PromptKind = z.infer<typeof promptKindSchema>;

/**
 * How a prompt ended. `answered` and `declined` are human decisions;
 * `timeout`, `stopped` and `interrupted` are the runner's.
 */
export const PROMPT_OUTCOMES = ['answered', 'declined', 'timeout', 'stopped', 'interrupted'] as const;
export const promptOutcomeSchema = z.enum(PROMPT_OUTCOMES);
export type PromptOutcome = z.infer<typeof promptOutcomeSchema>;

/** Something Claude is waiting for: a tool decision or answers to questions. */
export const promptSchema = z.object({
  id: z.string(),
  sessionId: z.string(),
  project: z.string(),
  kind: promptKindSchema,
  createdAt: z.string(),
  /** One plain sentence, ready to read aloud or show. */
  text: z.string(),
  /** The tool Claude wants to use (permission prompts). */
  tool: z.string().optional(),
  input: z.record(z.string(), z.unknown()).optional(),
  reason: z.string().optional(),
  questions: z.array(questionSchema).optional(),
  /** How to answer, for an agent reading this cold. */
  answerWith: z.string(),
});
export type Prompt = z.infer<typeof promptSchema>;

/** One answer per question: an option label, free text, or labels for multi-select. */
export const promptAnswerSchema = z.object({
  allow: z.boolean().optional(),
  message: z.string().optional(),
  answers: z.array(z.union([z.string(), z.array(z.string())])).optional(),
  text: z.string().optional(),
});
export type PromptAnswer = z.infer<typeof promptAnswerSchema>;

/**
 * Input of POST /api/prompts/:id. Kept loose; the service applies the
 * kind-specific rules and returns a validation error with a readable message.
 */
export const answerPromptInputSchema = promptAnswerSchema;

export const promptIdParamSchema = z.object({
  id: z.string().min(1),
});
