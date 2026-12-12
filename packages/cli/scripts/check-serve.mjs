// Loads every page of a running `vsf serve` at 360 to 1440 wide and fails on
// sideways scrolling, anything past an edge, or a script error. It needs
// Chrome and playwright-core, which are not dependencies, so it stays out of CI.
//
//   node scripts/serve-fixture.ts 4791 &          (or vsf serve)
//   PLAYWRIGHT_CORE=/path/to/node_modules/playwright-core node scripts/check-serve.mjs http://127.0.0.1:4791 [shots-dir]
//
// CHROME defaults to the macOS Chrome. Screenshots (1440 and 390) go to shots-dir when given.
import { createRequire } from 'node:module';
import { mkdirSync } from 'node:fs';

const [base = 'http://127.0.0.1:4790', shots] = process.argv.slice(2);
const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_CORE ?? 'playwright-core');
const executablePath = process.env.CHROME ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const widths = [360, 390, 600, 768, 1024, 1440];
const shotWidths = [390, 1440];
if (shots) mkdirSync(shots, { recursive: true });

const browser = await chromium.launch({ executablePath });
// Pages to visit: fixed routes, plus the first run, automation and tool found in the data.
const probe = await browser.newPage();
const state = await (await probe.request.get(`${base}/api/state`)).json();
await probe.close();
const run = state.runs?.[0];
const routes = {
  home: '',
  work: 'work',
  ...(run ? { run: `work/${encodeURIComponent(run.card)}/${encodeURIComponent(run.stamp)}` } : {}),
  automations: 'automations',
  ...(state.workflows?.[0] ? { automation: `automations/${encodeURIComponent(state.workflows[0].name)}` } : {}),
  schedule: 'schedule',
  tools: 'tools',
  tool: 'tools/agents',
  health: 'health',
  settings: 'settings',
};

const fails = [];
const errors = [];
let n = 0;
for (const w of widths) {
  const page = await browser.newPage({ viewport: { width: w, height: w < 600 ? 844 : 900 } });
  page.on('pageerror', (e) => errors.push(`${w} ${e}`));
  page.on('console', (m) => m.type() === 'error' && errors.push(`${w} ${m.text()}`));
  for (const [name, r] of Object.entries(routes)) {
    await page.goto(`${base}/#/${r}`);
    await page.reload();
    await page.waitForSelector('.page h1, .page .dhead', { timeout: 8000 });
    await page.waitForTimeout(400);
    n++;
    const res = await page.evaluate(() => {
      const W = document.documentElement.clientWidth;
      const out = [];
      if (document.documentElement.scrollWidth > W) out.push(`document scrolls sideways: ${document.documentElement.scrollWidth} > ${W}`);
      const sc = document.querySelector('#scroll');
      if (sc && sc.scrollWidth > sc.clientWidth + 0.5) out.push(`content area scrolls sideways: ${sc.scrollWidth} > ${sc.clientWidth}`);
      const fixed = (el) => {
        for (let e = el; e && e !== document.body; e = e.parentElement) if (getComputedStyle(e).position === 'fixed') return true;
        return false;
      };
      const clipped = (el) => {
        for (let e = el.parentElement; e && e !== document.documentElement; e = e.parentElement) {
          const o = getComputedStyle(e).overflowX;
          const b = e.getBoundingClientRect();
          if (o !== 'visible' && b.right <= W + 0.5 && b.left >= -0.5) return true;
        }
        return false;
      };
      document.querySelectorAll('body *').forEach((el) => {
        const cs = getComputedStyle(el);
        if (cs.display === 'none' || cs.visibility === 'hidden' || fixed(el)) return;
        if (el.closest('svg') && el.tagName !== 'svg') return;
        const b = el.getBoundingClientRect();
        if (!b.width && !b.height) return;
        if (b.right > W + 0.5 && !clipped(el)) out.push(`past the right edge: ${el.tagName}.${String(el.className.baseVal ?? el.className).slice(0, 30)} right=${Math.round(b.right)}`);
        if (b.left < -0.5 && !clipped(el)) out.push(`past the left edge: ${el.tagName}.${String(el.className.baseVal ?? el.className).slice(0, 30)}`);
      });
      return out.slice(0, 5);
    });
    if (res.length) fails.push(`${w} ${name}: ${res.join(' | ')}`);
    if (shots && shotWidths.includes(w)) await page.screenshot({ path: `${shots}/${name}-${w}.png`, fullPage: w < 600 });
  }
  await page.close();
}
await browser.close();
console.log(`checked ${n} page and width combinations: ${fails.length} failures, ${errors.length} script errors`);
for (const f of fails) console.log(f);
for (const e of errors.slice(0, 10)) console.log(e);
process.exit(fails.length || errors.length ? 1 : 0);
