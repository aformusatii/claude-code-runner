import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { PermissionMode } from '@app/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { openDatabase } from '../src/db/client.ts';
import { runMigrations } from '../src/db/migrate.ts';
import { createBus } from '../src/engine/bus.ts';
import { createHarnessRegistry } from '../src/engine/harness/registry.ts';
import type { Harness } from '../src/engine/harness/types.ts';
import { createService } from '../src/engine/service.ts';
import { SessionManager } from '../src/engine/session.ts';
import { createStore } from '../src/engine/store.ts';
import { type Started, startApp, testConfig } from './helpers.ts';

const apps: Started[] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

async function app(...args: Parameters<typeof startApp>) {
  const started = await startApp(...args);
  apps.push(started);
  return started;
}

type Defaults = { harness: string; model: string | null; project: string | null; permissionMode: string };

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

describe('GET/PUT /api/session-defaults', () => {
  it('falls back to the environment defaults when nothing is stored', async () => {
    const { request } = await app(async () => 'ok');
    const got = await request('GET', '/api/session-defaults');
    assert.equal(got.status, 200);
    expect(got.body).toEqual({ harness: 'claude', model: null, project: null, permissionMode: 'default' });
  });

  it('stores all three and returns the effective values', async () => {
    const { request } = await app(async () => 'ok');
    const put = await request('PUT', '/api/session-defaults', {
      harness: 'claude',
      permissionMode: 'plan',
      model: 'opus',
      project: 'homelab',
    });
    assert.equal(put.status, 200);
    expect(put.body).toEqual({
      harness: 'claude',
      model: 'opus',
      project: 'homelab',
      permissionMode: 'plan',
    });
    expect((await request('GET', '/api/session-defaults')).body).toEqual(put.body);
    // The model is the harness's own default model, not a second setting.
    expect(
      ((await request('GET', '/api/harnesses')).body as { defaultModel: string }[])[0]!.defaultModel,
    ).toBe('opus');
  });

  it('uses the stored defaults for a REST session, and lets explicit values win', async () => {
    const { request } = await app(async () => 'ok');
    await request('PUT', '/api/session-defaults', {
      harness: 'claude',
      permissionMode: 'plan',
      model: 'opus',
      project: 'homelab',
    });

    const fromDefaults = await request('POST', '/api/sessions', { prompt: 'x' });
    assert.equal(fromDefaults.status, 201);
    expect((fromDefaults.body as { project: string; options: unknown }).project).toBe('homelab');
    expect((fromDefaults.body as { options: unknown }).options).toEqual({
      permissionMode: 'plan',
      model: 'opus',
    });

    const explicit = await request('POST', '/api/sessions', {
      prompt: 'y',
      project: 'EchoDotClientV1',
      permissionMode: 'acceptEdits',
      model: 'haiku',
    });
    assert.equal(explicit.status, 201);
    expect((explicit.body as { project: string }).project).toBe('EchoDotClientV1');
    expect((explicit.body as { options: unknown }).options).toEqual({
      permissionMode: 'acceptEdits',
      model: 'haiku',
    });
  });

  it('clears the harness default model with null', async () => {
    const { request } = await app(async () => 'ok');
    await request('PUT', '/api/session-defaults', {
      harness: 'claude',
      permissionMode: 'default',
      model: 'opus',
      project: null,
    });
    const cleared = await request('PUT', '/api/session-defaults', {
      harness: 'claude',
      permissionMode: 'default',
      model: null,
      project: null,
    });
    assert.equal(cleared.status, 200);
    const got = (await request('GET', '/api/session-defaults')).body as Defaults;
    expect(got.model).toBeNull();
  });

  it('validates the default project folder stays inside the workspace', async () => {
    const { request, config } = await app(async () => 'ok');
    fs.symlinkSync('/etc', path.join(config.workspaceRoot, 'escape'));
    for (const project of ['/etc', '../etc', 'escape', 'nope']) {
      const refused = await request('PUT', '/api/session-defaults', {
        harness: 'claude',
        permissionMode: 'default',
        model: null,
        project,
      });
      assert.equal(refused.status === 400 || refused.status === 404, true, project);
    }
  });

  it('falls back to the workspace root when no default project is set', async () => {
    const { request } = await app(async () => 'ok');
    const created = await request('POST', '/api/sessions', { prompt: 'x' });
    assert.equal(created.status, 201);
    expect((created.body as { project: string }).project).toBe('.');
  });

  it('treats default-like project values as the configured default folder', async () => {
    const { request } = await app(async () => 'ok', { maxActiveSessions: 20 });
    await request('PUT', '/api/session-defaults', {
      harness: 'claude',
      permissionMode: 'default',
      model: null,
      project: 'homelab',
    });
    for (const project of ['default', 'DEFAULT', ' Default ', ' ', '', '.']) {
      const created = await request('POST', '/api/sessions', { prompt: 'x', project });
      assert.equal(created.status, 201, JSON.stringify(project));
      expect((created.body as { project: string }).project).toBe('homelab');
    }
    // A real folder name still wins.
    const real = await request('POST', '/api/sessions', { prompt: 'y', project: 'EchoDotClientV1' });
    assert.equal(real.status, 201);
    expect((real.body as { project: string }).project).toBe('EchoDotClientV1');
  });

  it('falls back to the workspace root for default-like values with no default folder', async () => {
    const { request } = await app(async () => 'ok', { maxActiveSessions: 20 });
    for (const project of ['default', '.', '', ' ']) {
      const created = await request('POST', '/api/sessions', { prompt: 'x', project });
      assert.equal(created.status, 201, JSON.stringify(project));
      expect((created.body as { project: string }).project).toBe('.');
    }
  });

  it('explains a stored default project that no longer exists', async () => {
    const { request, runner } = await app(async () => 'ok');
    runner.store.setSetting('defaults:project', 'gone');
    const created = await request('POST', '/api/sessions', { prompt: 'x' });
    assert.equal(created.status, 400);
    expect((created.body as { error: { fields: Record<string, string> } }).error.fields.project).toContain(
      'Set another in Settings or pass project',
    );
  });

  it('validates the harness, permission mode and model', async () => {
    const { request } = await app(async () => 'ok');
    const unknown = await request('PUT', '/api/session-defaults', {
      harness: 'codex',
      permissionMode: 'default',
      model: null,
      project: null,
    });
    assert.equal(unknown.status, 400);
    expect((unknown.body as { error: { fields: Record<string, string> } }).error.fields.harness).toContain(
      'Unknown harness "codex"',
    );

    const badMode = await request('PUT', '/api/session-defaults', {
      harness: 'claude',
      permissionMode: 'yolo',
      model: null,
      project: null,
    });
    assert.equal(badMode.status, 400);

    const badModel = await request('PUT', '/api/session-defaults', {
      harness: 'claude',
      permissionMode: 'default',
      model: 'gpt-nope',
      project: null,
    });
    assert.equal(badModel.status, 400);
    expect((badModel.body as { error: { fields: Record<string, string> } }).error.fields.model).toContain(
      'Unknown model',
    );
  });

  it('refuses bypassPermissions unless the runner opted in', async () => {
    const { request } = await app(async () => 'ok');
    const refused = await request('PUT', '/api/session-defaults', {
      harness: 'claude',
      permissionMode: 'bypassPermissions',
      model: null,
      project: null,
    });
    assert.equal(refused.status, 400);
    expect(
      (refused.body as { error: { fields: Record<string, string> } }).error.fields.permissionMode,
    ).toContain('ALLOW_BYPASS_PERMISSIONS');
  });

  it('applies a stored bypass default to REST sessions even though it is not an MCP choice', async () => {
    const { request } = await app(async () => 'ok', { allowBypassPermissions: true });
    const put = await request('PUT', '/api/session-defaults', {
      harness: 'claude',
      permissionMode: 'bypassPermissions',
      model: null,
      project: null,
    });
    assert.equal(put.status, 200);
    const created = await request('POST', '/api/sessions', { prompt: 'x' });
    assert.equal(created.status, 201);
    expect((created.body as { options: { permissionMode: string } }).options.permissionMode).toBe(
      'bypassPermissions',
    );
  });

  it('rejects a mode the selected harness does not support', async () => {
    const config = testConfig({ defaultHarness: 'limited', enabledHarnesses: ['limited'] });
    const connection = openDatabase(':memory:');
    runMigrations(connection.db);
    const store = createStore(connection.db);
    const harnesses = createHarnessRegistry(config, [limitedHarness('limited', ['default'])]);
    const manager = new SessionManager(config, harnesses, store, createBus());
    const service = createService({ manager, config, harnesses, store });
    await expect(
      service.setSessionDefaults({
        harness: 'limited',
        permissionMode: 'acceptEdits',
        model: null,
        project: null,
      }),
    ).rejects.toThrow(/does not support permissionMode "acceptEdits"/);
    await expect(
      service.setSessionDefaults({
        harness: 'missing',
        permissionMode: 'default',
        model: null,
        project: null,
      }),
    ).rejects.toThrow(/Unknown harness "missing"/);

    // A stored default that the harness cannot run is an operator error: the
    // start fails clearly instead of silently changing the mode.
    store.setSetting('defaults:permissionMode', 'acceptEdits');
    await expect(service.createSession({ prompt: 'x' }, 'api')).rejects.toThrow(
      /runner default permissionMode "acceptEdits" is not supported by harness "limited"/,
    );
    connection.sqlite.close();
  });
});
