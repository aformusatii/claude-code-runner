import {
  createSessionInputSchema,
  eventsQuerySchema,
  sendMessageInputSchema,
  sessionIdParamSchema,
  sessionsQuerySchema,
} from '@app/shared';
import { Hono } from 'hono';
import type { Service } from '../../engine/service.ts';
import { validate } from '../../lib/validation.ts';

export function createSessionRoutes(service: Service) {
  return new Hono()
    .post('/', validate('json', createSessionInputSchema), async (c) => {
      const input = c.req.valid('json');
      const session = await service.createSession(input, input.source ?? 'api');
      c.header('Location', `/api/sessions/${session.id}`);
      return c.json(session, 201);
    })

    .get('/', validate('query', sessionsQuerySchema), (c) => {
      const { status } = c.req.valid('query');
      return c.json(service.listSessions({ status }));
    })

    .get('/:id', validate('param', sessionIdParamSchema), (c) => {
      return c.json(service.getSession(c.req.valid('param').id));
    })

    .get(
      '/:id/events',
      validate('param', sessionIdParamSchema),
      validate('query', eventsQuerySchema),
      async (c) => {
        const { after, wait } = c.req.valid('query');
        const result = await service.events(c.req.valid('param').id, after, wait, c.req.raw.signal);
        return c.json(result);
      },
    )

    .post(
      '/:id/messages',
      validate('param', sessionIdParamSchema),
      validate('json', sendMessageInputSchema),
      async (c) => {
        const { text, interrupt } = c.req.valid('json');
        const result = await service.sendMessage(c.req.valid('param').id, text, interrupt === true);
        return c.json(result, 202);
      },
    )

    .post('/:id/stop', validate('param', sessionIdParamSchema), (c) => {
      return c.json(service.stopSession(c.req.valid('param').id));
    })

    .delete('/:id', validate('param', sessionIdParamSchema), (c) => {
      service.deleteSession(c.req.valid('param').id);
      return c.body(null, 204);
    });
}
