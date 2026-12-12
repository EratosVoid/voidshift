// The picture of one workflow: a trigger, the steps in order, and the loops
// a "changes needed" verdict draws back to the step that makes the work.
import type { StepsCatalog, WorkflowItem } from '../dashboard/data.ts';

export interface FlowNode {
  id: string;
  label: string;
  hint: string;
  output?: string;
  kind?: 'agent' | 'command';
}

export interface Flow {
  nodes: FlowNode[];
  // From a verdict step back to the step it sends work to.
  loops: { from: number; to: number }[];
  maxRounds: number;
}

// Same rule as the runner: a verdict block (steps in a row that give a verdict)
// goes back to the nearest step before it that makes a plan or commits.
export function flowOf(w: Pick<WorkflowItem, 'steps' | 'maxRounds' | 'stepInfo'>, catalog: StepsCatalog | null): Flow {
  const nodes: FlowNode[] = w.steps.map((id, i) => {
    const known = catalog?.steps.find((s) => s.id === id);
    const info = w.stepInfo?.[i];
    return { id, label: info?.label ?? known?.label ?? id, hint: known?.hint ?? '', output: info?.output ?? known?.output, kind: info?.kind ?? (known ? 'agent' : undefined) };
  });
  const loops: Flow['loops'] = [];
  const producer = (n: FlowNode) => n.output === 'plan' || n.output === 'commits';
  nodes.forEach((n, i) => {
    if (n.output !== 'verdict') return;
    let start = i;
    while (start > 0 && nodes[start - 1]!.output === 'verdict') start--;
    for (let j = start - 1; j >= 0; j--) {
      if (producer(nodes[j]!)) {
        loops.push({ from: i, to: j });
        break;
      }
    }
  });
  return { nodes, loops, maxRounds: w.maxRounds };
}

const DAYS = ['Sundays', 'Mondays', 'Tuesdays', 'Wednesdays', 'Thursdays', 'Fridays', 'Saturdays'];
const pad = (n: number) => String(n).padStart(2, '0');

// "30 18 * * 5" as "Fridays at 18:30"; anything unusual stays as written.
export function cronWords(expr: string): string {
  const f = expr.trim().split(/\s+/);
  if (f.length !== 5 || !/^\d+$/.test(f[0]!) || !/^\d+$/.test(f[1]!) || f[2] !== '*' || f[3] !== '*') return `Schedule ${expr}`;
  const at = `${pad(Number(f[1]))}:${pad(Number(f[0]))}`;
  const dow = f[4]!;
  if (dow === '*') return `Every day at ${at}`;
  if (dow === '1-5') return `Weekdays at ${at}`;
  if (/^[0-7]$/.test(dow)) return `${DAYS[Number(dow) % 7]} at ${at}`;
  if (/^[0-7](,[0-7])+$/.test(dow)) return `${dow.split(',').map((d) => DAYS[Number(d) % 7]!.slice(0, 3)).join(', ')} at ${at}`;
  return `Schedule ${expr}`;
}

export function triggerWords(t: WorkflowItem['triggers'][number]): string {
  if (t.source === 'cron' && t.schedule) return cronWords(t.schedule);
  if (t.source === 'linear' || t.source === 'voidtrack') {
    const where = t.source === 'linear' ? 'Linear' : 'VoidTrack';
    return `When a ${where} card${t.team ? ` in team ${t.team}` : ''}${t.label ? ` gets the label ${t.label}` : ' arrives'}`;
  }
  return t.source ? `Started by ${t.source}` : 'Started by hand';
}
