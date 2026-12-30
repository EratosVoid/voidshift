import { spawn } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { basename, join } from 'node:path';
import {
  LABELS,
  PLAN_HEADING,
  buildPrompt,
  findingsFor,
  fixTarget,
  isStatusLabel,
  latestPlan,
  needsPlan,
  parseDevResult,
  parseVerdict,
  planBody,
  qaPassed,
  stageLabels,
  stepStageLabels,
  verdictBlock,
  type StepResult,
} from './workflow.ts';
import { DEFAULTS, agentsDir, hasWork, isCardTrigger, resolveProject, resolveStep, stepId, stepIdLabel, workspaceContext, workspaceOf, type AgentsConfig, type ResolvedStep, type Workflow, type Project, type Trigger } from './config.ts';
import { lastDue, parseCron } from './cron.ts';
import { runAgent, runCommand, stopAgents, type AgentResult } from './engine.ts';
import { commitsAhead, enforceCommitPolicy, defaultBranch, ensureDraftPr, ensureWorktree, headSha, markReady, push, removeWorktree, resetWorktree, waitForChecks, waitForPrHead } from './git.ts';
import type { Card } from './linear.ts';
import { noTracker, type Tracker, type Trackers } from './tracker.ts';
import { maybeStartClean } from './clean.ts';
import { recall, syncMemory, vaultPath } from './memory.ts';
import type { RunEvent, RunKind } from './notify.ts';
import { claudeSettingsFile, readRules, rulesSection } from './profile.ts';
import { STOPPED_REASON, acquireWorkspace, addUsage, lastSeen, listRuns, ownerCancelFile, formatDuration, usageText, clearCurrent, closeStale, heldByOther, isPaused, liveRuns, queueHandoffs, readCurrent, readHandoffs, readPending, readWindow, releaseWorkspace, takeHandoff, writeHandoffs, type Handoff, writeCurrent, writePending, writeRun, writeWorkspace, readCronState, writeCronState, type Current, type Pending, type RunRecord, type StepRecord, type Usage } from './state.ts';
import { WINDOW_MS, clock, refreshWindow, windowHold, windowStale } from './usage.ts';

const stamp = () => new Date().toISOString().replace(/[:.]/g, '-');

type ParkKind = 'parked' | 'failed' | 'interrupted';

class Park extends Error {
  readonly kind: ParkKind;
  constructor(message: string, kind: ParkKind = 'parked') {
    super(message);
    this.kind = kind;
  }
}

export interface RunContext {
  configDir: string;
  config: AgentsConfig;
  trackers: Trackers;
  log: (line: string) => void;
  // How to run this CLI again, for `vsf memory recall`.
  selfCommand: string[];
  // Pings how a card run ended, and sends the daily summary. Both must log
  // their own failures; a throw is logged and never changes the outcome.
  notify?: (event: RunEvent) => Promise<void>;
  summary?: (paused: boolean) => Promise<void>;
  // Where agents run; on Linux they run with permissions skipped.
  platform?: NodeJS.Platform;
}

function withLabels(card: Card, drop: (l: string) => boolean, add: string[]): string[] {
  return [...new Set([...card.labels.filter((l) => !drop(l)), ...add])];
}


const UNATTENDED = `# Running unattended

You are one step in a workflow. Nobody can answer questions and the
tracker connection is not available: the card and any plan are included above.
Do not write plan files; return your output as your final message. Make the
call the code supports and state it. If the environment stops you (a missing
command, denied access, no network), name the command and the error in your
final message, and in a Plan or Dev step end with \`RESULT: BLOCKED\`.`;

// Agents keep the memory vault the way you do: durable learnings become notes.
const memoryNote = (vault: string) => `# Memory

The memory vault is \`${vault}\`. If you learn something durable that a later
run should know (how to run the tests, something broken on the base branch, a
trap in this code), save it there as a note: follow \`${vault}/CONVENTIONS.md\`
and add the note's line to \`${vault}/INDEX.md\`. Update a note in place
rather than adding a second one. Skip it when nothing durable came up.`;

// The question for an agent that finished without a RESULT line.
const RESULT_ASK = `Your last message did not end with a RESULT line. Do not redo or change anything. If the work for this step is finished, answer with a short summary and end with \`RESULT: DONE\`. If you could not finish, end with \`RESULT: BLOCKED\` and the reason.`;

export const hasResultLine = (output: string): boolean => /^\s*RESULT:\s*(DONE|BLOCKED)\b/im.test(output);

// Two steps' usage added up: the second call of a step that was asked again.
function sumUsage(a: Usage, b: Usage): Usage {
  const sum = (x?: number, y?: number) => (x === undefined && y === undefined ? undefined : (x ?? 0) + (y ?? 0));
  const out: Usage = { ...(a.model ?? b.model ? { model: a.model ?? b.model } : {}) };
  for (const k of ['input', 'output', 'cached', 'costUsd'] as const) {
    const v = sum(a[k], b[k]);
    if (v !== undefined) out[k] = v;
  }
  return out;
}

// First three non-empty lines of what an agent reported, for run.json.
export function summarize(output: string): string {
  return output.split('\n').map((l) => l.trim()).filter(Boolean).slice(0, 3).join(' ').slice(0, 300);
}

// The last non-empty line of what a command printed, for run.json.
export function lastLine(output: string): string {
  return output.split('\n').map((l) => l.trim()).filter(Boolean).at(-1)?.slice(0, 300) ?? '';
}

// How much of a step's output its card comment carries.
const STEP_TAIL_LINES = 40;
const STEP_COMMENT_CAP = 4000;

export interface StepReport {
  label: string;
  // done, failed, blocked, or the verdict.
  outcome: string;
  ms: number;
  usage?: Usage;
  output?: string;
  error?: string;
  command?: boolean;
  // File name of the step's log inside the run folder.
  log?: string;
}

// The card comment for one finished custom step: label, outcome, time and
// usage, then the agent's answer or the tail of what the command printed.
export function stepComment(s: StepReport): string {
  const heading = [`**${s.label}**: ${s.outcome}`, formatDuration(s.ms), usageText(s.usage)].filter(Boolean).join(' · ');
  const output = s.output?.trim() ?? '';
  let text = output ? (s.command ? output.split('\n').slice(-STEP_TAIL_LINES).join('\n') : output) : s.error?.trim() ?? '';
  if (!text) return heading;
  // A command keeps its last lines, an agent its opening ones.
  const cut = text.length > STEP_COMMENT_CAP;
  if (cut) text = s.command ? text.slice(-STEP_COMMENT_CAP) : text.slice(0, STEP_COMMENT_CAP);
  const fence = text.includes('```') ? '~~~' : '```';
  const body = s.command ? `${fence}\n${text}\n${fence}` : text;
  const note = cut ? `\n\n(cut to 4,000 characters${s.log ? `, full log: ${s.log}` : ''})` : '';
  return `${heading}\n\n${body}${note}`;
}

