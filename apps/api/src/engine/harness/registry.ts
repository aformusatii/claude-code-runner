import type { Config } from '../../env.ts';
import { createClaudeHarness } from './claude.ts';
import { createOpenCodeHarness } from './opencode/index.ts';
import type { Harness, HarnessId } from './types.ts';

export type HarnessRegistry = {
  /** Ids in registration order. */
  ids(): HarnessId[];
  get(id: string): Harness | undefined;
  list(): Harness[];
  /** The default harness id, falling back to the first registered one. */
  defaultId(): HarnessId;
  /** Stop every harness (e.g. a supervised child process) on runner shutdown. */
  shutdown(): void;
};

/**
 * Builds the harnesses a deployment offers. `built` lets tests inject fake
 * harnesses; production passes the defaults (the real SDK-backed claude and the
 * supervised opencode child). Only harnesses listed in ENABLED_HARNESSES are
 * kept, so adding `codex`/`pi` later is a registry entry, not a schema change.
 */
export function createHarnessRegistry(
  config: Config,
  built: Harness[] = [createClaudeHarness(config), createOpenCodeHarness(config)],
): HarnessRegistry {
  const enabled = new Set(config.enabledHarnesses);
  const byId = new Map<string, Harness>();
  for (const harness of built) {
    if (!enabled.has(harness.id)) continue;
    byId.set(harness.id, harness);
  }
  const firstId = byId.keys().next().value ?? 'claude';
  const defaultId = byId.has(config.defaultHarness) ? config.defaultHarness : firstId;
  return {
    ids: () => [...byId.keys()],
    get: (id) => byId.get(id),
    list: () => [...byId.values()],
    defaultId: () => defaultId,
    shutdown: () => {
      for (const harness of byId.values()) harness.shutdown?.();
    },
  };
}
