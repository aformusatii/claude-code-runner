import { projectsQuerySchema } from '@app/shared';
import { Hono } from 'hono';
import type { Service } from '../../engine/service.ts';
import { validate } from '../../lib/validation.ts';

export function createProjectRoutes(service: Service) {
  return new Hono().get('/', validate('query', projectsQuerySchema), async (c) => {
    const { query } = c.req.valid('query');
    return c.json(await service.listProjects(query));
  });
}
