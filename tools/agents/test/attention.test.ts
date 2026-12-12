import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isAuthFailure, watchTracker, type Tracker } from '../src/tracker.ts';
import { dedupePath } from '../src/launchd.ts';
import { LOGIN_WARN_MS, needsYou, plainReason, type NeedsYouItem } from '../src/attention.ts';
import { controlCommands, controlUsage, needsYouLines, probes, usesEngine } from '../src/control.ts';
import { keptLine } from '../src/index.ts';
import { storeSecret } from '../src/secrets.ts';
import { agentsDir, readAgentsConfig, writeAgentsConfig, type Workflow } from '../src/config.ts';
import { readDismissed, readTrackerAuth, setRunnerWanted, setTrackerAuth, type RunEntry, type RunRecord } from '../src/state.ts';
import type { ToolContext } from '../src/types.ts';

const NOW = new Date('2026-12-11T12:00:00.000Z');
const iso = (daysAgo: number, hours = 0) => new Date(NOW.getTime() - daysAgo * 86_400_000 - hours * 3_600_000).toISOString();
const stampOf = (isoTime: string) => isoTime.replace(/[:.]/g, '-');

let n = 0;
// A run entry; `ago` is how long ago it ended, in days.
function run(card: string, outcome: RunRecord['outcome'], ago: number, over: Partial<RunRecord> = {}): RunEntry {
  const at = iso(ago, n++ / 100);
  const record: RunRecord = { card, title: `Title of ${card}`, workflow: 'build', trigger: 'go', source: 'linear', steps: [], outcome, startedAt: at, endedAt: at, ...over };
  return { card, stamp: stampOf(at), dir: `/runs/${card}/${stampOf(at)}`, record, logs: [] };
}

const ids = (items: NeedsYouItem[]) => items.map((i) => `${i.kind}:${i.id}`);

test('a card needs you when its latest run is parked or failed', () => {
  const items = needsYou({ runs: [run('ENG-1', 'parked', 1, { reason: 'x' }), run('ENG-2', 'failed', 1), run('ENG-3', 'verified', 1), run('ENG-4', 'done', 1), run('ENG-5', 'running', 0), run('ENG-6', 'cancelled', 1), run('ENG-7', 'changes', 1), run('ENG-8', 'interrupted', 1)], now: NOW });
  assert.deepEqual(ids(items).sort(), ['card:ENG-1', 'card:ENG-2']);
});

test('a later success clears a card, a later failure of an earlier success shows it, and a card shows once', () => {
  const items = needsYou({
    runs: [run('ENG-1', 'failed', 5), run('ENG-1', 'verified', 2), run('ENG-2', 'verified', 5), run('ENG-2', 'failed', 2), run('ENG-2', 'parked', 4), run('ENG-3', 'failed', 3), run('ENG-3', 'failed', 1)],
    now: NOW,
  });
  assert.deepEqual(ids(items).sort(), ['card:ENG-2', 'card:ENG-3']);
});

test('an item has no age limit and carries its details', () => {
  const [item] = needsYou({ runs: [run('ENG-9', 'failed', 40, { reason: 'The Dev step failed: exit 1. Log: x', prUrl: 'https://github.com/x/y/pull/9' })], now: NOW });
  assert.equal(item!.kind, 'card');
  assert.equal(item!.id, 'ENG-9');
  assert.equal(item!.title, 'Title of ENG-9');
  assert.equal(item!.reason, 'The dev step failed.');
  assert.equal(item!.rawReason, 'The Dev step failed: exit 1. Log: x');
  assert.equal(item!.prUrl, 'https://github.com/x/y/pull/9');
  assert.equal(item!.workflow, 'build');
  assert.ok(item!.at && item!.stamp);
});

test('a job needs you when its latest run failed and no later run succeeded', () => {
  const cronRun = (outcome: RunRecord['outcome'], ago: number, workflow = 'nightly') => run(`NIGHTLY-${n}`, outcome, ago, { source: 'cron', workflow, trigger: '0 5 * * *' });
  const items = needsYou({
    runs: [cronRun('failed', 3), cronRun('done', 1), cronRun('done', 4, 'weekly'), cronRun('failed', 2, 'weekly'), cronRun('failed', 6, 'other'), cronRun('failed', 1, 'other'), cronRun('failed', 2, 'cleaned'), cronRun('verified', 1, 'cleaned')],
    now: NOW,
  });
  assert.deepEqual(ids(items).sort(), ['job:other', 'job:weekly']);
  assert.equal(items.find((i) => i.id === 'other')!.kind, 'job');
});

