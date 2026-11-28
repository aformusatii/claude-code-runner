import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import { createClaudeHarness, toPermissionResult } from '../src/engine/harness/claude.ts';
import type { HarnessEvent } from '../src/engine/harness/types.ts';
import { fakeQuery, type TurnScript, testConfig } from './helpers.ts';

const questions = [
  {
    question: 'Which hosts?',
    header: 'Hosts',
    multiSelect: true,
    options: [
      { label: 'a', description: '' },
      { label: 'b', description: '' },
    ],
  },
];
const questionInput = { questions };

describe('toPermissionResult (claude translation)', () => {
  const request = { kind: 'permission', tool: 'Bash', input: { command: 'df -h' } } as const;

  it('maps allow, deny and a deny message for a permission', () => {
    assert.deepEqual(toPermissionResult(request, request.input, { kind: 'allow' }), {
      behavior: 'allow',
      updatedInput: { command: 'df -h' },
    });
    assert.deepEqual(toPermissionResult(request, request.input, { kind: 'deny' }), {
      behavior: 'deny',
      message: 'The user declined.',
    });
    assert.deepEqual(toPermissionResult(request, request.input, { kind: 'deny', message: 'no' }), {
      behavior: 'deny',
      message: 'no',
    });
  });

  it('joins multi-select answers and puts free text in "response"', () => {
    const q = { kind: 'question', questions } as const;
    assert.deepEqual(toPermissionResult(q, questionInput, { kind: 'answers', answers: [['a', 'b']] }), {
      behavior: 'allow',
      updatedInput: { questions, answers: { 'Which hosts?': 'a, b' } },
    });
    assert.deepEqual(toPermissionResult(q, questionInput, { kind: 'text', text: 'all of them' }), {
      behavior: 'allow',
      updatedInput: { questions, response: 'all of them' },
    });
    assert.deepEqual(toPermissionResult(q, questionInput, { kind: 'deny' }), {
      behavior: 'deny',
      message: 'The user declined.',
    });
  });
});

describe('claude harness translation', () => {
  it('turns SDK messages into neutral events and a permission ask into a result', async () => {
    const script: TurnScript = async (_text, { ask }) => {
      const decision = await ask('Bash', { command: 'rm -rf data' });
      return decision.behavior === 'deny' ? `denied: ${decision.message}` : 'ran';
    };
    const fake = fakeQuery(script);
    const harness = createClaudeHarness(testConfig(), fake.fn);

    const events: HarnessEvent[] = [];
    const abort = new AbortController();
    const run = harness.query({
      cwd: '/tmp/work',
      resumeId: null,
      options: { permissionMode: 'default' },
      abort,
      // A stand-in for Session.ask: deny any permission.
      ask: async (request) =>
        request.kind === 'permission' ? { kind: 'deny', message: 'not here' } : { kind: 'allow' },
      input: (async function* () {
        yield 'clean up';
      })(),
    });
    for await (const event of run) events.push(event);

    assert.deepEqual(
      events.map((event) => event.type),
      ['init', 'text', 'result'],
    );
    assert.equal(events[0]!.type === 'init' ? events[0]!.sessionId : '', 'claude-1');
    assert.equal((events[2] as { type: 'result' }).ok, true);
    assert.equal((events[2] as { type: 'result' }).text, 'denied: not here');
    // The SDK options the harness built carry the runner's cwd and no token.
    assert.equal(fake.calls[0]!.cwd, '/tmp/work');
    assert.equal(fake.calls[0]!.env!.API_TOKEN, undefined);
  });

  it('resumes by the stored session id', async () => {
    const fake = fakeQuery(async () => 'ok');
    const harness = createClaudeHarness(testConfig(), fake.fn);
    const run = harness.query({
      cwd: '/tmp/work',
      resumeId: 'claude-42',
      options: { permissionMode: 'default' },
      abort: new AbortController(),
      ask: async () => ({ kind: 'allow' }),
      input: (async function* () {
        yield 'continue';
      })(),
    });
    for await (const _event of run) void _event;
    assert.equal(fake.calls[0]!.resume, 'claude-42');
  });
});
