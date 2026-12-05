import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { ModelRef } from '../src/engine/harness/opencode/types.ts';

type FakePermission = {
  id: string;
  sessionID: string;
  action: string;
  resources: string[];
  message?: string;
};

type FakeForm = {
  id: string;
  sessionID: string;
  title: string;
  fields: {
    key: string;
    title?: string;
    type?: string;
    options?: { value: string; label: string; description?: string }[];
  }[];
};

/**
 * An in-process stand-in for `opencode serve` v2.3.0: the HTTP endpoints and
 * SSE the harness uses, with no real binary and no network. Tests script its
 * event stream via `onPrompt` and inspect the calls the harness made.
 */
export class FakeOpenCodeServer {
  readonly password = 'fake-password';
  baseUrl = '';

  integrations = [
    { id: 'deepseek', name: 'DeepSeek', methods: [{ type: 'key' }] },
    { id: 'opencode', name: 'OpenCode', methods: [{ type: 'oauth' }] },
  ];
  models = [{ id: 'deepseek-chat', name: 'DeepSeek Chat', providerID: 'deepseek' }];
  credentials: { id: string; integrationID: string; active: boolean }[] = [];

  permissionReplies: { sessionID: string; requestID: string; decision: string; message?: string }[] = [];
  formReplies: { sessionID: string; formID: string; answer: Record<string, unknown> }[] = [];
  formCancels: { sessionID: string; formID: string; message: string | null }[] = [];
  /** When set, form replies fail like OpenCode's FormInvalidAnswerError. */
  rejectFormReplies = false;
  prompts: { sessionID: string; text: string }[] = [];
  environments: { sessionID: string; variables: Record<string, string> }[] = [];
  /** When set, PUT environment fails like an OpenCode without the endpoint. */
  rejectEnvironment = false;
  agents: string[] = [];
  modelsSet: ModelRef[] = [];
  keysSet: string[] = [];
  deletedCredentials: string[] = [];
  interrupts = 0;

  permissions: FakePermission[] = [];
  forms: FakeForm[] = [];

  /** Invoked after a prompt is received; tests emit the turn's events here. */
  onPrompt?: (sessionID: string, text: string) => void;

  private server: Server;
  private sse = new Set<ServerResponse>();
  private sessions = new Map<string, { id: string }>();
  private nextSession = 1;
  private nextPermission = 1;
  private nextForm = 1;
  private nextCredential = 1;

  constructor() {
    this.server = createServer((req, res) => void this.handle(req, res));
  }

  async listen(): Promise<void> {
    await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', resolve));
    this.baseUrl = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  async close(): Promise<void> {
    for (const res of [...this.sse]) res.end();
    this.sse.clear();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  /** Emits one SSE event to every connected client. */
  emit(name: string, data: Record<string, unknown>): void {
    const block = `event: ${name}\ndata: ${JSON.stringify({ type: name, data })}\n\n`;
    for (const res of [...this.sse]) res.write(block);
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', this.baseUrl);
    const path = url.pathname;
    const method = req.method ?? 'GET';

    if (method === 'GET' && path === '/api/event') {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      this.sse.add(res);
      res.on('close', () => this.sse.delete(res));
      return;
    }

    const body = await readJson(req);

    // Session create.
    if (method === 'POST' && path === '/api/session') {
      const id = `ses_${this.nextSession++}`;
      this.sessions.set(id, { id });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: { id } }));
      return;
    }

    const match = path.match(/^\/api\/session\/(ses_[^/]+)(?:\/(.+))?$/);
    if (match) {
      const sessionID = match[1]!;
      const rest = match[2] ?? '';
      if (method === 'PUT' && rest === 'environment') {
        if (this.rejectEnvironment) {
          res.writeHead(404, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ message: 'Not Found' }));
          return;
        }
        const variables = (body as { variables: Record<string, string> }).variables;
        this.environments.push({ sessionID, variables });
        res.writeHead(204).end();
        return;
      }
      if (method === 'POST' && rest === 'agent') {
        this.agents.push(String((body as { agent?: string }).agent ?? ''));
        res.writeHead(204).end();
        return;
      }
      if (method === 'POST' && rest === 'model') {
        this.modelsSet.push((body as { model: ModelRef }).model);
        res.writeHead(204).end();
        return;
      }
      if (method === 'POST' && rest === 'prompt') {
        const text = String((body as { text?: string }).text ?? '');
        this.prompts.push({ sessionID, text });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ data: { id: `msg_${this.nextSession++}` } }));
        // Emit the turn's events after the response, so the subscriber sees them.
        setImmediate(() => this.onPrompt?.(sessionID, text));
        return;
      }
      if (method === 'POST' && rest === 'interrupt') {
        this.interrupts += 1;
        res.writeHead(200).end();
        return;
      }
      const permissionReply = rest.match(/^permission\/(per_\d+)\/reply$/);
      if (method === 'POST' && permissionReply) {
        const requestID = permissionReply[1]!;
        this.permissionReplies.push({
          sessionID,
          requestID,
          decision: String((body as { decision?: string }).decision ?? ''),
          ...(typeof (body as { message?: string }).message === 'string'
            ? { message: (body as { message?: string }).message }
            : {}),
        });
        res.writeHead(204).end();
        return;
      }
      const formCancel = rest.match(/^form\/(frm_\d+)$/);
      if (method === 'DELETE' && formCancel) {
        this.formCancels.push({
          sessionID,
          formID: formCancel[1]!,
          message: url.searchParams.get('message'),
        });
        res.writeHead(204).end();
        return;
      }
      const formReply = rest.match(/^form\/(frm_\d+)\/reply$/);
      if (method === 'POST' && formReply && this.rejectFormReplies) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({ _tag: 'FormInvalidAnswerError', id: formReply[1], message: 'invalid answer' }),
        );
        return;
      }
      if (method === 'POST' && formReply) {
        const formID = formReply[1]!;
        this.formReplies.push({
          sessionID,
          formID,
          answer: (body as { answer?: Record<string, unknown> }).answer ?? {},
        });
        res.writeHead(204).end();
        return;
      }
    }

    if (method === 'GET' && path === '/api/model') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: this.models }));
      return;
    }
    if (method === 'GET' && path === '/api/integration') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: this.integrations }));
      return;
    }
    if (method === 'GET' && path === '/api/credential') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: this.credentials }));
      return;
    }
    const connectKey = path.match(/^\/api\/integration\/([^/]+)\/connect\/key$/);
    if (method === 'POST' && connectKey) {
      const integrationID = connectKey[1]!;
      // The runner only records the integration; the key is never stored here.
      this.keysSet.push(integrationID);
      this.credentials.push({ id: `cred_${this.nextCredential++}`, integrationID, active: true });
      res.writeHead(204).end();
      return;
    }
    const deleteCredential = path.match(/^\/api\/credential\/(cred_\d+)$/);
    if (method === 'DELETE' && deleteCredential) {
      const id = deleteCredential[1]!;
      this.deletedCredentials.push(id);
      this.credentials = this.credentials.filter((credential) => credential.id !== id);
      res.writeHead(204).end();
      return;
    }

    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ message: `unhandled ${method} ${path}` }));
  }
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  const text = Buffer.concat(chunks).toString('utf8');
  if (!text) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
