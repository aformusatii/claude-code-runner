import { z } from 'zod';
import { permissionModeSchema } from './session.schema.ts';

/** GET /api/health and the `hello` SSE event. */
export const healthSchema = z.object({
  ok: z.boolean(),
  activeSessions: z.number().int().nonnegative(),
  maxActiveSessions: z.number().int().positive(),
  /** The modes a new REST session may use; bypass only when allowed. */
  permissionModes: z.array(permissionModeSchema),
});
export type Health = z.infer<typeof healthSchema>;
