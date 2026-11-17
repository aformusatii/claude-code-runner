import { answerPromptInputSchema, promptIdParamSchema } from '@app/shared';
import { Hono } from 'hono';
import type { Service } from '../../engine/service.ts';
import { validate } from '../../lib/validation.ts';

export function createPromptRoutes(service: Service) {
  return new Hono()
    .get('/', (c) => c.json(service.listPrompts()))
    .post('/:id', validate('param', promptIdParamSchema), validate('json', answerPromptInputSchema), (c) => {
      const answer = c.req.valid('json');
      return c.json(service.answerPrompt(c.req.valid('param').id, answer));
    });
}
