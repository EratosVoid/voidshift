// The HTTP side of `vsf serve`: the page, a small JSON API, and the checks
// that keep other websites and other machines out. It knows nothing about
// vsf itself; everything comes through a Backend, so tests use a fake.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { randomBytes } from 'node:crypto';
import { planAction, type Plan } from './actions.ts';
import { shapeState, type Snapshot } from './state.ts';

export interface ActionResult {
  ok: boolean;
  code: number;
  // The first useful line of what the command printed.
  message: string;
  output: string;
}

export interface Backend {
  snapshot(): Promise<Snapshot>;
  // One run in full: the run folder's record plus `vsf agents show`. Null when there is none.
  runDetail(card: string, stamp: string | undefined): Promise<unknown | null>;
  // A step log of a run the backend knows, tail only. Null when there is none.
  readLog(card: string, stamp: string, file: string, lines: number): Promise<string | null>;
  // The runner log (`vsf agents logs`).
  runnerLog(lines: number): Promise<string>;
  perform(plan: Plan): Promise<ActionResult>;
  close(): void;
}

export interface ServeOptions {
  backend: Backend;
  // The page, with {{NONCE}} where its script and style tags take a nonce.
  page: string;
  // Extra host names this server answers to (a tailnet name behind `tailscale serve`).
  hostNames?: string[];
}

// The header every POST must carry. A page on another origin cannot add it
// without a preflight, and this server answers no preflight.
export const ACTION_HEADER = 'x-vsf-serve';

const MAX_BODY = 16 * 1024;

function send(res: ServerResponse, status: number, body: string, type: string, extra: Record<string, string> = {}): void {
  res.writeHead(status, {
    'content-type': type,
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    'x-frame-options': 'DENY',
    'cross-origin-resource-policy': 'same-origin',
    ...extra,
  });
  res.end(body);
}

const json = (res: ServerResponse, status: number, value: unknown) => send(res, status, JSON.stringify(value), 'application/json; charset=utf-8');
const fail = (res: ServerResponse, status: number, error: string) => json(res, status, { error });

function readBody(req: IncomingMessage): Promise<string | null> {
  return new Promise((resolve) => {
    let size = 0;
    const parts: Buffer[] = [];
    // Past the limit the rest is read and dropped, so the answer can still be sent.
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size <= MAX_BODY) parts.push(c);
    });
    req.on('end', () => resolve(size > MAX_BODY ? null : Buffer.concat(parts).toString('utf8')));
    req.on('error', () => resolve(null));
  });
}

const csp = (nonce: string) =>
  `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`;

export function createServeServer(o: ServeOptions): Server {
  const extra = (o.hostNames ?? []).map((h) => h.toLowerCase());
  const server = createServer((req, res) => {
    void handle(req, res).catch((err) => {
      if (!res.headersSent) fail(res, 500, (err as Error).message.split('\n')[0] ?? 'Failed.');
      else res.end();
    });
  });
  // Serialises actions, so two clicks never run commands over each other.
  let queue: Promise<unknown> = Promise.resolve();

  const port = () => (server.address() as { port: number } | null)?.port ?? 0;

  // A Host (or an Origin's host) is ours when it is this server on loopback or
  // one of the names the owner passed.
  const ours = (host: string): boolean => {
    const h = host.toLowerCase();
    if (h === `127.0.0.1:${port()}` || h === `localhost:${port()}`) return true;
    const name = h.replace(/:\d+$/, '');
    return extra.includes(name);
  };

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const host = req.headers.host;
    if (!host || !ours(host)) return fail(res, 403, `Unknown host. Open this page as 127.0.0.1:${port()}; an ssh tunnel must use the same port on both ends. Another name needs vsf serve --host-name.`);
    const origin = req.headers.origin;
    if (origin !== undefined) {
      let originHost = '';
      try {
        originHost = new URL(origin).host;
      } catch {
        // "null" and junk fall through to the refusal
      }
      if (!originHost || !ours(originHost)) return fail(res, 403, 'Cross-origin request refused.');
    }
    const url = new URL(req.url ?? '/', 'http://x');
    const path = url.pathname;
    const method = req.method ?? 'GET';

    if (path === '/' || path === '/index.html') {
      if (method !== 'GET' && method !== 'HEAD') return fail(res, 405, 'Use GET.');
      const nonce = randomBytes(16).toString('base64');
      return send(res, 200, method === 'HEAD' ? '' : o.page.replaceAll('{{NONCE}}', nonce), 'text/html; charset=utf-8', { 'content-security-policy': csp(nonce) });
    }

    if (path === '/api/state' || path === '/api/run' || path === '/api/log' || path === '/api/runner-log') {
      if (method !== 'GET') return fail(res, 405, 'Use GET.');
      if (path === '/api/state') {
        const state = shapeState(await o.backend.snapshot());
        // The page polls with the revision it has; nothing new is a tiny answer.
        if (url.searchParams.get('rev') === state.rev) return json(res, 200, { rev: state.rev, unchanged: true });
        return json(res, 200, state);
      }
      if (path === '/api/runner-log') return json(res, 200, { text: await o.backend.runnerLog(lines(url, 200)) });
      const card = url.searchParams.get('card') ?? '';
      if (!/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,79}$/.test(card)) return fail(res, 400, 'Give a card.');
      const stamp = url.searchParams.get('stamp') ?? undefined;
      if (stamp !== undefined && !/^[A-Za-z0-9._:-]{1,80}$/.test(stamp)) return fail(res, 400, 'Bad stamp.');
      if (path === '/api/run') {
        const detail = await o.backend.runDetail(card, stamp);
        return detail ? json(res, 200, detail) : fail(res, 404, 'No such run.');
      }
      const file = url.searchParams.get('file') ?? '';
      if (!stamp || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}\.log$/.test(file)) return fail(res, 400, 'Give a run and a log file.');
      const text = await o.backend.readLog(card, stamp, file, lines(url, 400));
      return text === null ? fail(res, 404, 'No such log.') : json(res, 200, { text });
    }

    if (path === '/api/action') {
      if (method !== 'POST') return fail(res, 405, 'Use POST.');
      if (req.headers[ACTION_HEADER] !== '1') return fail(res, 403, `Missing ${ACTION_HEADER} header.`);
      const site = req.headers['sec-fetch-site'];
      if (site !== undefined && site !== 'same-origin' && site !== 'none') return fail(res, 403, 'Cross-site request refused.');
      if (!/^application\/json\b/i.test(req.headers['content-type'] ?? '')) return fail(res, 415, 'Send application/json.');
      const raw = await readBody(req);
      if (raw === null) return fail(res, 413, 'Body too large.');
      let body: unknown;
      try {
        body = JSON.parse(raw);
      } catch {
        return fail(res, 400, 'Not JSON.');
      }
      const state = shapeState(await o.backend.snapshot());
      const planned = planAction(body, state);
      if (!planned.ok) return fail(res, 400, planned.error);
      const done = queue.then(() => o.backend.perform(planned.plan));
      queue = done.catch(() => {});
      const result = await done;
      return json(res, 200, { ...result, cmd: planned.plan.cmd });
    }

    return fail(res, 404, 'Not found.');
  }

  return server;
}

function lines(url: URL, fallback: number): number {
  const n = Number(url.searchParams.get('lines'));
  return Number.isInteger(n) && n >= 1 && n <= 2000 ? n : fallback;
}
