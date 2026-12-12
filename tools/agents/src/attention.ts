import type { Dismissed, RunEntry, Window } from './state.ts';
import { clock, windowHold } from './usage.ts';

const DAY = 86_400_000;

// How long before the engine login ends it counts as a problem. A week gives
// the owner time to log in again before runs start failing.
export const LOGIN_WARN_MS = 7 * DAY;

// One thing that needs a decision from the owner and is still true now.
export interface NeedsYouItem {
  kind: 'card' | 'job' | 'box';
  // The card id, the workflow name, or a box problem: login, window, runner or tracker:NAME.
  id: string;
  title?: string;
  // Plain words.
  reason: string;
  // What the run recorded, unchanged.
  rawReason?: string;
  prUrl?: string;
  // When it happened, ISO.
  at?: string;
  workflow?: string;
  // The run folder name of the run that failed; dismissing remembers it.
  stamp?: string;
  // Cards and jobs: the latest run is parked (stuck) or failed.
  state?: 'stuck' | 'failed';
}

// The engine login as the runner last saw it.
export interface LoginState {
  ok: boolean;
  detail?: string;
  // How to log in again.
  fix?: string;
  // When the login ends, when the engine says so (claude auth status does).
  expiresAt?: string;
}

// A tracker whose key the runner saw refused or missing, and has not seen work since.
export interface TrackerProblem {
  kind: 'linear' | 'voidtrack';
  detail: string;
}

export const dismissKey = (kind: 'card' | 'job', id: string) => `${kind}:${id}`;

// A run's recorded reason in words the owner can act on.
export function plainReason(raw?: string): string {
  const r = (raw ?? '').trim();
  let m: RegExpExecArray | null;
  if (!r) return 'It stopped and gave no reason.';
  if (/without a RESULT line/.test(r)) return 'The agent stopped without saying if it finished.';
  if (/cut off twice/.test(r)) return 'The run was cut off twice (a restart or a killed process), so it was not queued again. Retry it.';
  if ((m = /after (\d+) dev rounds/.exec(r))) return `Tests still failed after ${m[1]} tries.${/PR: /.test(r) ? ' The work is in a pull request.' : ''}`;
  if ((m = /after (\d+) plan rounds/.exec(r))) return `The plan still failed review after ${m[1]} tries.`;
  if (/OAuth session expired|authentication_error|Invalid API key|\/login/i.test(r)) return 'The Claude login had expired. Log in again, then retry.';
  if (/process ended before|runner stopped before|stopped without finishing/.test(r)) return 'The run was cut off before it finished.';
  if (/git fetch failed/.test(r)) return 'Git could not update its copy of the repo. Safe to retry.';
  if (/worktree add failed/.test(r)) return 'Could not set up a working folder. Safe to retry.';
  if ((m = /The (\w[\w ]*?) step was cut off/.exec(r))) return `The ${m[1]!.toLowerCase()} step was cut off.`;
  if ((m = /The (\w[\w ]*?) step failed: exit (\w+)/.exec(r))) {
    if (m[1] === 'Merge') return 'The merge check did not pass. The pull request is open.';
    return ['null', '143', '137'].includes(m[2]!) ? `The ${m[1]!.toLowerCase()} step was cut off.` : `The ${m[1]!.toLowerCase()} step failed.`;
  }
  if ((m = /The (\w[\w ]*?) step failed/.exec(r))) return m[1] === 'Merge' ? 'The merge check did not pass. The pull request is open.' : `The ${m[1]!.toLowerCase()} step failed.`;
  if (/made no new commits/.test(r)) return 'The dev agent changed nothing in its last round.';
  if (/made no commits/.test(r)) return 'The dev agent finished without changing anything.';
  if ((m = /The (plan|dev) agent stopped: (.*)$/s.exec(r))) return `The ${m[1]} agent said it was blocked: ${cut(m[2]!.split('\n')[0]!, 120)}`;
  if (/No plan comment/.test(r)) return 'The card has no plan comment yet. Add a plan, then retry.';
  if (/not a git repository/.test(r)) return 'The project folder is not a git repository on this machine.';
  if (/GitHub never showed commit|Could not read CI/.test(r)) return 'GitHub CI could not be read. Safe to retry.';
  if (/CI did not finish in time/.test(r)) return 'CI was still running when the wait ended. The pull request is open.';
  if (/^Something went wrong/.test(r)) return 'Something unexpected went wrong in the runner.';
  return cut(r.split(/\.\s|\n/)[0]!.replace(/\.$/, '') + '.', 140);
}

const cut = (s: string, max: number) => (s.length > max ? s.slice(0, max - 1).trimEnd() + '…' : s);

const stampOf = (e: RunEntry) => e.stamp;
const stateOf = (e: RunEntry): 'stuck' | 'failed' => (e.record!.outcome === 'parked' ? 'stuck' : 'failed');
const atOf = (e: RunEntry) => e.record!.endedAt ?? e.record!.startedAt;

