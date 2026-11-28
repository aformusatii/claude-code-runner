import {
  harnessIdParamSchema,
  harnessProviderParamSchema,
  setDefaultModelInputSchema,
  setMcpModelsInputSchema,
  setProviderAuthInputSchema,
} from '@app/shared';
import { Hono } from 'hono';
import type { Service } from '../../engine/service.ts';
import { validate } from '../../lib/validation.ts';

/**
 * GET /api/harnesses and the per-harness model, provider and default-model
 * endpoints. Provider keys flow straight to OpenCode's own auth store; the
 * runner never persists, logs or returns them.
 */
export function createHarnessRoutes(service: Service) {
  return new Hono()
    .get('/', async (c) => c.json(await service.harnesses()))
    .get('/:id/models', validate('param', harnessIdParamSchema), async (c) =>
      c.json(await service.harnessModels(c.req.valid('param').id)),
    )
    .get('/:id/mcp-models', validate('param', harnessIdParamSchema), async (c) => {
      const { id } = c.req.valid('param');
      const models = service.getMcpModels(id);
      const entry = (await service.catalog()).find((harness) => harness.id === id);
      return c.json({ models, offered: entry?.offeredModels ?? [] });
    })
    .put(
      '/:id/mcp-models',
      validate('param', harnessIdParamSchema),
      validate('json', setMcpModelsInputSchema),
      async (c) => {
        const { id } = c.req.valid('param');
        await service.setMcpModels(id, c.req.valid('json'));
        return c.body(null, 204);
      },
    )
    .get('/:id/providers', validate('param', harnessIdParamSchema), async (c) =>
      c.json(await service.harnessProviders(c.req.valid('param').id)),
    )
    .put(
      '/:id/providers/:providerId/auth',
      validate('param', harnessProviderParamSchema),
      validate('json', setProviderAuthInputSchema),
      async (c) => {
        const { id, providerId } = c.req.valid('param');
        const { apiKey } = c.req.valid('json');
        await service.setProviderAuth(id, providerId, apiKey);
        return c.body(null, 204);
      },
    )
    .delete('/:id/providers/:providerId/auth', validate('param', harnessProviderParamSchema), async (c) => {
      const { id, providerId } = c.req.valid('param');
      await service.removeProviderAuth(id, providerId);
      return c.body(null, 204);
    })
    .put(
      '/:id/default-model',
      validate('param', harnessIdParamSchema),
      validate('json', setDefaultModelInputSchema),
      async (c) => {
        const { id } = c.req.valid('param');
        const { model } = c.req.valid('json');
        await service.setDefaultModel(id, model);
        return c.body(null, 204);
      },
    );
}