// The run in progress, so a cancel signal can mark it.
let active: { record: RunRecord; runDir: string } | null = null;
// Set the moment this process is told to stop: by the owner (cancel, stop), or
// by the runner going away (restart, update, shutdown). Whatever ends the run
// after that is the stop's doing, not a failure of the work.
let stopRequest: 'owner' | 'stop' | null = null;

export const INTERRUPTED_REASON = 'The runner stopped before this run finished (a restart, an update or a shutdown).';

const isVerdict = (d: ResolvedStep) => d.output === 'verdict';
const isProducer = (d: ResolvedStep) => d.output === 'plan' || d.output === 'commits';
// The card label for a step: its own for a built-in step, vs-<id> for a custom
// one, and a generic one for a custom step whose label is taken by a trigger.
const stageOf = (d: ResolvedStep, custom: ReadonlySet<string>) =>
  LABELS.stage[d.builtin ?? ''] ?? (custom.has(LABELS.step(d.id)) ? LABELS.step(d.id) : LABELS.working);

// One card through a trigger's workflow. Steps run in order. A failed check (or a
// run of consecutive checks) sends its findings back to the nearest earlier
// step that produces something, Plan or Dev, and the workflow continues from
// there, until everything passes or the loop cap parks the card.
export async function runCard(card: Card, trigger: Trigger, workflowName: string, workflow: Workflow, project: Project, rc: RunContext, opts: { from?: string } = {}): Promise<'verified' | 'done' | 'changes' | 'parked' | 'failed' | 'interrupted' | 'cancelled'> {
  const { config, log } = rc;
  // A scheduled run has no card, so it has nothing to write back to.
  const linear: Tracker = isCardTrigger(trigger) ? rc.trackers(trigger.source) : noTracker;
  const label = isCardTrigger(trigger) ? trigger.label : '';
  const runDir = join(agentsDir(rc.configDir), 'runs', card.identifier, stamp());
  mkdirSync(runDir, { recursive: true });
  const say = (line: string) => log(`${card.identifier} ${line}`);
  // Write back settings apply to card runs; a scheduled run has nothing to write to.
  const writeBack = isCardTrigger(trigger) ? (workflow.writeBack ?? {}) : {};
  const labelsOn = writeBack.labels !== false;
  // Custom steps each get a comment, and their own stage labels are cleaned off.
  const stepsOn = isCardTrigger(trigger) && writeBack.steps !== false;
  const custom = stepStageLabels(config.workflows);
  const cronRun = trigger.source === 'cron';
  const startedAt = new Date().toISOString();
  const workspace = workspaceOf(project);
  const record: RunRecord = { card: card.identifier, title: card.title, url: card.url || undefined, workflow: workflowName, trigger: label || (trigger.source === 'cron' ? trigger.schedule : ''), source: trigger.source, steps: [], outcome: 'running', workspace, startedAt };
  active = { record, runDir };
  stopRequest = null;
  const save = () => writeRun(runDir, record);
  save();
  let loops = 0;
  // The workspace lock tells status and cancel what is running.
  const mark = (step: string) => writeWorkspace(rc.configDir, workspace, { pid: process.pid, card: card.identifier, title: card.title, workflow: workflowName, step, round: loops, startedAt, runDir, source: trigger.source });
  // Written before the first tracker call, so a cancel always knows the card.
  mark('Starting');
  const begin = (def: ResolvedStep): StepRecord => {
    const rec: StepRecord = { step: def.id, label: def.label, startedAt: new Date().toISOString() };
    record.steps.push(rec);
    mark(rec.label);
    save();
    return rec;
  };
  const end = (rec: StepRecord, result: string, output?: string, logFile?: string, command = false) => {
    rec.endedAt = new Date().toISOString();
    rec.result = result;
    if (output !== undefined) rec.summary = command ? lastLine(output) : summarize(output);
    if (logFile) rec.log = basename(logFile);
    save();
  };
  const done = <T extends 'verified' | 'done' | 'changes' | 'parked' | 'failed' | 'interrupted' | 'cancelled'>(outcome: T, reason?: string): T => {
    record.outcome = outcome;
    if (reason) record.reason = reason;
    record.endedAt = new Date().toISOString();
    save();
    return outcome;
  };

  // Shown on the card as the version label and in the lock as the round.
  const setRound = (n: number) => {
    loops = n;
  };
  const stage = async (name: string, round?: number) => {
    if (labelsOn) await linear.setLabels(card, stageLabels(card.labels, label, name, round, custom));
  };
  // How a run ends on the card: a stage label, or with labels off only the
  // trigger taken away so the card is not picked up again.
  const endLabels = (name: string, round?: number) =>
    linear.setLabels(card, labelsOn ? stageLabels(card.labels, label, name, round, custom) : card.labels.filter((l) => l !== label));
  // The tracker hears from the runner: the plan once it has passed review, one
  // comment per custom step, and one final comment. Findings stay here until
  // the final one.
  let lastFindings = '';
  let planToPost: string | null = null;
  const postPlan = async () => {
    if (planToPost === null) return;
    await linear.comment(card, `${PLAN_HEADING}\n\n${planToPost}`);
    planToPost = null;
  };

  // One comment per finished custom step. A tracker that refuses it is logged
  // and never ends the run.
  const reportStep = async (def: ResolvedStep, rec: StepRecord, r: { output?: string; error?: string } = {}) => {
    if (def.builtin || !stepsOn) return;
    const ms = Date.parse(rec.endedAt ?? new Date().toISOString()) - Date.parse(rec.startedAt);
    try {
      await linear.comment(card, stepComment({ label: def.label, outcome: rec.result ?? 'done', ms, usage: rec.usage, output: r.output, error: r.error, command: !!def.command, log: rec.log }));
    } catch (err) {
      say(`could not post the ${def.label} step on the card: ${(err as Error).message}`);
    }
  };

  const ping = async (kind: RunKind, reason?: string) => {
    if (!rc.notify) return;
    try {
      await rc.notify({ kind, card: card.identifier, title: card.title, workflow: workflowName, url: card.url || undefined, prUrl: record.prUrl, reason });
    } catch (err) {
      say(`discord: ${(err as Error).message}`);
    }
  };

  async function park(reason: string, kind: ParkKind = 'parked'): Promise<'parked' | 'failed' | 'interrupted' | 'cancelled'> {
    // Cut off by a stop or a killed process: nothing is written to the card. The
    // dispatcher queues the card again once; an owner's cancel stays cancelled.
    if (kind === 'interrupted' || stopRequest) {
      const owner = stopRequest === 'owner';
      say(`${owner ? 'cancelled' : 'interrupted'}: ${reason}`);
      return done(owner ? 'cancelled' : 'interrupted', owner ? undefined : reason);
    }
    say(`${kind === 'failed' ? 'failed' : 'parked'}: ${reason}`);
    // The outcome is on disk before any tracker call, so a hung or failed write never loses it.
    const outcome = done(kind, reason);
    const comment = `**Parked:** ${reason}${lastFindings ? `\n\n${lastFindings}` : ''}\n\nFix the cause, then add \`${label}\` again to retry.`;
    const add = labelsOn ? [LABELS.parked, ...(loops ? [LABELS.version(loops)] : [])] : [];
    let commented = false;
    try {
      await postPlan();
      await linear.comment(card, comment);
      commented = true;
      await endLabels(LABELS.parked, loops || undefined);
    } catch (err) {
      if (isCardTrigger(trigger)) {
        say(`could not reach ${trigger.source === 'voidtrack' ? 'VoidTrack' : 'Linear'} to park it (${(err as Error).message}). Will retry next minute.`);
        // An empty comment is skipped on retry, so it is not posted twice.
        writePending(rc.configDir, [...readPending(rc.configDir), { card: card.identifier, comment: commented ? '' : comment, drop: [label], add, dropStatus: labelsOn, source: trigger.source }]);
      }
    }
    await ping(kind, reason);
    return outcome;
  }

  // Set once a worktree exists, so a scheduled run can remove it at the end.
  let worktreeMade = '';
  try {
    if (!existsSync(join(project.path, '.git'))) throw new Park(`The project folder ${project.path} is not a git repository on this machine.`);
    const steps = workflow.steps.map((s) => resolveStep(s, config, config.folders?.[workflowName]));
    const from = opts.from ? steps.findIndex((d) => d.id === opts.from) : 0;
    if (from < 0) throw new Park(`Workflow ${workflowName} has no ${stepIdLabel(opts.from!)} step.`);
    // Command steps need no branch of their own: a run of only those works in the project folder.
    const commandOnly = steps.slice(from).every((d) => d.command);
    // A scheduled run has no card to plan on, so its task is the plan unless a Plan step writes one.
    let plan = isCardTrigger(trigger) ? latestPlan(await linear.comments(card.identifier)) : card.description ?? null;
    if (!plan && needsPlan(steps, from)) {
      throw new Park('No plan comment (starting with "## Plan") was found. Publish a plan first, or start the workflow with Plan.');
    }

    await stage(stageOf(steps[from]!, custom));
    const base = project.base || defaultBranch(project.path);
    const vault = vaultPath(rc.configDir);
    // Your profile rides along on every step: rules in the prompt, Claude settings as a file.
    let settingsFile: string | undefined;
    try {
      settingsFile = claudeSettingsFile(rc.configDir, runDir);
    } catch (err) {
      throw new Park(`Your agent profile's Claude settings are broken: ${(err as Error).message}`);
    }
    const rules = rulesSection(readRules(rc.configDir));
    // Latest notes from every machine before recall reads them.
    const pulled = syncMemory(rc.selfCommand, rc.configDir);
    if (pulled) say(pulled);
    const context = workspaceContext(config, workspace);
    const known = [recall(rc.selfCommand, rc.configDir, `${workflow.project} ${card.title}\n${card.description ?? ''}`), context ? `# Workspace\n\n${context}` : '', vault ? memoryNote(vault) : '', rules].filter(Boolean).join('\n\n');
    const worktree = commandOnly ? project.path : join(agentsDir(rc.configDir), 'worktrees', card.identifier);
    if (!commandOnly) {
      ensureWorktree(project.path, worktree, card.branchName, base);
      worktreeMade = worktree;
      say(`working in ${worktree} on ${card.branchName}`);
    }

    const findings = new Map<number, string>();
    const runs = { plan: 0, dev: 0 };
    let prUrl = '';
    let logs = 0;
    const planText = () => plan ?? '(No plan was posted on this card. Check the work against the card itself.)';
    const logFile = (name: string) => join(runDir, `${String(logs++).padStart(2, '0')}-${name}.log`);
    // Every agent step goes through here. A read step's stray edits are thrown
    // away, so a later Dev step never commits them, and an agent process that
    // fails ends the run as failed with its own error.
    async function agent(def: ResolvedStep, rec: StepRecord, log: string, prompt: string, resume?: string) {
      const r: AgentResult = def.command
        ? await runCommand({ command: def.command, cwd: worktree, logFile: log, timeoutMs: def.timeoutMs, env: { VSF_CARD: card.identifier, VSF_RUN_DIR: runDir, VSF_WORKFLOW: workflowName } })
        : await runAgent({ engine: def.engine, model: def.model, cwd: worktree, vault, settingsFile, write: def.write, logFile: log, timeoutMs: def.timeoutMs, platform: rc.platform, prompt, resume });
      // Saved with the step's end, failed or not. A second call of the same step adds to it.
      if (r.usage) {
        rec.usage = rec.usage ? sumUsage(rec.usage, r.usage) : r.usage;
        record.usage = addUsage(record.usage, r.usage);
      }
      if (!def.command && (!def.write || def.builtin === 'vs-qa')) resetWorktree(worktree);
      if (!r.ok) {
        // Killed by a signal, or by a stop that is going on: cut off, not failed.
        const cut = !!(r.interrupted || stopRequest);
        // The question after a missing RESULT line failing leaves the first answer standing.
        if (resume && !cut) throw new Park(`The ${def.label} step failed when asked for its RESULT line: ${r.error}`, 'failed');
        end(rec, cut ? 'stopped' : 'failed', r.output, log, !!def.command);
        if (cut) throw new Park(`The ${def.label} step was cut off before it finished (${r.error}). Log: ${basename(log)}`, 'interrupted');
        await reportStep(def, rec, r);
        throw new Park(`The ${def.label} step failed: ${r.error}. Log: ${basename(log)}`, 'failed');
      }
      return r;
    }

    // A Plan or Dev answer must end with a RESULT line. When it does not, the
    // agent is asked once more in the same session, since it often did finish
    // and only forgot to say so. No session to resume: the answer stands.
    async function withResult(def: ResolvedStep, rec: StepRecord, log: string, prompt: string): Promise<AgentResult> {
      const first = await agent(def, rec, log, prompt);
      if (def.command || hasResultLine(first.output) || !first.sessionId || def.engine === 'codex') return first;
      say(`${def.label} ended without a RESULT line, asking for it`);
      let again: AgentResult;
      try {
        again = await agent(def, rec, log, RESULT_ASK, first.sessionId);
      } catch (err) {
        // A stop still ends the run; any other failure of the question leaves the first answer to be judged as it is.
        if (err instanceof Park && err.kind === 'interrupted') throw err;
        return first;
      }
      return { ...first, output: `${first.output}\n\n${again.output}`, usage: again.usage ?? first.usage };
    }

    // Cards a finished step names with HANDOFF lines go to the workflow it hands to.
    async function handOff(def: ResolvedStep, rec: StepRecord, output: string) {
      if (!def.handoff) return;
      if (!config.workflows[def.handoff]) {
        say(`cannot hand cards to ${def.handoff}: no such workflow`);
        return;
      }
      const cards = [...new Set([...output.matchAll(/^\s*HANDOFF:\s*([A-Za-z][A-Za-z0-9]*-\d+)\s*$/gm)].map((m) => m[1]!.toUpperCase()))];
      queueHandoffs(rc.configDir, def.handoff, cards, card.identifier);
      rec.handoffs = cards;
      save();
      if (cards.length) say(`handed ${cards.join(', ')} to ${def.handoff}`);
    }

    async function check(def: ResolvedStep, round: number): Promise<StepResult> {
      const label = def.label;
      const rec = begin(def);
      let ciNote = '';
      if (def.builtin === 'vs-qa') {
        if (commitsAhead(worktree, base) === 0) {
          end(rec, 'SKIP', 'No changes on the branch yet.');
          return { step: label, verdict: 'SKIP', report: 'No changes on the branch yet.' };
        }
        // CI first, without an agent: a red build goes straight back. Only
        // checks for the commit just pushed count, never an older push's.
        if (prUrl) {
          const sha = headSha(worktree);
          if (!(await waitForPrHead(worktree, card.branchName, sha))) {
            throw new Park(`GitHub never showed commit ${sha.slice(0, 9)} on the pull request, so its CI could not be read. PR: ${prUrl}`);
          }
          // A slow CI is not a failed one: wait a second window, then park
          // rather than send Dev a round it can only answer with no commit.
          let ci = await waitForChecks(worktree, card.branchName);
          if (ci.verdict === 'PENDING') {
            say('CI still running, waiting another window');
            ci = await waitForChecks(worktree, card.branchName);
          }
          if (ci.verdict === 'PENDING') throw new Park(`${ci.report} PR: ${prUrl}`);
          if (ci.verdict === 'FIX') {
            end(rec, 'FIX', ci.report);
            return { step: label, verdict: 'FIX', report: ci.report };
          }
          ciNote = ci.verdict === 'SHIP' ? '# CI\n\nCI passed on this branch.' : '# CI\n\nThis repo has no CI checks.';
        }
      }
      const log = logFile(def.id);
      const r = await agent(def, rec, log, buildPrompt({ skill: def.prompt(), card, plan: planText(), base, round, extra: [known, ciNote, UNATTENDED].filter(Boolean).join('\n\n') }));
      const verdict = parseVerdict(r.output);
      end(rec, verdict, r.output, log);
      await reportStep(def, rec, r);
      await handOff(def, rec, r.output);
      return { step: label, verdict, report: r.output };
    }

    let i = from;
    while (i < steps.length) {
      const def = steps[i]!;
      say(def.label);

      if (isVerdict(def)) {
        const [start, end] = verdictBlock(steps, i, isVerdict);
        const target = fixTarget(steps, start, isProducer);
        const producer = target >= 0 ? steps[target] : undefined;
        // The round being checked: how many times its producer has run.
        const round = Math.max(producer?.output === 'plan' ? runs.plan : runs.dev, 1);
        setRound(round);
        const results: StepResult[] = [];
        for (const s of steps.slice(start, end)) {
          await stage(stageOf(s, custom), round);
          results.push(await check(s, round));
        }
        if (qaPassed(results)) {
          i = end;
          continue;
        }
        const notes = findingsFor(results);
        lastFindings = `**Latest findings (round ${round}).**\n\n${notes}`;
        if (target < 0) {
          await postPlan();
          await linear.comment(card, `**Changes needed.**\n\n${notes}`);
          await endLabels(LABELS.changes, round);
          say('changes requested');
          return done('changes');
        }
        // Rounds caps how many times Plan or Dev runs, counting the first.
        if (round >= workflow.maxRounds) {
          throw new Park(`Checks still failed after ${round} ${producer?.output === 'plan' ? 'plan' : 'dev'} rounds.${prUrl ? ` PR: ${prUrl}` : ''}`);
        }
        findings.set(target, notes);
        i = target;
        continue;
      }

      if (def.output === 'plan') {
        setRound(runs.plan + 1);
        await stage(stageOf(def, custom), runs.plan + 1);
        const rec = begin(def);
        const log = logFile(def.builtin ? 'plan' : def.id);
        const r = await withResult(def, rec, log, buildPrompt({ skill: def.prompt(), card, plan: plan ?? '(none yet, you are writing it)', base, round: runs.plan + 1, findings: findings.get(i), extra: [known, UNATTENDED].filter(Boolean).join('\n\n') }));
        const result = parseDevResult(r.output);
        end(rec, result.status === 'blocked' ? 'blocked' : 'done', r.output, log);
        await reportStep(def, rec, r);
        if (result.status === 'blocked') throw new Park(`The plan agent stopped: ${result.reason}`);
        await handOff(def, rec, r.output);
        plan = planBody(r.output);
        planToPost = plan;
        runs.plan++;
      } else if (def.output === 'publish') {
        await postPlan();
        const rec = begin(def);
        push(worktree, card.branchName);
        // After a commits step that kept its rounds local, this is the push that
        // opens the draft PR. Before any commits (vs-publish) there is nothing to open.
        if (commitsAhead(worktree, base) > 0) {
          prUrl = ensureDraftPr(worktree, card.branchName, base, `${card.identifier}: ${card.title}`, card.url);
          record.prUrl = prUrl;
          save();
        }
        end(rec, 'pushed');
        await reportStep(def, rec);
      } else if (def.output === 'commits') {
        await postPlan();
        setRound(runs.dev + 1);
        await stage(stageOf(def, custom), runs.dev + 1);
        const rec = begin(def);
        const log = logFile(def.builtin ? 'dev' : def.id);
        const before = headSha(worktree);
        const dev = await withResult(def, rec, log, buildPrompt({ skill: def.prompt(), card, plan: planText(), base, round: runs.dev + 1, findings: findings.get(i), extra: [known, UNATTENDED].filter(Boolean).join('\n\n') }));
        const result = parseDevResult(dev.output);
        end(rec, result.status === 'blocked' ? 'blocked' : 'done', dev.output, log);
        await reportStep(def, rec, dev);
        if (result.status === 'blocked') throw new Park(`The dev agent stopped: ${result.reason}`);
        await handOff(def, rec, dev.output);
        if (commitsAhead(worktree, base) === 0) throw new Park('The dev agent made no commits.');
        // A round sent back with findings must change something, or QA would
        // just check the same commit again.
        if (runs.dev > 0 && headSha(worktree) === before) throw new Park('The dev agent made no new commits this round.');
        // Only this round's commits, which are not pushed yet.
        const fixed = enforceCommitPolicy(worktree, before, config.commits ?? {});
        if (fixed) say(`applied the commit policy to ${fixed} commit${fixed === 1 ? '' : 's'}`);
        // A step with push false keeps its rounds local; a later publish step pushes.
        if (def.push !== false) {
          push(worktree, card.branchName);
          prUrl = ensureDraftPr(worktree, card.branchName, base, `${card.identifier}: ${card.title}`, card.url);
          record.prUrl = prUrl;
          save();
        }
        runs.dev++;
      } else {
        // A step with no output the workflow reads: it runs once and must finish.
        await stage(stageOf(def, custom), loops || undefined);
        const rec = begin(def);
        const log = logFile(def.id);
        const r = await agent(def, rec, log, buildPrompt({ skill: def.prompt(), card, plan: plan ?? '(none)', base, round: loops || 1, extra: [known, UNATTENDED].filter(Boolean).join('\n\n') }));
        end(rec, 'done', r.output, log, !!def.command);
        await reportStep(def, rec, r);
        await handOff(def, rec, r.output);
      }
      findings.delete(i);
      i++;
    }

    await postPlan();
    // Unset moves a card with commits to reviewState; a state always moves it; null never does.
    const state = writeBack.state === undefined ? (hasWork(workflow) ? config.reviewState : null) : writeBack.state;
    if (hasWork(workflow)) markReady(worktree, card.branchName);
    const moved = state ? await linear.moveTo(card, state) : true;
    await endLabels(LABELS.verified, loops || undefined);
    if (writeBack.comment !== false) {
      await linear.comment(card, `**All checks passed.**${prUrl ? ` PR ready: ${prUrl}` : ''}${!moved ? `\n\n(No "${state}" state on this team, so the card was not moved.)` : ''}`);
    }
    say(cronRun ? 'done' : 'verified');
    done(cronRun ? 'done' : 'verified');
  } catch (err) {
    if (err instanceof Park) return park(err.message, err.kind);
    return park(`Something went wrong: ${(err as Error).message}`, 'failed');
  } finally {
    active = null;
    // A scheduled run that opened no pull request leaves no worktree or branch behind.
    if (cronRun && worktreeMade && !record.prUrl) removeWorktree(project.path, worktreeMade, card.branchName);
    // Share whatever notes the agents wrote, whatever the outcome.
    const shared = syncMemory(rc.selfCommand, rc.configDir);
    if (shared) say(shared);
  }
  // Outside the try, so a ping that throws can never park a verified run.
  await ping(record.prUrl ? 'ready' : 'passed');
  return cronRun ? 'done' : 'verified';
}

