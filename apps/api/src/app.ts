import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { cors } from 'hono/cors';
import { HTTPException } from 'hono/http-exception';
import { logger } from 'hono/logger';
import { secureHeaders } from 'hono/secure-headers';
import type { Service } from './engine/service.ts';
import type { Config } from './env.ts';
import { createHarnessRoutes } from './features/harnesses/harnesses.routes.ts';
import { createHealthRoutes } from './features/health/health.routes.ts';
import { createProjectRoutes } from './features/projects/projects.routes.ts';
import { createPromptRoutes } from './features/prompts/prompts.routes.ts';
import { createSessionDefaultRoutes } from './features/session-defaults/session-defaults.routes.ts';
import { createSessionRoutes } from './features/sessions/sessions.routes.ts';
import { createStreamRoutes } from './features/stream/stream.routes.ts';
import type { StreamHub } from './features/stream/stream-hub.ts';
import { isAuthorized } from './lib/auth.ts';
import { AppError, forbiddenOrigin, notFound, payloadTooLarge, unauthorized } from './lib/errors.ts';
import { instructions } from './mcp/instructions.ts';
import { registerWebApp } from './static.ts';

const MAX_BODY_BYTES = 1_000_000;

export type AppOptions = {
  config: Config;
  service: Service;
  hub: StreamHub;
  mcp: { fetch(request: Request): Promise<Response> };
  /** Absolute path of apps/web/dist. When set, the SPA is served too. */
  webDistDir?: string;
  /** Enables CORS for the Vite dev server origin. Never on in production. */
  enableCors?: boolean;
  /** Logs one line per request. Off in tests to keep the output readable. */
  logRequests?: boolean;
};

/** Self-description at GET /api, so an agent can learn the API without the README. */
const OVERVIEW = {
  name: 'claude-code-runner',
  about:
    'Runs coding agent sessions in project folders. Start a session with a prompt, then follow it with GET /api/stream, poll it, or receive webhooks. ' +
    'When the agent asks a question or wants permission, the session status is "waiting" and the prompt is listed; answer it to let the agent continue. ' +
    'The same session engine is available through the REST API, the MCP endpoint at /mcp and the web app at /.',
  auth: 'Authorization: Bearer <API_TOKEN> on every /api endpoint except GET /api and GET /api/health, and on /mcp',
  endpoints: [
    ['GET /api', 'This description.'],
    ['GET /api/health', 'Runner status and the permission modes a new session may use.'],
    ['GET /api/projects', 'Folders the agent can work in. Use a name as "project".'],
    [
      'POST /api/sessions',
      '{"prompt": "...", "project"?: "name", "harness"?: "claude|opencode", "permissionMode"?, "model"?, "maxTurns"?, "maxBudgetUsd"?, "source"?: "web|api"} → the session (201)',
    ],
    ['GET /api/sessions', 'All sessions, newest first. ?status=running|waiting|idle|stopped|failed'],
    ['GET /api/harnesses', 'The available agent harnesses and their capabilities.'],
    ['GET /api/harnesses/:id/models', 'The models a harness accepts.'],
    ['GET /api/harnesses/:id/mcp-models', 'The models offered over MCP, or null for automatic.'],
    [
      'GET /api/session-defaults',
      'The harness, model and permission mode new sessions use when a request omits them.',
    ],
    [
      'PUT /api/session-defaults',
      '{"harness": "...", "model": string|null, "permissionMode": "..."} → the effective defaults',
    ],
    ['GET /api/mcp/instructions', 'The text MCP clients receive at initialize.'],
    [
      'GET /api/sessions/:id',
      'Status, pending prompts, lastText (progress), lastResult (the answer of the finished turn).',
    ],
    ['GET /api/sessions/:id/events', '?after=<seq>&wait=<seconds, max 60> → what the agent did (long-poll).'],
    [
      'POST /api/sessions/:id/messages',
      '{"text": "...", "interrupt"?: true} → continue; queued if the agent is busy.',
    ],
    ['POST /api/sessions/:id/stop', 'Stop the running turn; the conversation can be continued later.'],
    ['DELETE /api/sessions/:id', 'Stop and forget the session.'],
    ['GET /api/prompts', 'Every pending question / permission request, oldest first.'],
    ['POST /api/prompts/:id', 'Answer it. Each prompt says how in "answerWith".'],
    [
      'GET /api/stream',
      'Server-Sent Events: hello, session, event, prompt, prompt_closed, turn_done, failed.',
    ],
    ['/mcp', 'MCP Streamable HTTP endpoint with tools for the same sessions.'],
  ].map(([route, does]) => ({ route, does })),
  statuses: {
    running: 'The agent is working',
    waiting: 'The agent waits for an answer to a prompt',
    idle: 'turn finished, read lastResult; send a message to continue',
    stopped: 'stopped by a user',
    failed: 'The agent crashed or could not start, see error',
  },
};