test('a dismissal hides the run it was for, and a newer failure brings the item back', () => {
  const old = run('ENG-1', 'failed', 3);
  const dismissed = { 'card:ENG-1': old.stamp };
  assert.deepEqual(needsYou({ runs: [old], dismissed, now: NOW }), []);
  const newer = run('ENG-1', 'parked', 1);
  assert.deepEqual(ids(needsYou({ runs: [newer, old], dismissed, now: NOW })), ['card:ENG-1']);
  const job = run('J-1', 'failed', 2, { source: 'cron', workflow: 'nightly' });
  assert.deepEqual(needsYou({ runs: [job], dismissed: { 'job:nightly': job.stamp }, now: NOW }), []);
  assert.deepEqual(ids(needsYou({ runs: [run('J-2', 'failed', 0, { source: 'cron', workflow: 'nightly' }), job], dismissed: { 'job:nightly': job.stamp }, now: NOW })), ['job:nightly']);
});

test('cards with a pull request come first, then newest first, and the box leads', () => {
  const items = needsYou({
    runs: [run('ENG-1', 'failed', 1), run('ENG-2', 'failed', 3, { prUrl: 'p2' }), run('ENG-3', 'parked', 2, { prUrl: 'p3' }), run('ENG-4', 'failed', 0.5), run('J-1', 'failed', 0.2, { source: 'cron', workflow: 'nightly' })],
    window: { checkedAt: NOW.toISOString(), utilization: 95, resetsAt: new Date(NOW.getTime() + 3_600_000).toISOString() },
    pauseAt: 90,
    now: NOW,
  });
  assert.deepEqual(ids(items), ['box:window', 'card:ENG-3', 'card:ENG-2', 'job:nightly', 'card:ENG-4', 'card:ENG-1']);
});

test('the box: a failing login, a login ending within a week, a held window', () => {
  const base = { runs: [], now: NOW };
  assert.deepEqual(needsYou({ ...base, login: { ok: true, expiresAt: new Date(NOW.getTime() + 30 * 86_400_000).toISOString() } }), []);
  assert.deepEqual(needsYou({ ...base, login: null }), []);
  assert.deepEqual(needsYou({ ...base, login: { ok: true } }), []);
  const failing = needsYou({ ...base, login: { ok: false, detail: 'claude not logged in', fix: 'claude, then /login' } });
  assert.deepEqual(ids(failing), ['box:login']);
  assert.match(failing[0]!.reason, /login is not working/);
  assert.match(failing[0]!.reason, /claude, then \/login/);
  assert.equal(failing[0]!.rawReason, 'claude not logged in');
  const soon = needsYou({ ...base, login: { ok: true, expiresAt: new Date(NOW.getTime() + 5 * 86_400_000).toISOString() } });
  assert.match(soon[0]!.reason, /expires in 5 days \(2026-12-16\)/);
  const edge = needsYou({ ...base, login: { ok: true, expiresAt: new Date(NOW.getTime() + LOGIN_WARN_MS + 1000).toISOString() } });
  assert.deepEqual(edge, []);
  const past = needsYou({ ...base, login: { ok: true, expiresAt: new Date(NOW.getTime() - 1000).toISOString() } });
  assert.match(past[0]!.reason, /has expired/);
  const reset = new Date(NOW.getTime() + 3_600_000).toISOString();
  assert.deepEqual(ids(needsYou({ ...base, window: { checkedAt: NOW.toISOString(), utilization: 95, resetsAt: reset }, pauseAt: 90 })), ['box:window']);
  assert.deepEqual(needsYou({ ...base, window: { checkedAt: NOW.toISOString(), utilization: 50, resetsAt: reset }, pauseAt: 90 }), []);
  assert.deepEqual(needsYou({ ...base, window: { checkedAt: NOW.toISOString(), error: 'down' }, pauseAt: 90 }), []);
});

