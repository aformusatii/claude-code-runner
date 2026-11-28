import { z } from 'zod';
import { permissionModeSchema } from './session.schema.ts';

export const harnessCapabilitiesSchema = z.object({
  permissionModes: z.array(permissionModeSchema),
  questions: z.boolean(),
  cost: z.boolean(),
  maxTurns: z.boolean(),
  maxBudgetUsd: z.boolean(),
  modelListing: z.boolean(),
  needsSetup: z.boolean(),
});
export type HarnessCapabilities = z.infer<typeof harnessCapabilitiesSchema>;

/** GET /api/harnesses entry. */
export const harnessViewSchema = z.object({
  id: z.string(),
  label: z.string(),
  available: z.boolean(),
  reason: z.string().nullable(),
  capabilities: harnessCapabilitiesSchema,
  defaultModel: z.string().nullable(),
});
export type HarnessView = z.infer<typeof harnessViewSchema>;

/** GET /api/harnesses/:id/models entry. `id` is `provider/model` for opencode. */
export const harnessModelSchema = z.object({ id: z.string(), name: z.string() });
export type HarnessModel = z.infer<typeof harnessModelSchema>;

/** GET /api/harnesses/opencode/providers entry. */
export const harnessProviderSchema = z.object({
  id: z.string(),
  name: z.string(),
  configured: z.boolean(),
  models: z.array(harnessModelSchema),
});
export type HarnessProvider = z.infer<typeof harnessProviderSchema>;

/** Body of PUT /api/harnesses/opencode/providers/:providerId/auth. */
export const setProviderAuthInputSchema = z.object({ apiKey: z.string().trim().min(1) });
export type SetProviderAuthInput = z.infer<typeof setProviderAuthInputSchema>;

/** Body of PUT /api/harnesses/:id/default-model. */
export const setDefaultModelInputSchema = z.object({ model: z.string().trim().min(1) });
export type SetDefaultModelInput = z.infer<typeof setDefaultModelInputSchema>;

const mcpModelIdsSchema = z.array(z.string().trim().min(1));

/**
 * Body of PUT /api/harnesses/:id/mcp-models. Accepts the documented object as
 * well as a bare array; null or [] resets to automatic.
 */
export const setMcpModelsInputSchema = z.union([
  mcpModelIdsSchema.nullable(),
  z.object({ models: mcpModelIdsSchema.nullable() }).transform((value) => value.models),
  z.object({ mcpModels: mcpModelIdsSchema.nullable() }).transform((value) => value.mcpModels),
]);
export type SetMcpModelsInput = z.infer<typeof setMcpModelsInputSchema>;

/** GET /api/harnesses/:id/mcp-models: the stored choice and the effective list. */
export const mcpModelsViewSchema = z.object({
  models: z.array(z.string()).nullable(),
  offered: z.array(z.string()),
});
export type McpModelsView = z.infer<typeof mcpModelsViewSchema>;

export const harnessIdParamSchema = z.object({ id: z.string().min(1) });
export const harnessProviderParamSchema = z.object({
  id: z.string().min(1),
  providerId: z.string().min(1),
});