export interface NeedsYouInput {
  // Every saved run.
  runs: RunEntry[];
  dismissed?: Dismissed;
  // The engine login; null when it was not checked.
  login?: LoginState | null;
  window?: Window | null;
  pauseAt?: number;
  // Trackers that refuse the key (401 or 403) or have none. Timeouts are not here.
  trackers?: TrackerProblem[];
  // The runner was started and is not loaded now.
  runnerDown?: boolean;
  now?: Date;
}

// What needs the owner, and nothing else. An item is here only when it needs
// a decision and is still true now.
//  - A card: its latest run is parked or failed, so no later run succeeded, and
//    it was not dismissed (a newer failure shows again). One item per card.
//    A run cut off by a restart is queued again by the runner, so it is not here.
//  - A job: a scheduled workflow whose latest run failed, same rules.
//  - The box: a login that is failing or ends within a week, a held window, a
//    tracker key that is refused or missing, or a runner that was started and is
//    no longer loaded.
// Running and done work, the schedule, healthy checks and tracker blips never
// appear. Newest first, the box ahead of everything, cards with a pull request
// ahead of the rest.
export function needsYou(o: NeedsYouInput): NeedsYouItem[] {
  const now = o.now ?? new Date();
  const dismissed = o.dismissed ?? {};
  const runs = [...o.runs].filter((e) => e.record).sort((a, b) => (a.stamp < b.stamp ? 1 : -1));
  const cards: NeedsYouItem[] = [];
  const seenCards = new Set<string>();
  const seenJobs = new Set<string>();
  const bad = (e: RunEntry) => e.record!.outcome === 'parked' || e.record!.outcome === 'failed';
  for (const e of runs) {
    const r = e.record!;
    if (r.source === 'cron') {
      if (seenJobs.has(r.workflow)) continue;
      seenJobs.add(r.workflow);
      if (!bad(e) || dismissed[dismissKey('job', r.workflow)] >= stampOf(e)) continue;
      cards.push({ kind: 'job', state: stateOf(e), id: r.workflow, title: r.title, reason: plainReason(r.reason), rawReason: r.reason, at: atOf(e), workflow: r.workflow, stamp: e.stamp });
      continue;
    }
    if (seenCards.has(e.card)) continue;
    seenCards.add(e.card);
    if (!bad(e) || dismissed[dismissKey('card', e.card)] >= stampOf(e)) continue;
    cards.push({ kind: 'card', state: stateOf(e), id: e.card, title: r.title, reason: plainReason(r.reason), rawReason: r.reason, ...(r.prUrl ? { prUrl: r.prUrl } : {}), at: atOf(e), workflow: r.workflow, stamp: e.stamp });
  }
  const time = (i: NeedsYouItem) => Date.parse(i.at ?? '') || 0;
  cards.sort((a, b) => Number(!!b.prUrl) - Number(!!a.prUrl) || time(b) - time(a));
  return [...boxItems(o, now), ...cards];
}

function boxItems(o: NeedsYouInput, now: Date): NeedsYouItem[] {
  const out: NeedsYouItem[] = [];
  const login = o.login;
  if (login && !login.ok) {
    out.push({ kind: 'box', id: 'login', reason: `The engine login is not working, so no run can start.${login.fix ? ` Log in again: ${login.fix}.` : ''}`, ...(login.detail ? { rawReason: login.detail } : {}) });
  } else if (login?.expiresAt) {
    const ends = Date.parse(login.expiresAt);
    if (Number.isFinite(ends) && ends - now.getTime() < LOGIN_WARN_MS) {
      const days = Math.ceil((ends - now.getTime()) / DAY);
      const when = ends <= now.getTime() ? 'has expired' : days <= 1 ? 'expires within a day' : `expires in ${days} days (${login.expiresAt.slice(0, 10)})`;
      out.push({ kind: 'box', id: 'login', reason: `The engine login ${when}. Log in again${login.fix ? `: ${login.fix}` : ''} before runs start failing.`, rawReason: `loginExpiresAt ${login.expiresAt}`, at: login.expiresAt });
    }
  }
  for (const t of o.trackers ?? []) {
    const name = t.kind === 'voidtrack' ? 'VoidTrack' : 'Linear';
    const fix = `vsf agents key${t.kind === 'voidtrack' ? ' --voidtrack' : ''}`;
    out.push({ kind: 'box', id: `tracker:${t.kind}`, reason: `${name} is not accepting the API key, so cards cannot be read and no run can start. Set a working key: ${fix}.`, rawReason: t.detail });
  }
  if (o.runnerDown) out.push({ kind: 'box', id: 'runner', reason: 'The runner was started but is not running now, so nothing starts on its own. Start it again: vsf agents start.' });
  const w = o.window ?? null;
  const until = windowHold(w, o.pauseAt ?? 0, now);
  if (w && until) out.push({ kind: 'box', id: 'window', reason: `The 5 hour usage window is at ${Math.round(w.utilization!)}%, so no new run starts until ${clock(until)}.`, at: until });
  return out;
}