type Job = { card: Card; trigger: Trigger; workflow: string; workspace: string };

// The workspace whose queue a job waits in. A workflow whose project is
// missing still queues somewhere, so its run can say what is wrong.
const jobWorkspace = (config: AgentsConfig, workflow: Workflow, card: Card) => workspaceOf(resolveProject(config, workflow, card)?.project);

export function cronCard(workflow: string, task: string, at: Date): Card {
  const stamp = at.toISOString().slice(0, 16).replace(/[-:T]/g, '');
  const slug = workflow.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'cron';
  return {
    id: '',
    identifier: `${slug.replace(/-/g, '').toUpperCase()}-${stamp}`,
    title: task.split('\n')[0]!.slice(0, 80),
    description: task,
    url: '',
    branchName: `vs/${slug}-${stamp}`,
    teamId: '',
    teamKey: '',
    labels: [],
  };
}

// How long a handed card may wait for its run to start.
const HANDOFF_MAX_MS = 24 * 60 * 60_000;

const cronKey = (workflow: string, schedule: string) => `${workflow} ${schedule}`;

export interface JobQuery {
  // Only this card, matched by team whatever its labels.
  only?: string;
  // Only this workflow; `force` fires its schedule now.
  workflow?: string;
  // Only this schedule of the workflow.
  schedule?: string;
  force?: boolean;
  // Workspaces whose queue is taken: their jobs wait.
  busy?: Set<string>;
  // Cards to leave for later.
  skip?: Set<string>;
  // How many jobs to return, at most one per workspace.
  limit?: number;
  now?: Date;
}

