import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cronWords, flowOf, triggerWords } from '../src/serve/flow.ts';
import { deriveNeeds, needsOf, plainReason } from '../src/serve/needs.ts';
import { occurrences, parseCron, scheduleOf } from '../src/serve/schedule.ts';
import { shapeState } from '../src/serve/state.ts';
import { catalog, FakeBackend, fixtureData } from './serve-fixture.ts';

test('a reason is put in plain words, and unknown ones keep their first sentence', () => {
  assert.equal(plainReason('The dev agent stopped: the dev agent ended without a RESULT line'), 'The agent stopped without saying if it finished.');
  assert.equal(plainReason('The Merge step failed: exit 1. Log: 02-merge.log'), 'The merge check did not pass. The pull request is open.');
  assert.equal(plainReason('The Prep step failed: exit null. Log: 00-prep.log'), 'The prep step was cut off.');
  assert.equal(plainReason('Something odd. More detail.'), 'Something odd.');
  assert.equal(plainReason(undefined), 'It stopped and did not say why.');
});

test('without needsYou, Home is derived from parked, failed and failing jobs', () => {
  const d = fixtureData();
  const items = deriveNeeds(d.agents, d.runs, d.checks);
  assert.deepEqual(items.map((i) => `${i.kind}:${i.id}`), ['card:ENG-3', 'card:ENG-2', 'job:daily-report']);
  assert.equal(items[0]!.prUrl, 'https://github.com/o/r/pull/3');
  assert.equal(items[0]!.stamp, 's3');
  assert.equal(items[1]!.reason, 'The run was cut off before it finished.');
});

test('a card whose latest run went through no longer needs anyone', () => {
  const d = fixtureData();
  d.agents!.failed = [{ card: 'ENG-1', reason: 'old' }];
  assert.equal(deriveNeeds(d.agents, d.runs, null).some((i) => i.id === 'ENG-1'), false);
});

test('a held usage window and a failing check are box items', () => {
  const d = fixtureData();
  d.agents!.window = { checkedAt: new Date().toISOString(), heldUntil: '2026-12-12T02:10:00Z' };
  const items = deriveNeeds(d.agents, [], [{ name: 'GitHub', status: 'fail', detail: 'not signed in' }]);
  assert.deepEqual(items.filter((i) => i.kind === 'box').map((i) => i.id), ['usage', 'check:GitHub']);
});

test('needsYou from the agents tool wins when present', () => {
  const d = fixtureData();
  (d.agents as { needsYou?: unknown }).needsYou = [{ kind: 'card', id: 'ENG-9', reason: 'Waiting on you.' }, { kind: 'nope', id: 'x' }, { kind: 'job', id: 'j', rawReason: 'The Post step failed: exit 1.' }];
  const items = needsOf(d.agents, d.runs, null);
  assert.deepEqual(items.map((i) => i.id), ['ENG-9', 'j']);
  assert.equal(items[0]!.reason, 'Waiting on you.');
  assert.equal(items[1]!.reason, 'The post step failed.');
});

test('box items and the stuck or failed state from the agents tool reach Home', () => {
  const d = fixtureData();
  (d.agents as { needsYou?: unknown }).needsYou = [
    { kind: 'box', id: 'tracker:linear', reason: 'Linear is not accepting the API key.' },
    { kind: 'box', id: 'runner', reason: 'The runner was started but is not running now.' },
    { kind: 'card', id: 'ENG-9', state: 'stuck', reason: 'x' },
    { kind: 'card', id: 'ENG-10', state: 'failed', reason: 'y' },
  ];
  const items = needsOf(d.agents, d.runs, null);
  assert.deepEqual(items.map((i) => i.id), ['tracker:linear', 'runner', 'ENG-9', 'ENG-10']);
  assert.deepEqual(items.map((i) => i.state), [undefined, undefined, 'stuck', 'failed']);
});

test('the state carries the box time zone, which cron fires in', async () => {
  const state = shapeState(await new FakeBackend().snapshot());
  assert.equal(state.timeZone, Intl.DateTimeFormat().resolvedOptions().timeZone);
});

