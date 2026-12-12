import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { planAction } from '../src/serve/actions.ts';
import { loadPage, startServer, type ServeHandle } from '../src/commands/serve.ts';
import { shapeState } from '../src/serve/state.ts';
import { FakeBackend } from './serve-fixture.ts';

const backend = new FakeBackend();
let h: ServeHandle;

before(async () => {
  h = await startServer({ backend, port: 0, hostNames: ['mac.tail1.ts.net'] });
});
after(async () => {
  await h.close();
});

interface Res {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
  json: any;
}

function call(path: string, o: { method?: string; headers?: Record<string, string>; body?: string; host?: string } = {}): Promise<Res> {
  return new Promise((resolve, reject) => {
    const r = request({ host: '127.0.0.1', port: h.port, path, method: o.method ?? 'GET', headers: { host: o.host ?? `127.0.0.1:${h.port}`, ...o.headers } }, (res) => {
      let body = '';
      res.on('data', (c) => (body += c));
      res.on('end', () => {
        let json: unknown;
        try {
          json = JSON.parse(body);
        } catch {
          // not JSON
        }
        resolve({ status: res.statusCode!, headers: res.headers, body, json });
      });
    });
    r.on('error', reject);
    r.end(o.body);
  });
}

const post = (body: unknown, headers: Record<string, string> = {}) =>
  call('/api/action', { method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body), headers: { 'content-type': 'application/json', 'x-vsf-serve': '1', ...headers } });

test('it listens on loopback only', async () => {
  assert.match(h.url, /^http:\/\/127\.0\.0\.1:\d+\/$/);
  const server = await import('node:net').then(({ connect }) => new Promise<boolean>((resolve) => {
    // A connection to the machine's other addresses must be refused.
    const c = connect({ host: '::1', port: h.port });
    c.on('error', () => resolve(true));
    c.on('connect', () => {
      c.destroy();
      resolve(false);
    });
  }));
  assert.equal(server, true);
});

test('it serves the page, with a nonce and a strict policy', async () => {
  const r = await call('/');
  assert.equal(r.status, 200);
  assert.match(String(r.headers['content-type']), /text\/html/);
  assert.match(r.body, /<title>vsf<\/title>/);
  const nonce = /nonce="([^"]+)"/.exec(r.body)?.[1];
  assert.ok(nonce);
  assert.match(String(r.headers['content-security-policy']), new RegExp(`script-src 'nonce-${nonce!.replace(/[+/=]/g, '\\$&')}'`));
  assert.equal(r.body.includes('{{NONCE}}'), false);
  assert.ok(loadPage().includes('{{NONCE}}'));
});

test('the API returns the state, and a known rev gets a short answer', async () => {
  const r = await call('/api/state');
  assert.equal(r.status, 200);
  assert.equal(r.json.host, 'test-host');
  assert.deepEqual(r.json.needsYou.map((x: { id: string }) => x.id), ['ENG-3', 'ENG-2', 'daily-report']);
  assert.equal(r.json.runs.length, 3);
  assert.equal(r.json.runs[0].dir, undefined);
  const again = await call(`/api/state?rev=${r.json.rev}`);
  assert.deepEqual(again.json, { rev: r.json.rev, unchanged: true });
});

test('a run, its log and the runner log come back; a log outside the run does not', async () => {
  assert.equal((await call('/api/run?card=ENG-3')).json.record.title, 'Title of ENG-3');
  assert.equal((await call('/api/run?card=ENG-99')).status, 404);
  assert.equal((await call('/api/log?card=ENG-3&stamp=s3&file=00-plan.log')).json.text, 'line one\nline two');
  assert.equal((await call('/api/log?card=ENG-3&stamp=s3&file=..%2F..%2Fetc%2Fpasswd')).status, 400);
  assert.equal((await call('/api/log?card=ENG-3&stamp=s3&file=other.log')).status, 404);
  assert.equal((await call('/api/runner-log')).json.text, 'runner log line');
});

test('an allowed action runs the command the plan names', async () => {
  backend.plans.length = 0;
  const r = await post({ action: 'retry', card: 'eng-2' });
  assert.equal(r.status, 200);
  assert.equal(r.json.ok, true);
  assert.equal(r.json.cmd, 'vsf agents retry ENG-2');
  assert.deepEqual(backend.plans, [{ kind: 'tool', tool: 'agents', command: 'retry', args: ['ENG-2'], cmd: 'vsf agents retry ENG-2' }]);
});

