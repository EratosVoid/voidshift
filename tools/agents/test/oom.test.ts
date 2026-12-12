import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { STEP_OOM_SCORE, guardStep, runCommand } from '../src/engine.ts';
import { DEFAULTS, agentsDir } from '../src/config.ts';
import { dispatch, type ChildRun, type RunContext } from '../src/runner.ts';
import { readCronState, workspaceLockPath } from '../src/state.ts';
import type { Card } from '../src/linear.ts';
import type { Tracker } from '../src/tracker.ts';

test('on Linux a step first raises its own OOM score and then becomes the real command', () => {
  const g = guardStep('claude', ['-p', '--model', 'x y'], 'linux');
  assert.equal(g.cmd, 'sh');
  assert.match(g.args[1]!, new RegExp(`echo ${STEP_OOM_SCORE} > /proc/self/oom_score_adj`));
  assert.match(g.args[1]!, /exec "\$@"$/);
  assert.deepEqual(g.args.slice(2), ['sh', 'claude', '-p', '--model', 'x y']);
  assert.deepEqual(guardStep('claude', ['-p'], 'darwin'), { cmd: 'claude', args: ['-p'] });
});

test('a guarded command still runs with its arguments intact, where /proc is missing or not', () => {
  const g = guardStep('sh', ['-c', 'echo "$0 $1"', 'a', 'b c'], 'linux');
  const r = spawnSync(g.cmd, g.args, { encoding: 'utf8' });
  assert.equal(r.status, 0);
  assert.equal(r.stdout.trim(), 'a b c');
  assert.equal(r.stderr, '');
});

test('runCommand output and failure reporting are unchanged by the guard', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'vsf-oom-'));
  const r = await runCommand({ command: 'echo hi; echo bad >&2; exit 4', cwd: dir, logFile: join(dir, 'l.log') });
  assert.deepEqual(r, { ok: false, output: 'hi\n', error: 'bad' });
});

// Dispatcher rig with a scheduled job in one workspace and a labelled card in another.
const card = (identifier: string, labels: string[], projectName: string): Card => ({ id: '1', identifier, title: 'T', url: 'u', branchName: 'b', teamId: 't', teamKey: 'ENG', labels, projectName });

function rig(maxRuns: number) {
  const configDir = mkdtempSync(join(tmpdir(), 'vsf-cap-'));
  mkdirSync(agentsDir(configDir), { recursive: true });
  const logs: string[] = [];
  const tracker = { myCardsWithLabel: async () => [card('ENG-1', ['a'], 'Beta')] } as unknown as Tracker;
  const rc: RunContext = {
    configDir,
    config: {
      ...structuredClone(DEFAULTS),
      maxRuns,
      workspaces: { wa: { root: configDir }, wb: { root: configDir } },
      projects: { a: { path: '/a', workspace: 'wa', match: ['Alpha'] }, b: { path: '/b', workspace: 'wb', match: ['Beta'] } },
      workflows: {
        nightly: { triggers: [{ source: 'cron', schedule: '* * * * *', task: 'Tidy' }], steps: ['vs-qa'], maxRounds: 1, project: 'a' },
        build: { triggers: [{ source: 'linear', team: 'ENG', label: 'a' }], steps: ['vs-qa'], maxRounds: 1, project: 'b' },
      },
    },
    trackers: () => tracker,
    log: (l) => void logs.push(l),
    selfCommand: ['vsf'],
  };
  return { rc, configDir, logs };
}

function fakeStarts(events: string[], hold: Set<string> = new Set()) {
  const exits: (() => void)[] = [];
  const start = (args: string[]) => {
    const child = Object.assign(new EventEmitter(), { exitCode: null as number | null, kill: () => true });
    const name = args.includes('--schedule') ? `job ${args[args.indexOf('--workflow') + 1]}` : `card ${args[args.indexOf('--card') + 1]}`;
    events.push(`start ${name}`);
    const exit = () => {
      events.push(`exit ${name}`);
      child.exitCode = 0;
      child.emit('exit');
    };
    if (hold.has(name)) exits.push(exit);
    else setImmediate(exit);
    return child as unknown as ChildRun;
  };
  return { start, release: () => exits.splice(0).forEach((e) => e()), waitMs: 60_000, window: async () => {}, clean: () => {} };
}

