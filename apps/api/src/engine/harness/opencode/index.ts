import { PERMISSION_MODES, type Question } from '@app/shared';
import type { Config } from '../../../env.ts';
import type {
  Harness,
  HarnessCapabilities,
  HarnessEvent,
  HarnessInput,
  HarnessPromptAnswer,
  HarnessPromptRequest,
  HarnessQueryOptions,
  HarnessRun,
} from '../types.ts';
import { agentIdFor } from './agents.ts';
import type { OpenCodeClient } from './client.ts';
import { matchModel, toModelRef } from './models.ts';
import { type OpenCodeBackend, OpenCodeServer, opencodeShellEnv } from './server.ts';
import type { FormInfo, ModelRef } from './types.ts';

/**
 * The OpenCode harness: translates the supervised `opencode serve` child's HTTP
 * + SSE surface into the runner's neutral events and prompt requests.
 */
export function createOpenCodeHarness(config: Config, backend?: OpenCodeBackend): Harness {
  const server = backend ?? new OpenCodeServer(config);

  const capabilities: HarnessCapabilities = {
    permissionModes: PERMISSION_MODES,
    questions: true,
    cost: true,
    maxTurns: false,
    maxBudgetUsd: false,
    modelListing: true,
    needsSetup: true,
  };

  return {
    id: 'opencode',
    label: 'OpenCode',
    capabilities,

    availability: () => server.availability(),

    query(options: HarnessQueryOptions): HarnessRun {
      let sessionId: string | null = null;
      let client: OpenCodeClient | null = null;

      const iterator = run(options, server, (c, id) => {
        client = c;
        sessionId = id;
      });

      return {
        [Symbol.asyncIterator]() {
          return iterator;
        },
        async interrupt() {
          const c = client ?? (await server.ensureClient().catch(() => null));
          if (c && sessionId) await c.interrupt(sessionId).catch(() => undefined);
        },
      };
    },

    shutdown: () => server.shutdown(),
  };
}

async function* run(
  opts: HarnessQueryOptions,
  server: OpenCodeBackend,
  track: (client: OpenCodeClient, sessionId: string) => void,
): AsyncGenerator<HarnessEvent> {
  const client = await server.ensureClient();
  const abort = opts.abort.signal;

  // Resume the durable session, or create a fresh one in the project folder.
  const sessionId = opts.resumeId ?? (await client.createSession({ location: { directory: opts.cwd } })).id;
  track(client, sessionId);
  yield { type: 'init', sessionId };

  // Every turn, not once per session: OpenCode forgets the session environment
  // when the server restarts, and the shell then falls back to the server's own
  // env, database and password included. A failure fails the turn rather than
  // letting the agent run with that env.
  try {
    await client.setEnvironment(sessionId, opencodeShellEnv());
  } catch (error) {
    throw new Error(
      `Could not isolate the OpenCode shell environment (${error instanceof Error ? error.message : String(error)}). ` +
        'Use an OpenCode version with PUT /api/session/{id}/environment (v2.3.0 has it).',
    );
  }

  await client.setAgent(sessionId, agentIdFor(opts.options.permissionMode));
  if (opts.options.model) await client.setModel(sessionId, await modelRef(client, opts.options.model));

  const text = await readFirst(opts.input);
  if (text === null) return;
  if (abort.aborted) return;

  const events = client.subscribe(sessionId, abort);
  const iterator = events[Symbol.asyncIterator]();

  // `opencode serve` is shared and long-lived, unlike claude's per-turn child
  // process: detaching this runner's listener leaves the turn running on the
  // server, so an abort must interrupt it explicitly. Removed in `finally` so a
  // finished run never interrupts a later turn on the same session.
  const onAbort = () => void client.interrupt(sessionId).catch(() => undefined);
  abort.addEventListener('abort', onAbort);

  let lastText = '';
  let costUsd: number | undefined;

  try {
    await client.prompt(sessionId, text);
    // The abort may have interrupted before the prompt landed; repeat it now.
    if (abort.aborted) {
      await client.interrupt(sessionId).catch(() => undefined);
      return;
    }

    for (;;) {
      const step = await iterator.next();
      if (step.done) throw new Error('OpenCode server disconnected during the turn.');
      const event = step.value;
      switch (event.name) {
        case 'session.text.delta':
          lastText += String(event.data.delta ?? '');
          break;
        case 'session.text.ended':
          lastText = String(event.data.text ?? lastText);
          yield { type: 'text', text: lastText };
          break;
        case 'session.tool.called': {
          const name = String(event.data.id ?? event.data.action ?? 'tool');
          const input = event.data.input ?? {};
          yield { type: 'tool', name, summary: `${name} ${JSON.stringify(input)}` };
          break;
        }
        case 'session.usage.updated':
          costUsd = Number(event.data.cost ?? costUsd ?? 0);
          yield { type: 'usage', costUsd };
          break;
        case 'permission.asked':
          void askPermission(client, opts, sessionId, event);
          break;
        case 'form.created':
          void askForm(client, opts, sessionId, event);
          break;
        case 'session.execution.succeeded':
          yield { type: 'result', ok: true, text: lastText, ...(costUsd !== undefined ? { costUsd } : {}) };
          return;
        case 'session.execution.failed':
          yield {
            type: 'result',
            ok: false,
            text: errorMessage(event.data.error) ?? 'The OpenCode turn failed.',
            ...(costUsd !== undefined ? { costUsd } : {}),
          };
          return;
        case 'session.execution.interrupted':
          // Still one result, so one-message-per-turn accounting stays correct.
          yield { type: 'result', ok: false, text: 'Interrupted' };
          return;
        case 'session.deleted':
          throw new Error('The OpenCode session was deleted.');
        default:
          break;
      }
    }
  } finally {
    abort.removeEventListener('abort', onAbort);
    await iterator.return?.().catch(() => undefined);
  }
}

