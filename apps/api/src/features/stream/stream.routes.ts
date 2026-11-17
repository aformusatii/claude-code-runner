import { Hono } from 'hono';
import type { StreamHub } from './stream-hub.ts';

export function createStreamRoutes(hub: StreamHub) {
  return new Hono().get('/', (c) => hub.handle(c));
}