// Jobs waiting on the workflows' triggers, in workflow order, at most one per
// workspace and none in a busy one: a card carrying a trigger label, or a
// schedule that came due since it last fired. A schedule seen for the first
// time starts counting from now, and one whose workspace is busy keeps waiting
// without being marked as fired.
export async function findJobs(rc: RunContext, q: JobQuery = {}): Promise<Job[]> {
  const now = q.now ?? new Date();
  const limit = q.limit ?? Infinity;
  const taken = new Set(q.busy ?? []);
  const out: Job[] = [];
  const workflows = Object.entries(rc.config.workflows).filter(([name]) => !q.workflow || name === q.workflow);
  let pinned: { card: Card; source: string } | null = null;
  if (q.only) {
    const team = q.only.split('-')[0]!.toUpperCase();
    const sources = [...new Set(workflows.flatMap(([, w]) => w.triggers.filter(isCardTrigger).filter((t) => t.team === team).map((t) => t.source)))];
    for (const source of sources) {
      try {
        pinned = { card: await rc.trackers(source).card(q.only), source };
        break;
      } catch (err) {
        if (source === sources.at(-1)) throw err;
      }
    }
    if (!pinned) return [];
  }
  const cron = readCronState(rc.configDir);
  let cronChanged = false;
  const take = (job: Omit<Job, 'workspace'>, workspace: string) => {
    taken.add(workspace);
    out.push({ ...job, workspace });
    return out.length >= limit;
  };
  // Cards other workflows handed over, in the order they were queued. They
  // need no label. Stale or unknown ones are dropped; one whose tracker cannot
  // be read stays queued. True once the limit is reached.
  const takeHandoffs = async (): Promise<boolean> => {
    const queue = readHandoffs(rc.configDir);
    const keep: Handoff[] = [];
    let full = false;
    for (const h of queue) {
      if (q.workflow && h.workflow !== q.workflow) {
        keep.push(h);
        continue;
      }
      if (now.getTime() - new Date(h.at).getTime() > HANDOFF_MAX_MS) {
        rc.log(`Dropped the handoff of ${h.card} to ${h.workflow}: it waited more than 24 hours.`);
        continue;
      }
      const workflow = rc.config.workflows[h.workflow];
      if (!workflow) {
        rc.log(`Dropped the handoff of ${h.card} to ${h.workflow}: no such workflow.`);
        continue;
      }
      const team = h.card.split('-')[0]!.toUpperCase();
      const triggers = workflow.triggers.filter(isCardTrigger).filter((t) => t.team === team);
      if (!triggers.length) {
        rc.log(`Dropped the handoff of ${h.card} to ${h.workflow}: it has no trigger for team ${team}.`);
        continue;
      }
      keep.push(h);
      if (full) continue;
      let found: { card: Card; trigger: Trigger } | null = null;
      let failure = '';
      for (const trigger of triggers) {
        try {
          found = { card: await rc.trackers(trigger.source).card(h.card), trigger };
          break;
        } catch (err) {
          failure = (err as Error).message;
        }
      }
      if (!found) {
        rc.log(`Could not read ${h.card} for its handoff (${failure}). Trying again next minute.`);
        continue;
      }
      const workspace = jobWorkspace(rc.config, workflow, found.card);
      if (taken.has(workspace) || q.skip?.has(h.card) || out.some((j) => j.card.identifier === h.card)) continue;
      if (take({ card: found.card, trigger: found.trigger, workflow: h.workflow }, workspace)) full = true;
    }
    if (keep.length !== queue.length) writeHandoffs(rc.configDir, keep);
    return full;
  };
  try {
    if (!q.only && !q.schedule && (await takeHandoffs())) return out;
    for (const [name, workflow] of workflows) {
      for (const trigger of workflow.triggers) {
        if (!isCardTrigger(trigger)) {
          const schedule = q.only || (q.schedule && q.schedule !== trigger.schedule) ? null : parseCron(trigger.schedule);
          if (!schedule) continue;
          const key = cronKey(name, trigger.schedule);
          const last = cron[key];
          if (!last) {
            cron[key] = now.toISOString();
            cronChanged = true;
          }
          const due = q.force ? now : last ? lastDue(schedule, new Date(last), now) : null;
          if (!due) continue;
          const card = cronCard(name, trigger.task, due);
          const workspace = jobWorkspace(rc.config, workflow, card);
          if (taken.has(workspace)) continue;
          cron[key] = now.toISOString();
          cronChanged = true;
          if (take({ card, trigger, workflow: name }, workspace)) return out;
          continue;
        }
        // A run for one schedule takes no labelled cards.
        if (q.schedule) continue;
        // A pinned card may have lost its label (a parked card re-run by hand), so match by team.
        if (pinned) {
          if (pinned.source === trigger.source && pinned.card.teamKey === trigger.team) {
            take({ card: pinned.card, trigger, workflow: name }, jobWorkspace(rc.config, workflow, pinned.card));
            return out;
          }
          continue;
        }
        let cards: Card[];
        try {
          cards = await rc.trackers(trigger.source).myCardsWithLabel(trigger.label, trigger.team);
        } catch (err) {
          // One tracker being down or unset must not stop the others.
          rc.log(`Could not check ${trigger.source === 'voidtrack' ? 'VoidTrack' : 'Linear'} for ${trigger.team} + ${trigger.label} (${(err as Error).message}). Trying again next minute.`);
          continue;
        }
        for (const card of cards) {
          if (card.teamKey !== trigger.team || !card.labels.includes(trigger.label)) continue;
          // A card already taken this pass, by an earlier trigger, is not run twice.
          if (q.skip?.has(card.identifier) || out.some((j) => j.card.identifier === card.identifier)) continue;
          const workspace = jobWorkspace(rc.config, workflow, card);
          if (taken.has(workspace)) continue;
          if (take({ card, trigger, workflow: name }, workspace)) return out;
        }
      }
    }
    return out;
  } finally {
    if (cronChanged) writeCronState(rc.configDir, cron);
  }
}