test('the box: a tracker key that fails and a runner that should be running', () => {
  const base = { runs: [], now: NOW };
  assert.deepEqual(needsYou({ ...base, trackers: [], runnerDown: false }), []);
  const items = needsYou({ ...base, trackers: [{ kind: 'linear', detail: 'Linear refused the API key (401)' }, { kind: 'voidtrack', detail: 'no VoidTrack API key' }], runnerDown: true });
  assert.deepEqual(ids(items), ['box:tracker:linear', 'box:tracker:voidtrack', 'box:runner']);
  assert.match(items[0]!.reason, /Linear is not accepting the API key/);
  assert.match(items[0]!.reason, /vsf agents key\./);
  assert.match(items[1]!.reason, /vsf agents key --voidtrack\./);
  assert.equal(items[0]!.rawReason, 'Linear refused the API key (401)');
  assert.match(items[2]!.reason, /vsf agents start/);
});

test('an item says if it is stuck or failed', () => {
  const items = needsYou({ runs: [run('ENG-1', 'parked', 1), run('ENG-2', 'failed', 1), run('J-1', 'failed', 1, { source: 'cron', workflow: 'nightly', trigger: '0 5 * * *' })], now: NOW });
  const state = (id: string) => items.find((i) => i.id === id)!.state;
  assert.equal(state('ENG-1'), 'stuck');
  assert.equal(state('ENG-2'), 'failed');
  assert.equal(state('nightly'), 'failed');
});

test('only a refused key (401 or 403) counts as a tracker fault, not a timeout or a 500', () => {
  assert.equal(isAuthFailure(Object.assign(new Error('x'), { status: 401 })), true);
  assert.equal(isAuthFailure(Object.assign(new Error('x'), { status: 403 })), true);
  assert.equal(isAuthFailure(Object.assign(new Error('x'), { status: 500 })), false);
  assert.equal(isAuthFailure(new Error('could not reach Linear (ETIMEDOUT)')), false);
  assert.equal(isAuthFailure(null), false);
});

test('plainReason turns recorded reasons into plain words', () => {
  const cases: [string, RegExp][] = [
    ['The dev agent stopped: the dev agent ended without a RESULT line', /stopped without saying if it finished/],
    ['Checks still failed after 3 dev rounds. PR: https://x/pull/1', /Tests still failed after 3 tries\. The work is in a pull request/],
    ['Checks still failed after 2 plan rounds.', /plan still failed review after 2 tries/],
    ['The Plan step failed: OAuth session expired', /login had expired/],
    ['The run stopped without finishing: its process ended before it could record an outcome.', /cut off before it finished/],
    ['Something went wrong: git fetch failed: error: cannot lock ref', /Git could not update its copy/],
    ['Something went wrong: git worktree add failed: fatal', /working folder/],
    ['The Editor step failed: exit null. Log: 01-editor.log', /editor step was cut off/],
    ['The Hull step failed: exit 143. Log: x', /hull step was cut off/],
    ['The Blueprint step failed: exit 2. Log: x', /blueprint step failed\./],
    ['The Merge step failed: exit 1. Log: x', /merge check did not pass/],
    ['The brief step was cut off before it finished (exit null). Log: 00-brief.log', /brief step was cut off\./],
    ['The run was cut off twice, so it is not queued again.', /cut off twice/],
    ['The dev agent made no commits.', /without changing anything/],
    ['The dev agent stopped: no network', /said it was blocked: no network/],
    ['No plan comment (starting with "## Plan") was found. Publish a plan first.', /no plan comment/],
    ['Boom happened. And more.', /^Boom happened\.$/],
    ['', /gave no reason/],
  ];
  for (const [raw, want] of cases) assert.match(plainReason(raw), want, raw);
  assert.ok(plainReason('x'.repeat(500)).length <= 142);
});

test('the list leads with a count and folds items over a week old into one line', () => {
  const at = (days: number) => new Date(NOW.getTime() - days * 86_400_000).toISOString();
  const item = (id: string, days: number, over: Partial<NeedsYouItem> = {}): NeedsYouItem => ({ kind: 'card', id, title: 'T', reason: 'It broke.', at: at(days), ...over });
  const lines = needsYouLines([{ kind: 'box', id: 'window', reason: 'The window is held.' }, item('ENG-1', 1, { prUrl: 'https://p/1' }), item('ENG-2', 2), item('ENG-3', 9), item('ENG-4', 30)], NOW.getTime());
  assert.equal(lines[0], '3 things need you.');
  assert.equal(lines[1], '  The window is held.');
  assert.match(lines[2]!, /^  ENG-1 "T" \(.+\): It broke\. PR: https:\/\/p\/1 vsf agents retry ENG-1, or vsf agents dismiss ENG-1\.$/);
  assert.match(lines[3]!, /^  ENG-2 "T"/);
  assert.equal(lines[4], '2 more from over a week ago. vsf agents dismiss --older 7d clears them.');
  assert.equal(lines.length, 5);
  assert.deepEqual(needsYouLines([], NOW.getTime()), ['Nothing needs you.']);
  assert.deepEqual(needsYouLines([item('ENG-1', 1)], NOW.getTime()).slice(0, 1), ['1 thing needs you.']);
  assert.match(needsYouLines([item('ENG-3', 9)], NOW.getTime()).join('\n'), /^Nothing new needs you\. 1 more from over a week ago\./);
});

