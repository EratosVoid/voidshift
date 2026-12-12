// The JSON the page reads: the dashboard data store, trimmed to what the
// pages show and with the derived pieces (needs you, flows, schedule) added.
import { createHash } from 'node:crypto';
import type { AgentsStatus, DataState, RunItem, RunRecord } from '../dashboard/data.ts';
import { isNewer } from '../version.ts';
import type { Check } from '../tool.ts';
import { flowOf, triggerWords, type Flow } from './flow.ts';
import { needsOf, type NeedsItem } from './needs.ts';
import { scheduleOf, type ScheduleEvent } from './schedule.ts';

export interface RegistryRow {
  name: string;
  summary: string;
  added: boolean;
  // Why it cannot be added here, or null.
  why: string | null;
}

// What the backend hands the shaper.
export interface Snapshot {
  data: DataState;
  registry: RegistryRow[];
  caps: { dismiss: boolean };
  host: string;
}

export interface RunLite {
  card: string;
  stamp: string;
  record: {
    title: string;
    url?: string;
    workflow: string;
    source?: string;
    trigger?: string;
    outcome: RunRecord['outcome'];
    reason?: string;
    prUrl?: string;
    startedAt: string;
    endedAt?: string;
    costUsd?: number;
    steps: { step: string; label: string; result?: string; startedAt: string; endedAt?: string }[];
  };
}

export interface WorkflowView {
  name: string;
  project: string;
  maxRounds: number;
  triggers: string[];
  flow: Flow;
  // The newest run of it, for the state drawn on each step.
  latest: { card: string; stamp: string; outcome: string; startedAt: string; steps: { step: string; result?: string }[] } | null;
}

export interface ServeState {
  rev: string;
  version: string;
  host: string;
  // The box's time zone (IANA name): cron fires in it.
  timeZone: string;
  loaded: boolean;
  tools: string[];
  registry: RegistryRow[];
  caps: { dismiss: boolean };
  agents: AgentsStatus | null;
  needsYou: NeedsItem[];
  runs: RunLite[];
  workflows: WorkflowView[];
  schedule: ScheduleEvent[];
  checks: Check[] | null;
  errors: Record<string, string>;
  update: { current: string; latest: string | null };
  awake: DataState['awake'];
  memory: DataState['memory'];
  maxRuns: number | null;
}

const cost = (r: RunRecord) => r.usage?.costUsd ?? r.steps.reduce((t, s) => t + (s.usage?.costUsd ?? 0), 0);

function lite(r: RunItem): RunLite | null {
  const c = r.record;
  if (!c) return null;
  return {
    card: r.card,
    stamp: r.stamp,
    record: {
      title: c.title,
      url: c.url,
      workflow: c.workflow,
      source: c.source,
      trigger: c.trigger,
      outcome: c.outcome,
      reason: c.reason,
      prUrl: c.prUrl,
      startedAt: c.startedAt,
      endedAt: c.endedAt,
      costUsd: cost(c) || undefined,
      steps: c.steps.map((s) => ({ step: s.step, label: s.label, result: s.result, startedAt: s.startedAt, endedAt: s.endedAt })),
    },
  };
}

export function shapeState(s: Snapshot, now: Date = new Date()): ServeState {
  const d = s.data;
  const runs = d.runs.map(lite).filter((r): r is RunLite => !!r);
  const checks: Check[] | null = d.checks && [...d.checks];
  if (checks && d.update.latest && isNewer(d.update.latest, d.update.current)) {
    checks.push({ name: 'VoidShift', status: 'warn', detail: `${d.update.latest} is out (you have ${d.update.current})`, fix: 'vsf update' });
  } else if (checks) checks.push({ name: 'VoidShift', status: 'ok', detail: d.update.current });
  const workflows: WorkflowView[] = d.workflows.map((w) => {
    const last = runs.find((r) => r.record.workflow === w.name);
    return {
      name: w.name,
      project: w.project,
      maxRounds: w.maxRounds,
      triggers: w.triggers.map(triggerWords),
      flow: flowOf(w, d.steps),
      latest: last ? { card: last.card, stamp: last.stamp, outcome: last.record.outcome, startedAt: last.record.startedAt, steps: last.record.steps.map((x) => ({ step: x.step, result: x.result })) } : null,
    };
  });
  const body = {
    version: d.version,
    host: s.host,
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    loaded: d.loaded,
    tools: d.tools,
    registry: s.registry,
    caps: s.caps,
    agents: d.agents,
    needsYou: needsOf(d.agents, d.runs, d.checks),
    runs,
    workflows,
    schedule: scheduleOf(d.agents?.jobs ?? [], now),
    checks,
    errors: d.errors,
    update: { current: d.update.current, latest: d.update.latest },
    awake: d.awake,
    memory: d.memory,
    maxRuns: d.agents?.maxRuns ?? null,
  };
  const rev = createHash('sha1').update(JSON.stringify(body)).digest('hex').slice(0, 12);
  return { rev, ...body };
}