// The first job waiting, as findJobs finds it. With a card, only that card is
// considered; with a workflow name, only that workflow, and `force` fires its
// schedule now.
export async function nextJob(rc: RunContext, only?: string, workflowName?: string, opts: Omit<JobQuery, 'only' | 'workflow' | 'limit'> = {}): Promise<Job | null> {
  return (await findJobs(rc, { ...opts, only, workflow: workflowName, limit: 1 }))[0] ?? null;
}

// Retries tracker writes that failed while parking. Never throws.
async function flushPending(rc: RunContext): Promise<void> {
  const left: Pending[] = [];
  const custom = stepStageLabels(rc.config.workflows);
  for (const p of readPending(rc.configDir)) {
    try {
      const tracker = rc.trackers(p.source ?? 'linear');
      const card = await tracker.card(p.card);
      if (p.comment) {
        await tracker.comment(card, p.comment);
        p.comment = '';
      }
      await tracker.setLabels(card, withLabels(card, (l) => p.drop.includes(l) || (!!p.dropStatus && isStatusLabel(l, custom)), p.add));
    } catch {
      left.push(p);
    }
  }
  try {
    writePending(rc.configDir, left);
  } catch {
    // nothing more to do
  }
}

// Takes the working label off a cancelled card and says so. When the tracker
// cannot be reached the same change is queued for the next tick.
export async function cancelCard(tracker: Tracker, configDir: string, cardId: string, label: string, source: 'linear' | 'voidtrack' = 'linear', custom: ReadonlySet<string> = new Set()): Promise<boolean> {
  const comment = `**Cancelled.** Add \`${label}\` again to restart.`;
  try {
    const card = await tracker.card(cardId);
    await tracker.setLabels(card, withLabels(card, (l) => isStatusLabel(l, custom), []));
    await tracker.comment(card, comment);
    return true;
  } catch {
    queueCancel(configDir, cardId, comment, source);
    return false;
  }
}