/**
 * Builds the Hono app without starting a server, so tests can call
 * `app.request(...)` against an in-memory database.
 */
export function createApp({
  config,
  service,
  hub,
  mcp,
  webDistDir,
  enableCors = false,
  logRequests = false,
}: AppOptions) {
  const app = new Hono();

  if (logRequests) app.use('*', logger());

  app.use(
    '*',
    secureHeaders({
      contentSecurityPolicy: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'"],
        // Radix positions popovers with inline `style` attributes.
        styleSrc: ["'self'", "'unsafe-inline'"],
        imgSrc: ["'self'", 'data:'],
        fontSrc: ["'self'"],
        connectSrc: ["'self'"],
        manifestSrc: ["'self'"],
        workerSrc: ["'self'"],
        objectSrc: ["'none'"],
        baseUri: ["'none'"],
        formAction: ["'self'"],
        frameAncestors: ["'none'"],
      },
    }),
  );

  if (enableCors) {
    app.use('/api/*', cors({ origin: ['http://localhost:5173', 'http://127.0.0.1:5173'] }));
  }

  app.use(
    '/api/*',
    bodyLimit({
      maxSize: MAX_BODY_BYTES,
      onError: () => {
        throw payloadTooLarge(MAX_BODY_BYTES);
      },
    }),
  );

  app.use('/api/*', async (c, next) => {
    // The self-description and the health check stay open; everything else,
    // including the SSE stream, needs the token.
    if (c.req.path === '/api' || c.req.path === '/api/') return next();
    if (c.req.path === '/api/health') return next();
    if (!isAuthorized(c.req.header('authorization'), config.apiToken)) throw unauthorized();
    return next();
  });

  // MCP is protected by the same bearer token and an origin allowlist. A
  // browser page on the LAN must never be able to drive the runner by calling
  // /mcp with the user's ambient cookies; server-side MCP clients send no
  // Origin at all.
  for (const path of ['/mcp', '/mcp/*']) {
    app.use(
      path,
      bodyLimit({
        maxSize: MAX_BODY_BYTES,
        onError: () => {
          throw payloadTooLarge(MAX_BODY_BYTES);
        },
      }),
    );
    app.use(path, async (c, next) => {
      const origin = c.req.header('origin');
      if (origin && !config.mcpAllowedOrigins.includes(origin)) throw forbiddenOrigin(origin);
      if (!isAuthorized(c.req.header('authorization'), config.apiToken)) throw unauthorized();
      return next();
    });
  }

  app.get('/api', (c) => c.json(OVERVIEW));
  app.route('/api/health', createHealthRoutes(service));
  app.route('/api/harnesses', createHarnessRoutes(service));
  app.route('/api/projects', createProjectRoutes(service));
  app.route('/api/session-defaults', createSessionDefaultRoutes(service));
  app.route('/api/sessions', createSessionRoutes(service));
  app.route('/api/prompts', createPromptRoutes(service));
  app.route('/api/stream', createStreamRoutes(hub));
  app.get('/api/mcp/instructions', async (c) =>
    c.json({ text: instructions(config, await service.catalog()) }),
  );

  // Unknown API paths get a JSON 404 here, so they never fall through to the
  // SPA fallback and come back as index.html.
  app.all('/api/*', () => {
    throw notFound('This API endpoint does not exist. GET /api lists the API.');
  });

  app.all('/mcp', (c) => mcp.fetch(c.req.raw));
  app.all('/mcp/*', () => {
    throw notFound('The MCP endpoint is /mcp.');
  });

  // The old API paths moved under /api. Answer them clearly instead of
  // serving the SPA shell with a 200, which would confuse an old caller.
  for (const legacy of ['health', 'projects', 'sessions', 'prompts']) {
    app.all(`/${legacy}`, () => {
      throw notFound(`The API moved under /api. Use /api/${legacy}.`);
    });
    app.all(`/${legacy}/*`, () => {
      throw notFound(`The API moved under /api. Use /api/${legacy}.`);
    });
  }

  if (webDistDir) registerWebApp(app, webDistDir);

  app.notFound((c) => c.json(new AppError(404, 'NOT_FOUND', 'Not found.').toBody(), 404));

  app.onError((error, c) => {
    if (error instanceof AppError) {
      return c.json(error.toBody(), error.status);
    }
    // Hono and its middleware throw HTTPException, e.g. 400 for malformed JSON.
    if (error instanceof HTTPException && error.status < 500) {
      const body = new AppError(error.status, 'VALIDATION_ERROR', error.message || 'Bad request.');
      return c.json(body.toBody(), error.status);
    }
    // Anything else is a bug. Log the details, but never send them to clients.
    console.error(error);
    return c.json(new AppError(500, 'INTERNAL_ERROR', 'Something went wrong on the server.').toBody(), 500);
  });

  return app;
}
