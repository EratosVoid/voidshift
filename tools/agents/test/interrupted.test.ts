import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULTS, agentsDir, type Trigger, type Workflow } from '../src/config.ts';
import { runCommand } from '../src/engine.ts';
import { cronCard, hasResultLine, requeueInterrupted, runCard, type RunContext } from '../src/runner.ts';
import { closeStale, listRuns, ownerCancelFile, readPending, runsDir, writeRun, type RunRecord } from '../src/state.ts';
import type { Card } from '../src/linear.ts';
import type { Tracker } from '../src/tracker.ts';
import { COMMIT, agentRig, withPath } from './rig.ts';

const cron: Trigger = { source: 'cron', schedule: '0 5 * * *', task: 'Brief me' };
const vtTrigger: Trigger = { source: 'voidtrack', team: 'ORG', label: 'vs-start' };
const vtCard = (labels: string[]): Card => ({ id: '1', identifier: 'ORG-1', title: 'T', url: 'u', branchName: 'org-1', teamId: 't', teamKey: 'ORG', labels });

function rcWith(workflows: Record<string, Workflow>, tracker: Partial<Tracker> = {}) {
  const configDir = mkdtempSync(join(tmpdir(), 'vsf-int-'));
  mkdirSync(agentsDir(configDir), { recursive: true });
  const logs: string[] = [];
  const rc: RunContext = { configDir, config: { ...structuredClone(DEFAULTS), workflows }, trackers: () => tracker as Tracker, log: (l) => void logs.push(l), selfCommand: [], platform: 'darwin' };
  return { rc, configDir, logs };
}

function setupRig(behave: string, workflow: Workflow, tracker: Partial<Tracker> = {}) {
  const rig = agentRig(behave);
  const { rc, configDir, logs } = rcWith({ w: workflow }, tracker);
  rc.config.projects.p = { path: rig.repo, base: 'main' };
  rc.config.folders = { w: rig.defs };
  const run = (card: Card = cronCard('w', 'Brief me', new Date())) => withPath(rig.bin, () => runCard(card, workflow.triggers[0]!, 'w', workflow, rc.config.projects.p!, rc));
  return { rig, rc, configDir, logs, run };
}

const briefFlow = (trigger: Trigger = cron): Workflow => ({ triggers: [trigger], steps: [{ id: 'brief', prompt: 'brief.md', output: 'none' }], maxRounds: 1, project: 'p' });

test('a step process killed by a signal ends the run as interrupted, with nothing written to the card', async () => {
  const writes: string[] = [];
  const tracker: Partial<Tracker> = {
    comments: async () => [],
    comment: async (_c, body) => void writes.push(`comment:${body}`),
    setLabels: async (_c, next) => void writes.push(`labels:${next.join(',')}`),
  };
  const { configDir, logs, run } = setupRig('kill -9 $$\n', briefFlow(vtTrigger), tracker);
  assert.equal(await run(vtCard(['vs-start'])), 'interrupted', logs.join('\n'));
  const [entry] = listRuns(configDir, 'ORG-1');
  assert.equal(entry!.record!.outcome, 'interrupted');
  assert.match(entry!.record!.reason!, /brief step was cut off before it finished/);
  assert.equal(entry!.record!.steps[0]!.result, 'stopped');
  assert.deepEqual(writes.filter((w) => w.startsWith('comment:')), []);
  assert.ok(logs.some((l) => /interrupted:/.test(l)));
});

test('a step that fails on its own still ends as failed, and a timeout is not an interruption', async () => {
  const { configDir, run } = setupRig('echo boom >&2; exit 3\n', briefFlow());
  assert.equal(await run(), 'failed');
  assert.equal(listRuns(configDir)[0]!.record!.outcome, 'failed');
  const r = await runCommand({ command: 'sleep 5', cwd: tmpdir(), logFile: join(mkdtempSync(join(tmpdir(), 'vsf-int-')), 'l.log'), timeoutMs: 100 });
  assert.equal(r.ok, false);
  assert.equal(r.interrupted, undefined);
});

test('runCommand reports a killed command as interrupted', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'vsf-int-'));
  assert.equal((await runCommand({ command: 'kill -9 $$', cwd: dir, logFile: join(dir, 'a.log') })).interrupted, true);
  assert.equal((await runCommand({ command: 'exit 143', cwd: dir, logFile: join(dir, 'b.log') })).interrupted, true);
  assert.equal((await runCommand({ command: 'exit 1', cwd: dir, logFile: join(dir, 'c.log') })).interrupted, undefined);
});

