import { test } from 'node:test';
import assert from 'node:assert/strict';
import { emptyState, messageOf, runsThisWeek, updateNotice, type RunItem } from '../src/dashboard/data.ts';

const NOW = Date.parse('2026-10-20T14:03:30.000Z');
const daysAgo = (d: number) => new Date(NOW - d * 24 * 3600 * 1000).toISOString();

const run = (startedAt: string): RunItem => ({
  card: 'ENG-1',
  stamp: 's',
  dir: '/r/1',
  logs: [],
  record: { card: 'ENG-1', title: 't', workflow: 'w', outcome: 'running', startedAt } as RunItem['record'],
});

test('an update is announced only when npm has a newer version', () => {
  assert.equal(updateNotice({ current: '0.3.0', latest: '0.3.1', checked: true }), '0.3.1');
  assert.equal(updateNotice({ current: '0.3.0', latest: '0.3.0', checked: true }), null);
  assert.equal(updateNotice({ current: '0.3.1', latest: '0.3.0', checked: true }), null);
  assert.equal(updateNotice({ current: '0.3.0', latest: null, checked: false }), null);
});

test('only runs from the last 7 days count as this week', () => {
  assert.equal(runsThisWeek([run(daysAgo(1)), run(daysAgo(9)), run('not a date')], NOW), 1);
});

test('the empty state is not loaded and has no errors', () => {
  const s = emptyState(['agents']);
  assert.deepEqual(s.tools, ['agents']);
  assert.equal(s.loaded, false);
  assert.deepEqual(s.errors, {});
});

test('error messages are cut to the first line', () => {
  assert.equal(messageOf(new Error('boom\nstack')), 'boom');
});