function queueCancel(configDir: string, cardId: string, comment: string, source: 'linear' | 'voidtrack' = 'linear'): void {
  const pending = readPending(configDir);
  if (pending.some((p) => p.card === cardId && p.comment === comment)) return;
  try {
    writePending(configDir, [...pending, { card: cardId, comment, drop: [], add: [], dropStatus: true, source }]);
  } catch {
    // nothing more to do
  }
}

// How soon after a first cut-off a second one still counts as the same trouble.
const REQUEUE_WINDOW_MS = 6 * 60 * 60_000;

// Puts cards whose latest run was cut off (a restart, an update, a killed step)
// back in the queue, once. A card whose requeued run is cut off again is
// failed instead, so a run that keeps getting killed ends up asking the owner.
// A card the owner has since moved on (no status or trigger label left) stays
// as it is. A tracker that cannot be reached is tried again on the next pass.
export async function requeueInterrupted(rc: Pick<RunContext, 'configDir' | 'config' | 'trackers' | 'log'>, now = Date.now()): Promise<string[]> {
  const queued: string[] = [];
  const custom = stepStageLabels(rc.config.workflows);
  const seen = new Set<string>();
  for (const e of listRuns(rc.configDir)) {
    const r = e.record;
    if (!r || r.source === 'cron' || seen.has(e.card)) continue;
    seen.add(e.card);
    if (r.outcome !== 'interrupted' || r.requeuedAt) continue;
    const before = listRuns(rc.configDir, e.card)[1]?.record;
    if (before?.outcome === 'interrupted' && before.requeuedAt && now - Date.parse(lastSeen(before)) < REQUEUE_WINDOW_MS) {
      writeRun(e.dir, { ...r, outcome: 'failed', reason: `${(r.reason ?? STOPPED_REASON).replace(/\.?$/, '.')} It was cut off twice, so it is not queued again.` });
      rc.log(`${e.card} was cut off twice, so it is not queued again.`);
      // The card must not stay on a working label: park it on the tracker too,
      // through the pending writes so an unreachable tracker is tried again.
      try {
        const comment = `**Parked:** ${(r.reason ?? STOPPED_REASON).replace(/\.?$/, '.')} It was cut off twice, so it is not queued again.\n\nAdd \`${r.trigger}\` again to retry.`;
        const labelsOn = rc.config.workflows[r.workflow]?.writeBack?.labels !== false;
        writePending(rc.configDir, [...readPending(rc.configDir), { card: e.card, comment, drop: [r.trigger], add: labelsOn ? [LABELS.parked] : [], dropStatus: labelsOn, source: r.source ?? 'linear' }]);
      } catch {
        // the run is already failed on disk; only the card's label is left as it was
      }
      continue;
    }
    try {
      const source = r.source ?? 'linear';
      const tracker = rc.trackers(source);
      const card = await tracker.card(e.card);
      // Only a card still as the run left it: in a stage, parked, or waiting on its trigger.
      if (card.labels.some((l) => isStatusLabel(l, custom)) && !card.labels.includes(r.trigger)) {
        await tracker.setLabels(card, withLabels(card, (l) => isStatusLabel(l, custom), [r.trigger]));
        rc.log(`${e.card} was cut off, so it is queued again.`);
        queued.push(e.card);
      } else if (!card.labels.includes(r.trigger)) rc.log(`${e.card} was cut off, but its labels changed since, so it is left alone.`);
      writeRun(e.dir, { ...r, requeuedAt: new Date(now).toISOString() });
    } catch (err) {
      rc.log(`Could not queue ${e.card} again (${(err as Error).message}). Trying again next minute.`);
    }
  }
  return queued;
}