/** Fire-and-forget: answer a permission request once the Session resolves the prompt. */
function askPermission(
  client: OpenCodeClient,
  opts: HarnessQueryOptions,
  sessionId: string,
  event: { data: Record<string, unknown> },
): void {
  const requestId = String(event.data.id ?? '');
  const action = String(event.data.action ?? 'tool');
  const resources = Array.isArray(event.data.resources) ? event.data.resources.map(String) : [];
  const message = typeof event.data.message === 'string' ? event.data.message : undefined;
  const request: HarnessPromptRequest = {
    kind: 'permission',
    tool: action,
    input: { action, resources },
    ...(message ? { reason: message } : {}),
  };
  void opts
    .ask(request)
    .then(async (answer) => {
      if (answer.kind === 'deny') {
        await client.replyPermission(sessionId, requestId, 'reject', answer.message).catch(() => undefined);
        // OpenCode's reject rejects every pending request in the session; mirror that
        // so the runner's prompt state does not keep stale prompts open.
        opts.denyPrompts(answer.message ?? 'Declined.');
      } else {
        await client.replyPermission(sessionId, requestId, 'once').catch(() => undefined);
      }
    })
    .catch(() => undefined);
}

/**
 * Fire-and-forget: answer a form (OpenCode's question tool) once the Session
 * resolves it. OpenCode blocks the turn until the form is replied to or
 * cancelled, so every path ends in one of the two: a decline cancels, and a
 * reply OpenCode rejects (e.g. a free-text answer to a fixed-choice field) falls
 * back to a cancel that carries the user's words to the model.
 */
function askForm(
  client: OpenCodeClient,
  opts: HarnessQueryOptions,
  sessionId: string,
  event: { data: Record<string, unknown> },
): void {
  const form = event.data.form as FormInfo | undefined;
  if (!form?.id || !Array.isArray(form.fields) || form.fields.length === 0) return;
  const questions = formToQuestions(form);
  void opts
    .ask({ kind: 'question', questions })
    .then(async (answer) => {
      if (answer.kind === 'deny' || answer.kind === 'allow') {
        const message = answer.kind === 'deny' ? answer.message : undefined;
        await client.cancelForm(sessionId, form.id, message ?? 'The user declined to answer.');
        return;
      }
      try {
        await client.replyForm(sessionId, form.id, answersToFormReply(form, answer));
      } catch {
        await client.cancelForm(sessionId, form.id, `The user answered: ${describeFormAnswer(answer)}`);
      }
    })
    .catch(() => undefined);
}

