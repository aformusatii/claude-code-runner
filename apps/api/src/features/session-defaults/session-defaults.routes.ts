import { setSessionDefaultsInputSchema } from '@app/shared';
import { Hono } from 'hono';
import type { Service } from '../../engine/service.ts';
import { validate } from '../../lib/validation.ts';

/**
 * GET/PUT /api/session-defaults. There is deliberately no MCP tool for this:
 * an agent must not be able to change the defaults it runs under.
 */
export function createSessionDefaultRoutes(service: Service) {
  return new Hono()
    .get('/', async (c) => c.json(await service.sessionDefaults()))
    .put('/', validate('json', setSessionDefaultsInputSchema), async (c) =>
      c.json(await service.setSessionDefaults(c.req.valid('json'))),
    );
}
