import { spawnSync } from 'node:child_process';
import { closeSync, existsSync, openSync, readFileSync, readSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { DEFAULTS, agentsDir, isCardTrigger, readAgentsConfig, workspaceOf, workspacesInUse, type AgentsConfig, type Tracker as Kind } from './config.ts';
import { formatDuration, ownerCancelFile, readDismissed, writeDismissed, type Dismissed, isPaused, lastSeen, listRuns, ours, clearLock, liveCurrent, liveRuns, readCurrent, readTrackerAuth, readWindow, runnerWanted, setPaused, setRunnerWanted, usageText, workspaceLocks, writeRun, type Current, type RunEntry } from './state.ts';
import { windowHold, windowLine } from './usage.ts';
import { dismissKey, needsYou, type LoginState, type NeedsYouItem } from './attention.ts';
import { runnerService } from './service.ts';
import { TRACKERS, trackersFor, type Tracker, type Trackers } from './tracker.ts';
import type { Card } from './linear.ts';
import { parseFrom, resolveName, stepNames } from './names.ts';
import { isStatusLabel, stepStageLabels } from './workflow.ts';
import { cleanNightly, planClean, removePlan } from './clean.ts';
import { cancelCard, dispatch, gateReason, tick } from './runner.ts';
import { notifyRun, notifyRunner, sendSummary, type RunEvent } from './notify.ts';
import type { Check, ToolCommand, ToolContext } from './types.ts';

const HOUR = 3_600_000;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const CARD_ID = /^[A-Za-z][A-Za-z0-9]*-\d+$/;
const ISO_LINE = /^(\d{4}-\d\d-\d\dT[\d:.]+Z)\s*(.*)$/;

export { parsePlistArgs } from './launchd.ts';

// False when no workflow has an agent step, so a box of plain scheduled
// scripts is never told its engine login is missing.
export const usesEngine = (config: Pick<AgentsConfig, 'workflows'>): boolean =>
  !Object.keys(config.workflows).length || Object.values(config.workflows).some((w) => w.steps.some((s) => (typeof s === 'string' ? s !== 'vs-publish' : !s.run && s.output !== 'publish')));

// Trackers the workflows' card triggers use.
export const trackersInUse = (config: Pick<AgentsConfig, 'workflows'>): Kind[] => [
  ...new Set(Object.values(config.workflows).flatMap((w) => w.triggers.filter(isCardTrigger).map((t) => t.source))),
];

// A card by id, from the tracker of a workflow that starts on its team.
async function findCard(config: AgentsConfig, trackers: Trackers, id: string): Promise<{ card: Card; tracker: Tracker; source: Kind }> {
  const team = id.split('-')[0]!.toUpperCase();
  const sources = [...new Set(Object.values(config.workflows).flatMap((w) => w.triggers.filter(isCardTrigger).filter((t) => t.team === team).map((t) => t.source)))];
  if (!sources.length) throw new Error(`No workflow starts on team ${team}.`);
  let last: Error | null = null;
  for (const source of sources) {
    try {
      const tracker = trackers(source);
      return { card: await tracker.card(id), tracker, source };
    } catch (err) {
      last = err as Error;
    }
  }
  throw last!;
}

const logPath = (configDir: string) => join(agentsDir(configDir), 'runner.log');
const program = (ctx: ToolContext) => [...ctx.selfCommand, 'agents', 'tick'];
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;
const pad2 = (n: number) => String(n).padStart(2, '0');
const clock = (d: Date) => `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;

// "14d" or "36h" as milliseconds, null when it is neither.
export function parseAge(input: string): number | null {
  const m = /^(\d+)([dh])$/.exec(input.trim());
  if (!m || !Number(m[1])) return null;
  return Number(m[1]) * (m[2] === 'd' ? 24 * HOUR : HOUR);
}

// Run folders are named like 2026-10-20T14-03-00-123Z.
export function stampDate(stamp: string): Date {
  const m = /^(\d{4}-\d\d-\d\d)T(\d\d)-(\d\d)-(\d\d)-(\d+)Z$/.exec(stamp);
  return new Date(m ? `${m[1]}T${m[2]}:${m[3]}:${m[4]}.${m[5]}Z` : stamp);
}

const when = (d: Date) => (isNaN(d.getTime()) ? '?' : `${MONTHS[d.getMonth()]} ${d.getDate()} ${clock(d)}`);

const VERDICTS = new Set(['SHIP', 'FIX', 'SKIP']);

// Times a check sent the work back. A round is a run of consecutive verdict steps.
export function countRounds(steps: { result?: string }[]): number {
  let rounds = 0;
  let inRound = false;
  let hasFix = false;
  for (const s of steps) {
    const verdict = VERDICTS.has(s.result ?? '');
    if (verdict && !inRound) hasFix = false;
    if (verdict && s.result === 'FIX' && !hasFix) {
      hasFix = true;
      rounds++;
    }
    inRound = verdict;
  }
  return rounds;
}

// A run that says 'running' but is none of the live runs was cut off.
export const isInterrupted = (e: RunEntry, live: Current[]): boolean =>
  e.record?.outcome === 'running' && !live.some((l) => (l.runDir ? l.runDir === e.dir : l.card === e.card));

// The record's outcome, except a run cut off without a live process, which was interrupted.
export const shownOutcome = (e: RunEntry, live: Current[]): string => (isInterrupted(e, live) ? 'interrupted' : e.record!.outcome);

export function formatRunLine(e: RunEntry, now = Date.now(), live: Current[] = []): string {
  const r = e.record;
  if (!r) return `${e.card}  ${when(stampDate(e.stamp))}  older run, logs only (${plural(e.logs.length, 'log')})`;
  const rounds = countRounds(r.steps);
  const end = r.endedAt ? Date.parse(r.endedAt) : isInterrupted(e, live) ? Date.parse(lastSeen(r)) : now;
  const parts = [e.card, when(new Date(r.startedAt)), r.workflow, r.steps.map((s) => s.label).join(' → '), shownOutcome(e, live)];
  if (rounds) parts.push(plural(rounds, 'round'));
  parts.push(formatDuration(end - Date.parse(r.startedAt)));
  return parts.join('  ');
}

// Lines from the last hour that look like failures.
export function scanRunnerErrors(text: string, now: number): { count: number; last: string } {
  const bad: string[] = [];
  for (const line of text.split('\n')) {
    const m = ISO_LINE.exec(line);
    if (!m || now - Date.parse(m[1]!) > HOUR || Date.parse(m[1]!) > now + HOUR) continue;
    if (/Could not|Error|went wrong/.test(line)) bad.push(line);
  }
  return { count: bad.length, last: bad.at(-1) ?? '' };
}

function lastTickOf(text: string): { at: string; line: string } | null {
  for (const line of text.split('\n').reverse()) {
    const m = ISO_LINE.exec(line);
    if (m) return { at: m[1]!, line: m[2]! };
  }
  return null;
}

const readLog = (configDir: string) => {
  try {
    return readFileSync(logPath(configDir), 'utf8');
  } catch {
    return '';
  }
};

const USAGE: Record<string, string> = {
  status: 'status [--json]   What needs you first, then the runner and the card each workspace is on',
  dismiss: 'dismiss CARD|WORKFLOW... | --older 7d   Hide what needs you until it fails again; --older hides everything older than that',
  start: 'start   Start the background runner',
  stop: 'stop   Stop the runner and cancel the cards it is working on',
  restart: 'restart   Stop and start the runner; runs it cuts off are queued again once',
  pause: 'pause   Pick up no new cards; a card in progress carries on',
  resume: 'resume   Pick up new cards again',
  run: 'run [CARD] [--workflow W] [--from STEP]   Run now instead of waiting for the next minute; a named card skips the pause, the cap and the window hold',
  cancel: 'cancel [CARD]   Stop a card being worked on and clear its labels',
  retry: 'retry CARD [--workflow W]   Queue a parked or cancelled card again',
  runs: 'runs [CARD] [--limit N] [--jobs] [--json]   Past runs, newest first; --jobs lists scheduled runs only',
  show: 'show CARD [--json]   Steps, outcome and labels of the latest run',
  logs: 'logs [CARD] [--step N] [-f] [--lines N]   Runner log, or a card\'s step logs',
  clean: 'clean [--older 14d] [--yes] [--nightly]   Remove old worktrees and run folders (--nightly: also merged or closed PRs, runs over 30d)',
};

// One usage line per command, in the order help lists them.
export const controlUsage: Record<string, string> = USAGE;

type Opts = NonNullable<Parameters<typeof parseArgs>[0]>['options'];
type Parsed = { values: Record<string, any>; positionals: string[] };

// Bad input or --help ends the command: the number is its exit code.
function parse(name: string, args: string[], options: Opts, ctx: ToolContext): Parsed | number {
  const usage = `vsf agents ${USAGE[name]}`;
  try {
    const { values, positionals } = parseArgs({ args, options: { ...options, help: { type: 'boolean', short: 'h' } }, allowPositionals: true, strict: true });
    if (values.help) {
      ctx.log(usage);
      return 0;
    }
    return { values, positionals };
  } catch (err) {
    ctx.log((err as Error).message.split('\n')[0]!);
    ctx.log(usage);
    return 2;
  }
}

const usageError = (name: string, ctx: ToolContext, why: string) => {
  ctx.log(why);
  ctx.log(`vsf agents ${USAGE[name]}`);
  return 2;
};

const guard = (fn: ToolCommand): ToolCommand => async (args, ctx) => {
  try {
    return await fn(args, ctx);
  } catch (err) {
    ctx.log((err as Error).message);
    return 1;
  }
};

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function runnerState(ctx: ToolContext): 'running' | 'paused' | 'stopped' {
  if (!runnerService().loaded()) return 'stopped';
  return isPaused(ctx.configDir) ? 'paused' : 'running';
}

export interface CancelDeps {
  ours: (pid: number) => boolean;
  kill: (pid: number, signal: 'SIGTERM' | 'SIGKILL') => void;
  sleep: (ms: number) => Promise<void>;
  cancelCard: (card: string, label: string, source: Kind) => Promise<boolean>;
}

// Tells a run's process that the owner is ending it, so it records the run as
// cancelled and not as cut off by the runner stopping (which is queued again).
function markOwnerCancel(c: Current): void {
  if (!c.runDir) return;
  try {
    writeFileSync(ownerCancelFile(c.runDir), new Date().toISOString() + '\n');
  } catch {
    // the run folder is gone
  }
}

// Ends the work behind the lock. Only ever signals a pid that is our runner.
export async function cancelCurrent(ctx: ToolContext, c: Current, deps: CancelDeps): Promise<void> {
  if (deps.ours(c.pid)) {
    markOwnerCancel(c);
    // The runner's own handler takes the working label off the card.
    try {
      deps.kill(c.pid, 'SIGTERM');
    } catch {
      // already gone
    }
    for (let i = 0; i < 50 && deps.ours(c.pid); i++) await deps.sleep(200);
    if (deps.ours(c.pid)) {
      try {
        deps.kill(c.pid, 'SIGKILL');
      } catch {
        // gone just now
      }
    }
    ctx.log(c.card ? `Cancelled ${c.card}.` : 'Stopped a check.');
    return;
  }
  // Dead or a reused pid: no signal, just tidy up what it left behind.
  if (c.card && c.runDir) {
    try {
      const run = listRuns(ctx.configDir, c.card).find((e) => e.dir === c.runDir)?.record;
      if (run && run.outcome === 'running') writeRun(c.runDir, { ...run, outcome: 'cancelled', endedAt: new Date().toISOString() });
    } catch {
      // the record is only a nicety
    }
  }
  if (c.card && c.source !== 'cron') {
    const first = readAgentsConfig(ctx.configDir).workflows[c.workflow ?? '']?.triggers.find(isCardTrigger);
    await deps.cancelCard(c.card, first?.label ?? "the workflow's label", c.source ?? 'linear');
    ctx.log(`Cleared a stale lock and cancelled ${c.card}.`);
  } else ctx.log('Cleared a stale lock.');
  clearLock(ctx.configDir, c);
}

const realDeps = (ctx: ToolContext): CancelDeps => ({
  ours,
  kill: (pid, signal) => process.kill(pid, signal),
  sleep,
  cancelCard: async (card, label, source) => {
    try {
      return await cancelCard(trackersFor(ctx.configDir)(source), ctx.configDir, card, label, source, stepStageLabels(readAgentsConfig(ctx.configDir).workflows));
    } catch {
      return false;
    }
  },
});

// One message per tracker whose key is missing or refused. The tick skips a
// tracker it cannot open, so these warn rather than stop the runner.
export async function trackerWarnings(kinds: Kind[], trackers: Trackers): Promise<{ kind: Kind; message: string }[]> {
  const out: { kind: Kind; message: string }[] = [];
  for (const kind of kinds) {
    try {
      await trackers(kind).viewer();
    } catch (err) {
      const msg = (err as Error).message;
      const flag = kind === 'linear' ? '' : ` --${kind}`;
      out.push({ kind, message: /^No .* API key/.test(msg) ? msg : `${TRACKERS[kind].name} did not accept the key: ${msg}. Run vsf agents key${flag}.` });
    }
  }
  return out;
}

// Pauses or resumes the runner, and pings Discord only when that changed something.
export async function changePaused(ctx: Pick<ToolContext, 'configDir' | 'log'>, paused: boolean, reason: string, fetcher: typeof fetch = fetch, platform: NodeJS.Platform = process.platform): Promise<void> {
  const was = isPaused(ctx.configDir);
  setPaused(ctx.configDir, paused);
  if (was !== paused) await notifyRunner(ctx.configDir, paused, reason, ctx.log, fetcher, platform);
}

async function startCmd(ctx: ToolContext): Promise<number> {
  if (!Object.keys(readAgentsConfig(ctx.configDir).workflows).length) {
    ctx.log('No workflows yet. Create one first: vsf agents workflow add.');
    return 1;
  }
  for (const w of await trackerWarnings(trackersInUse(readAgentsConfig(ctx.configDir)), trackersFor(ctx.configDir))) {
    ctx.log(`Warning: ${w.message.replace(/\.?$/, '.')} Workflows on ${TRACKERS[w.kind].name} are skipped until then.`);
  }
  await changePaused(ctx, false, 'by vsf agents start');
  if (!runnerService().start(ctx.home, program(ctx), logPath(ctx.configDir))) {
    ctx.log('Could not start the runner. Check vsf agents logs.');
    return 1;
  }
  setRunnerWanted(ctx.configDir, true);
  return 0;
}

// A stop is the owner ending the runs, so they are cancelled. A restart only
// stops the runner: the runs it cuts off are recorded as interrupted and the
// next pass queues them again.
async function stopCmd(ctx: ToolContext, cancelRuns = true): Promise<number> {
  if (cancelRuns) for (const c of workspaceLocks(ctx.configDir)) if (ours(c.pid)) markOwnerCancel(c);
  if (cancelRuns) setRunnerWanted(ctx.configDir, false);
  runnerService().stop(ctx.home);
  if (cancelRuns) {
    // Stopping the runner may have stopped its runs; finish or tidy up whatever the locks still name.
    for (const c of workspaceLocks(ctx.configDir)) await cancelCurrent(ctx, c, realDeps(ctx));
    const c = readCurrent(ctx.configDir);
    if (c) await cancelCurrent(ctx, c, realDeps(ctx));
  }
  ctx.log('Runner stopped.');
  return 0;
}

// The lock holds the round as the card's vs-vN label shows it; 0 before any round.
export function workingLine(current: (Current & { elapsedMinutes: number }) | null): string {
  if (!current) return '';
  if (!current.card) return ' Checking now.';
  return ` Working on ${current.card}${current.title ? ` "${current.title}"` : ''} (${[current.workflow, current.step, current.round ? `round ${current.round}` : '', `${current.elapsedMinutes}m`].filter(Boolean).join(', ')}).`;
}

const elapsed = (c: Current) => (c.startedAt ? Math.max(0, Math.round((Date.now() - Date.parse(c.startedAt)) / 60_000)) : 0);

// One line per workspace: the card it is on, or idle.
export function workspaceLines(workspaces: string[], running: (Current & { elapsedMinutes: number })[]): string[] {
  const names = [...new Set([...workspaces, ...running.map((r) => workspaceOf(r))])];
  return names.map((ws) => `  ${ws}:${workingLine(running.find((r) => workspaceOf(r) === ws) ?? null) || ' idle.'}`);
}

interface JobSummary {
  workflow: string;
  schedule: string;
  task: string;
  last: { at: string; outcome: string; reason?: string; summary?: string } | null;
  lastOkAt: string | null;
  today: { runs: number; failed: number; handed: number };
}

// One entry per cron trigger: its newest run, last success and today's counts.
export function jobSummaries(config: Pick<AgentsConfig, 'workflows'>, all: RunEntry[], live: Current[], now = Date.now()): JobSummary[] {
  const day = new Date(now).toDateString();
  const jobs: JobSummary[] = [];
  for (const [workflow, w] of Object.entries(config.workflows)) {
    for (const t of w.triggers) {
      if (t.source !== 'cron') continue;
      const mine = all.filter((e) => e.record?.source === 'cron' && e.record.workflow === workflow && e.record.trigger === t.schedule);
      const newest = mine[0];
      const r = newest?.record;
      const ok = mine.find((e) => e.record!.outcome === 'done' || e.record!.outcome === 'verified');
      const todays = mine.filter((e) => new Date(e.record!.startedAt).toDateString() === day);
      jobs.push({
        workflow,
        schedule: t.schedule,
        task: t.task,
        last: r ? { at: r.endedAt ?? r.startedAt, outcome: shownOutcome(newest!, live), reason: r.reason, summary: r.steps.at(-1)?.summary } : null,
        lastOkAt: ok?.record!.startedAt ?? null,
        today: {
          runs: todays.length,
          failed: todays.filter((e) => ['failed', 'parked'].includes(shownOutcome(e, live))).length,
          handed: todays.reduce((n, e) => n + e.record!.steps.reduce((m, s) => m + (s.handoffs?.length ?? 0), 0), 0),
        },
      });
    }
  }
  return jobs;
}

// The status line for one job.
function jobLine(j: JobSummary): string {
  const bad = j.last?.outcome === 'failed' || j.last?.outcome === 'parked';
  const head = bad
    ? `last failed ${clock(new Date(j.last!.at))}${j.last!.reason ? ` (${j.last!.reason.replace(/\.$/, '')})` : ''}`
    : `last ok ${j.lastOkAt ? clock(new Date(j.lastOkAt)) : 'never'}`;
  return `Job ${j.workflow} (cron ${j.schedule}): ${head}, ${plural(j.today.runs, 'run')} today, ${j.today.failed} failed, ${j.today.handed} handed.`;
}

const status = guard(async (args, ctx) => {
  const p = parse('status', args, { json: { type: 'boolean' } }, ctx);
  if (typeof p === 'number') return p;
  const config = readAgentsConfig(ctx.configDir);
  const runner = runnerState(ctx);
  const text = readLog(ctx.configDir);
  const lastTick = lastTickOf(text);
  const live = liveRuns(ctx.configDir);
  const running = live.map((c) => ({ ...c, workspace: workspaceOf(c), elapsedMinutes: elapsed(c) }));
  const dispatcher = liveCurrent(ctx.configDir);
  // The first run, or the dispatcher checking for work, for dashboards that know one run only.
  const current = running.length ? { ...running[0]!, checking: false } : dispatcher ? { ...dispatcher, checking: true, elapsedMinutes: elapsed(dispatcher) } : null;
  const seen = new Set<string>();
  const parked: { card: string; reason?: string }[] = [];
  const failed: { card: string; reason?: string }[] = [];
  const interrupted: string[] = [];
  const all = listRuns(ctx.configDir);
  for (const e of all) {
    if (e.record?.source === 'cron' || seen.has(e.card)) continue;
    seen.add(e.card);
    if (e.record?.outcome === 'parked') parked.push({ card: e.card, reason: e.record.reason });
    else if (e.record?.outcome === 'failed') failed.push({ card: e.card, reason: e.record.reason });
    else if (e.record?.outcome === 'interrupted' || isInterrupted(e, live)) interrupted.push(e.card);
  }
  const jobs = jobSummaries(config, all, live);
  const workflows = Object.keys(config.workflows).length;
  const projects = Object.keys(config.projects).length;
  const pauseAt = config.pauseAt ?? DEFAULTS.pauseAt!;
  const maxRuns = config.maxRuns ?? 0;
  const w = readWindow(ctx.configDir);
  const inUse = trackersInUse(config);
  const auth = readTrackerAuth(ctx.configDir);
  const trackerProblems = inUse.filter((k) => auth[k]).map((k) => ({ kind: k, detail: auth[k]!.detail }));
  const needs = needsYou({ runs: all, dismissed: readDismissed(ctx.configDir), login: usesEngine(config) ? probes.login(config.engine) : null, window: w, pauseAt, trackers: trackerProblems, runnerDown: runner === 'stopped' && runnerWanted(ctx.configDir) });
  if (p.values.json) {
    const window = w && { ...w, heldUntil: windowHold(w, pauseAt) };
    ctx.log(JSON.stringify({ engine: config.engine, runner, lastTick, current, running, needsYou: needs, parked, failed, interrupted, jobs, workflows, projects, window, maxRuns }, null, 2));
    return 0;
  }
  // One workspace keeps the single line; several get a line each.
  const workspaces = workspacesInUse(config);
  const perWorkspace = runner !== 'stopped' && (workspaces.length > 1 || running.some((r) => !workspaces.includes(r.workspace)));
  const working = perWorkspace ? '' : workingLine(current);
  for (const line of needsYouLines(needs)) ctx.log(line);
  if (runner === 'running') ctx.log(`Runner: running.${working}`);
  else if (runner === 'paused') ctx.log(`Runner: paused, picks up no new cards. vsf agents resume to continue.${working}`);
  else ctx.log('Runner: stopped. vsf agents start to begin.');
  if (perWorkspace) for (const line of workspaceLines(workspaces, running)) ctx.log(line);
  const windowText = windowLine(w, pauseAt);
  // A held window is already in the list above.
  if (windowText && !needs.some((i) => i.id === 'window')) ctx.log(windowText);
  if (maxRuns) ctx.log(`Cap: at most ${plural(maxRuns, 'run')} at once.`);
  if (lastTick) ctx.log(`Last check: ${clock(new Date(lastTick.at))}, ${lastTick.line.replace(/\.$/, '') || 'no details'}.`);
  ctx.log(`${plural(workflows, 'workflow')}, ${plural(projects, 'project')}${jobs.length ? `, ${plural(jobs.length, 'scheduled job')}` : ''}. vsf agents workflows lists them.`);
  return 0;
});

const WEEK = 7 * 24 * HOUR;

const itemLine = (i: NeedsYouItem): string => {
  const date = i.at && i.kind !== 'box' ? ` (${when(new Date(i.at))})` : '';
  if (i.kind === 'box') return `  ${i.reason}`;
  if (i.kind === 'job') return `  Job ${i.id}${date}: ${i.reason} vsf agents run --workflow ${i.id} fires it now, or vsf agents dismiss ${i.id}.`;
  return `  ${i.id}${i.title ? ` "${oneLine(i.title, 60)}"` : ''}${date}: ${i.reason}${i.prUrl ? ` PR: ${i.prUrl}` : ''} vsf agents retry ${i.id}, or vsf agents dismiss ${i.id}.`;
};

// The list that leads status: a count, each item, and the old ones folded into a line.
export function needsYouLines(items: NeedsYouItem[], now = Date.now()): string[] {
  const old = (i: NeedsYouItem) => i.kind !== 'box' && !!i.at && now - Date.parse(i.at) > WEEK;
  const fresh = items.filter((i) => !old(i));
  const older = items.length - fresh.length;
  if (!items.length) return ['Nothing needs you.'];
  const lines: string[] = [];
  if (fresh.length) lines.push(`${plural(fresh.length, 'thing')} need${fresh.length === 1 ? 's' : ''} you.`, ...fresh.map(itemLine));
  if (older) lines.push(`${fresh.length ? '' : 'Nothing new needs you. '}${older} more from over a week ago. vsf agents dismiss --older 7d clears them.`);
  return lines;
}

// How status reads the engine login; replaced in tests so they never run the real one.
export const probes: { login: (engine: string) => LoginState | null } = { login: (engine) => engineLoginState(engine) };

// Keys to dismiss for items, with the run each one is for.
const dismissals = (items: NeedsYouItem[]): Dismissed =>
  Object.fromEntries(items.filter((i) => i.kind !== 'box' && i.stamp).map((i) => [dismissKey(i.kind as 'card' | 'job', i.id), i.stamp!]));

const dismiss = guard(async (args, ctx) => {
  const p = parse('dismiss', args, { older: { type: 'string' } }, ctx);
  if (typeof p === 'number') return p;
  const config = readAgentsConfig(ctx.configDir);
  const current = needsYou({ runs: listRuns(ctx.configDir), dismissed: readDismissed(ctx.configDir) }).filter((i) => i.kind !== 'box');
  let chosen: NeedsYouItem[];
  let notFound = 0;
  if (p.values.older !== undefined) {
    if (p.positionals.length) return usageError('dismiss', ctx, 'Give names or --older, not both.');
    const ms = parseAge(p.values.older);
    if (ms === null) return usageError('dismiss', ctx, `${p.values.older} is not an age. Use a number of days or hours, like 7d or 36h.`);
    chosen = current.filter((i) => !!i.at && Date.now() - Date.parse(i.at) > ms);
    if (!chosen.length) {
      ctx.log(`Nothing older than ${p.values.older} needs you.`);
      return 0;
    }
  } else {
    if (!p.positionals.length) return usageError('dismiss', ctx, 'Give a card id like ENG-12 or a workflow name, or --older 7d.');
    chosen = [];
    let missing = 0;
    for (const name of p.positionals) {
      const asWorkflow = Object.keys(config.workflows).includes(name) ? name : null;
      const id = asWorkflow ?? (CARD_ID.test(name) ? name.toUpperCase() : null);
      const item = id ? current.find((i) => i.id === id && (asWorkflow ? i.kind === 'job' : i.kind === 'card')) : undefined;
      if (item) chosen.push(item);
      else {
        ctx.log(`${name} is not on the list of things that need you.`);
        missing++;
      }
    }
    if (!chosen.length) return 1;
    notFound = missing;
  }
  writeDismissed(ctx.configDir, { ...readDismissed(ctx.configDir), ...dismissals(chosen) });
  ctx.log(`Dismissed ${chosen.map((i) => i.id).join(', ')}. ${chosen.length === 1 ? 'It shows' : 'They show'} again if ${chosen.length === 1 ? 'it fails' : 'they fail'} again.`);
  return notFound ? 1 : 0;
});

const start = guard(async (args, ctx) => {
  const p = parse('start', args, {}, ctx);
  if (typeof p === 'number') return p;
  const code = await startCmd(ctx);
  if (!code) ctx.log('Runner started. Every minute it checks for cards and schedules that start your workflows.');
  return code;
});

const stop = guard(async (args, ctx) => {
  const p = parse('stop', args, {}, ctx);
  return typeof p === 'number' ? p : stopCmd(ctx);
});

const restart = guard(async (args, ctx) => {
  const p = parse('restart', args, {}, ctx);
  if (typeof p === 'number') return p;
  await stopCmd(ctx, false);
  const code = await startCmd(ctx);
  if (!code) ctx.log('Runner restarted. Runs it cut off are queued again.');
  return code;
});

const pause = guard(async (args, ctx) => {
  const p = parse('pause', args, {}, ctx);
  if (typeof p === 'number') return p;
  await changePaused(ctx, true, 'by vsf agents pause');
  ctx.log('Paused. The runner picks up no new cards; a card in progress carries on. vsf agents resume to continue.');
  return 0;
});

const resume = guard(async (args, ctx) => {
  const p = parse('resume', args, {}, ctx);
  if (typeof p === 'number') return p;
  await changePaused(ctx, false, 'by vsf agents resume');
  ctx.log('Resumed.');
  return 0;
});

const run = guard(async (args, ctx) => {
  const p = parse('run', args, { workflow: { type: 'string' }, from: { type: 'string' } }, ctx);
  if (typeof p === 'number') return p;
  if (p.positionals.length > 1) return usageError('run', ctx, 'Give one card at most.');
  const card = p.positionals[0]?.toUpperCase();
  if (card && !CARD_ID.test(card)) return usageError('run', ctx, `${p.positionals[0]} is not a card id like ENG-12.`);
  if (p.values.from && !card) return usageError('run', ctx, '--from needs a card.');
  const config = readAgentsConfig(ctx.configDir);
  let workflow: string | undefined;
  if (p.values.workflow) {
    const r = resolveName(Object.keys(config.workflows), p.values.workflow, 'workflow');
    if ('error' in r) {
      ctx.log(r.error);
      return 1;
    }
    workflow = r.name;
  } else if (card) {
    // A card runs again in the workflow its last run was in, when that still starts on its team.
    const last = listRuns(ctx.configDir, card)[0]?.record;
    const team = card.split('-')[0];
    const w = last && last.source !== 'cron' ? config.workflows[last.workflow] : undefined;
    if (last && w?.triggers.some((t) => isCardTrigger(t) && t.team.toUpperCase() === team)) workflow = last.workflow;
  }
  let from;
  if (p.values.from) {
    from = parseFrom(p.values.from);
    if (!from) {
      ctx.log(`Unknown step ${p.values.from}. Steps: ${stepNames()}.`);
      return 2;
    }
  }
  const code = await tick({ configDir: ctx.configDir, config, trackers: trackersFor(ctx.configDir), log: ctx.log, selfCommand: ctx.selfCommand }, card, { workflow, from });
  if (!card && code === 0) {
    if (isPaused(ctx.configDir)) ctx.log('The runner is paused, so nothing was picked up. vsf agents resume, or name a card.');
    else if (gateReason({ configDir: ctx.configDir, config })) ctx.log('Name a card to run it anyway.');
    else ctx.log('Nothing to do, or the card was verified.');
  }
  return code;
});

// The lock a cancel ends, or why there is none. Every run's lock counts, stale
// ones included, so a dead run can be tidied up; with none, the dispatcher's
// own lock, a check in progress. Without a card it must be the only one.
export function pickCancel(locks: Current[], dispatcher: Current | null, card?: string): Current | string {
  const all = locks.length ? locks : dispatcher ? [dispatcher] : [];
  if (!all.length) return card ? `${card} is not running.` : 'Nothing is running.';
  const name = (l: Current) => `${l.card ?? 'a check'}${l.workspace ? ` in ${l.workspace}` : ''}`;
  if (card) return all.find((l) => l.card === card) ?? `${card} is not running. Running: ${all.map(name).join(', ')}.`;
  if (all.length > 1) return `More than one card is running: ${all.map(name).join(', ')}. Name one: vsf agents cancel CARD.`;
  return all[0]!;
}

const cancel = guard(async (args, ctx) => {
  const p = parse('cancel', args, {}, ctx);
  if (typeof p === 'number') return p;
  const card = p.positionals[0]?.toUpperCase();
  if (p.positionals.length > 1 || (card && !CARD_ID.test(card))) return usageError('cancel', ctx, 'Give one card id like ENG-12.');
  const found = pickCancel(workspaceLocks(ctx.configDir), readCurrent(ctx.configDir), card);
  if (typeof found === 'string') {
    ctx.log(found);
    return found.startsWith('More than one') ? 2 : card ? 1 : 0;
  }
  await cancelCurrent(ctx, found, realDeps(ctx));
  return 0;
});

// The workflow a retried card goes back to: the one its last run was in, else
// the only one that starts on its team. `candidates` are the workflows that do.
export function retryTarget(candidates: string[], team: string, lastWorkflow?: string): { name: string } | { error: string[]; code: number } {
  if (lastWorkflow && candidates.includes(lastWorkflow)) return { name: lastWorkflow };
  if (candidates.length === 1) return { name: candidates[0]! };
  if (!candidates.length) return { error: [`No workflow starts on team ${team}.`], code: 1 };
  return { error: [`More than one workflow starts on team ${team}: ${candidates.join(', ')}.`, 'Pass --workflow NAME.'], code: 2 };
}

const retry = guard(async (args, ctx) => {
  const p = parse('retry', args, { workflow: { type: 'string' } }, ctx);
  if (typeof p === 'number') return p;
  const id = p.positionals[0]?.toUpperCase();
  if (p.positionals.length !== 1 || !CARD_ID.test(id!)) return usageError('retry', ctx, 'Give one card id like ENG-12.');
  if (liveRuns(ctx.configDir).some((c) => c.card === id)) {
    ctx.log(`${id} is running now. vsf agents cancel ${id} first.`);
    return 1;
  }
  const latest = listRuns(ctx.configDir, id)[0]?.record;
  if (latest?.source === 'cron') {
    ctx.log(`${id} is a scheduled run. vsf agents run --workflow ${latest.workflow} fires it now.`);
    return 1;
  }
  const config = readAgentsConfig(ctx.configDir);
  const names = Object.keys(config.workflows);
  let found: Awaited<ReturnType<typeof findCard>>;
  try {
    found = await findCard(config, trackersFor(ctx.configDir), id!);
  } catch (err) {
    ctx.log((err as Error).message);
    return 1;
  }
  const { card, source } = found;
  const l = found.tracker;
  const startsOn = (n: string) => config.workflows[n]!.triggers.some((t) => isCardTrigger(t) && t.source === source && t.team === card.teamKey);
  let chosen: string;
  if (p.values.workflow) {
    const r = resolveName(names, p.values.workflow, 'workflow');
    if ('error' in r) {
      ctx.log(r.error);
      return 1;
    }
    if (!startsOn(r.name)) {
      ctx.log(`No workflow starts on team ${card.teamKey}.`);
      return 1;
    }
    chosen = r.name;
  } else {
    const target = retryTarget(names.filter(startsOn), card.teamKey, latest?.workflow);
    if ('error' in target) {
      for (const line of target.error) ctx.log(line);
      return target.code;
    }
    chosen = target.name;
  }
  const label = config.workflows[chosen]!.triggers.filter(isCardTrigger).find((t) => t.source === source && t.team === card.teamKey)!.label;
  const custom = stepStageLabels(config.workflows);
  const next = card.labels.filter((n) => !isStatusLabel(n, custom));
  if (!next.includes(label)) next.push(label);
  await l.setLabels(card, next);
  const state = runnerState(ctx);
  ctx.log(
    `${card.identifier} queued again for ${chosen}. The runner picks it up within a minute.` +
      (state === 'paused' ? ' The runner is paused: vsf agents resume.' : state === 'stopped' ? ' The runner is stopped: vsf agents start.' : ''),
  );
  return 0;
});

const runs = guard(async (args, ctx) => {
  const p = parse('runs', args, { limit: { type: 'string' }, jobs: { type: 'boolean' }, json: { type: 'boolean' } }, ctx);
  if (typeof p === 'number') return p;
  const card = p.positionals[0]?.toUpperCase();
  if (p.positionals.length > 1 || (card && !CARD_ID.test(card))) return usageError('runs', ctx, 'Give one card id like ENG-12.');
  const limit = p.values.limit === undefined ? 20 : Number(p.values.limit);
  if (!Number.isInteger(limit) || limit < 1) return usageError('runs', ctx, '--limit needs a whole number above 0.');
  // A named card lists all its runs; otherwise card runs, or with --jobs scheduled ones.
  const entries = listRuns(ctx.configDir, card).filter((e) => !!card || (e.record?.source === 'cron') === !!p.values.jobs).slice(0, limit);
  if (p.values.json) {
    ctx.log(JSON.stringify(entries.map((e) => ({ card: e.card, stamp: e.stamp, dir: e.dir, logs: e.logs, record: e.record })), null, 2));
    return 0;
  }
  if (!entries.length) ctx.log('No runs yet.');
  const live = liveRuns(ctx.configDir);
  for (const e of entries) ctx.log(formatRunLine(e, Date.now(), live));
  return 0;
});

const oneLine = (s: string, max = 100) => {
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length > max ? t.slice(0, max - 1) + '…' : t;
};

const show = guard(async (args, ctx) => {
  const p = parse('show', args, { json: { type: 'boolean' } }, ctx);
  if (typeof p === 'number') return p;
  const id = p.positionals[0]?.toUpperCase();
  if (p.positionals.length !== 1 || !CARD_ID.test(id!)) return usageError('show', ctx, 'Give one card id like ENG-12.');
  const all = listRuns(ctx.configDir, id);
  const latest = all[0]?.record;
  if (!latest) {
    ctx.log(`No runs for ${id}.`);
    return 1;
  }
  let labels: string[] | null = null;
  try {
    labels = (await findCard(readAgentsConfig(ctx.configDir), trackersFor(ctx.configDir), id!)).card.labels;
  } catch {
    // live labels are optional
  }
  if (p.values.json) {
    ctx.log(JSON.stringify({ card: id, latest, runs: all.length, labels }, null, 2));
    return 0;
  }
  ctx.log(`${latest.card}  ${latest.title}`);
  ctx.log(`Workflow ${latest.workflow}, ${shownOutcome(all[0]!, liveRuns(ctx.configDir))}${latest.prUrl ? `, PR ${latest.prUrl}` : ''}`);
  if (labels) ctx.log(`Labels: ${labels.join(', ') || 'none'}`);
  for (const s of latest.steps) {
    const took = s.endedAt ? formatDuration(Date.parse(s.endedAt) - Date.parse(s.startedAt)) : 'running';
    const used = usageText(s.usage);
    ctx.log(`  ${s.label.padEnd(12)} ${(s.result ?? 'running').toLowerCase().padEnd(8)} ${took.padEnd(6)} ${used ? `${used}  ` : ''}${oneLine(s.summary ?? '')}`.trimEnd());
  }
  const total = usageText(latest.usage);
  if (total || latest.usage?.models?.length) ctx.log(`Usage: ${[total, latest.usage?.models?.join(', ')].filter(Boolean).join(', ')}`);
  if (latest.outcome === 'parked' && latest.reason) ctx.log(`Parked: ${oneLine(latest.reason, 300)}`);
  if (all.length > 1) ctx.log(`${plural(all.length, 'run')} in total. vsf agents runs ${id} lists them.`);
  return 0;
});

// Prints bytes appended to a file; a card's follow also hops to a newer log.
async function follow(file: string, offset: number, newer?: () => string | null): Promise<void> {
  for (;;) {
    await sleep(1000);
    const next = newer?.();
    if (next && next !== file) {
      file = next;
      offset = 0;
    }
    let size: number;
    try {
      size = statSync(file).size;
    } catch {
      continue;
    }
    if (size < offset) offset = 0;
    if (size === offset) continue;
    const fd = openSync(file, 'r');
    const buf = Buffer.alloc(size - offset);
    const n = readSync(fd, buf, 0, buf.length, offset);
    closeSync(fd);
    offset += n;
    process.stdout.write(buf.subarray(0, n));
  }
}

const logs = guard(async (args, ctx) => {
  const p = parse('logs', args, { step: { type: 'string' }, follow: { type: 'boolean', short: 'f' }, lines: { type: 'string' } }, ctx);
  if (typeof p === 'number') return p;
  const card = p.positionals[0]?.toUpperCase();
  if (p.positionals.length > 1 || (card && !CARD_ID.test(card))) return usageError('logs', ctx, 'Give one card id like ENG-12.');
  const lines = p.values.lines === undefined ? undefined : Number(p.values.lines);
  if (lines !== undefined && (!Number.isInteger(lines) || lines < 1)) return usageError('logs', ctx, '--lines needs a whole number above 0.');
  const step = p.values.step === undefined ? undefined : Number(p.values.step);
  if (step !== undefined && (!Number.isInteger(step) || step < 1)) return usageError('logs', ctx, '--step needs a whole number above 0.');

  if (!card) {
    const file = logPath(ctx.configDir);
    if (!existsSync(file)) {
      ctx.log('No runner log yet.');
      return 1;
    }
    const text = readFileSync(file, 'utf8');
    ctx.log(text.trimEnd().split('\n').slice(-(lines ?? 50)).join('\n'));
    if (p.values.follow) await follow(file, Buffer.byteLength(text));
    return 0;
  }

  const entry = listRuns(ctx.configDir, card)[0];
  const name = entry && (step ? entry.logs[step - 1] : entry.logs.at(-1));
  if (!entry || !name) {
    ctx.log(`No logs for ${card} yet.`);
    return 1;
  }
  const file = join(entry.dir, name);
  const text = readFileSync(file, 'utf8');
  const shown = lines === undefined ? text : text.replace(/\n$/, '').split('\n').slice(-lines).join('\n') + '\n';
  process.stdout.write(shown.endsWith('\n') || !shown ? shown : shown + '\n');
  if (p.values.follow) {
    const newest = () => {
      if (step) return null;
      // A new run of the same card gets its own folder.
      const dir = listRuns(ctx.configDir, card)[0]?.dir ?? entry.dir;
      const all = readdirSync(dir).filter((f) => f.endsWith('.log')).sort();
      return all.length ? join(dir, all.at(-1)!) : null;
    };
    await follow(file, Buffer.byteLength(text), newest);
  }
  return 0;
});

const clean = guard(async (args, ctx) => {
  const p = parse('clean', args, { older: { type: 'string' }, yes: { type: 'boolean' }, nightly: { type: 'boolean' } }, ctx);
  if (typeof p === 'number') return p;
  if (p.values.nightly) {
    cleanNightly(ctx.configDir, ctx.log);
    return 0;
  }
  const age = p.values.older ?? '14d';
  const ms = parseAge(age);
  if (ms === null) return usageError('clean', ctx, `${age} is not an age. Use a number of days or hours, like 14d or 36h.`);
  const plan = planClean(ctx.configDir, { worktreeMs: ms, runMs: ms });
  if (!plan.worktrees.length && !plan.runs.length) {
    ctx.log(`Nothing older than ${age}.`);
    return 0;
  }
  ctx.log(`Removes ${plural(plan.worktrees.length, 'worktree')} and ${plural(plan.runs.length, 'run')} older than ${age}.`);
  if (!p.values.yes) {
    if (!process.stdin.isTTY) {
      ctx.log('Not removing without a terminal to confirm. Pass --yes to go ahead.');
      return 2;
    }
    if (!(await ctx.ui.confirm('Remove them?', false))) {
      ctx.log('Nothing removed.');
      return 0;
    }
  }
  const r = removePlan(ctx.configDir, plan);
  ctx.log(`Removed ${plural(r.worktrees, 'worktree')} and ${plural(r.runs, 'run')}.`);
  return 0;
});

// Internal: the runner (launchd or systemd) runs this every minute, and it
// starts itself with --card or --schedule for each run, one per workspace.
const tickCmd: ToolCommand = async (args, ctx) => {
  const stamped = (l: string) => ctx.log(`${new Date().toISOString()} ${l}`);
  try {
    const { values } = parseArgs({ args, options: { card: { type: 'string' }, workflow: { type: 'string' }, schedule: { type: 'string' } }, strict: true });
    const config = readAgentsConfig(ctx.configDir);
    // A check that runs proves the runner was started, even by an older version.
    if (!values.card && !values.workflow) setRunnerWanted(ctx.configDir, true);
    const rc = {
      configDir: ctx.configDir, config, trackers: trackersFor(ctx.configDir), log: stamped, selfCommand: ctx.selfCommand,
      notify: (e: RunEvent) => notifyRun(ctx.configDir, e, stamped),
      summary: (paused: boolean) => sendSummary(ctx.configDir, paused, stamped),
    };
    if (values.card || values.workflow) return await tick(rc, values.card?.toUpperCase(), { workflow: values.workflow, schedule: values.schedule, child: true });
    return await dispatch(rc, { reload: () => readAgentsConfig(ctx.configDir) });
  } catch (err) {
    stamped(`Could not run the check: ${(err as Error).message}`);
    return 1;
  }
};

export const controlCommands: Record<string, ToolCommand> = { status, dismiss, start, stop, restart, pause, resume, run, cancel, retry, runs, show, logs, clean, tick: tickCmd };

// The engine's login, and when it ends where the engine says (claude auth
// status prints loginExpiresAt; codex login status gives no date). Null when
// the engine is not installed or answers nothing readable.
export function engineLoginState(engine: string): LoginState | null {
  const [bin, args] = engine === 'codex' ? ['codex', ['login', 'status']] : ['claude', ['auth', 'status']];
  const r = spawnSync(bin!, args as string[], { encoding: 'utf8', timeout: 15_000 });
  const fix = engine === 'codex' ? 'codex login' : 'claude, then /login';
  if (r.error) return { ok: false, detail: `${bin} not installed`, fix };
  if (engine === 'codex') return r.status === 0 ? { ok: true } : { ok: false, detail: `${bin} not logged in`, fix };
  try {
    const j = JSON.parse(r.stdout) as { loggedIn?: unknown; loginExpiresAt?: unknown };
    const expiresAt = typeof j.loginExpiresAt === 'string' && !isNaN(Date.parse(j.loginExpiresAt)) ? j.loginExpiresAt : undefined;
    return j.loggedIn === true ? { ok: true, ...(expiresAt ? { expiresAt } : {}) } : { ok: false, detail: `${bin} not logged in`, fix };
  } catch {
    return { ok: false, detail: `${bin} not logged in`, fix };
  }
}

function engineLogin(engine: string): Check {
  const name = 'engine login';
  const bin = engine === 'codex' ? 'codex' : 'claude';
  const s = engineLoginState(engine);
  if (!s) return { name, status: 'fail', detail: `${bin} not installed` };
  if (!s.ok) return { name, status: 'fail', detail: s.detail ?? `${bin} not logged in`, ...(s.fix ? { fix: s.fix } : {}) };
  const left = s.expiresAt ? Date.parse(s.expiresAt) - Date.now() : Infinity;
  return left < 7 * 24 * HOUR
    ? { name, status: 'warn', detail: left > 0 ? `${bin} login ends ${s.expiresAt!.slice(0, 10)}` : `${bin} login has expired`, fix: engine === 'codex' ? 'codex login' : 'claude, then /login' }
    : { name, status: 'ok', detail: `${bin} logged in` };
}

export async function controlChecks(ctx: ToolContext): Promise<Check[]> {
  const checks: Check[] = [];
  const state = runnerState(ctx);
  checks.push(
    state === 'running'
      ? { name: 'agent runner', status: 'ok', detail: 'checking every minute' }
      : state === 'paused'
        ? { name: 'agent runner', status: 'warn', detail: 'paused', fix: 'vsf agents resume' }
        : { name: 'agent runner', status: 'warn', detail: 'not running', fix: 'vsf agents start' },
  );
  const service = runnerService();
  const installed = service.programArgs(ctx.home);
  if (installed) {
    const missing = installed.filter((a) => a.startsWith('/') && !existsSync(a));
    checks.push(
      missing.length
        ? { name: 'runner program', status: 'fail', detail: `runner points at a missing ${missing[0]}`, fix: 'vsf agents restart' }
        : { name: 'runner program', status: 'ok', detail: 'found' },
    );
  }
  const locks = [readCurrent(ctx.configDir), ...workspaceLocks(ctx.configDir)];
  if (locks.some((c) => c && !ours(c.pid))) checks.push({ name: 'stale lock', status: 'warn', detail: 'a stale lock from a run that died', fix: 'vsf agents cancel' });
  if (existsSync(logPath(ctx.configDir))) {
    const { count, last } = scanRunnerErrors(readLog(ctx.configDir), Date.now());
    checks.push(
      count
        ? { name: 'runner errors', status: 'warn', detail: `${plural(count, 'error')} in the last hour, last: ${last.slice(0, 120)}`, fix: 'vsf agents logs' }
        : { name: 'runner errors', status: 'ok', detail: 'no errors in the last hour' },
    );
  }
  checks.push(...service.checks());
  const config = readAgentsConfig(ctx.configDir);
  if (usesEngine(config)) checks.push(engineLogin(config.engine));
  return checks;
}
