import { describe, expect, test } from 'vitest';
import {
  ENGINE_USAGE_HISTORY_KEY, engineUsageSummary, readEngineUsageHistory, recordEngineUsage, withEngineUsage,
} from './engineUsageHistory';
import { buildDesignerDiagnosticBundle } from './designerDiagnostics';

class FakeMemento {
  values: Record<string, unknown> = {};
  writes = 0;
  fail = false;
  get<T>(key: string): T | undefined { return this.values[key] as T | undefined; }
  async update(key: string, value: unknown): Promise<void> {
    if (this.fail) throw new Error('storage unavailable');
    this.writes++;
    this.values[key] = structuredClone(value);
  }
}

const day = new Date('2026-12-04T10:00:00.000Z');

describe('engine usage history', () => {
  test('records each engine once per day, for the installation and the workspace, with nothing but kind and day', async () => {
    const installation = new FakeMemento();
    const workspace = new FakeMemento();
    const stores = [{ scope: 'installation' as const, memento: installation }, { scope: 'workspace' as const, memento: workspace }];
    expect(await recordEngineUsage(stores, 'net48', day)).toEqual([]);
    await recordEngineUsage(stores, 'net48', new Date('2026-12-04T23:59:59.000Z'));
    await recordEngineUsage(stores, 'modern', day);
    expect(installation.writes).toBe(2);
    expect(installation.values[ENGINE_USAGE_HISTORY_KEY]).toEqual({
      format: 'winforms-designer-engine-usage', version: 1,
      engines: { net48: { lastUsed: '2026-12-04' }, modern: { lastUsed: '2026-12-04' } },
    });
    expect(workspace.values[ENGINE_USAGE_HISTORY_KEY]).toEqual(installation.values[ENGINE_USAGE_HISTORY_KEY]);
    await recordEngineUsage(stores, 'net48', new Date('2026-12-05T00:00:01.000Z'));
    expect(engineUsageSummary(installation)).toEqual([
      { kind: 'modern', lastUsed: '2026-12-04' }, { kind: 'net48', lastUsed: '2026-12-05' }]);
  });

  test('leaves a newer format alone and replaces an unreadable one', () => {
    const newer = { format: 'winforms-designer-engine-usage', version: 2, engines: { dotnet: { lastUsed: '2027-01-01' } } };
    expect(readEngineUsageHistory(newer)).toBe('newer');
    expect(withEngineUsage(newer, 'modern', '2026-12-04')).toBeNull();
    for (const unreadable of ['x', [], { format: 'other', version: 1 }, { format: 'winforms-designer-engine-usage', version: 1,
      engines: { modern: { lastUsed: '../secret' } } }]) {
      expect(readEngineUsageHistory(unreadable)).toBeNull();
      expect(withEngineUsage(unreadable, 'modern', '2026-12-04')?.engines).toEqual({ modern: { lastUsed: '2026-12-04' } });
    }
  });

  test('a failed write is reported, not thrown, and the other store is still written', async () => {
    const installation = new FakeMemento();
    installation.fail = true;
    const workspace = new FakeMemento();
    const failures = await recordEngineUsage([{ scope: 'installation', memento: installation },
      { scope: 'workspace', memento: workspace }], 'modern', day);
    expect(failures.map((failure) => failure.scope)).toEqual(['installation']);
    expect(engineUsageSummary(workspace)).toEqual([{ kind: 'modern', lastUsed: '2026-12-04' }]);
  });

  test('diagnostics carry only a valid kind and day', () => {
    const { bundle } = buildDesignerDiagnosticBundle({ engineUsage: {
      installation: [{ kind: 'net48', lastUsed: '2026-12-04' }, { kind: 'C:\\Users\\me', lastUsed: '2026-12-04' }],
      workspace: [{ kind: 'modern', lastUsed: 'D:\\project\\Form1.cs' }],
    } });
    expect(bundle.engineUsage).toEqual({ installation: [{ kind: 'net48', lastUsed: '2026-12-04' }], workspace: [] });
    expect(bundle.truncation.invalidFields).toBe(2);
  });
});
