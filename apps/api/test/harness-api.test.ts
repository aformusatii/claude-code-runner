import assert from 'node:assert/strict';
import type { PermissionMode } from '@app/shared';
import { afterEach, describe, it } from 'vitest';
import { openDatabase } from '../src/db/client.ts';
import { runMigrations } from '../src/db/migrate.ts';
import { createBus } from '../src/engine/bus.ts';
import { createHarnessRegistry } from '../src/engine/harness/registry.ts';
import type { Harness } from '../src/engine/harness/types.ts';
import { SessionManager } from '../src/engine/session.ts';
import { createStore } from '../src/engine/store.ts';
import { type Started, startApp, testConfig, waitFor } from './helpers.ts';

const apps: Started[] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

async function app(...args: Parameters<typeof startApp>) {
  const started = await startApp(...args);
  apps.push(started);
  return started;
}

function limitedHarness(id: string, modes: readonly PermissionMode[]): Harness {
  return {
    id,
    label: id,
    capabilities: {
      permissionModes: modes,
      questions: false,
      cost: false,
      maxTurns: false,
      maxBudgetUsd: false,
      modelListing: false,
      needsSetup: false,
    },
    async availability() {
      return { available: true, reason: null };
    },
    query() {
      throw new Error('not used');
    },
  };
}

describe('harness field and alias', () => {
  it('defaults to claude and exposes the deprecated alias', async () => {
    const { request } = await app(async () => 'ok');
    const created = await request('POST', '/api/sessions', { prompt: 'x' });
    assert.equal(created.status, 201);
    const session = created.body as { harness: string; harnessSessionId: string | null };
    assert.equal(session.harness, 'claude');
    const idle = (await waitFor(async () => {
      const { body } = await request('GET', `/api/sessions/${(created.body as { id: string }).id}`);
      return (body as { status: string }).status === 'idle' ? body : undefined;
    })) as { harnessSessionId: string | null; claudeSessionId: string | null };
    assert.ok(idle.harnessSessionId);
    assert.equal(idle.claudeSessionId, idle.harnessSessionId);
  });

  it('accepts an explicit harness', async () => {
    const { request } = await app(async () => 'ok');
    const created = await request('POST', '/api/sessions', { prompt: 'x', harness: 'claude' });
    assert.equal(created.status, 201);
    assert.equal((created.body as { harness: string }).harness, 'claude');
  });

  it('rejects an unknown harness with the supported ids', async () => {
    const { request } = await app(async () => 'ok');
    const created = await request('POST', '/api/sessions', { prompt: 'x', harness: 'codex' });
    assert.equal(created.status, 400);
    const body = created.body as { error: { code: string; fields: Record<string, string> } };
    assert.equal(body.error.code, 'VALIDATION_ERROR');
    assert.match(body.error.fields.harness, /claude/);
  });
});

describe('harness capability validation', () => {
  it('rejects a permission mode the harness does not support', async () => {
    const config = testConfig({ defaultHarness: 'limited', enabledHarnesses: ['limited'] });
    const connection = openDatabase(':memory:');
    runMigrations(connection.db);
    const harnesses = createHarnessRegistry(config, [limitedHarness('limited', ['default'])]);
    const manager = new SessionManager(config, harnesses, createStore(connection.db), createBus());
    await assert.rejects(
      manager.create({
        prompt: 'x',
        project: '.',
        cwd: config.workspaceRoot,
        source: { kind: 'api' },
        permissionMode: 'acceptEdits',
      }),
      /does not support permissionMode "acceptEdits"/,
    );
    connection.sqlite.close();
  });
});

describe('GET /api/harnesses', () => {
  it('lists the claude harness and its models', async () => {
    const { request } = await app(async () => 'ok');
    const listed = await request('GET', '/api/harnesses');
    assert.equal(listed.status, 200);
    const harnesses = listed.body as {
      id: string;
      label: string;
      available: boolean;
      capabilities: { modelListing: boolean };
      defaultModel: string | null;
    }[];
    assert.equal(harnesses.length, 1);
    assert.equal(harnesses[0]!.id, 'claude');
    assert.equal(harnesses[0]!.label, 'Claude');
    assert.equal(harnesses[0]!.available, true);
    assert.equal(harnesses[0]!.capabilities.modelListing, true);
    assert.equal(harnesses[0]!.defaultModel, null);

    const models = await request('GET', '/api/harnesses/claude/models');
    assert.equal(models.status, 200);
    assert.deepEqual(
      (models.body as { id: string }[]).map((model) => model.id),
      ['sonnet', 'opus', 'haiku'],
    );
  });

  it('answers 404 for an unknown harness', async () => {
    const { request } = await app(async () => 'ok');
    const models = await request('GET', '/api/harnesses/codex/models');
    assert.equal(models.status, 404);
  });
});