const KEY = 'nightly * * * * *';

test('with a cap of 1 a due scheduled job and a card run one after the other, and the job is not skipped', async () => {
  const { rc, configDir } = rig(1);
  const last = new Date(Date.now() - 5 * 60_000).toISOString();
  writeFileSync(join(agentsDir(configDir), 'cron.json'), JSON.stringify({ [KEY]: last }));
  const events: string[] = [];
  assert.equal(await dispatch(rc, fakeStarts(events)), 0);
  const starts = events.filter((e) => e.startsWith('start'));
  assert.deepEqual([...starts].sort(), ['start card ENG-1', 'start job nightly']);
  // never two at once: each start is followed by its own exit before the next start
  assert.deepEqual(events.map((e) => e.split(' ')[0]), ['start', 'exit', 'start', 'exit']);
  assert.notEqual(readCronState(configDir)[KEY], last, 'the job fired');
});

test('with a cap of 1 and the scheduled job running, a card waits for it to finish', async () => {
  const { rc, configDir } = rig(1);
  writeFileSync(join(agentsDir(configDir), 'cron.json'), JSON.stringify({ [KEY]: new Date(Date.now() - 5 * 60_000).toISOString() }));
  const events: string[] = [];
  const starts = fakeStarts(events, new Set(['job nightly']));
  const done = dispatch(rc, { ...starts, waitMs: 20 });
  for (let i = 0; i < 100 && !events.includes('start job nightly'); i++) await new Promise((r) => setTimeout(r, 10));
  await new Promise((r) => setTimeout(r, 150));
  assert.deepEqual(events, ['start job nightly'], 'the card did not start while the job held the only slot');
  starts.release();
  assert.equal(await done, 0);
  assert.deepEqual(events, ['start job nightly', 'exit job nightly', 'start card ENG-1', 'exit card ENG-1']);
});

test('with a cap of 1 and a card running, a due job waits without being marked as fired', async () => {
  const { rc, configDir } = rig(1);
  const last = new Date(Date.now() - 5 * 60_000).toISOString();
  writeFileSync(join(agentsDir(configDir), 'cron.json'), JSON.stringify({ [KEY]: last }));
  // A live run in the card's workspace: this very process looks like a runner when its command line says so.
  const { spawn } = await import('node:child_process');
  const child = spawn('sh', ['-c', 'sleep 30; :', 'agents', 'tick']);
  try {
    mkdirSync(join(agentsDir(configDir), 'locks'), { recursive: true });
    writeFileSync(workspaceLockPath(configDir, 'wb'), JSON.stringify({ pid: child.pid, card: 'ENG-9', workspace: 'wb', startedAt: new Date().toISOString() }));
    for (let i = 0; i < 100; i++) {
      const ps = spawnSync('ps', ['-o', 'command=', '-p', String(child.pid)], { encoding: 'utf8' }).stdout;
      if (/ agents tick/.test(ps)) break;
      await new Promise((r) => setTimeout(r, 20));
    }
    const events: string[] = [];
    assert.equal(await dispatch(rc, fakeStarts(events)), 0);
    assert.deepEqual(events, []);
    assert.equal(readCronState(configDir)[KEY], last, 'still due, not marked as fired');
  } finally {
    child.kill();
  }
  // the slot frees: the same job starts on the next pass
  const events: string[] = [];
  assert.equal(await dispatch(rc, fakeStarts(events)), 0);
  assert.ok(events.includes('start job nightly'), events.join(','));
});
