import type { HarnessProvider, HarnessView } from '@app/shared';
import { describe, expect, it } from 'vitest';
import { harnessFormOptions, needsOpenCodeSetup } from './options.ts';

const harness = (overrides: Partial<HarnessView>): HarnessView => ({
  id: 'claude',
  label: 'Claude',
  available: true,
  reason: null,
  capabilities: {
    permissionModes: ['default', 'acceptEdits', 'plan', 'auto', 'dontAsk', 'bypassPermissions'],
    questions: true,
    cost: true,
    maxTurns: true,
    maxBudgetUsd: true,
    modelListing: true,
    needsSetup: false,
  },
  defaultModel: null,
  ...overrides,
});

const provider = (overrides: Partial<HarnessProvider>): HarnessProvider => ({
  id: 'deepseek',
  name: 'DeepSeek',
  configured: false,
  models: [{ id: 'deepseek/deepseek-chat', name: 'DeepSeek Chat' }],
  ...overrides,
});

describe('harness form options', () => {
  it('filters permission modes and advanced fields by capabilities', () => {
    expect(harnessFormOptions(undefined).permissionModes).toEqual([]);
    expect(harnessFormOptions(harness({})).permissionModes).toEqual([
      'default',
      'acceptEdits',
      'plan',
      'auto',
      'dontAsk',
      'bypassPermissions',
    ]);
    expect(harnessFormOptions(harness({})).showMaxTurns).toBe(true);
    expect(harnessFormOptions(harness({})).showMaxBudgetUsd).toBe(true);

    const limited = harness({
      id: 'opencode',
      capabilities: {
        permissionModes: ['default', 'plan'],
        questions: true,
        cost: false,
        maxTurns: false,
        maxBudgetUsd: false,
        modelListing: true,
        needsSetup: true,
      },
    });
    const options = harnessFormOptions(limited);
    expect(options.permissionModes).toEqual(['default', 'plan']);
    expect(options.showMaxTurns).toBe(false);
    expect(options.showMaxBudgetUsd).toBe(false);
    expect(options.needsSetup).toBe(true);
  });

  it('flags the OpenCode first-time setup call to action', () => {
    expect(needsOpenCodeSetup([harness({})], [provider({ configured: true })])).toBe(false);
    expect(needsOpenCodeSetup([harness({})], [provider({ configured: false })])).toBe(false); // no opencode harness
    expect(
      needsOpenCodeSetup(
        [
          harness({ id: 'claude' }),
          harness({ id: 'opencode', capabilities: { ...harness({}).capabilities, needsSetup: true } }),
        ],
        [provider({ configured: false })],
      ),
    ).toBe(true);
    expect(
      needsOpenCodeSetup(
        [
          harness({ id: 'claude' }),
          harness({ id: 'opencode', capabilities: { ...harness({}).capabilities, needsSetup: true } }),
        ],
        [provider({ configured: true })],
      ),
    ).toBe(false);
  });
});
