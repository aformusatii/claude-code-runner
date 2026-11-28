import { z } from 'zod';
import { healthSchema } from './health.schema.ts';
import { promptOutcomeSchema, promptSchema } from './prompt.schema.ts';
import { sessionEventSchema, sessionViewSchema } from './session.schema.ts';

/**
 * The SSE stream: one event name, one JSON payload. `hello` is sent first and
 * carries the full state, so a client never has to race "load" against
 * "listen".
 */
export const streamPayloadSchemas = {
  hello: z.object({
    sessions: z.array(sessionViewSchema),
    prompts: z.array(promptSchema),
    health: healthSchema,
  }),
  session: sessionViewSchema,
  session_deleted: z.object({ sessionId: z.string() }),
  event: z.object({ sessionId: z.string(), event: sessionEventSchema }),
  prompt: z.object({ session: sessionViewSchema, prompt: promptSchema }),
  prompt_closed: z.object({
    sessionId: z.string(),
    promptId: z.string(),
    outcome: promptOutcomeSchema,
  }),
  turn_done: sessionViewSchema,
  failed: sessionViewSchema,
} as const;

export const STREAM_EVENT_NAMES = Object.keys(streamPayloadSchemas) as StreamEventName[];

export type StreamPayloads = {
  [K in keyof typeof streamPayloadSchemas]: z.infer<(typeof streamPayloadSchemas)[K]>;
};

export type StreamEventName = keyof StreamPayloads;

export function isStreamEventName(name: string): name is StreamEventName {
  return Object.hasOwn(streamPayloadSchemas, name);
}

/** Parses one SSE payload; returns null for an event this client does not know. */
export function parseStreamPayload<K extends StreamEventName>(
  name: K,
  data: unknown,
): StreamPayloads[K] | null {
  const result = streamPayloadSchemas[name].safeParse(data);
  return result.success ? (result.data as StreamPayloads[K]) : null;
}
