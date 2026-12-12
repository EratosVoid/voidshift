// What needs the owner, for the Home page. `vsf agents status --json` may
// carry a `needsYou` list; when it does not (an older agents tool), the same
// kinds of item are derived from the parked and failed cards and the jobs.
import type { AgentsStatus, RunItem } from '../dashboard/data.ts';
import type { Check } from '../tool.ts';

export interface NeedsItem {
  kind: 'card' | 'job' | 'box';
  id: string;
  title?: string;
  reason: string;
  rawReason?: string;
  prUrl?: string;
  at?: string;
  workflow?: string;
  stamp?: string;
  // Cards and jobs: parked is stuck, failed is failed.
  state?: 'stuck' | 'failed';
  // Box items that hold work back until a time.
  until?: string;
}

// A reason from a run record, in words a person would use.
export function plainReason(raw: string | undefined): string {
  const r = (raw ?? '').trim();
  if (!r) return 'It stopped and did not say why.';
  let m: RegExpMatchArray | null;
  if (/without a RESULT line/.test(r)) return 'The agent stopped without saying if it finished.';
  if ((m = r.match(/after (\d+) dev rounds/))) return `Tests still failed after ${m[1]} tries. The work is in a pull request.`;
  if (/OAuth session expired/.test(r)) return 'The Claude login had expired. Log in again, then retry.';
  if (/process ended before/.test(r)) return 'The run was cut off before it finished.';
  if (/git fetch failed/.test(r)) return 'Git could not update its copy of the repo. Safe to retry.';
  if (/worktree add failed/.test(r)) return 'Could not set up a working folder. Safe to retry.';
  if ((m = r.match(/The (\w[\w ]*) step failed: exit (\w+)/))) {
    if (m[1] === 'Merge') return 'The merge check did not pass. The pull request is open.';
    return m[2] === 'null' ? `The ${m[1]!.toLowerCase()} step was cut off.` : `The ${m[1]!.toLowerCase()} step failed.`;
  }
  const first = r.split('.')[0]!.trim();
  return first ? `${first}.` : r;
}

const rank = (x: NeedsItem) => (x.prUrl ? 1 : 0);
const time = (x: NeedsItem) => Date.parse(x.at ?? '') || 0;

export function deriveNeeds(agents: AgentsStatus | null, runs: RunItem[], checks: Check[] | null): NeedsItem[] {
  const cards: NeedsItem[] = [];
  if (agents) {
    const latest = (card: string) => runs.find((r) => r.card === card && r.record?.source !== 'cron');
    for (const kind of ['parked', 'failed'] as const) {
      for (const x of agents[kind] ?? []) {
        const r = latest(x.card);
        const rec = r?.record;
        // A later run that went through means it no longer needs anyone.
        if (rec && (rec.outcome === 'done' || rec.outcome === 'verified')) continue;
        if (cards.some((c) => c.id === x.card)) continue;
        cards.push({ kind: 'card', state: kind === 'parked' ? 'stuck' : 'failed', id: x.card, title: rec?.title, reason: plainReason(x.reason), rawReason: x.reason, prUrl: rec?.prUrl, at: rec?.endedAt ?? rec?.startedAt, workflow: rec?.workflow, stamp: r?.stamp });
      }
    }
  }
  cards.sort((a, b) => rank(b) - rank(a) || time(b) - time(a));
  const jobs: NeedsItem[] = (agents?.jobs ?? [])
    .filter((j) => j.last?.outcome === 'failed')
    .map((j) => ({ kind: 'job' as const, state: 'failed' as const, id: j.workflow, title: j.task, reason: plainReason(j.last!.reason ?? j.last!.summary), rawReason: j.last!.reason, at: j.last!.at, workflow: j.workflow }));
  const box: NeedsItem[] = [];
  if (agents?.window?.heldUntil) box.push({ kind: 'box', id: 'usage', title: 'Claude usage is full', reason: 'New runs are on hold until your Claude usage window resets.', until: agents.window.heldUntil });
  for (const c of checks ?? []) if (c.status === 'fail') box.push({ kind: 'box', id: `check:${c.name}`, title: c.name, reason: c.detail, rawReason: c.fix });
  return [...box, ...cards, ...jobs];
}

// The list Home shows: the agents tool's own when it prints one.
export function needsOf(agents: (AgentsStatus & { needsYou?: unknown }) | null, runs: RunItem[], checks: Check[] | null): NeedsItem[] {
  if (agents && Array.isArray(agents.needsYou)) {
    const out: NeedsItem[] = [];
    for (const x of agents.needsYou as Partial<NeedsItem>[]) {
      if (!x || typeof x.id !== 'string' || (x.kind !== 'card' && x.kind !== 'job' && x.kind !== 'box')) continue;
      const rec = x.kind === 'card' ? runs.find((r) => r.card === x.id) : undefined;
      out.push({
        ...x,
        kind: x.kind,
        id: x.id,
        reason: typeof x.reason === 'string' && x.reason ? x.reason : plainReason(x.rawReason),
        title: x.title ?? rec?.record?.title,
        prUrl: x.prUrl ?? rec?.record?.prUrl,
        stamp: x.stamp ?? rec?.stamp,
      });
    }
    return out;
  }
  return deriveNeeds(agents, runs, checks);
}
