import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ensureWorktree, isLockError, repoLockPath, shRetry, withRepoLock } from '../src/git.ts';

const g = (args: string[], cwd: string) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf8' });

// A repo with a bare origin that has a main branch.
function repoRig() {
  const root = mkdtempSync(join(tmpdir(), 'vsf-git-'));
  const origin = join(root, 'origin.git');
  g(['init', '-q', '--bare', '-b', 'main', origin], root);
  const repo = join(root, 'repo');
  g(['clone', '-q', origin, repo], root);
  g(['commit', '-q', '--allow-empty', '-m', 'init'], repo);
  g(['push', '-q', 'origin', 'HEAD:main'], repo);
  return { root, repo };
}

test('isLockError matches the lock messages git prints', () => {
  assert.equal(isLockError("error: cannot lock ref 'refs/remotes/origin/x': is at 1 but expected 2"), true);
  assert.equal(isLockError("fatal: Unable to create '/r/.git/index.lock': File exists."), true);
  assert.equal(isLockError("fatal: Unable to create '/r/.git/shallow.lock': File exists."), true);
  assert.equal(isLockError('fatal: could not read from remote repository'), false);
});

test('the lock file lives in the git dir and is gone after the work', () => {
  const { repo } = repoRig();
  const path = repoLockPath(repo);
  assert.equal(path, join(repo, '.git', 'voidshift-repo.lock'));
  withRepoLock(repo, () => assert.equal(existsSync(path), true));
  assert.equal(existsSync(path), false);
});

test('the lock is released when the work throws', () => {
  const { repo } = repoRig();
  assert.throws(() => withRepoLock(repo, () => { throw new Error('boom'); }), /boom/);
  assert.equal(existsSync(repoLockPath(repo)), false);
});

test('a lock held by a live process makes the next one wait, then time out', () => {
  const { repo } = repoRig();
  // pid 1 is always alive
  writeFileSync(repoLockPath(repo), '1\n');
  const start = Date.now();
  assert.throws(() => withRepoLock(repo, () => 'x', { timeoutMs: 300, pollMs: 50 }), /another run holds the repo lock/);
  assert.ok(Date.now() - start >= 250);
  assert.equal(existsSync(repoLockPath(repo)), true, 'a live holder keeps its lock');
});

test('a lock whose pid is dead is taken over', () => {
  const { repo } = repoRig();
  writeFileSync(repoLockPath(repo), '999999999\n');
  assert.equal(withRepoLock(repo, () => 'ran', { timeoutMs: 300, pollMs: 20 }), 'ran');
  writeFileSync(repoLockPath(repo), 'garbage\n');
  assert.equal(withRepoLock(repo, () => 'ran', { timeoutMs: 300, pollMs: 20 }), 'ran');
});

test('a very old lock is taken over even when its pid lives', () => {
  const { repo } = repoRig();
  writeFileSync(repoLockPath(repo), '1\n');
  assert.equal(withRepoLock(repo, () => 'ran', { timeoutMs: 300, pollMs: 20, staleMs: -1 }), 'ran');
});

test('a waiting run goes ahead once the holder lets go', () => {
  const { repo } = repoRig();
  // An orphaned sleep, so nobody here has to reap it when it ends.
  const pid = spawnSync('sh', ['-c', 'sleep 0.4 >/dev/null 2>&1 & echo $!'], { encoding: 'utf8' }).stdout.trim();
  writeFileSync(repoLockPath(repo), `${pid}\n`);
  assert.equal(withRepoLock(repo, () => 'ran', { timeoutMs: 5000, pollMs: 50 }), 'ran');
});

test('shRetry tries a lock error three times, then gives up, and never retries another error', () => {
  const root = mkdtempSync(join(tmpdir(), 'vsf-retry-'));
  const count = join(root, 'count');
  const script = join(root, 'fail.sh');
  writeFileSync(script, `#!/bin/sh\necho x >> "${count}"\necho "error: cannot lock ref 'refs/remotes/origin/a'" >&2\nexit 1\n`, { mode: 0o755 });
  const lines = () => (existsSync(count) ? spawnSync('wc', ['-l', count], { encoding: 'utf8' }).stdout.trim().split(/\s+/)[0] : '0');
  assert.equal(shRetry(script, [], root, 1).ok, false);
  assert.equal(lines(), '3');
  const other = join(root, 'other.sh');
  writeFileSync(other, `#!/bin/sh\necho y >> "${count}"\necho "fatal: nope" >&2\nexit 1\n`, { mode: 0o755 });
  shRetry(other, [], root, 1);
  assert.equal(lines(), '4');
});

test('shRetry returns the first success', () => {
  const root = mkdtempSync(join(tmpdir(), 'vsf-retry-'));
  const flag = join(root, 'flag');
  const script = join(root, 'flaky.sh');
  writeFileSync(script, `#!/bin/sh\nif [ -f "${flag}" ]; then echo fine; exit 0; fi\ntouch "${flag}"\necho "fatal: Unable to create '/r/.git/index.lock': File exists." >&2\nexit 1\n`, { mode: 0o755 });
  const r = shRetry(script, [], root, 1);
  assert.equal(r.ok, true);
  assert.equal(r.stdout, 'fine');
});

test('two ensureWorktree calls on one repo at once both end with a worktree', async () => {
  const { root, repo } = repoRig();
  const run = (name: string) =>
    new Promise<number | null>((resolve) => {
      const code = `import { ensureWorktree } from ${JSON.stringify(new URL('../src/git.ts', import.meta.url).href)}; ensureWorktree(${JSON.stringify(repo)}, ${JSON.stringify(join(root, name))}, ${JSON.stringify('b-' + name)}, 'main');`;
      const child = spawn(process.execPath, ['--input-type=module', '-e', code], { stdio: 'inherit' });
      child.once('exit', resolve);
    });
  const codes = await Promise.all(['one', 'two', 'three'].map(run));
  assert.deepEqual(codes, [0, 0, 0]);
  for (const n of ['one', 'two', 'three']) assert.equal(existsSync(join(root, n, '.git')), true, n);
  assert.equal(existsSync(repoLockPath(repo)), false);
});

test('ensureWorktree makes a worktree on a new branch from the base', () => {
  const { root, repo } = repoRig();
  mkdirSync(join(root, 'wt-parent'));
  ensureWorktree(repo, join(root, 'wt-parent', 'ENG-1'), 'vs/eng-1', 'main');
  assert.equal(g(['rev-parse', '--abbrev-ref', 'HEAD'], join(root, 'wt-parent', 'ENG-1')).stdout.trim(), 'vs/eng-1');
});