// A config dir with run folders written for real, and a runner that never runs the real engine.
probes.login = () => null;
const nightly = { triggers: [{ source: 'cron', schedule: '0 5 * * *', task: 'Scout' }], steps: ['vs-dev'], maxRounds: 1, project: 'p' } as unknown as Workflow;

function rig() {
  const configDir = mkdtempSync(join(tmpdir(), 'vsf-attn-'));
  writeAgentsConfig(configDir, { ...readAgentsConfig(configDir), workflows: { nightly } });
  const logs: string[] = [];
  const ctx = { configDir, log: (l: string) => logs.push(l) } as unknown as ToolContext;
  const write = (card: string, ago: number, over: Partial<RunRecord> = {}) => {
    const at = new Date(Date.now() - ago * 3_600_000).toISOString();
    const stamp = stampOf(at);
    const dir = join(agentsDir(configDir), 'runs', card, stamp);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'run.json'), JSON.stringify({ card, title: `Title ${card}`, workflow: 'build', trigger: 'go', source: 'linear', steps: [], outcome: 'failed', startedAt: at, endedAt: at, ...over }));
    return stamp;
  };
  return { configDir, logs, ctx, write };
}

test('status --json has needsYou with the item shape, and status keeps its other fields', async () => {
  const { logs, ctx, write } = rig();
  write('ENG-1', 2, { outcome: 'parked', reason: 'Checks still failed after 3 dev rounds. PR: https://x/pull/1', prUrl: 'https://x/pull/1' });
  write('ENG-2', 3, { outcome: 'verified' });
  assert.equal(await controlCommands.status!(['--json'], ctx), 0);
  const out = JSON.parse(logs.join('\n'));
  assert.equal(out.needsYou.length, 1);
  assert.deepEqual(Object.keys(out.needsYou[0]).sort(), ['at', 'id', 'kind', 'prUrl', 'rawReason', 'reason', 'stamp', 'state', 'title', 'workflow']);
  assert.equal(out.needsYou[0].kind, 'card');
  assert.equal(out.needsYou[0].reason, 'Tests still failed after 3 tries. The work is in a pull request.');
  for (const k of ['engine', 'runner', 'current', 'running', 'parked', 'failed', 'interrupted', 'jobs', 'workflows', 'projects', 'window', 'maxRuns']) assert.ok(k in out || out[k] === undefined, k);
});

test('status leads with how many things need you and drops the wall of old failures', async () => {
  const { logs, ctx, write } = rig();
  write('ENG-1', 2, { outcome: 'failed', reason: 'Something went wrong: git fetch failed: error: cannot lock ref refs/remotes/origin/x' });
  write('ENG-2', 24 * 10, { outcome: 'failed', reason: 'old' });
  write('ENG-3', 24 * 11, { outcome: 'parked', reason: 'old' });
  assert.equal(await controlCommands.status!([], ctx), 0);
  assert.equal(logs[0], '1 thing needs you.');
  assert.match(logs[1]!, /^  ENG-1 "Title ENG-1" \(.+\): Git could not update its copy of the repo\. Safe to retry\. vsf agents retry ENG-1, or vsf agents dismiss ENG-1\.$/);
  assert.equal(logs[2], '2 more from over a week ago. vsf agents dismiss --older 7d clears them.');
  assert.ok(!logs.some((l) => /cannot lock ref|^Failed:|^Parked:/.test(l)), logs.join('\n'));
  assert.ok(logs.length <= 8, logs.join('\n'));
});

test('status says nothing needs you when nothing does', async () => {
  const { logs, ctx, write } = rig();
  write('ENG-1', 2, { outcome: 'verified' });
  await controlCommands.status!([], ctx);
  assert.equal(logs[0], 'Nothing needs you.');
});

