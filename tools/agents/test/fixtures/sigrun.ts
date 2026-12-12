// A runner process for the signal tests: runs the scheduled workflow `w` once
// through tick, the way a dispatcher's child does, then exits with its code.
import { tick, type RunContext } from '../../src/runner.ts';
import { DEFAULTS } from '../../src/config.ts';
import type { Tracker } from '../../src/tracker.ts';

const { configDir, repo, defs } = JSON.parse(process.env.SIGRUN!) as { configDir: string; repo: string; defs: string };
const rc: RunContext = {
  configDir,
  config: {
    ...structuredClone(DEFAULTS),
    workflows: { w: { triggers: [{ source: 'cron', schedule: '0 5 * * *', task: 'Brief me' }], steps: [{ id: 'brief', prompt: 'brief.md', output: 'none' }], maxRounds: 1, project: 'p' } },
    projects: { p: { path: repo, base: 'main' } },
    folders: { w: defs },
  },
  trackers: () => ({}) as Tracker,
  log: () => {},
  selfCommand: [],
  platform: 'darwin',
};
process.exit(await tick(rc, undefined, { workflow: 'w', schedule: '0 5 * * *', child: true }));
