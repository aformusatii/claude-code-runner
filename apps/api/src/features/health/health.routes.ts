import { Hono } from 'hono';
import type { Service } from '../../engine/service.ts';

export function createHealthRoutes(service: Service) {
  return new Hono().get('/', (c) => c.json(service.health()));
}