// The card runs that take a slot under the cap. A lock with no card is a
// check, not a run.
const cardRuns = (configDir: string): Current[] => liveRuns(configDir).filter((c) => c.card && c.pid !== process.pid);

// Why no new run may start now: the 5 hour window is held, or the cap is
// reached. Null when one may.
export function gateReason(rc: Pick<RunContext, 'configDir' | 'config'>, now = new Date()): string | null {
  const w = readWindow(rc.configDir);
  const until = windowHold(w, rc.config.pauseAt ?? DEFAULTS.pauseAt!, now);
  if (until) return `The 5 hour window is at ${Math.round(w!.utilization!)}%, so no new run starts until ${clock(until)}. Running cards finish.`;
  const max = rc.config.maxRuns ?? 0;
  const running = max > 0 ? cardRuns(rc.configDir).length : 0;
  if (max > 0 && running >= max) return `${running} of ${max} runs are going, so no new one starts until one finishes.`;
  return null;
}

// Runs one job in its workspace's queue: a pinned card, a workflow's schedule,
// or the first job waiting in a free workspace. The workspace lock keeps two
// runs from working in one workspace at once. `child` is a run the dispatcher
// started, which leaves the pending writes to it.
export async function tick(rc: RunContext, only?: string, opts: { workflow?: string; from?: string; schedule?: string; child?: boolean } = {}): Promise<number> {
  let held: string | null = null;
  // A stop (Ctrl+C, the dispatcher, launchd, shutdown) ends the agents, marks
  // the run, and takes the working label off the card so it is never left stuck.
  // The dispatcher and the service can both signal, so a second one is ignored.
  let handling: Promise<void> | undefined;
  const onSignal = () => (handling ??= handleStop());
  const handleStop = async () => {
    // The run may end by itself while the agents stop, so take what is needed now.
    const cur = active;
    const owner = !!cur && existsSync(ownerCancelFile(cur.runDir));
    stopRequest = owner ? 'owner' : 'stop';
    await stopAgents();
    // The owner cancelling ends the run as cancelled. Anything else (a restart,
    // an update, a shutdown) cuts it off: it is recorded as interrupted and the
    // dispatcher queues the card again once.
    if (cur && cur.record.outcome === 'running') {
      cur.record.outcome = owner ? 'cancelled' : 'interrupted';
      if (!owner) cur.record.reason = INTERRUPTED_REASON;
      cur.record.endedAt = new Date().toISOString();
      try {
        writeRun(cur.runDir, cur.record);
      } catch {
        // the run folder is gone
      }
    }
    if (owner && cur && cur.record.source !== 'cron') {
      const { card, trigger } = cur.record;
      const source = cur.record.source ?? 'linear';
      const timeout = new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 5000).unref());
      const work = (async () => cancelCard(rc.trackers(source), rc.configDir, card, trigger, source, stepStageLabels(rc.config.workflows)))().catch(() => false);
      const finished = await Promise.race([work, timeout]);
      // Did not finish in time: leave the work for the next tick.
      if (!finished) queueCancel(rc.configDir, card, `**Cancelled.** Add \`${trigger}\` again to restart.`, source);
    }
    if (held) releaseWorkspace(rc.configDir, held);
    process.exit(143);
  };
  process.on('SIGTERM', onSignal);
  process.on('SIGINT', onSignal);
  try {
    if (!opts.child) await flushPending(rc);
    if (!only && isPaused(rc.configDir)) return 0;
    // A named card goes ahead of the cap and the hold, as it does a pause.
    const gate = !only && !opts.child ? gateReason(rc) : null;
    if (gate) {
      rc.log(gate);
      return 0;
    }
    let job: Job | null;
    try {
      const busy = only ? undefined : new Set(liveRuns(rc.configDir).filter((c) => c.pid !== process.pid).map((c) => workspaceOf(c)));
      job = await nextJob(rc, only, opts.workflow, { force: !!opts.workflow && !only, schedule: opts.schedule, busy });
    } catch (err) {
      rc.log(`Could not read ${only} (${(err as Error).message}).`);
      return 1;
    }
    if (!job) {
      if (only) rc.log(`${only} starts no workflow: it needs a workflow's team and label.`);
      return only ? 1 : 0;
    }
    const workflow = rc.config.workflows[job.workflow]!;
    const resolved = resolveProject(rc.config, workflow, job.card);
    if (!resolved) {
      rc.log(`Workflow ${job.workflow} points at a missing project ${workflow.project}. Run vsf agents workflow edit to fix it.`);
      return 1;
    }
    if (opts.from && !workflow.steps.some((s) => stepId(s) === opts.from)) {
      rc.log(`Workflow ${job.workflow} has no ${stepIdLabel(opts.from)} step.`);
      return 2;
    }
    const busy = acquireWorkspace(rc.configDir, job.workspace, { pid: process.pid, card: job.card.identifier, startedAt: new Date().toISOString() });
    if (busy) {
      rc.log(`Workspace ${job.workspace} is busy with ${busy.card ?? 'a check'}. Try again when it finishes.`);
      return 1;
    }
    held = job.workspace;
    // A handed card leaves the queue only once its run has started.
    if (isCardTrigger(job.trigger)) takeHandoff(rc.configDir, job.card.identifier, job.workflow);
    const outcome = await runCard(job.card, job.trigger, job.workflow, workflow, resolved.project, rc, { from: opts.from });
    return outcome === 'verified' || outcome === 'done' ? 0 : 1;
  } catch (err) {
    rc.log(`Error: ${(err as Error).message}`);
    return 1;
  } finally {
    // A stop that is still writing the run's end and the card's labels finishes first; it exits the process.
    if (handling) await handling;
    process.off('SIGTERM', onSignal);
    process.off('SIGINT', onSignal);
    if (held) releaseWorkspace(rc.configDir, held);
  }
}

