import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ciReport, ciVerdict, summarizeChecks } from '../src/git.ts';

// Real `gh pr checks` output from tether-relay PR 1331 (tab separated).
const sample = [
  'Backend Tests\tfail\t3m54s\thttps://github.com/TetherAI-ca/tether-relay/actions/runs/39539333039/job/119023226774\t',
  'Socket Security: Pull Request Alerts\tpass\t3s\thttps://socket.dev\t',
  'Frontend Tests\tpending\t0\thttps://github.com/TetherAI-ca/tether-relay/actions/runs/39539333039/job/119023226793\t',
  'Build Check\tpass\t3m40s\thttps://github.com/TetherAI-ca/tether-relay/actions/runs/39539333039/job/119023226757\t',
  'CodeRabbit\tpass\t0\t\tReview skipped: draft pull request',
].join('\n');

test('summarizes checks into failed, pending and passed', () => {
  const s = summarizeChecks(sample);
  assert.deepEqual(s.failed.map((f) => f.name), ['Backend Tests']);
  assert.deepEqual(s.pending, ['Frontend Tests']);
  assert.equal(s.passed, 3);
});

test('the report lists only failures, once each', () => {
  const r = ciReport(summarizeChecks(sample));
  assert.equal(r, 'CI failed:\n- Backend Tests: https://github.com/TetherAI-ca/tether-relay/actions/runs/39539333039/job/119023226774\nStill running: Frontend Tests.');
  assert.doesNotMatch(r, /Socket|CodeRabbit|Refreshing/);
});

test('a failed empty CI read is PENDING, never SHIP', () => {
  const v = ciVerdict([{ ok: false, stdout: '', stderr: 'gh: auth token expired' }]);
  assert.equal(v.verdict, 'PENDING');
  assert.match(v.report, /Could not read CI/);
  assert.match(v.report, /auth token expired/);
  assert.match(ciVerdict([{ ok: false, stdout: '', stderr: '' }]).report, /empty answer/);
});

test('ciVerdict: all pass ships, a failure fixes, no checks skips', () => {
  assert.equal(ciVerdict([{ ok: true, stdout: 'build\tpass\t1m\thttp://x', stderr: '' }]).verdict, 'SHIP');
  assert.equal(ciVerdict([{ ok: false, stdout: 'build\tfail\t1m\thttp://x', stderr: '' }]).verdict, 'FIX');
  assert.equal(ciVerdict([{ ok: false, stdout: '', stderr: 'no checks reported on the branch' }]).verdict, 'SKIP');
});

test('ciVerdict uses a later valid read after a failed one', () => {
  const v = ciVerdict([{ ok: false, stdout: '', stderr: 'timeout' }, { ok: true, stdout: 'a\tpass\t1s\t', stderr: '' }]);
  assert.equal(v.verdict, 'SHIP');
});