test('an unknown action is rejected and nothing runs', async () => {
  backend.plans.length = 0;
  for (const body of [{ action: 'rm' }, { action: 'exec', command: 'ls' }, { action: 'retry' }, { action: 'retry', card: 'ENG-2; ls' }, { action: 'run', card: 'ENG-1', workflow: 'build' }, { action: 'run', workflow: 'nope' }, { action: 'add', tool: 'jobs' }, { action: 'add', tool: 'awake' }, { action: 'dismiss', id: 'not-on-home' }, [], 'x']) {
    const r = await post(body);
    assert.equal(r.status, 400, JSON.stringify(body));
  }
  assert.deepEqual(backend.plans, []);
});

test('a cross-origin POST is rejected', async () => {
  backend.plans.length = 0;
  const r = await post({ action: 'pause' }, { origin: 'https://evil.example' });
  assert.equal(r.status, 403);
  assert.equal((await post({ action: 'pause' }, { origin: 'null' })).status, 403);
  assert.equal((await post({ action: 'pause' }, { 'sec-fetch-site': 'cross-site' })).status, 403);
  assert.deepEqual(backend.plans, []);
});

test('a POST without the header, or not JSON, is rejected', async () => {
  backend.plans.length = 0;
  const noHeader = await call('/api/action', { method: 'POST', body: '{"action":"pause"}', headers: { 'content-type': 'application/json' } });
  assert.equal(noHeader.status, 403);
  const form = await call('/api/action', { method: 'POST', body: 'action=pause', headers: { 'x-vsf-serve': '1', 'content-type': 'application/x-www-form-urlencoded' } });
  assert.equal(form.status, 415);
  assert.equal((await post('{nope')).status, 400);
  assert.equal((await post('x'.repeat(20_000))).status, 413);
  assert.deepEqual(backend.plans, []);
});

test('a wrong Host is rejected, a configured name is allowed', async () => {
  const refused = await call('/api/state', { host: `localhost:${h.port + 1}` });
  assert.equal(refused.status, 403);
  assert.match(String((refused.json as { error: string }).error), /127\.0\.0\.1:\d+.*same port.*--host-name/);
  assert.equal((await call('/api/state', { host: 'evil.example' })).status, 403);
  assert.equal((await call('/api/state', { host: `evil.example:${h.port}` })).status, 403);
  assert.equal((await call('/', { host: 'mac.tail1.ts.net' })).status, 200);
  const same = await post({ action: 'pause' }, { host: 'mac.tail1.ts.net', origin: 'https://mac.tail1.ts.net' });
  assert.equal(same.status, 200);
  const other = await post({ action: 'pause' }, { host: 'mac.tail1.ts.net', origin: 'https://evil.example' });
  assert.equal(other.status, 403);
});

test('other paths and methods are refused', async () => {
  assert.equal((await call('/etc/passwd')).status, 404);
  assert.equal((await call('/api/action')).status, 405);
  assert.equal((await call('/api/state', { method: 'POST' })).status, 405);
  assert.equal((await call('/', { method: 'DELETE' })).status, 405);
});

test('dismiss exists only when the agents version has it', async () => {
  const state = shapeState(await backend.snapshot());
  assert.equal(planAction({ action: 'dismiss', id: 'ENG-2' }, state).ok, true);
  backend.dismiss = false;
  const without = shapeState(await backend.snapshot());
  assert.equal(planAction({ action: 'dismiss', id: 'ENG-2' }, without).ok, false);
  backend.dismiss = true;
});

test('dismiss takes an age as its own action, and nothing else in its place', async () => {
  const state = shapeState(await backend.snapshot());
  const ok = planAction({ action: 'dismiss', older: '7d' }, state);
  assert.ok(ok.ok && ok.plan.cmd === 'vsf agents dismiss --older 7d');
  assert.equal(planAction({ action: 'dismiss', older: '36h' }, state).ok, true);
  for (const older of ['7', '0d', '7d; ls', '--yes', 7, '', '1000d']) assert.equal(planAction({ action: 'dismiss', older }, state).ok, false, String(older));
  assert.equal(planAction({ action: 'dismiss', older: '7d', id: 'ENG-2' }, state).ok, false);
  backend.dismiss = false;
  assert.equal(planAction({ action: 'dismiss', older: '7d' }, shapeState(await backend.snapshot())).ok, false);
  backend.dismiss = true;
});

test('run goes out as its own process, and add refuses a tool this machine cannot run', async () => {
  const state = shapeState(await backend.snapshot());
  const run = planAction({ action: 'run', workflow: 'daily-report' }, state);
  assert.deepEqual(run.ok && run.plan, { kind: 'spawn', args: ['agents', 'run', '--workflow', 'daily-report'], cmd: 'vsf agents run --workflow daily-report' });
  const add = planAction({ action: 'add', tool: 'awake' }, state);
  assert.deepEqual(add, { ok: false, error: 'awake cannot be added here: macOS only.' });
  assert.equal(planAction({ action: 'remove', tool: 'memory' }, state).ok, true);
});