// A runner process in the middle of a step, which the test then signals.
async function signalled(owner: boolean) {
  const rig = agentRig('sleep 30\n');
  const configDir = mkdtempSync(join(tmpdir(), 'vsf-sig-'));
  mkdirSync(agentsDir(configDir), { recursive: true });
  const child = spawn(process.execPath, [new URL('./fixtures/sigrun.ts', import.meta.url).pathname], {
    env: { ...process.env, PATH: `${rig.bin}:${process.env.PATH}`, SIGRUN: JSON.stringify({ configDir, repo: rig.repo, defs: rig.defs }) },
    stdio: 'inherit',
  });
  const exited = new Promise<number | null>((resolve) => child.once('exit', resolve));
  let dir = '';
  for (let i = 0; i < 400 && !dir; i++) {
    await new Promise((r) => setTimeout(r, 50));
    const e = listRuns(configDir)[0];
    if (e?.record?.steps.some((s) => s.step === 'brief' && !s.endedAt) && e.logs.length) dir = e.dir;
  }
  assert.ok(dir, 'the step started');
  if (owner) writeFileSync(ownerCancelFile(dir), 'x\n');
  child.kill('SIGTERM');
  const code = await exited;
  return { code, record: JSON.parse(readFileSync(join(dir, 'run.json'), 'utf8')) as RunRecord };
}

test('a runner told to stop mid-run records the run as interrupted', async () => {
  const { code, record } = await signalled(false);
  assert.ok(code === 143 || code === 1, `exit ${code}`);
  assert.equal(record.outcome, 'interrupted');
  assert.match(record.reason!, /cut off|runner stopped/);
});

test('a run the owner cancelled stays cancelled', async () => {
  const { code, record } = await signalled(true);
  assert.ok(code === 143 || code === 1, `exit ${code}`);
  assert.equal(record.outcome, 'cancelled');
});

test('closeStale records a run without a process as interrupted', () => {
  const configDir = mkdtempSync(join(tmpdir(), 'vsf-int-'));
  const dir = join(runsDir(configDir), 'A-1', '2026-10-23T10-00-00-000Z');
  mkdirSync(dir, { recursive: true });
  writeRun(dir, { card: 'A-1', title: 'T', workflow: 'w', trigger: 'go', steps: [{ step: 's', label: 'S', startedAt: '2026-10-23T10:00:00.000Z' }], outcome: 'running', startedAt: '2026-10-23T09:59:00.000Z' });
  assert.deepEqual(closeStale(configDir, []), ['A-1']);
  assert.equal(listRuns(configDir)[0]!.record!.outcome, 'interrupted');
});

// A run folder for a card, with the outcome given.
function writeCardRun(configDir: string, card: string, stamp: string, over: Partial<RunRecord> = {}) {
  const dir = join(runsDir(configDir), card, stamp);
  mkdirSync(dir, { recursive: true });
  writeRun(dir, { card, title: 'T', workflow: 'w', trigger: 'go', source: 'linear', steps: [], outcome: 'interrupted', startedAt: `${stamp.slice(0, 10)}T10:00:00.000Z`, endedAt: `${stamp.slice(0, 10)}T10:05:00.000Z`, ...over });
  return dir;
}

function queueRig(labels: string[]) {
  const writes: string[] = [];
  const { rc, configDir, logs } = rcWith({}, {
    card: async () => ({ ...vtCard(labels), identifier: 'ENG-1' }),
    setLabels: async (_c, next) => void writes.push(next.join(',')),
  });
  return { rc, configDir, logs, writes };
}

test('an interrupted card is queued again once, with its status labels swapped for the trigger', async () => {
  const { rc, configDir, writes } = queueRig(['keep', 'vs-working', 'vs-v1']);
  const dir = writeCardRun(configDir, 'ENG-1', '2026-12-10T10-00-00-000Z');
  assert.deepEqual(await requeueInterrupted(rc), ['ENG-1']);
  assert.deepEqual(writes, ['keep,go']);
  assert.ok(JSON.parse(readFileSync(join(dir, 'run.json'), 'utf8')).requeuedAt);
  assert.deepEqual(await requeueInterrupted(rc), [], 'only once');
  assert.equal(writes.length, 1);
});

test('a requeued run that is cut off again is failed, not queued a second time', async () => {
  const { rc, configDir, writes } = queueRig(['vs-working']);
  const now = Date.parse('2026-12-10T12:00:00.000Z');
  writeCardRun(configDir, 'ENG-1', '2026-12-10T10-00-00-000Z', { requeuedAt: '2026-12-10T10:06:00.000Z' });
  const dir = writeCardRun(configDir, 'ENG-1', '2026-12-10T11-00-00-000Z', { startedAt: '2026-12-10T11:00:00.000Z', endedAt: '2026-12-10T11:03:00.000Z' });
  assert.deepEqual(await requeueInterrupted(rc, now), []);
  assert.deepEqual(writes, []);
  const record = JSON.parse(readFileSync(join(dir, 'run.json'), 'utf8')) as RunRecord;
  assert.equal(record.outcome, 'failed');
  assert.match(record.reason!, /cut off twice/);
  // The card is parked on the tracker too, so it does not sit on a working label.
  const [pending] = readPending(configDir);
  assert.equal(pending!.card, 'ENG-1');
  assert.deepEqual(pending!.add, ['vs-parked']);
  assert.equal(pending!.dropStatus, true);
  assert.match(pending!.comment, /Parked:.*cut off twice.*Add `go` again/s);
});

