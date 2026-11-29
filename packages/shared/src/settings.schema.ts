import { z } from 'zod';
import { permissionModeSchema } from './session.schema.ts';

/**
 * The runner-level defaults a new session uses when a front door does not name
 * a harness, model or permission mode. `model: null` means "the harness's own
 * default" (the per-harness `defaultModel` setting, then the deployment env).
 */
export const sessionDefaultsViewSchema = z.object({
  harness: z.string(),
  model: z.string().nullable(),
  /** The stored default project folder; null means "not configured" (workspace root). */
  project: z.string().nullable(),
  permissionMode: permissionModeSchema,
});
export type SessionDefaultsView = z.infer<typeof sessionDefaultsViewSchema>;

/**
 * Body of PUT /api/session-defaults. A replace, not a patch: the three values
 * are validated together, because a permission mode or model is only valid for
 * one harness at a time. `model: null` clears the harness default model.
 */
export const setSessionDefaultsInputSchema = z.object({
  harness: z.string().trim().min(1, '"harness" is required'),
  model: z.string().trim().min(1, '"model" must be a non-empty string or null').nullable(),
  project: z.string().trim().min(1, '"project" must be a folder inside the workspace or null').nullable(),
  permissionMode: permissionModeSchema,
});
export type SetSessionDefaultsInput = z.infer<typeof setSessionDefaultsInputSchema>;
