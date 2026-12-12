// The real backend of `vsf serve`: the dashboard data store for reading, the
// tools' own commands for acting. Nothing here shells out to read.
import { spawn } from 'node:child_process';
import { closeSync, openSync, readSync, statSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { captureJson, captureText, messageOf, Poller, type RunItem } from '../dashboard/data.ts';
import { installTool, uninstallTool } from '../commands/tools.ts';
import { context } from '../config.ts';
import { findTool, registry, unavailable } from '../registry.ts';
import type { Choice, ToolContext, Ui } from '../tool.ts';
import { CARD_ID, type Plan } from './actions.ts';
import type { ActionResult, Backend } from './server.ts';
import type { Snapshot } from './state.ts';

// A prompt with no terminal behind it. Tools ask only what they cannot guess;
// when they do, the answer is to run the command in a terminal.
class NeedsTerminal extends Error {
  constructor() {
    super('This one asks questions, so it needs a terminal. Run the command in one.');
  }
}

// Prompts take their default and anything without one stops the command.
export function headlessUi(log: (line: string) => void): Ui {
  return {
    info: log,
    warn: log,
    async text(_m, o) {
      if (o?.initial === undefined || o.validate?.(o.initial)) throw new NeedsTerminal();
      return o.initial;
    },
    async secret() {
      throw new NeedsTerminal();
    },
    async confirm(_m, initial = true) {
      return initial;
    },
    async select<T extends string>(_m: string, _c: Choice<T>[], initial?: T) {
      if (initial === undefined) throw new NeedsTerminal();
      return initial;
    },
    async multiselect<T extends string>(_m: string, _c: Choice<T>[], initial: T[] = []) {
      return initial;
    },
    async search<T extends string>(_m: string, _c: Choice<T>[], _p?: string, initial?: T) {
      if (initial === undefined) throw new NeedsTerminal();
      return initial;
    },
    async path() {
      throw new NeedsTerminal();
    },
  };
}

const SHOW_WAIT_MS = 6000;
const SPAWN_WAIT_MS = 1500;
const TAIL_BYTES = 256 * 1024;
const cap = (s: string) => (s.length > 4000 ? s.slice(-4000) : s);

function tail(file: string, lines: number): string {
  const size = statSync(file).size;
  const start = Math.max(0, size - TAIL_BYTES);
  const buf = Buffer.alloc(size - start);
  const fd = openSync(file, 'r');
  try {
    readSync(fd, buf, 0, buf.length, start);
  } finally {
    closeSync(fd);
  }
  const all = buf.toString('utf8').replace(/\n$/, '').split('\n');
  return (start > 0 ? all.slice(1) : all).slice(-lines).join('\n');
}

const firstLine = (out: string, fallback: string) => out.split('\n').map((l) => l.trim()).find(Boolean) ?? fallback;

export function createBackend(poller: Poller = new Poller()): Backend & { start(): void } {
  const ctxFor = (log: (line: string) => void): ToolContext => ({ ...context(), log, ui: headlessUi(log) });

  // Every run of a card, newest first, from the agents tool.
  async function runsOf(card: string): Promise<RunItem[]> {
    const agentLike = poller.state.runs.filter((r) => r.card === card);
    if (!CARD_ID.test(card)) return agentLike;
    try {
      return (await captureJson(await poller.toolFor('agents'), 'runs', [card, '--json'], context())) as RunItem[];
    } catch {
      return agentLike;
    }
  }

  async function runCommand(plan: Extract<Plan, { kind: 'tool' }>): Promise<ActionResult> {
    let out = '';
    const log = (line: string) => (out += line + '\n');
    try {
      const fn = (await poller.toolFor(plan.tool)).commands?.[plan.command];
      if (!fn) return { ok: false, code: 2, message: `${plan.tool} has no ${plan.command} command.`, output: '' };
      const code = await fn(plan.args, ctxFor(log));
      return { ok: code === 0, code, message: firstLine(out, code === 0 ? 'Done.' : `Exited ${code}.`), output: cap(out) };
    } catch (err) {
      return { ok: false, code: 1, message: messageOf(err), output: cap(out) };
    }
  }

  function spawnCommand(plan: Extract<Plan, { kind: 'spawn' }>): Promise<ActionResult> {
    const [node, ...entry] = context().selfCommand;
    return new Promise((resolve) => {
      let out = '';
      let settled = false;
      const child = spawn(node!, [...entry, ...plan.args], { detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
      const done = (r: ActionResult) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(r);
      };
      child.stdout.on('data', (c: Buffer) => (out += c));
      child.stderr.on('data', (c: Buffer) => (out += c));
      child.on('error', (err) => done({ ok: false, code: 1, message: messageOf(err), output: '' }));
      child.on('exit', (code) => done({ ok: code === 0, code: code ?? 1, message: firstLine(out, code === 0 ? 'Done.' : `Exited ${code}.`), output: cap(out) }));
      // Still going after a moment: it started, and it carries on without us.
      const timer = setTimeout(() => {
        child.stdout.destroy();
        child.stderr.destroy();
        child.unref();
        done({ ok: true, code: 0, message: 'Started. It shows up in Work within a minute.', output: cap(out) });
      }, SPAWN_WAIT_MS);
    });
  }

  return {
    start: () => poller.start(),
    close: () => poller.stop(),

    async snapshot(): Promise<Snapshot> {
      const data = poller.state;
      let dismiss = false;
      if (data.tools.includes('agents')) {
        try {
          dismiss = !!(await poller.toolFor('agents')).commands?.dismiss;
        } catch {
          // not loadable: the poll reports it as an error
        }
      }
      return {
        data,
        caps: { dismiss },
        host: hostname(),
        registry: registry.map((t) => ({ name: t.name, summary: t.summary, added: data.tools.includes(t.name), why: unavailable(t) })),
      };
    },

    async runDetail(card, stamp) {
      const runs = await runsOf(card);
      const entry = stamp ? runs.find((r) => r.stamp === stamp) : runs[0];
      if (!entry?.record) return null;
      let labels: string[] | null = null;
      if (entry === runs[0] && CARD_ID.test(card) && entry.record.source !== 'cron') {
        const wait = new Promise<null>((r) => setTimeout(() => r(null), SHOW_WAIT_MS).unref());
        const shown = captureJson(await poller.toolFor('agents'), 'show', [card, '--json'], context()).then(
          (v) => (v as { labels: string[] | null }).labels,
          () => null,
        );
        labels = await Promise.race([shown, wait]);
      }
      return { card: entry.card, stamp: entry.stamp, logs: entry.logs, record: entry.record, labels, runs: runs.length };
    },

    async readLog(card, stamp, file, lines) {
      const entry = (await runsOf(card)).find((r) => r.stamp === stamp);
      // Only a file the run itself lists, inside its own folder.
      if (!entry || !entry.logs.includes(file)) return null;
      try {
        return tail(join(entry.dir, file), lines);
      } catch {
        return null;
      }
    },

    async runnerLog(lines) {
      try {
        return (await captureText(await poller.toolFor('agents'), 'logs', ['--lines', String(lines)], context())).trimEnd();
      } catch {
        return '';
      }
    },

    async perform(plan): Promise<ActionResult> {
      let r: ActionResult;
      if (plan.kind === 'tool') r = await runCommand(plan);
      else if (plan.kind === 'spawn') r = await spawnCommand(plan);
      else if (plan.kind === 'doctor') {
        poller.refreshChecks();
        r = { ok: true, code: 0, message: 'Checking again.', output: '' };
      } else {
        let out = '';
        const say = (line: string) => (out += line + '\n');
        const entry = findTool(plan.tool);
        try {
          const code = entry ? await (plan.kind === 'install' ? installTool : uninstallTool)(entry, ctxFor(say), say) : 2;
          const done = `${plan.tool} ${plan.kind === 'install' ? 'added' : 'removed'}.`;
          r = { ok: code === 0, code, message: code === 0 ? done : firstLine(out, `Exited ${code}.`), output: cap(out) };
        } catch (err) {
          r = { ok: false, code: 1, message: messageOf(err), output: cap(out) };
        }
      }
      poller.refresh();
      return r;
    },
  };
}