test('a verdict step loops back to the step that makes the work', () => {
  const f = flowOf({ steps: ['vs-plan', 'vs-plan-review', 'vs-dev', 'vs-qa'], maxRounds: 3 }, catalog);
  assert.deepEqual(f.loops, [{ from: 1, to: 0 }, { from: 3, to: 2 }]);
  assert.equal(f.nodes[3]!.label, 'QA');
});

test('steps the catalog does not know draw no loop', () => {
  const f = flowOf({ steps: ['fetch', 'write'], maxRounds: 2 }, catalog);
  assert.deepEqual(f.loops, []);
  assert.equal(f.nodes[0]!.label, 'fetch');
  assert.deepEqual(flowOf({ steps: ['vs-qa'], maxRounds: 1 }, catalog).loops, []);
});

test('custom steps take their kind, label and output from the workflow, so their loops draw too', () => {
  const f = flowOf(
    {
      steps: ['hull', 'sea-trial', 'post'],
      maxRounds: 3,
      stepInfo: [
        { id: 'hull', label: 'Hull', kind: 'agent', output: 'commits' },
        { id: 'sea-trial', label: 'Sea trial', kind: 'agent', output: 'verdict' },
        { id: 'post', label: 'post', kind: 'command', output: 'report' },
      ],
    },
    catalog,
  );
  assert.deepEqual(f.loops, [{ from: 1, to: 0 }]);
  assert.deepEqual(f.nodes.map((n) => n.kind), ['agent', 'agent', 'command']);
  assert.equal(f.nodes[1]!.label, 'Sea trial');
});

test('triggers read as plain words', () => {
  assert.equal(cronWords('30 18 * * *'), 'Every day at 18:30');
  assert.equal(cronWords('0 5 * * 1-5'), 'Weekdays at 05:00');
  assert.equal(cronWords('30 18 * * 5'), 'Fridays at 18:30');
  assert.equal(cronWords('*/5 * * * *'), 'Schedule */5 * * * *');
  assert.equal(triggerWords({ source: 'linear', team: 'ENG', label: 'vs-start' }), 'When a Linear card in team ENG gets the label vs-start');
  assert.equal(triggerWords({ source: 'cron', schedule: '30 18 * * *' }), 'Every day at 18:30');
});

test('cron fields: lists, ranges, steps and the day-or-weekday rule', () => {
  assert.equal(parseCron('61 * * * *'), null);
  assert.equal(parseCron('* * *'), null);
  const from = new Date(2026, 11, 11); // Fri 11 Dec 2026, local
  assert.equal(occurrences('0 9 * * *', from, 3).length, 3);
  assert.deepEqual(occurrences('0,30 9 * * 5', from, 8).map((d) => `${d.getDate()} ${d.getHours()}:${d.getMinutes()}`), ['11 9:0', '11 9:30', '18 9:0', '18 9:30']);
  assert.equal(occurrences('0 */12 * * *', from, 1).length, 2);
  // day 13 OR Saturday: Sat 12 Dec and Sun 13 Dec
  assert.deepEqual(occurrences('0 1 13 * 6', from, 4).map((d) => d.getDate()), [12, 13]);
});

test('the schedule is sorted across jobs', () => {
  const ev = scheduleOf([{ workflow: 'b', schedule: '0 10 * * *', task: '' }, { workflow: 'a', schedule: '0 9 * * *', task: '' }], new Date(2026, 11, 11, 12), 2);
  assert.deepEqual(ev.map((e) => e.workflow), ['a', 'b', 'a', 'b']);
});

test('the shaped state carries the derived pieces and changes its rev with the data', async () => {
  const b = new FakeBackend();
  const a = shapeState(await b.snapshot());
  assert.equal(a.needsYou.length, 3);
  assert.equal(a.workflows[0]!.flow.loops.length, 2);
  assert.equal(a.workflows[0]!.latest?.card, 'ENG-3');
  assert.equal(a.checks!.at(-1)!.name, 'VoidShift');
  assert.equal(a.schedule.length > 0, true);
  assert.equal(shapeState(await b.snapshot(), new Date()).rev, a.rev);
  b.data.agents!.runner = 'paused';
  assert.notEqual(shapeState(await b.snapshot()).rev, a.rev);
});
