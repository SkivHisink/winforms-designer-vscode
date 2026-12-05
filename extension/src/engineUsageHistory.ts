import type { DesignerStateMemento } from './persistedDesignerState';

/**
 * Which engines this installation and this workspace routed forms to, so that a later release that ships the engines
 * as separate packages can offer exactly those. Only the engine kind and the UTC day it was last used are kept: no
 * project path, file name or source text, and nothing leaves the machine. The format is versioned on its own; a newer
 * format written by a later release is left as it is.
 */
export const ENGINE_USAGE_HISTORY_KEY = 'winformsDesigner.engineUsageHistory.v1';
export const ENGINE_USAGE_HISTORY_FORMAT = 'winforms-designer-engine-usage';
export const ENGINE_USAGE_HISTORY_VERSION = 1;
export const USAGE_ENGINE_KINDS = ['modern', 'net48'] as const;
export type UsageEngineKind = typeof USAGE_ENGINE_KINDS[number];

export interface EngineUsageHistory {
  format: typeof ENGINE_USAGE_HISTORY_FORMAT;
  version: typeof ENGINE_USAGE_HISTORY_VERSION;
  engines: Partial<Record<UsageEngineKind, { lastUsed: string }>>;
}

export type EngineUsageScope = 'installation' | 'workspace';
export interface EngineUsageStore { scope: EngineUsageScope; memento: DesignerStateMemento | undefined }

const DAY = /^\d{4}-\d{2}-\d{2}$/;

/** The UTC day of `now`, as the history stores it. */
export function usageDay(now: Date): string { return now.toISOString().slice(0, 10); }

/** What `value` says, read as this format version: `null` when absent or unreadable, `'newer'` for a later version. */
export function readEngineUsageHistory(value: unknown): EngineUsageHistory | 'newer' | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (record.format !== ENGINE_USAGE_HISTORY_FORMAT || typeof record.version !== 'number' || !Number.isInteger(record.version)) return null;
  if (record.version > ENGINE_USAGE_HISTORY_VERSION) return 'newer';
  if (record.version !== ENGINE_USAGE_HISTORY_VERSION || !record.engines || typeof record.engines !== 'object'
    || Array.isArray(record.engines)) return null;
  const engines: EngineUsageHistory['engines'] = {};
  for (const kind of USAGE_ENGINE_KINDS) {
    const entry = (record.engines as Record<string, unknown>)[kind];
    if (entry === undefined) continue;
    const lastUsed = entry && typeof entry === 'object' ? (entry as Record<string, unknown>).lastUsed : undefined;
    if (typeof lastUsed !== 'string' || !DAY.test(lastUsed) || !Number.isFinite(Date.parse(lastUsed))) return null;
    engines[kind] = { lastUsed };
  }
  return { format: ENGINE_USAGE_HISTORY_FORMAT, version: ENGINE_USAGE_HISTORY_VERSION, engines };
}

/** The history after `kind` was used on `day`, or `null` when nothing needs writing (already recorded that day, or a
 * newer format is stored). An unreadable value is replaced. */
export function withEngineUsage(stored: unknown, kind: UsageEngineKind, day: string): EngineUsageHistory | null {
  const current = readEngineUsageHistory(stored);
  if (current === 'newer') return null;
  const engines = { ...(current?.engines ?? {}) };
  if (engines[kind]?.lastUsed === day) return null;
  engines[kind] = { lastUsed: day };
  return { format: ENGINE_USAGE_HISTORY_FORMAT, version: ENGINE_USAGE_HISTORY_VERSION, engines };
}

/** Record that a form was routed to `kind`, in each store. A store that cannot be written is reported, not thrown:
 * the history never changes what the designer does. */
export async function recordEngineUsage(stores: readonly EngineUsageStore[], kind: UsageEngineKind, now = new Date()):
  Promise<{ scope: EngineUsageScope; error: unknown }[]> {
  const failures: { scope: EngineUsageScope; error: unknown }[] = [];
  const day = usageDay(now);
  for (const { scope, memento } of stores) {
    if (!memento) continue;
    try {
      const next = withEngineUsage(memento.get(ENGINE_USAGE_HISTORY_KEY), kind, day);
      if (next) await memento.update(ENGINE_USAGE_HISTORY_KEY, next);
    } catch (error) {
      failures.push({ scope, error });
    }
  }
  return failures;
}

/** The engines a store lists, for diagnostics: kind and day only. */
export function engineUsageSummary(memento: DesignerStateMemento | undefined): { kind: UsageEngineKind; lastUsed: string }[] {
  let read: EngineUsageHistory | 'newer' | null = null;
  try { read = readEngineUsageHistory(memento?.get(ENGINE_USAGE_HISTORY_KEY)); } catch { read = null; }
  if (!read || read === 'newer') return [];
  const engines = read.engines;
  return USAGE_ENGINE_KINDS.flatMap((kind) => {
    const entry = engines[kind];
    return entry ? [{ kind, lastUsed: entry.lastUsed }] : [];
  });
}
