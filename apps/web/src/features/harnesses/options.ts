import type { HarnessCapabilities, HarnessProvider, HarnessView, PermissionMode } from '@app/shared';

/**
 * Pure logic for the new-session form: how a harness's capabilities filter the
 * permission-mode list, the model picker and the advanced fields. Kept free of
 * React so it can be unit-tested.
 */

export interface HarnessFormOptions {
  /** Permission modes the selected harness supports (the form shows exactly these). */
  permissionModes: PermissionMode[];
  /** True when the model is chosen from a server list rather than free text. */
  modelListing: boolean;
  showMaxTurns: boolean;
  showMaxBudgetUsd: boolean;
  needsSetup: boolean;
}

export function harnessFormOptions(harness: HarnessView | undefined): HarnessFormOptions {
  const capabilities: HarnessCapabilities = harness?.capabilities ?? {
    permissionModes: [],
    questions: false,
    cost: false,
    maxTurns: false,
    maxBudgetUsd: false,
    modelListing: false,
    needsSetup: false,
  };
  return {
    permissionModes: [...capabilities.permissionModes],
    modelListing: capabilities.modelListing,
    showMaxTurns: capabilities.maxTurns,
    showMaxBudgetUsd: capabilities.maxBudgetUsd,
    needsSetup: capabilities.needsSetup,
  };
}

/** True when OpenCode is enabled but no provider has a key yet — the first-time setup call to action. */
export function needsOpenCodeSetup(harnesses: HarnessView[], providers: HarnessProvider[]): boolean {
  const opencode = harnesses.find((harness) => harness.id === 'opencode');
  if (!opencode?.capabilities.needsSetup) return false;
  return providers.length > 0 && !providers.some((provider) => provider.configured);
}

/** A display label for a harness id, for the small badge on sessions. */
export function harnessLabel(id: string): string {
  switch (id) {
    case 'claude':
      return 'Claude';
    case 'opencode':
      return 'OpenCode';
    default:
      return id;
  }
}
