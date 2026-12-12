import { spawn, type ChildProcess } from 'node:child_process';
import { createWriteStream, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { usageText, type Usage } from './state.ts';

export type Engine = 'claude' | 'codex';

export interface RunOptions {
  engine: Engine;
  model?: string;
  cwd: string;
  prompt: string;
  write: boolean;
  logFile: string;
  timeoutMs?: number;
  // How long a timed out step gets to stop before its group is killed.
  graceMs?: number;
  // Memory vault the agent may write notes into.
  vault?: string;
  // Claude settings from your profile, passed with --settings.
  settingsFile?: string;
  // Where the runner runs. On Linux permissions are skipped and the runner's
  // own user account is the boundary.
  platform?: NodeJS.Platform;
  // Continue this earlier session (Claude's session id; for Codex any value
  // resumes the newest session of this folder) instead of starting a new one.
  resume?: string;
}

// Tools a write step may use under `claude -p`. Anything else is denied,
// since nobody is there to approve it.
const CLAUDE_WRITE = ['Read', 'Glob', 'Grep', 'Edit', 'Write', 'Bash'];
const CLAUDE_READ = ['Read', 'Glob', 'Grep', 'Bash(git diff:*)', 'Bash(git log:*)', 'Bash(git show:*)', 'Bash(npm test:*)', 'Bash(npm run:*)', 'Bash(pnpm:*)', 'Bash(yarn:*)', 'Bash(npx:*)', 'Bash(node:*)', 'Bash(ls:*)', 'Bash(rg:*)'];

export function engineArgs(o: RunOptions, outFile: string): { cmd: string; args: string[] } {
  // Nobody is there to approve a prompt, and an allowlist that misses a tool
  // breaks the run, so on Linux every step runs with permissions skipped.
  const skip = (o.platform ?? process.platform) === 'linux';
  if (o.engine === 'claude' && skip) {
    const args = ['-p', '--output-format', 'json', '--dangerously-skip-permissions'];
    if (o.resume) args.push('--resume', o.resume);
    if (o.vault) args.push('--add-dir', o.vault);
    if (o.model) args.push('--model', o.model);
    if (o.settingsFile) args.push('--settings', o.settingsFile);
    return { cmd: 'claude', args };
  }
  if (o.engine === 'claude') {
    // Edit rules cover every file-writing tool; a Write(path) rule is ignored.
    const vaultTools = o.vault ? [`Edit(/${o.vault}/**)`] : [];
    const args = ['-p', '--output-format', 'json', '--allowedTools', [...(o.write ? CLAUDE_WRITE : CLAUDE_READ), ...vaultTools].join(',')];
    if (o.vault) args.push('--add-dir', o.vault);
    if (o.write) args.push('--permission-mode', 'acceptEdits');
    if (o.resume) args.push('--resume', o.resume);
    if (o.model) args.push('--model', o.model);
    if (o.settingsFile) args.push('--settings', o.settingsFile);
    return { cmd: 'claude', args };
  }
  if (skip) {
    const args = ['exec', '-C', o.cwd, '--dangerously-bypass-approvals-and-sandbox', '-o', outFile];
    if (o.model) args.push('-m', o.model);
    args.push('-');
    return { cmd: 'codex', args };
  }
  const args = ['exec', '-C', o.cwd, '-s', o.write ? 'workspace-write' : 'read-only', '-o', outFile];
  // A read-only sandbox cannot write anywhere, so only write steps get the vault.
  if (o.vault && o.write) args.push('--add-dir', o.vault);
  if (o.model) args.push('-m', o.model);
  args.push('-');
  return { cmd: 'codex', args };
}

// Raised on Linux for every step process. When memory runs out the kernel
// kills the process it scores worst, so an agent step (and the builds and test
// runs it starts, which inherit this) goes before the runner that supervises it.
// Raising the score needs no privilege.
export const STEP_OOM_SCORE = 500;

// The command to start for a step. On Linux it first raises the step's OOM
// score, then becomes the real command, so the pid and process group are the same.
export function guardStep(cmd: string, args: string[], platform: NodeJS.Platform = process.platform): { cmd: string; args: string[] } {
  if (platform !== 'linux') return { cmd, args };
  return { cmd: 'sh', args: ['-c', `{ echo ${STEP_OOM_SCORE} > /proc/self/oom_score_adj; } 2>/dev/null; exec "$@"`, 'sh', cmd, ...args] };
}

// Agent processes running now, so a cancel can stop them.
const children = new Set<ChildProcess>();
// Process groups to signal. A group stays here after its leader exits, until
// the step closes, since members can outlive the leader.
const groups = new Set<number>();

// Signals a child's whole process group (every step child leads its own).
// ESRCH means it is already gone. Without a pid, only the child is signalled.
export function killGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  killPgid(child.pid, signal, child);
}

