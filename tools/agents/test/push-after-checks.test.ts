import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULTS, agentsDir, type Trigger, type Workflow } from '../src/config.ts';
import { validateAgentFolder } from '../src/manage.ts';
import { cronCard, runCard, type RunContext } from '../src/runner.ts';
import { listRuns } from '../src/state.ts';
import { COMMIT, agentRig, withPath } from './rig.ts';

const cron: Trigger = { source: 'cron', schedule: '0 5 * * *', task: 'Build it' };
const json = (text: string) => `printf '%s' '{"result":"${text}","session_id":"s","usage":{"input_tokens":1,"output_tokens":1}}'\n`;

// The fake agent commits when asked to build, and answers a review FIX the first
// time and SHIP after that.
function behave(root: string) {
  const count = join(root, 'reviews');
  // The fake claude has just saved this call's stdin as the newest calls/<n>/stdin.
  return `last=$(ls "${root}/fake/calls" | sort -n | tail -1)
case "$(cat "${root}/fake/calls/$last/stdin")" in *"Review it"*)
  c=$(cat "${count}" 2>/dev/null || echo 0); echo $((c+1)) > "${count}"
  if [ "$c" = 0 ]; then ${json('a.ts:1 broken\\nVERDICT: FIX')} else ${json('fine\\nVERDICT: SHIP')} fi;;
*) ${COMMIT}${json('built\\nRESULT: DONE')};; esac
`;
}

function setup(steps: Workflow['steps']) {
  const workflow: Workflow = { triggers: [cron], steps, maxRounds: 3, project: 'p' };
  const rig = agentRig('');
  writeFileSync(join(rig.root, 'fake', 'behave.sh'), behave(rig.root));
  writeFileSync(join(rig.defs, 'review.md'), 'Review it.\nVERDICT: SHIP');
  // Every push the origin receives is counted.
  const hook = join(rig.root, 'origin.git', 'hooks', 'post-receive');
  writeFileSync(hook, `#!/bin/sh\necho push >> "${join(rig.root, 'pushes')}"\n`);
  chmodSync(hook, 0o755);
  const configDir = mkdtempSync(join(tmpdir(), 'vsf-push-'));
  mkdirSync(agentsDir(configDir), { recursive: true });
  const logs: string[] = [];
  const rc: RunContext = { configDir, config: { ...structuredClone(DEFAULTS), workflows: { w: workflow } }, trackers: () => ({}) as never, log: (l) => void logs.push(l), selfCommand: [], platform: 'darwin' };
  rc.config.projects.p = { path: rig.repo, base: 'main' };
  rc.config.folders = { w: rig.defs };
  const card = cronCard('w', 'Build it', new Date());
  const run = () => withPath(rig.bin, () => runCard(card, cron, 'w', workflow, rc.config.projects.p!, rc));
  const pushes = () => (existsSync(join(rig.root, 'pushes')) ? readFileSync(join(rig.root, 'pushes'), 'utf8').trim().split('\n').length : 0);
  const onOrigin = () => spawnSync('git', ['ls-remote', '--exit-code', join(rig.root, 'origin.git'), `refs/heads/${card.branchName}`]).status === 0;
  return { rig, configDir, logs, run, pushes, onOrigin, card };
}

// A command step that fails if the branch is already on origin.
const notPushedYet = (branchGlob = 'vs/*') => ({ id: 'gate', run: `test -z "$(git ls-remote origin 'refs/heads/${branchGlob}')"`, output: 'none' as const });

test('push false keeps every review round local, and the publish step pushes once and opens the draft PR', async () => {
  const s = setup([
    { id: 'build', prompt: 'build.md', output: 'commits', push: false },
    { id: 'review', prompt: 'review.md', output: 'verdict' },
    notPushedYet(),
    { id: 'publish', output: 'publish' },
  ]);
  assert.equal(await s.run(), 'done', s.logs.join('\n'));
  assert.equal(s.pushes(), 1, 'one push for two build rounds');
  assert.ok(s.onOrigin());
  const record = listRuns(s.configDir)[0]!.record!;
  assert.equal(record.prUrl, 'https://github.com/x/y/pull/1');
  assert.equal(record.steps.filter((x) => x.step === 'build').length, 2, 'the FIX sent it back to build once');
});

test('without push false a commits step still pushes every round, as before', async () => {
  const s = setup([
    { id: 'build', prompt: 'build.md', output: 'commits' },
    { id: 'review', prompt: 'review.md', output: 'verdict' },
  ]);
  assert.equal(await s.run(), 'done', s.logs.join('\n'));
  assert.equal(s.pushes(), 2);
  assert.equal(listRuns(s.configDir)[0]!.record!.prUrl, 'https://github.com/x/y/pull/1');
});

test('a failing step before publish leaves nothing pushed', async () => {
  const s = setup([
    { id: 'build', prompt: 'build.md', output: 'commits', push: false },
    { id: 'checks', run: 'exit 1', output: 'none' },
    { id: 'publish', output: 'publish' },
  ]);
  assert.equal(await s.run(), 'failed', s.logs.join('\n'));
  assert.equal(s.pushes(), 0);
  assert.equal(s.onOrigin(), false);
});

test('push false needs a later publish step, and only commits steps take push', () => {
  const dir = mkdtempSync(join(tmpdir(), 'vsf-push-folder-'));
  const write = (steps: unknown[]) => {
    writeFileSync(join(dir, 'build.md'), 'Build it.\nRESULT: DONE');
    writeFileSync(join(dir, 'review.md'), 'Review it.\nVERDICT: SHIP');
    writeFileSync(join(dir, 'agent.json'), JSON.stringify({ triggers: [cron], steps, maxRounds: 1, project: 'p' }));
    return validateAgentFolder(dir, { ...structuredClone(DEFAULTS), projects: { p: { path: dir, base: 'main' } }, workflows: {} }).join(' ');
  };
  assert.match(write([{ id: 'build', prompt: 'build.md', output: 'commits', push: false }]), /keeps its commits local .* needs a publish step after it/);
  assert.match(write([{ id: 'publish', output: 'publish' }, { id: 'build', prompt: 'build.md', output: 'commits', push: false }]), /needs a publish step after it/);
  assert.equal(write([{ id: 'build', prompt: 'build.md', output: 'commits', push: false }, { id: 'publish', output: 'publish' }]), '');
  assert.match(write([{ id: 'review', prompt: 'review.md', output: 'verdict', push: false }]), /makes no commits, so it takes no push setting/);
  assert.match(write([{ id: 'build', prompt: 'build.md', output: 'commits', push: 'no' }]), /push must be true or false/);
});
