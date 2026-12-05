import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'vitest';
import { OpenCodeClient } from '../src/engine/harness/opencode/client.ts';
import { answersToFormReply, createOpenCodeHarness } from '../src/engine/harness/opencode/index.ts';
import { opencodeChildEnv, opencodeShellEnv } from '../src/engine/harness/opencode/server.ts';
import type { FormInfo } from '../src/engine/harness/opencode/types.ts';
import type {
  HarnessEvent,
  HarnessPromptAnswer,
  HarnessPromptRequest,
  HarnessQueryOptions,
} from '../src/engine/harness/types.ts';
import { FakeOpenCodeServer } from './fake-opencode.ts';
import { testConfig, waitFor } from './helpers.ts';

const servers: FakeOpenCodeServer[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

async function setup() {
  const fake = new FakeOpenCodeServer();
  servers.push(fake);
  await fake.listen();
  const client = new OpenCodeClient(fake.baseUrl, fake.password);
  const askCalls: HarnessPromptRequest[] = [];
  const denyCalls: string[] = [];
  let askImpl: (request: HarnessPromptRequest) => Promise<HarnessPromptAnswer> = async () => ({
    kind: 'allow',
  });
  const harness = createOpenCodeHarness(testConfig(), {
    availability: async () => ({ available: true, reason: null }),
    ensureClient: async () => client,
    shutdown: () => {},
  });

  const query = (overrides: Partial<HarnessQueryOptions> = {}) =>
    harness.query({
      cwd: '/tmp/work',
      resumeId: null,
      options: { permissionMode: 'default' },
      abort: new AbortController(),
      ask: (request) => {
        askCalls.push(request);
        return askImpl(request);
      },
      denyPrompts: (message) => denyCalls.push(message),
      input: (async function* () {
        yield 'hello';
      })(),
      ...overrides,
    });

  return { fake, harness, query, askCalls, denyCalls, setAsk: (fn: typeof askImpl) => (askImpl = fn) };
}

async function collect(run: AsyncIterable<HarnessEvent>): Promise<HarnessEvent[]> {
  const events: HarnessEvent[] = [];
  for await (const event of run) events.push(event);
  return events;
}

describe('opencode harness', () => {
  it('creates a session, sends one message, and maps events to runner events', async () => {
    const { fake, query } = await setup();
    fake.onPrompt = (sessionID, text) => {
      fake.emit('session.text.ended', { sessionID, text: `done: ${text}` });
      fake.emit('session.execution.succeeded', { sessionID });
    };
    const events = await collect(query());
    assert.deepEqual(
      events.map((event) => event.type),
      ['init', 'text', 'result'],
    );
    assert.equal((events[0] as { type: 'init' }).sessionId, 'ses_1');
    assert.equal((events[2] as { type: 'result' }).ok, true);
    assert.equal((events[2] as { type: 'result' }).text, 'done: hello');
    assert.deepEqual(fake.prompts, [{ sessionID: 'ses_1', text: 'hello' }]);
    assert.deepEqual(fake.agents, ['runner-default']);
  });

  it('resumes by the stored session id and selects the agent and model for the mode', async () => {
    const { fake, query } = await setup();
    fake.onPrompt = (sessionID) => {
      fake.emit('session.execution.succeeded', { sessionID });
    };
    await collect(
      query({
        resumeId: 'ses_42',
        options: { permissionMode: 'plan', model: 'deepseek/deepseek-chat' },
      }),
    );
    assert.deepEqual(fake.prompts, [{ sessionID: 'ses_42', text: 'hello' }]);
    assert.deepEqual(fake.agents, ['runner-plan']);
    assert.deepEqual(fake.modelsSet, [{ id: 'deepseek-chat', providerID: 'deepseek' }]);
  });

  it("sets the session's shell environment on every turn, before the prompt", async () => {
    const { fake, query } = await setup();
    const environmentsAtPrompt: number[] = [];
    fake.onPrompt = (sessionID) => {
      environmentsAtPrompt.push(fake.environments.length);
      fake.emit('session.execution.succeeded', { sessionID });
    };
    await collect(query());
    // A resumed turn sets it again: OpenCode forgets it when the server restarts.
    await collect(query({ resumeId: 'ses_1' }));
    assert.deepEqual(
      fake.environments.map((entry) => entry.sessionID),
      ['ses_1', 'ses_1'],
    );
    assert.deepEqual(environmentsAtPrompt, [1, 2]);
    assert.equal(fake.environments[0]?.variables.PATH, process.env.PATH);
  });

  it('fails the turn without prompting when the shell environment cannot be set', async () => {
    const { fake, query } = await setup();
    fake.rejectEnvironment = true;
    await assert.rejects(collect(query()), /Could not isolate the OpenCode shell environment/);
    assert.equal(fake.prompts.length, 0);
  });

  it('resolves a saved bare model ID and surfaces a structured failure', async () => {
    const { fake, query } = await setup();
    fake.onPrompt = (sessionID) => {
      fake.emit('session.execution.failed', {
        sessionID,
        error: { data: { message: 'Model unavailable' } },
      });
    };
    const events = await collect(query({ options: { permissionMode: 'default', model: 'deepseek-chat' } }));
    assert.deepEqual(fake.modelsSet, [{ id: 'deepseek-chat', providerID: 'deepseek' }]);
    assert.deepEqual(events.at(-1), { type: 'result', ok: false, text: 'Model unavailable' });
  });

  it('approves a permission with "once"', async () => {
    const { fake, query, askCalls, setAsk } = await setup();
    fake.onPrompt = (sessionID) => {
      fake.emit('permission.asked', {
        id: 'per_1',
        sessionID,
        action: 'shell',
        resources: ['bash'],
        message: 'run a command',
      });
      fake.emit('session.execution.succeeded', { sessionID });
    };
    setAsk(async () => ({ kind: 'allow' }));
    await collect(query());

    await waitFor(() => fake.permissionReplies.length === 1 && fake.permissionReplies[0]);
    assert.deepEqual(fake.permissionReplies[0], {
      sessionID: 'ses_1',
      requestID: 'per_1',
      decision: 'once',
    });
    assert.equal(askCalls[0]!.kind, 'permission');
    assert.equal(askCalls[0]!.tool, 'shell');
  });

  it('rejects a denial with "reject" and mirrors the cascade', async () => {
    const { fake, query, askCalls, denyCalls, setAsk } = await setup();
    fake.onPrompt = (sessionID) => {
      fake.emit('permission.asked', {
        id: 'per_1',
        sessionID,
        action: 'shell',
        resources: ['bash'],
        message: 'run a command',
      });
      fake.emit('permission.asked', { id: 'per_2', sessionID, action: 'edit', resources: ['file'] });
      fake.emit('session.execution.succeeded', { sessionID });
    };
    let calls = 0;
    setAsk(async () => {
      calls += 1;
      if (calls === 1) return { kind: 'deny', message: 'not allowed' };
      // The second request stays pending; the cascade (denyPrompts) resolves it
      // in the real Session, not an independent reply.
      return new Promise(() => {});
    });
    await collect(query());

    await waitFor(() => fake.permissionReplies.length === 1 && fake.permissionReplies[0]);
    assert.deepEqual(fake.permissionReplies[0], {
      sessionID: 'ses_1',
      requestID: 'per_1',
      decision: 'reject',
      message: 'not allowed',
    });
    assert.deepEqual(denyCalls, ['not allowed']);
    assert.equal(askCalls.length, 2);
  });

  // OpenCode's real `form.created` nests the session id in `form`; the turn only
  // ends once the form is answered, so a dropped event hangs the session.
  function emitForm(fake: FakeOpenCodeServer, sessionID: string, fields: unknown[]) {
    fake.emit('form.created', { form: { id: 'frm_1', sessionID, title: 'Pick a color', fields } });
  }
  const colorField = {
    key: 'color',
    title: 'Color',
    type: 'string',
    options: [
      { value: 'red', label: 'Red', description: '' },
      { value: 'blue', label: 'Blue', description: '' },
    ],
  };

  it('maps a form to a question prompt, replies with option values, and finishes the turn', async () => {
    const { fake, query, askCalls, setAsk } = await setup();
    fake.onPrompt = (sessionID) => emitForm(fake, sessionID, [colorField]);
    setAsk(async () => ({ kind: 'answers', answers: ['Red'] }));
    const done = collect(query());

    await waitFor(() => fake.formReplies.length === 1 && fake.formReplies[0]);
    fake.emit('session.execution.succeeded', { sessionID: 'ses_1' });
    const events = await done;

    assert.equal(events.at(-1)?.type, 'result');
    assert.equal(askCalls[0]!.kind, 'question');
    assert.deepEqual((askCalls[0] as { questions: unknown }).questions, [
      {
        question: 'Color',
        header: 'Pick a color',
        multiSelect: false,
        options: [
          { label: 'Red', description: '' },
          { label: 'Blue', description: '' },
        ],
      },
    ]);
    assert.deepEqual(fake.formReplies[0], { sessionID: 'ses_1', formID: 'frm_1', answer: { color: 'red' } });
  });

  it('cancels the form when the question is declined', async () => {
    const { fake, query, setAsk } = await setup();
    fake.onPrompt = (sessionID) => emitForm(fake, sessionID, [colorField]);
    setAsk(async () => ({ kind: 'deny', message: 'No answer in time' }));
    const done = collect(query());

    await waitFor(() => fake.formCancels.length === 1 && fake.formCancels[0]);
    fake.emit('session.execution.succeeded', { sessionID: 'ses_1' });
    await done;

    assert.deepEqual(fake.formCancels, [
      { sessionID: 'ses_1', formID: 'frm_1', message: 'No answer in time' },
    ]);
    assert.equal(fake.formReplies.length, 0);
  });

  it('falls back to cancelling with the answer when OpenCode rejects the reply', async () => {
    const { fake, query, setAsk } = await setup();
    fake.rejectFormReplies = true;
    fake.onPrompt = (sessionID) => emitForm(fake, sessionID, [colorField]);
    setAsk(async () => ({ kind: 'text', text: 'search YouTube for something good' }));
    const done = collect(query());

    await waitFor(() => fake.formCancels.length === 1 && fake.formCancels[0]);
    fake.emit('session.execution.succeeded', { sessionID: 'ses_1' });
    await done;

    assert.deepEqual(fake.formCancels, [
      {
        sessionID: 'ses_1',
        formID: 'frm_1',
        message: 'The user answered: search YouTube for something good',
      },
    ]);
  });

  it('coerces answers to each field type', () => {
    const form = {
      id: 'frm_1',
      sessionID: 'ses_1',
      title: 'Form',
      fields: [
        colorField as FormInfo['fields'][number],
        {
          key: 'tags',
          type: 'multiselect' as const,
          options: [
            { value: 'a', label: 'Alpha' },
            { value: 'b', label: 'Beta' },
          ],
        },
        { key: 'ok', type: 'boolean' as const },
        { key: 'count', type: 'integer' as const },
        { key: 'note', type: 'string' as const },
      ],
    };
    assert.deepEqual(
      answersToFormReply(form, { kind: 'answers', answers: ['blue', ['Alpha', 'Beta'], 'true', '3', 'hi'] }),
      { color: 'blue', tags: ['a', 'b'], ok: true, count: 3, note: 'hi' },
    );
  });

  it('interrupts via the server after the session is known', async () => {
    const { fake, harness, query } = await setup();
    const run = query();
    const iterator = run[Symbol.asyncIterator]();
    const first = await iterator.next();
    assert.equal((first.value as { type: string }).type, 'init');
    await run.interrupt();
    assert.equal(fake.interrupts, 1);
    void harness;
  });

  it('interrupts the server when the run is aborted mid-turn', async () => {
    const { fake, query } = await setup();
    const abort = new AbortController();
    // The turn never finishes on its own; only the abort ends it.
    fake.onPrompt = () => abort.abort();
    const done = collect(query({ abort })).catch(() => undefined);
    await waitFor(() => fake.interrupts >= 1);
    await done;
    assert.equal(fake.prompts.length, 1);
  });

  it('sends no prompt when aborted before the turn starts', async () => {
    const { fake, query } = await setup();
    const abort = new AbortController();
    await collect(
      query({
        abort,
        input: (async function* () {
          abort.abort();
          yield 'hello';
        })(),
      }),
    ).catch(() => undefined);
    assert.equal(fake.prompts.length, 0);
  });

  it('throws when the server disconnects mid-turn', async () => {
    const { fake, query } = await setup();
    fake.onPrompt = () => {
      setTimeout(() => void fake.close(), 10);
    };
    await assert.rejects(collect(query()), /disconnected/);
  });

  it('excludes the runner tokens from the child environment', () => {
    process.env.API_TOKEN = 'secret-api-token';
    process.env.WEBHOOK_TOKEN = 'secret-webhook-token';
    try {
      const config = testConfig();
      const env = opencodeChildEnv(config, 'pw');
      assert.equal(env.API_TOKEN, undefined);
      assert.equal(env.WEBHOOK_TOKEN, undefined);
      assert.equal(env.OPENCODE_PASSWORD, 'pw');
      assert.match(env.OPENCODE_CONFIG_CONTENT ?? '', /runner-default/);
      // Credentials live in the DB under DATA_DIR/opencode, isolated from the user's OpenCode.
      const base = `${config.dataDir}/opencode`;
      assert.equal(env.OPENCODE_DB, `${base}/opencode.db`);
      assert.equal(env.OPENCODE_CONFIG_DIR, `${base}/config`);
      // XDG dirs are inherited, so the agent's own gh/git/npm keep working.
      assert.equal(env.XDG_CONFIG_HOME, process.env.XDG_CONFIG_HOME);
      assert.equal(env.XDG_DATA_HOME, process.env.XDG_DATA_HOME);
    } finally {
      delete process.env.API_TOKEN;
      delete process.env.WEBHOOK_TOKEN;
    }
  });

  it("keeps the server's identity and the runner tokens out of the agent's shell", () => {
    const config = testConfig();
    const shell = opencodeShellEnv({
      ...opencodeChildEnv(config, 'pw'),
      OPENCODE_SERVER_PASSWORD: 'server-pw',
      API_TOKEN: 'secret-api-token',
      WEBHOOK_TOKEN: 'secret-webhook-token',
      PATH: '/usr/bin',
      XDG_CONFIG_HOME: '/home/node/.config',
      OPENCODE_DISABLE_AUTOUPDATE: '1',
    });
    for (const key of [
      'OPENCODE_DB',
      'OPENCODE_PASSWORD',
      'OPENCODE_SERVER_PASSWORD',
      'OPENCODE_CONFIG_DIR',
      'OPENCODE_CONFIG_CONTENT',
      'API_TOKEN',
      'WEBHOOK_TOKEN',
    ]) {
      assert.equal(shell[key], undefined, key);
    }
    // Everything else stays, so the agent's gh/git/npm and its own opencode keep working.
    assert.equal(shell.PATH, '/usr/bin');
    assert.equal(shell.XDG_CONFIG_HOME, '/home/node/.config');
    assert.equal(shell.OPENCODE_DISABLE_AUTOUPDATE, '1');
  });
});
