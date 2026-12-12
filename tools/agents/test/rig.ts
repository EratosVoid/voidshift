import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// A real repo with a bare origin, a fake `claude` that logs its argv and stdin
// then runs behave.sh, and a fake `gh`, for runs that reach the agents.
export function agentRig(behave: string) {
  const root = mkdtempSync(join(tmpdir(), 'vsf-rig-'));
  const git = (args: string[], cwd: string) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf8' });
  const origin = join(root, 'origin.git');
  git(['init', '-q', '--bare', '-b', 'main', origin], root);
  const repo = join(root, 'repo');
  git(['clone', '-q', origin, repo], root);
  git(['commit', '-q', '--allow-empty', '-m', 'init'], repo);
  git(['push', '-q', 'origin', 'HEAD:main'], repo);
  const bin = join(root, 'bin');
  const fake = join(root, 'fake');
  mkdirSync(bin);
  mkdirSync(join(fake, 'calls'), { recursive: true });
  writeFileSync(join(fake, 'behave.sh'), behave);
  writeFileSync(join(bin, 'claude'), `#!/bin/sh
n=$(ls "${fake}/calls" | wc -l | tr -d ' ')
mkdir -p "${fake}/calls/$n"
printf '%s\\n' "$@" > "${fake}/calls/$n/argv"
cat > "${fake}/calls/$n/stdin"
. "${fake}/behave.sh"
`);
  writeFileSync(join(bin, 'gh'), '#!/bin/sh\necho https://github.com/x/y/pull/1\n');
  chmodSync(join(bin, 'claude'), 0o755);
  chmodSync(join(bin, 'gh'), 0o755);
  const defs = join(root, 'defs');
  mkdirSync(defs);
  const prompts: Record<string, string> = {
    'brief.md': 'Write the morning brief.',
    'plan.md': 'Write a custom plan.\nRESULT: DONE',
    'build.md': 'Build it the custom way.\nRESULT: DONE',
  };
  for (const [name, text] of Object.entries(prompts)) writeFileSync(join(defs, name), text);
  const calls = () =>
    readdirSync(join(fake, 'calls')).sort((a, b) => Number(a) - Number(b)).map((n) => ({
      argv: readFileSync(join(fake, 'calls', n, 'argv'), 'utf8').split('\n'),
      stdin: readFileSync(join(fake, 'calls', n, 'stdin'), 'utf8'),
    }));
  return { root, repo, bin, defs, calls };
}

// The fake agent commits a new file each time, then reports.
export const COMMIT = 'f=$(date +%s%N).txt; echo x > "$f"; git add "$f"; git -c user.name=t -c user.email=t@t commit -q -m work >/dev/null\n';

export async function withPath<T>(bin: string, fn: () => Promise<T>): Promise<T> {
  const before = process.env.PATH;
  process.env.PATH = `${bin}:${before}`;
  try {
    return await fn();
  } finally {
    process.env.PATH = before;
  }
}
