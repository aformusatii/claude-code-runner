import type { ModelInfo, ModelRef } from './types.ts';

/** The canonical id callers store and pass: `provider/model`. */
export function qualifiedModelId(model: Pick<ModelInfo, 'id' | 'providerID'>): string {
  return `${model.providerID}/${model.id}`;
}

export type ModelMatch<T extends Pick<ModelInfo, 'id' | 'providerID'>> = {
  /** The exact provider-qualified match, when there is one. */
  exact: T | undefined;
  /** Models whose bare id equals the selection (legacy sessions and defaults). */
  bare: T[];
};

/**
 * The ONE resolution rule for OpenCode ids, shared by the harness and the
 * service. An exact `provider/model` wins; otherwise a bare id resolves only
 * when exactly one provider offers it.
 */
export function matchModel<T extends Pick<ModelInfo, 'id' | 'providerID'>>(
  models: readonly T[],
  selection: string,
): ModelMatch<T> {
  const exact = models.find((model) => qualifiedModelId(model) === selection);
  if (exact) return { exact, bare: [] };
  return { exact: undefined, bare: models.filter((model) => model.id === selection) };
}

/** The harness's model reference for an already-resolved catalog model. */
export function toModelRef(model: Pick<ModelInfo, 'id' | 'providerID'>): ModelRef {
  return { id: model.id, providerID: model.providerID };
}
