import { readAgentsConfig, voidtrackWorkspaces, type Tracker as Kind } from './config.ts';
import type { Card } from './linear.ts';
import { createLinear } from './linear.ts';
import { readSecret } from './secrets.ts';
import { setTrackerAuth } from './state.ts';
import { createVoidTrack } from './voidtrack.ts';

// What the runner needs from a tracker. Linear and VoidTrack both provide it.
export interface Tracker {
  viewer(): Promise<{ id: string; name: string }>;
  myCardsWithLabel(label: string, team: string): Promise<Card[]>;
  card(identifier: string): Promise<Card>;
  comments(identifier: string): Promise<{ body: string; createdAt: string }[]>;
  comment(card: Card, body: string): Promise<void>;
  setLabels(card: Card, next: string[]): Promise<void>;
  moveTo(card: Card, stateName: string): Promise<boolean>;
}

export const TRACKERS: Record<Kind, { name: string; keyHint: string }> = {
  linear: { name: 'Linear', keyHint: 'Linear > Settings > Security & access > API keys' },
  voidtrack: { name: 'VoidTrack', keyHint: 'VoidTrack > Settings > API keys' },
};

// True when the tracker refused the key: HTTP 401 or 403. A timeout, a 500 or
// a network error is a blip, not a fault of the key.
export function isAuthFailure(err: unknown): boolean {
  const status = (err as { status?: unknown } | null)?.status;
  return status === 401 || status === 403;
}

// Notes in the config folder when a tracker refuses the key, and clears it
// when a call goes through, so status can say so while it is still true.
export function watchTracker(configDir: string, kind: Kind, t: Tracker): Tracker {
  const out = {} as Record<string, unknown>;
  for (const name of Object.keys(t) as (keyof Tracker)[]) {
    out[name] = async (...args: unknown[]) => {
      try {
        const result = await (t[name] as (...a: unknown[]) => Promise<unknown>)(...args);
        setTrackerAuth(configDir, kind, null);
        return result;
      } catch (err) {
        if (isAuthFailure(err)) setTrackerAuth(configDir, kind, `${TRACKERS[kind].name} refused the API key (${(err as { status: number }).status})`);
        throw err;
      }
    };
  }
  return out as unknown as Tracker;
}

// Opens trackers on first use, so a workflow that only uses one never needs
// the other's key.
export type Trackers = (kind: Kind) => Tracker;

export function trackersFor(configDir: string): Trackers {
  const open = new Map<Kind, Tracker>();
  return (kind) => {
    let t = open.get(kind);
    if (!t) {
      const key = readSecret(configDir, kind);
      if (!key) {
        setTrackerAuth(configDir, kind, `no ${TRACKERS[kind].name} API key`);
        throw new Error(`No ${TRACKERS[kind].name} API key. Run vsf agents key${kind === 'linear' ? '' : ` --${kind}`}`);
      }
      t = watchTracker(configDir, kind, kind === 'voidtrack' ? createVoidTrack(key, fetch, voidtrackWorkspaces(readAgentsConfig(configDir).workflows)) : createLinear(key));
      open.set(kind, t);
    }
    return t;
  };
}

// Stands in for a tracker on a scheduled run, which has no card: reads find
// nothing and writes go nowhere.
export const noTracker: Tracker = {
  viewer: async () => ({ id: '', name: '' }),
  myCardsWithLabel: async () => [],
  card: async (id) => {
    throw new Error(`a scheduled run has no card ${id}`);
  },
  comments: async () => [],
  comment: async () => {},
  setLabels: async (card, next) => {
    card.labels = next;
  },
  moveTo: async () => false,
};
