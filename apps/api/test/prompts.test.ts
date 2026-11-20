import assert from 'node:assert/strict';
import { describe, expect, it } from 'vitest';
import { answerToPrompt, buildPrompt, clipOneLine, clipText, describeTool } from '../src/engine/prompts.ts';
import { loadConfig } from '../src/env.ts';

const base = { id: 'p_1', sessionId: 's_1', project: 'x' };

const single = {
  question: 'Which hosts?',
  header: 'Hosts',
  multiSelect: false,
  options: [{ label: 'a', description: '' }],
};
const multi = {
  question: 'Which hosts?',
  header: 'Hosts',
  multiSelect: true,
  options: [
    { label: 'a', description: '' },
    { label: 'b', description: '' },
  ],
};

describe('prompt helpers', () => {
  it('describeTool gives a short readable action', () => {
    assert.equal(describeTool('Bash', { command: 'df -h' }), 'run: df -h');
    assert.equal(describeTool('Edit', { file_path: '/a/b.ts' }), 'edit /a/b.ts');
    assert.equal(describeTool('Write', { file_path: '/a/c.ts' }), 'write /a/c.ts');
    assert.equal(describeTool('WebFetch', { url: 'http://x' }), 'fetch http://x');
    assert.match(describeTool('mcp__grafana__query', { q: 'up' }), /^use mcp__grafana__query \{"q":"up"\}$/);
  });

  it('keeps line breaks in text but flattens one-line values', () => {
    expect(clipText('line one\nline two')).toBe('line one\nline two');
    expect(clipOneLine('line one\nline two')).toBe('line one line two');
    expect(clipText('x'.repeat(30), 10)).toHaveLength(10);
  });

  it('builds a permission prompt with the harness label', () => {
    const prompt = buildPrompt(
      base,
      { kind: 'permission', tool: 'Bash', input: { command: 'df -h' } },
      'Claude',
    );
    assert.equal(prompt.kind, 'permission');
    assert.equal(prompt.text, 'Claude wants to run: df -h');
    assert.equal(prompt.tool, 'Bash');
    assert.deepEqual(prompt.input, { command: 'df -h' });
  });

  it('builds a question prompt from parsed questions', () => {
    const prompt = buildPrompt(base, { kind: 'question', questions: [single] }, 'Claude');
    assert.equal(prompt.kind, 'question');
    assert.equal(prompt.text, 'Which hosts? Options: a.');
    assert.deepEqual(prompt.questions, [single]);
  });

  it('answerToPrompt validates and normalises a neutral answer', () => {
    const permission = buildPrompt(base, { kind: 'permission', tool: 'Bash', input: {} }, 'Claude');
    assert.deepEqual(answerToPrompt(permission, { allow: true }), { kind: 'allow' });
    assert.deepEqual(answerToPrompt(permission, { allow: false }), {
      kind: 'deny',
      message: 'The user declined.',
    });
    assert.deepEqual(answerToPrompt(permission, { allow: false, message: 'no' }), {
      kind: 'deny',
      message: 'no',
    });
    assert.throws(() => answerToPrompt(permission, { answers: ['x'] }), /allow/);

    const question = buildPrompt(base, { kind: 'question', questions: [multi] }, 'Claude');
    assert.deepEqual(answerToPrompt(question, { answers: [['a', 'b']] }), {
      kind: 'answers',
      answers: [['a', 'b']],
    });
    assert.deepEqual(answerToPrompt(question, { answers: ['a'] }), { kind: 'answers', answers: ['a'] });
    assert.deepEqual(answerToPrompt(question, { text: 'all of them' }), {
      kind: 'text',
      text: 'all of them',
    });
    assert.throws(() => answerToPrompt(question, { answers: [''] }), /non-empty/);
    assert.throws(() => answerToPrompt(question, { answers: [] }), /exactly 1 item/);
  });
});

describe('configuration', () => {
  it('refuses to start without a real API token or with an unsafe mode', () => {
    assert.throws(() => loadConfig({}), /API_TOKEN is required/);
    assert.throws(
      () => loadConfig({ API_TOKEN: 'x'.repeat(20), PERMISSION_MODE: 'bypassPermissions' }),
      /ALLOW_BYPASS_PERMISSIONS/,
    );
    const config = loadConfig({
      API_TOKEN: 'x'.repeat(20),
      PROMPT_TIMEOUT_MINUTES: '5',
      MAX_BUDGET_USD: '2.5',
    });
    assert.equal(config.promptTimeoutMs, 300_000);
    assert.equal(config.maxBudgetUsd, 2.5);
  });

  it('drops bypass from MCP modes unless opted in, and validates the mode list', () => {
    const dropped = loadConfig({
      API_TOKEN: 'x'.repeat(20),
      MCP_PERMISSION_MODES: 'default,bypassPermissions,plan',
    });
    assert.deepEqual(dropped.mcpPermissionModes, ['default', 'plan']);

    const kept = loadConfig({
      API_TOKEN: 'x'.repeat(20),
      ALLOW_BYPASS_PERMISSIONS: 'true',
      MCP_PERMISSION_MODES: 'default,bypassPermissions,plan',
    });
    assert.deepEqual(kept.mcpPermissionModes, ['default', 'bypassPermissions', 'plan']);

    assert.throws(
      () => loadConfig({ API_TOKEN: 'x'.repeat(20), MCP_PERMISSION_MODES: 'default,nope' }),
      /MCP_PERMISSION_MODES/,
    );
  });

  it('validates the harness list and default', () => {
    const config = loadConfig({
      API_TOKEN: 'x'.repeat(20),
      DEFAULT_HARNESS: 'claude',
      ENABLED_HARNESSES: 'claude',
    });
    assert.equal(config.defaultHarness, 'claude');
    assert.deepEqual(config.enabledHarnesses, ['claude']);

    // opencode is enabled by default now, so it is a valid default too.
    const opencode = loadConfig({ API_TOKEN: 'x'.repeat(20), DEFAULT_HARNESS: 'opencode' });
    assert.equal(opencode.defaultHarness, 'opencode');
    assert.deepEqual(opencode.enabledHarnesses, ['claude', 'opencode']);

    assert.throws(
      () => loadConfig({ API_TOKEN: 'x'.repeat(20), DEFAULT_HARNESS: 'codex' }),
      /DEFAULT_HARNESS/,
    );
    assert.throws(
      () => loadConfig({ API_TOKEN: 'x'.repeat(20), ENABLED_HARNESSES: '' }),
      /ENABLED_HARNESSES/,
    );
  });
});