test('status shows a failing engine login as a box item', async () => {
  const { logs, ctx } = rig();
  const before = probes.login;
  probes.login = () => ({ ok: false, detail: 'claude not logged in', fix: 'claude, then /login' });
  try {
    await controlCommands.status!([], ctx);
  } finally {
    probes.login = before;
  }
  assert.equal(logs[0], '1 thing needs you.');
  assert.match(logs[1]!, /engine login is not working/);
});

test('status shows a refused tracker key, and a good call or a new key takes it away', async () => {
  const { configDir, logs, ctx } = rig();
  const config = readAgentsConfig(configDir);
  writeAgentsConfig(configDir, { ...config, workflows: { ...config.workflows, build: { triggers: [{ source: 'linear', team: 'ENG', label: 'go' }], steps: ['vs-dev'], maxRounds: 1, project: 'p' } } });
  setTrackerAuth(configDir, 'voidtrack', 'VoidTrack refused the API key (403)');
  await controlCommands.status!([], ctx);
  assert.equal(logs[0], 'Nothing needs you.', 'a tracker no workflow uses is not an item');
  logs.length = 0;
  setTrackerAuth(configDir, 'linear', 'Linear refused the API key (401)');
  await controlCommands.status!([], ctx);
  assert.equal(logs[0], '1 thing needs you.');
  assert.match(logs[1]!, /Linear is not accepting the API key/);
  logs.length = 0;
  setTrackerAuth(configDir, 'voidtrack', null);
  setTrackerAuth(configDir, 'linear', null);
  assert.deepEqual(readTrackerAuth(configDir), {});
  await controlCommands.status!([], ctx);
  assert.equal(logs[0], 'Nothing needs you.');
});

test('status shows a runner that was started and is not running, but not one that was stopped', async () => {
  const { configDir, logs, ctx } = rig();
  setRunnerWanted(configDir, true);
  await controlCommands.status!([], ctx);
  assert.equal(logs[0], '1 thing needs you.');
  assert.match(logs[1]!, /runner was started but is not running/);
  logs.length = 0;
  setRunnerWanted(configDir, false);
  await controlCommands.status!([], ctx);
  assert.equal(logs[0], 'Nothing needs you.');
});

test('dismiss hides a card and a job, and a newer failure brings them back', async () => {
  const { configDir, logs, ctx, write } = rig();
  write('ENG-1', 5, { outcome: 'failed' });
  write('NIGHTLY-1', 4, { outcome: 'failed', source: 'cron', workflow: 'nightly', trigger: '0 5 * * *' });
  assert.equal(await controlCommands.dismiss!(['eng-1', 'nightly'], ctx), 0);
  assert.match(logs.at(-1)!, /^Dismissed ENG-1, nightly\. They show again if they fail again\.$/);
  const stored = readDismissed(configDir);
  assert.deepEqual(Object.keys(stored).sort(), ['card:ENG-1', 'job:nightly']);
  assert.match(stored['card:ENG-1']!, /^\d{4}-\d\d-\d\dT/);
  logs.length = 0;
  await controlCommands.status!(['--json'], ctx);
  assert.deepEqual(JSON.parse(logs.join('\n')).needsYou, []);
  write('ENG-1', 1, { outcome: 'parked', reason: 'again' });
  logs.length = 0;
  await controlCommands.status!(['--json'], ctx);
  assert.deepEqual(JSON.parse(logs.join('\n')).needsYou.map((i: NeedsYouItem) => i.id), ['ENG-1']);
});

test('dismiss names something that is not on the list, and takes the rest', async () => {
  const { configDir, logs, ctx, write } = rig();
  write('ENG-1', 5, { outcome: 'failed' });
  assert.equal(await controlCommands.dismiss!(['ENG-9'], ctx), 1);
  assert.equal(logs[0], 'ENG-9 is not on the list of things that need you.');
  logs.length = 0;
  assert.equal(await controlCommands.dismiss!(['ENG-9', 'ENG-1'], ctx), 1);
  assert.deepEqual(Object.keys(readDismissed(configDir)), ['card:ENG-1']);
});