function formToQuestions(form: FormInfo): Question[] {
  return form.fields.map((field) => {
    const options = (field.options ?? []).map((option) => ({
      label: option.label,
      description: option.description ?? '',
    }));
    const resolved =
      field.type === 'boolean' && options.length === 0
        ? [
            { label: 'true', description: '' },
            { label: 'false', description: '' },
          ]
        : options;
    return {
      question: field.title || field.key,
      header: form.title,
      multiSelect: field.type === 'multiselect',
      options: resolved,
    };
  });
}

type FormField = FormInfo['fields'][number];

/**
 * The runner's front doors answer with option LABELS (or free text); OpenCode
 * validates against option VALUES and the field's type, so translate both.
 */
export function answersToFormReply(
  form: FormInfo,
  answer: Extract<HarnessPromptAnswer, { kind: 'answers' | 'text' }>,
): Record<string, unknown> {
  const values = answer.kind === 'text' ? [answer.text] : answer.answers;
  const reply: Record<string, unknown> = {};
  form.fields.forEach((field, index) => {
    const value = values[index];
    if (value !== undefined) reply[field.key] = toFieldValue(field, value);
  });
  return reply;
}

function toFieldValue(field: FormField, value: string | string[]): unknown {
  const parts = Array.isArray(value) ? value : [value];
  switch (field.type) {
    case 'multiselect':
      return parts.map((part) => optionValue(field, part));
    case 'boolean':
      return /^(true|yes)$/i.test(parts[0] ?? '');
    case 'number':
    case 'integer': {
      const number = Number(parts[0]);
      return Number.isFinite(number) ? number : parts[0];
    }
    default:
      return optionValue(field, parts.join(', '));
  }
}

function optionValue(field: FormField, answer: string): string {
  const options = field.options ?? [];
  const lower = answer.toLowerCase();
  const match =
    options.find((option) => option.label === answer) ??
    options.find((option) => option.value === answer) ??
    options.find((option) => option.label.toLowerCase() === lower);
  return match ? match.value : answer;
}

function describeFormAnswer(answer: Extract<HarnessPromptAnswer, { kind: 'answers' | 'text' }>): string {
  if (answer.kind === 'text') return answer.text;
  return answer.answers.map((value) => (Array.isArray(value) ? value.join(', ') : value)).join('; ');
}

async function readFirst(input: HarnessInput): Promise<string | null> {
  for await (const text of input) return text;
  return null;
}

async function modelRef(client: OpenCodeClient, selection: string): Promise<ModelRef> {
  const models = await client.listModels();
  const match = matchModel(models, selection);
  if (match.exact) return toModelRef(match.exact);

  // Older sessions and defaults stored only the catalog's model ID.
  const [single] = match.bare;
  if (match.bare.length === 1 && single) return toModelRef(single);
  if (match.bare.length > 1) {
    throw new Error(
      `OpenCode model "${selection}" has multiple providers. Choose a provider-qualified model.`,
    );
  }

  // The form also accepts explicit model references outside the visible catalog.
  const separator = selection.indexOf('/');
  if (separator > 0 && separator < selection.length - 1) {
    return { providerID: selection.slice(0, separator), id: selection.slice(separator + 1) };
  }
  throw new Error(`OpenCode model "${selection}" is unavailable. Choose a model from the OpenCode catalog.`);
}

function errorMessage(value: unknown): string | undefined {
  if (typeof value === 'string') return value.trim() ? value : undefined;
  if (!value || typeof value !== 'object') return undefined;
  const error = value as Record<string, unknown>;
  return errorMessage(error.message) ?? errorMessage(error.data) ?? errorMessage(error.error);
}