function killPgid(pid: number | undefined, signal: NodeJS.Signals, child?: ChildProcess): void {
  if (pid === undefined) {
    child?.kill(signal);
    return;
  }
  try {
    process.kill(-pid, signal);
  } catch {
    // already gone
  }
}

// Registers a child process so stopAgents() can stop it.
export function track(child: ChildProcess): void {
  children.add(child);
  if (child.pid !== undefined) groups.add(child.pid);
  child.on('close', () => untrack(child));
}

// Called when a step ends: nothing it started may linger.
function untrack(child: ChildProcess): void {
  children.delete(child);
  killGroup(child, 'SIGKILL');
  if (child.pid !== undefined) groups.delete(child.pid);
}

// Asks every running agent to stop and waits up to 2 seconds for them to go,
// then kills every group. The caller exits right after, so nothing may linger.
export async function stopAgents(): Promise<void> {
  for (const g of groups) killPgid(g, 'SIGTERM');
  const deadline = Date.now() + 2000;
  while (children.size && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
  for (const g of groups) killPgid(g, 'SIGKILL');
}

// On timeout, SIGTERM the group, then SIGKILL it after the grace period.
// Returns a function that cancels both timers.
function startTimeout(child: ChildProcess, timeoutMs: number, graceMs: number, onTimeout: () => void): () => void {
  let grace: NodeJS.Timeout | undefined;
  const timer = setTimeout(() => {
    onTimeout();
    killGroup(child, 'SIGTERM');
    grace = setTimeout(() => killGroup(child, 'SIGKILL'), graceMs);
  }, timeoutMs);
  return () => {
    clearTimeout(timer);
    clearTimeout(grace);
  };
}

// Why a failed agent process failed: the last lines it wrote to stderr.
export function errorTail(stderr: string): string {
  const lines = stderr.split('\n').map((l) => l.trim()).filter(Boolean);
  let out = '';
  for (const line of lines.reverse()) {
    const next = out ? `${line} ${out}` : line;
    if (next.length > 300) break;
    out = next;
  }
  return out || lines[0]?.slice(-300) || '';
}

export interface ClaudeResult {
  text: string;
  isError: boolean;
  usage: Usage;
  // The session this answer belongs to, so a later call can resume it.
  sessionId?: string;
}

// A process that was killed rather than finishing: no exit code, or the code a
// shell gives SIGTERM or SIGKILL. A timeout is not this; the step ran too long.
export const killedBySignal = (code: number | null): boolean => code === null || code === 143 || code === 137;

// Claude's JSON answer: its final text, and the tokens and cost it spent.
// Null when the output is not that JSON, so it is taken as plain text.
export function parseClaudeJson(stdout: string): ClaudeResult | null {
  let j: any;
  try {
    j = JSON.parse(stdout);
  } catch {
    return null;
  }
  if (!j || typeof j !== 'object' || typeof j.result !== 'string') return null;
  const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
  const usage: Usage = {};
  const models = j.modelUsage && typeof j.modelUsage === 'object' ? Object.entries(j.modelUsage as Record<string, any>) : [];
  if (models.length) {
    // Every model the step used, side models included.
    usage.input = models.reduce((t, [, m]) => t + num(m?.inputTokens), 0);
    usage.output = models.reduce((t, [, m]) => t + num(m?.outputTokens), 0);
    usage.cached = models.reduce((t, [, m]) => t + num(m?.cacheReadInputTokens) + num(m?.cacheCreationInputTokens), 0);
    usage.model = models.reduce((best, cur) => (num(cur[1]?.costUSD) > num(best[1]?.costUSD) ? cur : best))[0];
  } else if (j.usage && typeof j.usage === 'object') {
    usage.input = num(j.usage.input_tokens);
    usage.output = num(j.usage.output_tokens);
    usage.cached = num(j.usage.cache_read_input_tokens) + num(j.usage.cache_creation_input_tokens);
  }
  if (typeof j.total_cost_usd === 'number') usage.costUsd = j.total_cost_usd;
  return { text: j.result, isError: j.is_error === true, usage, ...(typeof j.session_id === 'string' && j.session_id ? { sessionId: j.session_id } : {}) };
}

// Runs one agent step with the prompt on stdin. Resolves with the agent's
// final text; what it prints also goes to the log file, Claude's answer as
// its text and a usage line. A process that fails also says why in `error`.
export interface AgentResult {
  ok: boolean;
  output: string;
  error?: string;
  usage?: Usage;
  // Claude's session id, to resume it.
  sessionId?: string;
  // The process was killed (a stop, a restart, the OOM killer), not failed.
  interrupted?: boolean;
}

export function runAgent(o: RunOptions): Promise<AgentResult> {
  const dir = mkdtempSync(join(tmpdir(), 'voidshift-run-'));
  const outFile = join(dir, 'last.txt');
  const { cmd, args } = engineArgs(o, outFile);
  const log = createWriteStream(o.logFile, { flags: 'a' });
  log.write(`$ ${cmd} ${args.join(' ')}\n\n`);

  return new Promise((resolve) => {
    // The runner recalls memory for the card itself; the recall hook would
    // match on the whole prompt, skill text included.
    const env = { ...process.env, VOIDSHIFT_RECALL: 'off' };
    const guarded = guardStep(cmd, args);
    const child = spawn(guarded.cmd, guarded.args, { cwd: o.cwd, env, stdio: ['pipe', 'pipe', 'pipe'], detached: true });
    track(child);
    // Claude's JSON comes at exit, so it is held and logged as text then.
    let stdout = '';
    child.stdout.on('data', (d) => {
      stdout += d;
      if (o.engine !== 'claude') log.write(d);
    });
    // Only the tail is kept; the log has all of it.
    let stderr = '';
    child.stderr.on('data', (d) => {
      stderr = (stderr + d).split('\n').slice(-20).join('\n');
      log.write(d);
    });
    const timeoutMs = o.timeoutMs ?? 45 * 60_000;
    let timedOut = false;
    const stopTimer = startTimeout(child, timeoutMs, o.graceMs ?? 10_000, () => (timedOut = true));
    child.on('error', (err) => {
      stopTimer();
      untrack(child);
      log.end(`\n${err.message}\n`);
      resolve({ ok: false, output: err.message, error: err.message });
    });
    child.on('close', (code) => {
      stopTimer();
      untrack(child);
      let output = stdout;
      let usage: Usage | undefined;
      let failure = '';
      let sessionId: string | undefined;
      if (o.engine === 'claude') {
        const parsed = parseClaudeJson(stdout);
        if (parsed) {
          output = parsed.text;
          sessionId = parsed.sessionId;
          if (Object.keys(parsed.usage).length) usage = parsed.usage;
          if (parsed.isError) failure = parsed.text;
          log.write(`${output}\n\nusage: ${[usageText(usage), usage?.model].filter(Boolean).join(', ') || 'none reported'}\n`);
        } else log.write(stdout);
      } else if (o.model) usage = { model: o.model };
      if (o.engine === 'codex') {
        try {
          output = readFileSync(outFile, 'utf8');
        } catch {
          // fall back to stdout
        }
      }
      rmSync(dir, { recursive: true, force: true });
      const minutes = Math.round(timeoutMs / 60_000);
      const error = code === 0 ? undefined : timedOut ? `timed out after ${minutes} minute${minutes === 1 ? '' : 's'}` : errorTail(stderr) || errorTail(failure) || `exit ${code}`;
      // Settled once the log is written, so the step's log is whole when read.
      const interrupted = code !== 0 && !timedOut && killedBySignal(code);
      log.end(`\nexit ${code}\n`, () => resolve({ ok: code === 0, output, ...(error ? { error } : {}), ...(usage ? { usage } : {}), ...(sessionId ? { sessionId } : {}), ...(interrupted ? { interrupted } : {}) }));
    });
    child.stdin.end(o.prompt);
  });
}

// Runs one command step in a shell in place of an agent. Resolves with what it
// printed on stdout, which is also logged along with stderr; a command that
// fails also says why in `error`.
export function runCommand(o: { command: string; cwd: string; logFile: string; timeoutMs?: number; graceMs?: number; env?: Record<string, string> }): Promise<{ ok: boolean; output: string; error?: string; interrupted?: boolean }> {
  const log = createWriteStream(o.logFile, { flags: 'a' });
  log.write(`$ ${o.command}\n\n`);

  return new Promise((resolve) => {
    const guarded = guardStep('sh', ['-c', o.command]);
    const child = spawn(guarded.cmd, guarded.args, { cwd: o.cwd, env: { ...process.env, ...o.env }, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
    track(child);
    let stdout = '';
    child.stdout.on('data', (d) => {
      stdout += d;
      log.write(d);
    });
    // Only the tail is kept; the log has all of it.
    let stderr = '';
    child.stderr.on('data', (d) => {
      stderr = (stderr + d).split('\n').slice(-20).join('\n');
      log.write(d);
    });
    const timeoutMs = o.timeoutMs ?? 45 * 60_000;
    let timedOut = false;
    const stopTimer = startTimeout(child, timeoutMs, o.graceMs ?? 10_000, () => (timedOut = true));
    child.on('error', (err) => {
      stopTimer();
      untrack(child);
      log.end(`\n${err.message}\n`);
      resolve({ ok: false, output: err.message, error: err.message });
    });
    child.on('close', (code) => {
      stopTimer();
      untrack(child);
      const minutes = Math.round(timeoutMs / 60_000);
      const error = code === 0 ? undefined : timedOut ? `timed out after ${minutes} minute${minutes === 1 ? '' : 's'}` : errorTail(stderr) || `exit ${code}`;
      const interrupted = code !== 0 && !timedOut && killedBySignal(code);
      log.end(`\nexit ${code}\n`, () => resolve({ ok: code === 0, output: stdout, ...(error ? { error } : {}), ...(interrupted ? { interrupted } : {}) }));
    });
  });
}