test('dismiss --older hides only what is older than that', async () => {
  const { configDir, logs, ctx, write } = rig();
  write('ENG-1', 24 * 2, { outcome: 'failed' });
  write('ENG-2', 24 * 9, { outcome: 'failed' });
  write('ENG-3', 24 * 20, { outcome: 'parked' });
  assert.equal(await controlCommands.dismiss!(['--older', '7d'], ctx), 0);
  assert.deepEqual(Object.keys(readDismissed(configDir)).sort(), ['card:ENG-2', 'card:ENG-3']);
  assert.match(logs.at(-1)!, /^Dismissed ENG-2, ENG-3\./);
  logs.length = 0;
  assert.equal(await controlCommands.dismiss!(['--older', '7d'], ctx), 0);
  assert.equal(logs[0], 'Nothing older than 7d needs you.');
  const raw = JSON.parse(readFileSync(join(agentsDir(configDir), 'dismissed.json'), 'utf8'));
  assert.equal(typeof raw['card:ENG-2'], 'string');
});

test('dismiss refuses bad input with the usage line', async () => {
  const { logs, ctx } = rig();
  assert.equal(await controlCommands.dismiss!([], ctx), 2);
  assert.match(logs[0]!, /Give a card id like ENG-12 or a workflow name, or --older 7d\./);
  assert.match(logs[1]!, /^vsf agents dismiss CARD\|WORKFLOW\.\.\. \| --older 7d/);
  logs.length = 0;
  assert.equal(await controlCommands.dismiss!(['--older', 'soon'], ctx), 2);
  assert.match(logs[0]!, /soon is not an age/);
  logs.length = 0;
  assert.equal(await controlCommands.dismiss!(['--older', '7d', 'ENG-1'], ctx), 2);
  logs.length = 0;
  assert.equal(await controlCommands.dismiss!(['--help'], ctx), 0);
  assert.match(logs[0]!, /^vsf agents dismiss /);
  assert.ok(controlUsage.dismiss);
});

test('a watched tracker records a refused key and forgets it after a call that goes through', async () => {
  const { configDir } = rig();
  let fail: unknown = Object.assign(new Error('linear viewer 401: bad key'), { status: 401 });
  const fake = { viewer: async () => { if (fail) throw fail; return { id: '1', name: 'me' }; } } as unknown as Tracker;
  const t = watchTracker(configDir, 'linear', fake);
  await assert.rejects(t.viewer(), /401/);
  assert.match(readTrackerAuth(configDir).linear!.detail, /Linear refused the API key \(401\)/);
  fail = new Error('could not reach Linear (ETIMEDOUT)');
  await assert.rejects(t.viewer(), /ETIMEDOUT/);
  assert.ok(readTrackerAuth(configDir).linear, 'a timeout neither adds nor clears the fault');
  fail = null;
  assert.equal((await t.viewer()).name, 'me');
  assert.deepEqual(readTrackerAuth(configDir), {});
  const other = watchTracker(configDir, 'voidtrack', { viewer: async () => { throw Object.assign(new Error('boom'), { status: 503 }); } } as unknown as Tracker);
  await assert.rejects(other.viewer(), /boom/);
  assert.deepEqual(readTrackerAuth(configDir), {}, 'a 503 is a blip, not an item');
});

test('the runner PATH lists each folder once', () => {
  assert.equal(dedupePath('/usr/bin:/opt/x:/usr/bin::/opt/x:/bin'), '/usr/bin:/opt/x:/bin');
  assert.equal(dedupePath('/a'), '/a');
});

test('remove says what was kept: the keys that exist, and no Linear key for a VoidTrack user', () => {
  const { configDir } = rig();
  assert.equal(keptLine(configDir, 'linux'), 'Config, workflows and run history were kept.');
  storeSecret(configDir, 'voidtrack', 'vt_abc', 'linux');
  assert.equal(keptLine(configDir, 'linux'), 'Config, workflows and run history were kept, and the VoidTrack key.');
  storeSecret(configDir, 'linear', 'lin_api_abc', 'linux');
  assert.equal(keptLine(configDir, 'linux'), 'Config, workflows and run history were kept, and the Linear key and the VoidTrack key.');
});

test('a box of plain scheduled scripts has no engine login to worry about', () => {
  const script: Workflow = { triggers: [{ source: 'cron', schedule: '0 6 * * *', task: 'backup' }], steps: [{ id: 'backup', run: 'sh backup.sh', output: 'none' }], maxRounds: 1, project: 'p' };
  const agent: Workflow = { ...script, steps: ['vs-dev'] };
  assert.equal(usesEngine({ workflows: { script } }), false);
  assert.equal(usesEngine({ workflows: { script, agent } }), true);
  assert.equal(usesEngine({ workflows: {} }), true);
});
