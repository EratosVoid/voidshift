// The only things the page can make happen. Each action maps to one command
// that already exists in the CLI; nothing else is reachable, and no value
// from the page is ever passed through as a command line.
import type { ServeState } from './state.ts';

export const CARD_ID = /^[A-Za-z][A-Za-z0-9]*-\d+$/;
const OLDER = /^[1-9][0-9]{0,2}[dh]$/;
const DISMISS_ID = /^[A-Za-z0-9][A-Za-z0-9:._ -]{0,99}$/;

export type Plan =
  // A command of a tool, run in this process.
  | { kind: 'tool'; tool: string; command: string; args: string[]; cmd: string }
  // A command run as its own vsf process: `run` carries on for as long as the
  // card does, and its signal handlers would otherwise take this server down.
  | { kind: 'spawn'; args: string[]; cmd: string }
  | { kind: 'install' | 'uninstall'; tool: string; cmd: string }
  | { kind: 'doctor'; cmd: string };

export const ACTIONS = ['retry', 'dismiss', 'cancel', 'run', 'pause', 'resume', 'start', 'stop', 'add', 'remove', 'doctor'] as const;
export type ActionName = (typeof ACTIONS)[number];

export type Planned = { ok: true; plan: Plan } | { ok: false; error: string };

const bad = (error: string): Planned => ({ ok: false, error });
const isAction = (v: unknown): v is ActionName => typeof v === 'string' && (ACTIONS as readonly string[]).includes(v);
const str = (v: unknown) => (typeof v === 'string' ? v : undefined);

// The tools the page may add and remove: the registry's own names.
export function planAction(body: unknown, state: Pick<ServeState, 'workflows' | 'needsYou' | 'caps' | 'registry'>): Planned {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return bad('Send a JSON object.');
  const b = body as Record<string, unknown>;
  if (!isAction(b.action)) return bad('Unknown action.');
  const agents = (command: string, args: string[] = []): Planned => ({ ok: true, plan: { kind: 'tool', tool: 'agents', command, args, cmd: ['vsf agents', command, ...args].join(' ') } });
  switch (b.action) {
    case 'pause':
    case 'resume':
    case 'start':
    case 'stop':
      return agents(b.action);
    case 'retry':
    case 'cancel': {
      const card = str(b.card);
      if (!card || !CARD_ID.test(card)) return bad('Give a card id like ENG-12.');
      return agents(b.action, [card.toUpperCase()]);
    }
    case 'dismiss': {
      if (!state.caps.dismiss) return bad('This agents version has no dismiss command.');
      // Everything older than an age, like 7d or 36h.
      if (b.older !== undefined) {
        const older = str(b.older);
        if (b.id !== undefined || !older || !OLDER.test(older)) return bad('Give an age like 7d or 36h.');
        return agents('dismiss', ['--older', older]);
      }
      const id = str(b.id);
      if (!id || !DISMISS_ID.test(id)) return bad('Give the id of an item on Home.');
      if (!state.needsYou.some((x) => x.id === id)) return bad('That item is not on Home.');
      return agents('dismiss', [id]);
    }
    case 'run': {
      const card = str(b.card);
      const workflow = str(b.workflow);
      const hasCard = card !== undefined;
      if (hasCard === (workflow !== undefined)) return bad('Give a card or a workflow, not both.');
      if (hasCard) {
        if (!CARD_ID.test(card)) return bad('Give a card id like ENG-12.');
        const id = card.toUpperCase();
        return { ok: true, plan: { kind: 'spawn', args: ['agents', 'run', id], cmd: `vsf agents run ${id}` } };
      }
      if (!state.workflows.some((w) => w.name === workflow)) return bad('Unknown workflow.');
      return { ok: true, plan: { kind: 'spawn', args: ['agents', 'run', '--workflow', workflow!], cmd: `vsf agents run --workflow ${workflow}` } };
    }
    case 'add':
    case 'remove': {
      const tool = str(b.tool);
      const row = state.registry.find((r) => r.name === tool);
      if (!row) return bad('Unknown tool.');
      if (b.action === 'add' && row.why) return bad(`${row.name} cannot be added here: ${row.why}.`);
      return { ok: true, plan: { kind: b.action === 'add' ? 'install' : 'uninstall', tool: row.name, cmd: `vsf ${b.action} ${row.name}` } };
    }
    case 'doctor':
      return { ok: true, plan: { kind: 'doctor', cmd: 'vsf doctor' } };
  }
}
