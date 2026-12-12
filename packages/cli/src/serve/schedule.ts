// When the scheduled jobs fire: a small cron reader and the occurrences from
// the start of today for a number of days, in this machine's own time zone
// (cron on the runner uses it too). Whole days from midnight keep the list
// stable all day, so the page can tell past from coming on its own.

export interface ScheduleEvent {
  workflow: string;
  task: string;
  schedule: string;
  // ISO instant.
  at: string;
}

function field(spec: string, min: number, max: number): Set<number> | null {
  const out = new Set<number>();
  for (const part of spec.split(',')) {
    const m = part.match(/^(?:(\*)|(\d+)(?:-(\d+))?)(?:\/(\d+))?$/);
    if (!m) return null;
    const step = m[4] ? Number(m[4]) : 1;
    if (step < 1) return null;
    const lo = m[1] ? min : Number(m[2]);
    const hi = m[1] ? max : m[3] ? Number(m[3]) : m[4] ? max : lo;
    if (lo < min || hi > max || lo > hi) return null;
    for (let v = lo; v <= hi; v += step) out.add(v);
  }
  return out;
}

export function parseCron(expr: string) {
  const f = expr.trim().split(/\s+/);
  if (f.length !== 5) return null;
  const minute = field(f[0]!, 0, 59);
  const hour = field(f[1]!, 0, 23);
  const dom = field(f[2]!, 1, 31);
  const month = field(f[3]!, 1, 12);
  const dowRaw = field(f[4]!, 0, 7);
  if (!minute || !hour || !dom || !month || !dowRaw) return null;
  const dow = new Set([...dowRaw].map((d) => d % 7));
  return { minute: [...minute].sort((a, b) => a - b), hour: [...hour].sort((a, b) => a - b), dom, month, dow, domAny: f[2] === '*', dowAny: f[4] === '*' };
}

export function occurrences(expr: string, from: Date, days: number): Date[] {
  const c = parseCron(expr);
  if (!c) return [];
  const out: Date[] = [];
  for (let d = 0; d < days; d++) {
    const day = new Date(from.getFullYear(), from.getMonth(), from.getDate() + d);
    if (!c.month.has(day.getMonth() + 1)) continue;
    const domOk = c.dom.has(day.getDate());
    const dowOk = c.dow.has(day.getDay());
    // Cron: when both day fields are restricted, either one matches.
    const dayOk = c.domAny || c.dowAny ? domOk && dowOk : domOk || dowOk;
    if (!dayOk) continue;
    for (const h of c.hour) for (const m of c.minute) out.push(new Date(day.getFullYear(), day.getMonth(), day.getDate(), h, m));
  }
  return out;
}

export function scheduleOf(jobs: { workflow: string; schedule: string; task: string }[], now: Date, days = 8): ScheduleEvent[] {
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  return jobs
    .flatMap((j) => occurrences(j.schedule, start, days).map((at) => ({ workflow: j.workflow, task: j.task, schedule: j.schedule, at: at.toISOString() })))
    .sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : a.workflow.localeCompare(b.workflow)));
}
