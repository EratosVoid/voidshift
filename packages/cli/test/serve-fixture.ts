// Fake data and a fake backend for the serve tests and the responsive check.
// Nothing here touches a real install.
import { emptyState, type DataState, type RunItem, type StepsCatalog } from '../src/dashboard/data.ts';
import type { Plan } from '../src/serve/actions.ts';
import type { ActionResult, Backend } from '../src/serve/server.ts';
import type { Snapshot } from '../src/serve/state.ts';

const iso = (minsAgo: number) => new Date(Date.now() - minsAgo * 60_000).toISOString();

export const catalog: StepsCatalog = {
  steps: [
    { id: 'vs-plan', name: 'plan', label: 'Plan', hint: 'writes a plan and posts it to the card', output: 'plan' },
    { id: 'vs-plan-review', name: 'plan-review', label: 'Plan review', hint: 'checks the plan', output: 'verdict' },
    { id: 'vs-dev', name: 'dev', label: 'Dev', hint: 'implements the plan', output: 'commits' },
    { id: 'vs-qa', name: 'qa', label: 'QA', hint: 'CI, then code review', output: 'verdict' },
  ],
  templates: {},
};

const run = (card: string, stamp: string, outcome: NonNullable<RunItem['record']>['outcome'], over: Record<string, unknown> = {}): RunItem => ({
  card,
  stamp,
  dir: `/nowhere/${card}/${stamp}`,
  logs: ['00-plan.log'],
  record: {
    card,
    title: `Title of ${card}`,
    workflow: 'build',
    source: 'linear',
    outcome,
    startedAt: iso(90),
    endedAt: iso(60),
    steps: [
      { step: 'vs-plan', label: 'Plan', startedAt: iso(90), endedAt: iso(80), result: 'done', summary: 'A plan.', log: '00-plan.log' },
      { step: 'vs-dev', label: 'Dev', startedAt: iso(80), endedAt: iso(70), result: outcome === 'failed' ? 'failed' : 'done' },
    ],
    ...over,
  } as NonNullable<RunItem['record']>,
});

export function fixtureData(): DataState {
  const runs = [
    run('ENG-3', 's3', 'parked', { prUrl: 'https://github.com/o/r/pull/3', reason: 'Checks still failed after 3 dev rounds. PR: https://github.com/o/r/pull/3' }),
    run('ENG-2', 's2', 'failed', { reason: 'The run stopped without finishing: its process ended before it could record an outcome.' }),
    run('ENG-1', 's1', 'verified', { prUrl: 'https://github.com/o/r/pull/1' }),
  ];
  return {
    ...emptyState(['agents']),
    loaded: true,
    at: Date.now(),
    agents: {
      runner: 'running',
      lastTick: { at: iso(1), line: 'No cards waiting.' },
      current: null,
      running: [],
      parked: [{ card: 'ENG-3', reason: 'Checks still failed after 3 dev rounds. PR: https://github.com/o/r/pull/3' }],
      failed: [{ card: 'ENG-2', reason: 'The run stopped without finishing: its process ended before it could record an outcome.' }],
      interrupted: [],
      jobs: [
        {
          workflow: 'daily-report',
          schedule: '30 18 * * *',
          task: 'Write the daily report',
          last: { at: iso(30), outcome: 'failed', reason: 'The Report step failed: exit 1. Log: 00-report.log' },
          lastOkAt: null,
          today: { runs: 1, failed: 1, handed: 0 },
        },
      ],
      workflows: 2,
      projects: 1,
      window: null,
      maxRuns: 2,
    },
    runs,
    workflows: [
      { name: 'build', project: 'app', maxRounds: 3, steps: ['vs-plan', 'vs-plan-review', 'vs-dev', 'vs-qa'], triggers: [{ source: 'linear', team: 'ENG', label: 'vs-start' }] },
      { name: 'daily-report', project: 'app', maxRounds: 1, steps: ['report'], triggers: [{ source: 'cron', schedule: '30 18 * * *', task: 'Write the daily report' }] },
    ],
    steps: catalog,
    checks: [
      { name: 'node', status: 'ok', detail: 'v24' },
      { name: 'agent runner', status: 'warn', detail: 'paused', fix: 'vsf agents resume' },
    ],
    checksAt: Date.now(),
  };
}

export class FakeBackend implements Backend {
  data = fixtureData();
  dismiss = true;
  plans: Plan[] = [];
  result: ActionResult = { ok: true, code: 0, message: 'Done.', output: '' };
  async snapshot(): Promise<Snapshot> {
    return {
      data: this.data,
      caps: { dismiss: this.dismiss },
      host: 'test-host',
      registry: [
        { name: 'agents', summary: 'Agents', added: true, why: null },
        { name: 'memory', summary: 'Memory', added: false, why: null },
        { name: 'awake', summary: 'Awake', added: false, why: 'macOS only' },
      ],
    };
  }
  async runDetail(card: string, stamp: string | undefined) {
    const r = this.data.runs.find((x) => x.card === card && (!stamp || x.stamp === stamp));
    return r ? { card, stamp: r.stamp, logs: r.logs, record: r.record, labels: ['vs-start'], runs: 1 } : null;
  }
  async readLog(card: string, stamp: string, file: string) {
    return card === 'ENG-3' && stamp === 's3' && file === '00-plan.log' ? 'line one\nline two' : null;
  }
  async runnerLog() {
    return 'runner log line';
  }
  async perform(plan: Plan) {
    this.plans.push(plan);
    return this.result;
  }
  close() {}
}
