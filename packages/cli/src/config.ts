import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { ToolContext } from './tool.ts';
import { defaultsUi, ui } from './ui.ts';

// ~/.config/voidshift, not ~/.voidshift: the older private daemon owns that.
export function configDir(): string {
  return process.env.VOIDSHIFT_HOME ?? join(homedir(), '.config', 'voidshift');
}

interface Config {
  tools: string[];
}

const configPath = () => join(configDir(), 'config.json');

export function readConfig(): Config {
  if (!existsSync(configPath())) return { tools: [] };
  return JSON.parse(readFileSync(configPath(), 'utf8')) as Config;
}

export function writeConfig(config: Config): void {
  mkdirSync(configDir(), { recursive: true });
  writeFileSync(configPath(), JSON.stringify(config, null, 2) + '\n');
}

// Tools whose setup started and did not finish (Ctrl+C, an error), so a
// re-run can say it is picking up where it stopped. Kept apart from config.json.
const interruptedPath = () => join(configDir(), 'interrupted.json');

export function interruptedTools(): string[] {
  try {
    const list = JSON.parse(readFileSync(interruptedPath(), 'utf8')) as unknown;
    return Array.isArray(list) ? list.filter((n): n is string => typeof n === 'string') : [];
  } catch {
    return [];
  }
}

export function setInterrupted(name: string, on: boolean): void {
  const now = interruptedTools();
  if (now.includes(name) === on) return;
  const next = on ? [...now, name] : now.filter((n) => n !== name);
  mkdirSync(configDir(), { recursive: true });
  if (next.length) writeFileSync(interruptedPath(), JSON.stringify(next) + '\n');
  else rmSync(interruptedPath(), { force: true });
}

// `quiet` routes tool output through the setup UI instead of plain lines.
export function context(quiet = false, defaults = false): ToolContext {
  return {
    defaults,
    home: homedir(),
    configDir: configDir(),
    selfCommand: [process.execPath, realpathSync(process.argv[1] ?? '')],
    log: quiet ? (line) => ui.info(line) : (line) => console.log(line),
    ui: defaults ? defaultsUi : ui,
  };
}