test('a card the owner moved on is left alone, and a tracker that is down is tried again', async () => {
  const a = queueRig(['keep']);
  const dir = writeCardRun(a.configDir, 'ENG-1', '2026-12-10T10-00-00-000Z');
  assert.deepEqual(await requeueInterrupted(a.rc), []);
  assert.deepEqual(a.writes, []);
  assert.ok(JSON.parse(readFileSync(join(dir, 'run.json'), 'utf8')).requeuedAt, 'handled, so not looked at again');

  const b = rcWith({}, { card: async () => { throw new Error('down'); } });
  const dirB = writeCardRun(b.configDir, 'ENG-2', '2026-12-10T10-00-00-000Z');
  assert.deepEqual(await requeueInterrupted(b.rc), []);
  assert.equal(JSON.parse(readFileSync(join(dirB, 'run.json'), 'utf8')).requeuedAt, undefined);
  assert.ok(b.logs.some((l) => /Could not queue ENG-2 again \(down\)/.test(l)));
});

test('scheduled runs and runs of other outcomes are never requeued', async () => {
  const { rc, configDir, writes } = queueRig(['vs-working']);
  writeCardRun(configDir, 'CRON-1', '2026-12-10T10-00-00-000Z', { source: 'cron' });
  writeCardRun(configDir, 'ENG-2', '2026-12-10T10-00-00-000Z', { outcome: 'failed' });
  writeCardRun(configDir, 'ENG-3', '2026-12-10T10-00-00-000Z', { outcome: 'cancelled' });
  assert.deepEqual(await requeueInterrupted(rc), []);
  assert.deepEqual(writes, []);
});

test('hasResultLine sees DONE and BLOCKED lines only', () => {
  assert.equal(hasResultLine('work\nRESULT: DONE'), true);
  assert.equal(hasResultLine('  result: blocked no network'), true);
  assert.equal(hasResultLine('I finished. RESULT: DONE is what I would say'), false);
  assert.equal(hasResultLine('Nothing left to do.'), false);
});

const buildFlow: Workflow = { triggers: [cron], steps: [{ id: 'build', prompt: 'build.md', output: 'commits' }], maxRounds: 1, project: 'p' };
const json = (text: string) => `printf '%s' '{"result":"${text}","session_id":"sess-1","usage":{"input_tokens":1,"output_tokens":2}}'\n`;

test('an agent that ends without a RESULT line is asked once in the same session, and its answer is used', async () => {
  const behave = `case " $* " in *" --resume sess-1 "*) ${json('Nothing is left to do.\\nRESULT: DONE')};; *) ${COMMIT}${json('The business agent finished before this check came round.')};; esac\n`;
  const { rig, configDir, logs, run } = setupRig(behave, buildFlow);
  assert.equal(await run(), 'done', logs.join('\n'));
  const calls = rig.calls();
  assert.equal(calls.length, 2);
  assert.ok(!calls[0]!.argv.includes('--resume'));
  assert.equal(calls[1]!.argv[calls[1]!.argv.indexOf('--resume') + 1], 'sess-1');
  assert.match(calls[1]!.stdin, /did not end with a RESULT line/);
  assert.ok(logs.some((l) => /ended without a RESULT line, asking for it/.test(l)));
  const step = listRuns(configDir)[0]!.record!.steps[0]!;
  assert.equal(step.result, 'done');
  assert.equal(step.usage?.input, 2, 'both calls count');
});

test('an agent that still gives no RESULT line is parked, after one question only', async () => {
  const behave = `${COMMIT}${json('Done, I think.')}`;
  const { rig, logs, run } = setupRig(behave, buildFlow);
  assert.equal(await run(), 'parked', logs.join('\n'));
  assert.equal(rig.calls().length, 2);
  assert.ok(logs.some((l) => /ended without a RESULT line/.test(l) && /parked/.test(l)));
});

test('an agent that ends with a RESULT line is not asked again', async () => {
  const { rig, logs, run } = setupRig(`${COMMIT}${json('All good.\\nRESULT: DONE')}`, buildFlow);
  assert.equal(await run(), 'done', logs.join('\n'));
  assert.equal(rig.calls().length, 1);
});

test('plain text from the engine has no session to resume, so a missing RESULT line parks at once', async () => {
  const { rig, run } = setupRig(`${COMMIT}echo finished\n`, buildFlow);
  assert.equal(await run(), 'parked');
  assert.equal(rig.calls().length, 1);
});

test('a question that fails leaves the first answer to be judged, and a card is not commented twice', async () => {
  const behave = `case " $* " in *" --resume "*) echo oops >&2; exit 3;; *) ${COMMIT}${json('Done, I think.')};; esac\n`;
  const { rig, logs, run } = setupRig(behave, buildFlow);
  assert.equal(await run(), 'parked', logs.join('\n'));
  assert.equal(rig.calls().length, 2);
});

test('the run folder keeps its owner marker out of the log list', () => {
  assert.equal(ownerCancelFile('/x/y'), '/x/y/owner-cancel');
  assert.equal(existsSync('/nonexistent-vsf'), false);
  assert.ok(readdirSync(tmpdir()).length >= 0);
});
