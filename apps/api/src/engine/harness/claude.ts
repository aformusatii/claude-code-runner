import {
  type CanUseTool,
  type PermissionMode,
  type PermissionResult,
  query,
  type SDKMessage,
  type SDKUserMessage,
} from '@anthropic-ai/claude-agent-sdk';
import { PERMISSION_MODES, type Question } from '@app/shared';
import type { Config } from '../../env.ts';
import { childEnv } from '../child-env.ts';
import { describeTool } from '../prompts.ts';
import type {
  Harness,
  HarnessCapabilities,
  HarnessEvent,
  HarnessPromptAnswer,
  HarnessPromptRequest,
  HarnessQueryOptions,
  HarnessRun,
} from './types.ts';

export type QueryFn = typeof query;

/**
 * Added to the system prompt only for bypass sessions: nobody answers
 * AskUserQuestion there, so tell Claude to decide and say so instead of
 * blocking on a question that can never be answered.
 */
const BYPASS_SYSTEM_PROMPT_APPEND =
  'This session runs with full permissions and nobody is answering questions: do not ask, choose sensible defaults and state them in your final summary.';

/**
 * The Claude Code harness: a thin translation from the Agent SDK's `query()` to
 * the runner's neutral events and prompt requests. The SDK message → event
 * mapping and the AskUserQuestion / PermissionResult conversion that used to
 * live in `engine/session.ts` and `engine/prompts.ts` live here.
 */
export function createClaudeHarness(config: Config, queryFn: QueryFn = query): Harness {
  const capabilities: HarnessCapabilities = {
    // Every supported mode is declared here; the service validates the chosen
    // mode against these capabilities.
    permissionModes: PERMISSION_MODES,
    questions: true,
    cost: true,
    maxTurns: true,
    maxBudgetUsd: true,
    modelListing: true,
    needsSetup: false,
  };

  return {
    id: 'claude',
    label: 'Claude',
    capabilities,

    async availability() {
      return { available: true, reason: null };
    },

    query(opts: HarnessQueryOptions): HarnessRun {
      const bypass = opts.options.permissionMode === 'bypassPermissions';
      // The SDK consumes messages as a streaming input; the runner hands over one
      // and waits for this turn's result before the next (see Session.input()).
      const input = (async function* (): AsyncGenerator<SDKUserMessage> {
        for await (const text of opts.input) {
          yield { type: 'user', message: { role: 'user', content: text }, parent_tool_use_id: null };
        }
      })();

      const canUseTool: CanUseTool = (toolName, toolInput, { decisionReason }) => {
        const request = buildRequest(toolName, toolInput as Record<string, unknown>, decisionReason);
        return opts
          .ask(request)
          .then((answer) => toPermissionResult(request, toolInput as Record<string, unknown>, answer));
      };

      const live = queryFn({
        prompt: input,
        options: {
          cwd: opts.cwd,
          abortController: opts.abort,
          ...(opts.resumeId ? { resume: opts.resumeId } : {}),
          canUseTool,
          permissionMode: opts.options.permissionMode as PermissionMode,
          allowDangerouslySkipPermissions: bypass,
          // A bypass session runs unattended: nobody answers AskUserQuestion, so
          // keep Claude from blocking on it.
          ...(bypass ? { disallowedTools: ['AskUserQuestion'] } : {}),
          ...(opts.options.model ? { model: opts.options.model } : {}),
          ...(opts.options.maxTurns ? { maxTurns: opts.options.maxTurns } : {}),
          ...(opts.options.maxBudgetUsd ? { maxBudgetUsd: opts.options.maxBudgetUsd } : {}),
          systemPrompt: {
            type: 'preset',
            preset: 'claude_code',
            append: bypass
              ? `${config.systemPromptAppend} ${BYPASS_SYSTEM_PROMPT_APPEND}`
              : config.systemPromptAppend,
          },
          settingSources: ['user', 'project', 'local'],
          env: childEnv(),
          ...(config.claudePath ? { pathToClaudeCodeExecutable: config.claudePath } : {}),
        },
      });

      return {
        async *[Symbol.asyncIterator]() {
          for await (const message of live) {
            for (const event of translate(message)) yield event;
          }
        },
        interrupt: async () => {
          await live.interrupt();
        },
      };
    },
  };
}

/** One SDK message may carry several text/tool blocks; flatten to neutral events. */
function translate(message: SDKMessage): HarnessEvent[] {
  if (message.type === 'system' && message.subtype === 'init') {
    return [{ type: 'init', sessionId: message.session_id }];
  }
  if (message.type === 'assistant' && message.parent_tool_use_id === null) {
    const events: HarnessEvent[] = [];
    for (const block of message.message.content) {
      if (block.type === 'text' && block.text.trim()) {
        events.push({ type: 'text', text: block.text });
      } else if (block.type === 'tool_use') {
        events.push({
          type: 'tool',
          name: block.name,
          summary: describeTool(block.name, (block.input ?? {}) as Record<string, unknown>),
        });
      }
    }
    return events;
  }
  if (message.type === 'result') {
    const ok = message.subtype === 'success' && !message.is_error;
    const text =
      message.subtype === 'success'
        ? message.result
        : message.errors?.join('; ') || message.subtype.replaceAll('_', ' ');
    return [{ type: 'result', ok, text, costUsd: message.total_cost_usd }];
  }
  return [];
}

function buildRequest(
  toolName: string,
  input: Record<string, unknown>,
  reason: string | undefined,
): HarnessPromptRequest {
  if (toolName === 'AskUserQuestion') {
    return { kind: 'question', questions: parseQuestions(input) };
  }
  return { kind: 'permission', tool: toolName, input, ...(reason ? { reason } : {}) };
}

/** Turns a validated neutral answer into what canUseTool returns. */
export function toPermissionResult(
  request: HarnessPromptRequest,
  input: Record<string, unknown>,
  answer: HarnessPromptAnswer,
): PermissionResult {
  if (answer.kind === 'deny') {
    return { behavior: 'deny', message: answer.message?.trim() || 'The user declined.' };
  }
  if (request.kind === 'permission') {
    // Session validated this already; an unexpected shape is a bug, not user input.
    if (answer.kind !== 'allow') throw new Error('Unexpected answer for a permission prompt');
    return { behavior: 'allow', updatedInput: input };
  }
  if (answer.kind === 'text') {
    return { behavior: 'allow', updatedInput: { ...input, response: answer.text } };
  }
  const answers: Record<string, string> = {};
  request.questions.forEach((question, index) => {
    const value = answer.kind === 'answers' ? answer.answers[index] : undefined;
    const parts = Array.isArray(value) ? value : [value];
    answers[question.question] = (parts as string[]).map((part) => part.trim()).join(', ');
  });
  return { behavior: 'allow', updatedInput: { ...input, answers } };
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