// A run the dispatcher started, as much of a child process as it needs.
export interface ChildRun {
  kill(signal: NodeJS.Signals): unknown;
  once(event: 'exit' | 'error', listener: (err?: Error) => void): unknown;
  exitCode: number | null;
}

export interface DispatchDeps {
  // Starts `agents tick` with these arguments in a process of its own.
  start: (args: string[]) => ChildRun;
  // How long to wait for a run to finish before looking for work again.
  waitMs: number;
  // The config as it is now, read again on every pass.
  reload?: () => AgentsConfig;
  // Reads the 5 hour window into window.json; must not throw.
  window: () => Promise<unknown>;
  // Starts the nightly clean in the background when it is due.
  clean: () => void;
}

// The arguments that make a child tick run exactly this job.
export const jobArgs = (job: Job): string[] =>
  isCardTrigger(job.trigger) ? ['--card', job.card.identifier, '--workflow', job.workflow] : ['--workflow', job.workflow, '--schedule', job.trigger.schedule];

const realDeps = (rc: RunContext): DispatchDeps => ({
  start: (args) => {
    const [bin, ...rest] = rc.selfCommand;
    return spawn(bin!, [...rest, 'agents', 'tick', ...args], { stdio: 'inherit' });
  },
  waitMs: 60_000,
  window: () => refreshWindow(rc.configDir),
  clean: () => void maybeStartClean(rc.configDir, rc.selfCommand),
});

// The background runner. The service starts a new pass only once the last one
// ended, so this pass stays up while cards run: it starts one child process
// per workspace with work waiting, looks again whenever one ends or a minute
// passes, and returns once nothing runs and nothing waits. runner.lock keeps
// two dispatchers from working at once.
export async function dispatch(rc: RunContext, over: Partial<DispatchDeps> = {}): Promise<number> {
  const deps = { ...realDeps(rc), ...over };
  const held = readCurrent(rc.configDir);
  if (held && heldByOther(held)) return 0;
  writeCurrent(rc.configDir, { pid: process.pid, startedAt: new Date().toISOString() });
  const children = new Map<string, ChildRun>();
  // When each card was started, so one whose run failed before it took the
  // trigger label off waits for the next pass instead of starting again at once.
  const started = new Map<string, number>();
  // Ends the wait early when a child exits.
  let wake = () => {};
  // A stop ends every run: each child cancels its own card.
  let stopping = false;
  const onSignal = async () => {
    if (stopping) return;
    stopping = true;
    const exits = [...children.values()].filter((c) => c.exitCode === null).map((c) => new Promise<void>((resolve) => c.once('exit', () => resolve())));
    for (const c of children.values()) c.kill('SIGTERM');
    await Promise.race([Promise.all(exits), new Promise((resolve) => setTimeout(resolve, 10_000).unref())]);
    clearCurrent(rc.configDir);
    process.exit(143);
  };
  process.on('SIGTERM', onSignal);
  process.on('SIGINT', onSignal);
  // The window is read once at the start when the last reading is old, then
  // every 5 minutes while runs go on, one read at a time.
  let reading = false;
  const readWindowNow = async () => {
    if (reading) return;
    reading = true;
    try {
      await deps.window();
    } catch {
      // window.json keeps the last reading
    } finally {
      reading = false;
    }
  };
  let timer: ReturnType<typeof setInterval> | undefined;
  let wasHeld = false;
  try {
    if (windowStale(readWindow(rc.configDir))) await readWindowNow();
    timer = setInterval(() => void readWindowNow(), WINDOW_MS);
    timer.unref();
    for (;;) {
      try {
        deps.clean();
      } catch {
        // tried again next pass
      }
      // Runs whose process ended without an outcome were cut off; each is queued again once.
      try {
        for (const card of closeStale(rc.configDir, liveRuns(rc.configDir))) rc.log(`${card} was cut off: the run stopped without finishing.`);
        await requeueInterrupted(rc, Date.now());
      } catch {
        // looked at again next pass
      }
      if (deps.reload) rc = { ...rc, config: deps.reload() };
      await flushPending(rc);
      const paused = isPaused(rc.configDir);
      const w = readWindow(rc.configDir);
      const heldUntil = windowHold(w, rc.config.pauseAt ?? DEFAULTS.pauseAt!, new Date());
      if (heldUntil && !wasHeld) rc.log(`The 5 hour window is at ${Math.round(w!.utilization!)}%, so no new run starts until ${clock(heldUntil)}. Running cards finish.`);
      if (!heldUntil && wasHeld) rc.log('The 5 hour window reset, so new runs start again.');
      wasHeld = !!heldUntil;
      if (rc.summary) {
        try {
          await rc.summary(paused);
        } catch (err) {
          rc.log(`discord: ${(err as Error).message}`);
        }
      }
      // Only card runs take a slot under the cap.
      const running = new Set([...children.keys(), ...cardRuns(rc.configDir).map((c) => workspaceOf(c))]);
      const max = rc.config.maxRuns ?? 0;
      const limit = max > 0 ? max - running.size : Infinity;
      if (!paused && !heldUntil && limit > 0) {
        const busy = new Set([...children.keys(), ...liveRuns(rc.configDir).map((c) => workspaceOf(c))]);
        const skip = new Set([...started].filter(([, at]) => Date.now() - at < deps.waitMs).map(([id]) => id));
        for (const job of await findJobs(rc, { busy, skip, limit })) {
          started.set(job.card.identifier, Date.now());
          rc.log(`${job.card.identifier} starts ${job.workflow} in workspace ${job.workspace}.`);
          const child = deps.start(jobArgs(job));
          children.set(job.workspace, child);
          const ended = () => {
            if (children.get(job.workspace) === child) children.delete(job.workspace);
            wake();
          };
          child.once('exit', ended);
          // A program that could not start never exits.
          child.once('error', (err?: Error) => {
            rc.log(`Could not start the run for ${job.card.identifier} (${err?.message ?? 'unknown error'}).`);
            ended();
          });
        }
      }
      if (!children.size) return 0;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, deps.waitMs);
        wake = () => {
          clearTimeout(timer);
          resolve();
        };
      });
      wake = () => {};
    }
  } catch (err) {
    rc.log(`Error: ${(err as Error).message}`);
    return 1;
  } finally {
    clearInterval(timer);
    process.off('SIGTERM', onSignal);
    process.off('SIGINT', onSignal);
    clearCurrent(rc.configDir);
  }
}
