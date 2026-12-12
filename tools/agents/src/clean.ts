import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { agentsDir } from './config.ts';
import { withRepoLock } from './git.ts';
import { listRuns, liveRuns } from './state.ts';

const DAY = 86_400_000;
const git = (args: string[]) => spawnSync('git', args, { encoding: 'utf8' });

const mtime = (path: string) => {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return 0;
  }
};

export function removeWorktree(wt: string): void {
  const common = git(['-C', wt, 'rev-parse', '--path-format=absolute', '--git-common-dir']);
  const repo = common.status === 0 ? common.stdout.trim().replace(/\/\.git\/?$/, '') : '';
  // The repo may be shared with a run that is fetching or adding worktrees.
  const locked = <T>(fn: () => T): T => {
    if (!repo) return fn();
    try {
      return withRepoLock(repo, fn);
    } catch {
      return fn();
    }
  };
  if (repo && locked(() => git(['-C', repo, 'worktree', 'remove', '--force', wt]).status === 0)) return;
  rmSync(wt, { recursive: true, force: true });
  if (repo) locked(() => git(['-C', repo, 'worktree', 'prune']));
}

// The state of the pull request a worktree's branch has, or null when gh cannot say.
export function prState(wt: string): string | null {
  const r = spawnSync('gh', ['pr', 'view', '--json', 'state', '-q', '.state'], { cwd: wt, encoding: 'utf8', timeout: 15_000 });
  return r.status === 0 ? r.stdout.trim() || null : null;
}

// Size of a folder in KB, 0 when du cannot read it.
export function sizeKb(path: string): number {
  const r = spawnSync('du', ['-sk', path], { encoding: 'utf8' });
  return r.status === 0 ? Number(r.stdout.split(/\s+/)[0]) || 0 : 0;
}

export const sizeText = (kb: number) => (kb >= 1024 * 1024 ? `${(kb / 1024 / 1024).toFixed(1)} GB` : `${Math.round(kb / 1024)} MB`);

export interface CleanOptions {
  // Worktrees whose last run ended before now minus this are removed.
  worktreeMs: number;
  // Run folders older than this are removed.
  runMs: number;
  // Also removes worktrees whose pull request is merged or closed.
  prDone?: boolean;
  now?: number;
  // The pull request state of a worktree; stubbed in tests.
  prOf?: (wt: string) => string | null;
}

export interface Plan {
  worktrees: { card: string; dir: string }[];
  runs: ReturnType<typeof listRuns>;
}

const liveCards = (configDir: string) => new Set(liveRuns(configDir).map((c) => c.card));

// What cleanOld would remove right now.
export function planClean(configDir: string, o: CleanOptions): Plan {
  const now = o.now ?? Date.now();
  const live = liveCards(configDir);
  const wtRoot = join(agentsDir(configDir), 'worktrees');
  const prOf = o.prOf ?? prState;
  const worktrees = (existsSync(wtRoot) ? readdirSync(wtRoot) : [])
    .filter((card) => !live.has(card))
    .filter((card) => {
      const dir = join(wtRoot, card);
      const record = listRuns(configDir, card)[0]?.record;
      const ended = record?.endedAt ? Date.parse(record.endedAt) : mtime(dir);
      if (ended < now - o.worktreeMs) return true;
      if (!o.prDone) return false;
      const state = prOf(dir);
      return state === 'MERGED' || state === 'CLOSED';
    })
    .map((card) => ({ card, dir: join(wtRoot, card) }));
  const runs = listRuns(configDir).filter((e) => {
    if (e.record?.outcome === 'running' && live.has(e.card)) return false;
    return (e.record?.endedAt ? Date.parse(e.record.endedAt) : mtime(e.dir)) < now - o.runMs;
  });
  return { worktrees, runs };
}

// Removes what the plan lists. A card that went live since is left alone.
export function removePlan(configDir: string, plan: Plan): { worktrees: number; runs: number; freedKb: number } {
  let freedKb = 0;
  let worktrees = 0;
  for (const wt of plan.worktrees) {
    if (liveCards(configDir).has(wt.card)) continue;
    freedKb += sizeKb(wt.dir);
    removeWorktree(wt.dir);
    worktrees++;
  }
  let runs = 0;
  for (const e of plan.runs) {
    if (e.record?.outcome === 'running' && liveCards(configDir).has(e.card)) continue;
    freedKb += sizeKb(e.dir);
    rmSync(e.dir, { recursive: true, force: true });
    const parent = join(e.dir, '..');
    if (existsSync(parent) && !readdirSync(parent).length) rmSync(parent, { recursive: true, force: true });
    runs++;
  }
  return { worktrees, runs, freedKb };
}

export const cleanOld = (configDir: string, o: CleanOptions) => removePlan(configDir, planClean(configDir, o));

// The nightly job: merged or closed PRs, 14 day old worktrees, 30 day old runs.
export function cleanNightly(configDir: string, log: (line: string) => void, over: Partial<CleanOptions> = {}): void {
  const r = cleanOld(configDir, { worktreeMs: 14 * DAY, runMs: 30 * DAY, prDone: true, ...over });
  log(`Nightly clean: removed ${r.worktrees} worktrees and ${r.runs} runs, freed ${sizeText(r.freedKb)}.`);
}

const dayOf = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const stampPath = (configDir: string) => join(agentsDir(configDir), 'last-clean');

// True from 03:00 local time on when today's clean has not been started.
export function cleanDue(configDir: string, now = new Date()): boolean {
  if (now.getHours() < 3) return false;
  const stamp = existsSync(stampPath(configDir)) ? readFileSync(stampPath(configDir), 'utf8').trim() : '';
  return stamp !== dayOf(now);
}

// Called on each minute tick. Stamps the day first, then starts the clean in
// a background process of its own so the tick never waits for it.
export function maybeStartClean(configDir: string, selfCommand: string[], now = new Date(), start: (args: string[]) => void = defaultStart(selfCommand)): boolean {
  if (!cleanDue(configDir, now)) return false;
  mkdirSync(agentsDir(configDir), { recursive: true });
  writeFileSync(stampPath(configDir), dayOf(now) + '\n');
  start(['clean', '--nightly']);
  return true;
}

const defaultStart = (selfCommand: string[]) => (args: string[]) => {
  const [bin, ...rest] = selfCommand;
  const child = spawn(bin!, [...rest, 'agents', ...args], { stdio: 'inherit', detached: true });
  child.on('error', () => {});
  child.unref();
};
