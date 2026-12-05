import * as assert from 'node:assert';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import * as vscode from 'vscode';
import type { ExtensionHostTestApi } from './extension';
import type { VendorGridColumnItem } from './engineClient';

// Release 2.4.0 vendor acceptance (R25-03, R25-04, R25-05 and the return leg of R25-07) on a real DevExpress
// WinForms suite. The runner builds the fixtures against the installed vendor assemblies; this suite only drives the
// shipped product paths (open, select, Properties edit, the Add Tab action, the TabPages and GridView.Columns
// collection editors, Save, native Undo/Redo, reopen and the coordinated Build task).

const viewType = 'winformsDesigner.designer';
type Api = ExtensionHostTestApi;
type Worker = ReturnType<Api['productWorkerState']>[number];
interface ScenarioResult { id: string; passed: boolean; elapsedMs: number; error?: string; }
interface WorkerWitness { pid: number; generation: number; ownerProject: string; dependencyFingerprint: string; buildId: string; }

const phase = process.env.WFD_RELEASE25_PHASE === 'return' ? 'return' : 'vendor';
const digest = (text: string | Buffer) => createHash('sha256').update(text).digest('hex');

async function waitFor(predicate: () => boolean, detail: () => unknown, timeoutMs = 90_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) assert.fail(JSON.stringify(detail()));
    await new Promise(resolve => setTimeout(resolve, 50));
  }
}

function tab(uri: vscode.Uri): vscode.Tab | undefined {
  return vscode.window.tabGroups.all.flatMap(group => group.tabs).find(candidate =>
    candidate.input instanceof vscode.TabInputCustom && candidate.input.viewType === viewType
    && candidate.input.uri.toString() === uri.toString());
}

/** Vendor windows the product named while a form was opened (an expired trial shows its notice once in a while). */
const vendorNotices: string[] = [];

async function open(api: Api, uri: vscode.Uri): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    await vscode.commands.executeCommand('vscode.openWith', uri, viewType);
    await waitFor(() => api.openDesignerState(uri)?.renderReady === true || !!api.openDesignerState(uri)?.renderFailureMessage,
      () => api.openDesignerState(uri), 180_000);
    const state = api.openDesignerState(uri)!;
    if (state.renderReady) {
      assert.ok(tab(uri), 'the ordinary open command did not create a real custom editor');
      return;
    }
    // A window a component opened on the engine's hidden desktop is named and the engine restarted; opening the form
    // again is what the message tells the user to do, and it must then render.
    const message = state.renderFailureMessage ?? '';
    assert.ok(attempt === 1 && message.includes('is waiting on a window a component opened'), `the form did not render: ${message}`);
    vendorNotices.push(message);
    await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
    await waitFor(() => !tab(uri), () => 'the failed designer did not close');
  }
}

const isVendorNotice = (message: string | null | undefined) => (message ?? '').includes('is waiting on a window a component opened');

/** Render again; if a fresh engine met a vendor window (an expired trial shows its notice every 30 minutes), the
 * product names it and restarts the engine, and one more render — what its message asks for — must succeed. */
async function rerendered(api: Api, uri: vscode.Uri): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    await api.rerenderOpenDesigner(uri);
    // Right after a build the product holds the canvas until the build task has fully ended, then renders by itself.
    await waitFor(() => api.openDesignerState(uri)?.renderReady === true || isVendorNotice(api.openDesignerState(uri)?.renderFailureMessage),
      () => api.openDesignerState(uri), 180_000);
    const state = api.openDesignerState(uri)!;
    if (state.renderReady) return;
    assert.ok(attempt === 1, `the form did not render after its engine was restarted: ${state.renderFailureMessage}`);
    vendorNotices.push(state.renderFailureMessage!);
  }
}

/** Wait for the render the product starts by itself (after a build); a named vendor window is handled as above. */
async function readyAfter(api: Api, uri: vscode.Uri): Promise<void> {
  await waitFor(() => api.openDesignerState(uri)?.renderReady === true || isVendorNotice(api.openDesignerState(uri)?.renderFailureMessage),
    () => api.openDesignerState(uri), 180_000);
  if (api.openDesignerState(uri)?.renderReady !== true) {
    vendorNotices.push(api.openDesignerState(uri)!.renderFailureMessage!);
    await rerendered(api, uri);
  }
}

async function activate(api: Api, uri: vscode.Uri): Promise<void> {
  await api.focusOpenDesigner(uri);
  await vscode.commands.executeCommand('workbench.action.focusActiveEditorGroup');
  await waitFor(() => api.openDesignerState(uri)?.panelActive === true, () => 'the custom editor never became active');
}

async function history(api: Api, uri: vscode.Uri, command: 'undo' | 'redo', expected: string): Promise<void> {
  await activate(api, uri);
  await vscode.commands.executeCommand(command);
  await waitFor(() => api.openDesignerState(uri)?.designerText === expected,
    () => ({ command, expectedSha256: digest(expected), actual: api.openDesignerState(uri)?.designerText }));
}

async function save(api: Api, uri: vscode.Uri, designerPath: string): Promise<void> {
  await activate(api, uri);
  await vscode.commands.executeCommand('workbench.action.files.save');
  await waitFor(() => api.openDesignerState(uri)?.dirty === false, () => 'Save left the designer dirty');
  assert.strictEqual(fs.readFileSync(designerPath, 'utf8'), api.openDesignerState(uri)?.designerText,
    'Save did not write the in-memory designer text byte for byte');
}

/** Renders interpreted from the live source on the .NET Framework engine (not the compiled fallback). */
function assertInterpreted(api: Api, uri: vscode.Uri): void {
  const state = api.openDesignerState(uri);
  assert.ok(state, 'no designer state');
  assert.strictEqual(state.engineKind, 'net48', `DevExpress .NET Framework form routed to ${state.engineKind}`);
  assert.strictEqual(state.net48RenderMode, 'interpreted',
    `the vendor form did not render from source: ${state.net48RenderMode} ${state.renderFailureCause ?? ''} ${state.renderFailureMessage ?? ''}`);
}

/** Lines of `after` that differ from `before`, compared as line multisets in order (a minimal-edit witness). */
function changedLines(before: string, after: string): { removed: string[]; added: string[] } {
  const a = before.split(/\r?\n/), b = after.split(/\r?\n/);
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length - 1, endB = b.length - 1;
  while (endA >= start && endB >= start && a[endA] === b[endB]) { endA--; endB--; }
  return { removed: a.slice(start, endA + 1), added: b.slice(start, endB + 1) };
}

/** Which suite the document's worker actually loaded, read from the live root component. The installed suites are
 * strong-named and registered in the GAC, so file locks in the output say nothing; XtraForm.EnableAcrylicAccent
 * exists in 21.2 and was removed before 25.2, which the real describe of the root shows. */
async function loadedSuite(api: Api, uri: vscode.Uri): Promise<'21.2' | '25.2'> {
  await api.selectOpenDesignerControl(uri, 'labelTitle');
  await waitFor(() => api.openDesignerProperties(uri)?.id === 'labelTitle', () => api.openDesignerProperties(uri));
  await api.selectOpenDesignerControl(uri, 'this');
  await waitFor(() => api.openDesignerProperties(uri)?.isRoot === true, () => api.openDesignerProperties(uri));
  const root = api.openDesignerProperties(uri)!;
  assert.strictEqual(root.type, 'DevExpress.XtraEditors.XtraForm');
  return root.properties.some(property => property.name === 'EnableAcrylicAccent') ? '21.2' : '25.2';
}

function workerFor(api: Api, uri: vscode.Uri, project: string): Worker | undefined {
  const owner = project.toLowerCase();
  const candidates = api.productWorkerState().filter(worker => worker.key.runtime === 'net48' && worker.key.ownerProject === owner);
  const byPid = new Map(candidates.map(worker => [worker.pid, worker]));
  const latest = [...api.productRequestOutcomes()].reverse().find(request => byPid.has(request.pid)
    && (request.method === 'RenderWithLayout' || request.method === 'RenderInterpretedWithLayout') && request.outcome === 'OK');
  return latest ? byPid.get(latest.pid) : candidates[candidates.length - 1];
}

function witness(worker: Worker | undefined): WorkerWitness {
  assert.ok(worker?.key.ownerProject && worker.key.dependencyFingerprint,
    'the document has no product worker bound to its owner project and dependency graph');
  return { pid: worker.pid, generation: worker.generation, ownerProject: path.basename(worker.key.ownerProject),
    dependencyFingerprint: worker.key.dependencyFingerprint, buildId: worker.buildId };
}

async function runBuild(): Promise<number | undefined> {
  let completed = false;
  let exitCode: number | undefined;
  const subscription = vscode.tasks.onDidEndTaskProcess(event => {
    if (event.execution.task.name === 'Release25 Build') { completed = true; exitCode = event.exitCode; }
  });
  try {
    await vscode.commands.executeCommand('winformsDesigner.runBuildTask');
    await waitFor(() => completed, () => 'the coordinated Build task never completed', 300_000);
  } finally { subscription.dispose(); }
  return exitCode;
}

function columnsOf(list: { ok: boolean; columns: VendorGridColumnItem[]; reason: string }): string[] {
  assert.ok(list.ok, `GridView.Columns is not editable: ${list.reason}`);
  return list.columns.map(column => `${column.id}|${column.caption}|${column.fieldName}|${column.visible}|${column.width}`);
}

export async function run(): Promise<void> {
  assert.strictEqual(process.platform, 'win32');
  const extension = vscode.extensions.all.find(candidate => candidate.id.toLowerCase() === 'skivhisink.winforms-designer-vscode');
  assert.ok(extension);
  const api = await extension.activate() as Api;
  assert.ok(api?.openDesignerState);
  const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  assert.ok(root);
  const scenarios: ScenarioResult[] = [];
  const observations: Record<string, unknown> = { vendorNotices };
  const resultsFile = path.join(root, `.release25-vendor-${phase}-results.json`);
  const expectedScenarioCount = phase === 'vendor' ? 11 : 3;
  const scenario = async (id: string, body: () => Promise<void>): Promise<void> => {
    const start = Date.now();
    console.log(`RELEASE25 ${id}: starting`);
    let timeout: NodeJS.Timeout | undefined;
    try {
      await Promise.race([body(), new Promise<never>((_, reject) => {
        timeout = setTimeout(() => reject(new Error(`Vendor scenario exceeded its 420-second deadline: ${id}`)), 420_000);
      })]);
      scenarios.push({ id, passed: true, elapsedMs: Date.now() - start });
      console.log(`RELEASE25 ${id}: PASS`);
    } catch (error) {
      scenarios.push({ id, passed: false, elapsedMs: Date.now() - start, error: error instanceof Error ? error.stack : String(error) });
      throw error;
    } finally {
      if (timeout) clearTimeout(timeout);
      fs.writeFileSync(resultsFile, `${JSON.stringify({
        suite: `release25-vendor-${phase}`, vscodeVersion: vscode.version, extensionVersion: extension.packageJSON.version,
        completedAt: new Date().toISOString(), expectedScenarioCount, failed: scenarios.filter(result => !result.passed).length,
        scenarios, observations,
      }, null, 2)}\n`);
    }
  };
  const form = (project: string) => vscode.Uri.file(path.join(root, project, 'VendorForm.cs'));
  const designer = (project: string) => path.join(root, project, 'VendorForm.Designer.cs');
  const csproj = (project: string) => path.join(root, project, 'DxVendor.csproj');

  if (phase === 'return') {
    await runReturnLeg(api, scenario, observations, form('Dx252Vs'), designer('Dx252Vs'));
    assert.strictEqual(scenarios.length, expectedScenarioCount);
    return;
  }

  const uri = form('Dx252');
  const designerPath = designer('Dx252');
  const baseline = fs.readFileSync(designerPath, 'utf8');
  let afterProperty = '', afterTab = '', afterOrder = '', afterColumns = '';

  await scenario('R25-03-open-interpreted', async () => {
    await open(api, uri);
    assertInterpreted(api, uri);
    // Controls on the page that is not selected are not laid out; the page itself is checked through TabPages below.
    const ids = new Set(api.openDesignerState(uri)!.controls.map(control => control.id));
    for (const id of ['labelTitle', 'xtraTabControl1', 'tabGeneral', 'textName', 'simpleButtonOk']) {
      assert.ok(ids.has(id), `the vendor control ${id} is missing from the rendered form`);
    }
    observations.open = { worker: witness(workerFor(api, uri, csproj('Dx252'))),
      telemetry: api.openDesignerState(uri)!.lastFullRenderTelemetry };
  });

  await scenario('R25-03-select-and-edit-property', async () => {
    await api.selectOpenDesignerControl(uri, 'labelTitle');
    await waitFor(() => api.openDesignerProperties(uri)?.properties.some(property =>
      property.name === 'Text' && property.value === 'Customers') === true, () => api.openDesignerProperties(uri));
    const component = api.openDesignerProperties(uri)!;
    assert.strictEqual(component.type, 'DevExpress.XtraEditors.LabelControl');
    await api.editOpenDesignerProperty(uri, 'labelTitle', 'Text', 'System.String', false, 'Vendor customers');
    await waitFor(() => api.openDesignerState(uri)?.designerText.includes('"Vendor customers"') === true,
      () => api.openDesignerState(uri)?.designerText);
    afterProperty = api.openDesignerState(uri)!.designerText;
    assert.deepStrictEqual(changedLines(baseline, afterProperty), {
      removed: ['            this.labelTitle.Text = "Customers";'],
      added: ['            this.labelTitle.Text = "Vendor customers";'],
    });
    assert.strictEqual(api.openDesignerState(uri)?.dirty, true);
  });

  await scenario('R25-03-action-add-tab-page', async () => {
    const generation = api.openDesignerState(uri)!.renderGeneration;
    const page = await api.addOpenDesignerTabPage(uri, 'xtraTabControl1');
    assert.strictEqual(page, 'xtraTabPage1');
    afterTab = api.openDesignerState(uri)!.designerText;
    assert.ok(afterTab.includes('this.xtraTabPage1 = new DevExpress.XtraTab.XtraTabPage();'));
    assert.ok(afterTab.includes('this.xtraTabControl1.TabPages.Add(this.xtraTabPage1);'));
    assert.ok(afterTab.includes('private DevExpress.XtraTab.XtraTabPage xtraTabPage1;'));
    const diff = changedLines(afterProperty, afterTab);
    assert.ok(diff.removed.every(line => afterTab.includes(line)), `adding a tab removed text: ${JSON.stringify(diff.removed)}`);
    await waitFor(() => api.openDesignerState(uri)!.renderGeneration > generation && api.openDesignerState(uri)!.renderReady,
      () => api.openDesignerState(uri));
    await waitFor(() => api.openDesignerState(uri)!.controls.some(control => control.id === 'xtraTabPage1'),
      () => api.openDesignerState(uri)!.controls);
    assertInterpreted(api, uri);
  });

  await scenario('R25-04-tab-pages-collection', async () => {
    const listed = await api.listOpenDesignerTabPages(uri, 'xtraTabControl1');
    assert.ok(listed.ok, listed.reason);
    assert.deepStrictEqual(listed.pages, ['tabGeneral', 'tabGrid', 'xtraTabPage1']);
    assert.strictEqual(await api.setOpenDesignerTabPages(uri, 'xtraTabControl1', ['tabGrid', 'tabGeneral', 'xtraTabPage1']), true);
    afterOrder = api.openDesignerState(uri)!.designerText;
    assert.deepStrictEqual(changedLines(afterTab, afterOrder), {
      removed: ['            this.tabGeneral,', '            this.tabGrid});'],
      added: ['            this.tabGrid,', '            this.tabGeneral});'],
    });
    const relisted = await api.listOpenDesignerTabPages(uri, 'xtraTabControl1');
    assert.deepStrictEqual(relisted.pages, ['tabGrid', 'tabGeneral', 'xtraTabPage1']);
    // A page referenced from outside its subtree (SelectedTabPage) is still listed and ordered, never dropped.
    assert.ok(afterOrder.includes('this.xtraTabControl1.SelectedTabPage = this.tabGeneral;'));
  });

  await scenario('R25-04-grid-columns-collection', async () => {
    const listed = await api.listOpenDesignerVendorGridColumns(uri, 'gridView1');
    assert.deepStrictEqual(columnsOf(listed), ['colName|Name|Name|true|160', 'colCity|City|City|true|140']);
    const generation = api.openDesignerState(uri)!.renderGeneration;
    assert.strictEqual(await api.setOpenDesignerVendorGridColumns(uri, 'gridView1', [
      { id: 'colCity', caption: 'Town', fieldName: 'City', visible: true, width: 120 },
      { id: 'colName', caption: 'Name', fieldName: 'Name', visible: true, width: 160 },
      { id: '', caption: 'Phone', fieldName: 'Phone', visible: true, width: 90 },
    ]), true);
    afterColumns = api.openDesignerState(uri)!.designerText;
    assert.ok(afterColumns.includes('this.gridColumn1 = new DevExpress.XtraGrid.Columns.GridColumn();'));
    assert.ok(afterColumns.includes('this.gridColumn1.Name = "gridColumn1";'));
    assert.ok(afterColumns.includes('this.colCity.Caption = "Town";'));
    // Every line that does not belong to the two edited columns or the Columns.AddRange survives unchanged.
    const kept = afterColumns.split(/\r?\n/);
    for (const line of afterOrder.split(/\r?\n/)) {
      if (/\bcol(Name|City)\b|gridView1\.Columns\.AddRange/.test(line)) continue;
      assert.ok(kept.includes(line), `the column edit dropped an unrelated line: ${line}`);
    }
    const relisted = await api.listOpenDesignerVendorGridColumns(uri, 'gridView1');
    assert.deepStrictEqual(columnsOf(relisted),
      ['colCity|Town|City|true|120', 'colName|Name|Name|true|160', 'gridColumn1|Phone|Phone|true|90']);
    await waitFor(() => api.openDesignerState(uri)!.renderGeneration > generation && api.openDesignerState(uri)!.renderReady,
      () => api.openDesignerState(uri));
    assertInterpreted(api, uri);
  });

  await scenario('R25-03-save-undo-redo', async () => {
    await save(api, uri, designerPath);
    observations.savedDesignerSha256 = digest(afterColumns);
    await history(api, uri, 'undo', afterOrder);
    assert.strictEqual(api.openDesignerState(uri)?.dirty, true);
    await history(api, uri, 'undo', afterTab);
    await history(api, uri, 'redo', afterOrder);
    await history(api, uri, 'redo', afterColumns);
    await waitFor(() => api.openDesignerState(uri)?.dirty === false && tab(uri)?.isDirty === false,
      () => 'Redo back to the saved image did not restore the clean state');
  });

  await scenario('R25-03-reopen-and-build', async () => {
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
    await waitFor(() => !tab(uri), () => 'the designer did not close');
    await open(api, uri);
    assertInterpreted(api, uri);
    assert.strictEqual(api.openDesignerState(uri)?.designerText, afterColumns);
    assert.deepStrictEqual(columnsOf(await api.listOpenDesignerVendorGridColumns(uri, 'gridView1')),
      ['colCity|Town|City|true|120', 'colName|Name|Name|true|160', 'gridColumn1|Phone|Phone|true|90']);
    assert.deepStrictEqual((await api.listOpenDesignerTabPages(uri, 'xtraTabControl1')).pages, ['tabGrid', 'tabGeneral', 'xtraTabPage1']);
    const exit = await runBuild();
    assert.strictEqual(exit, 0, 'the saved vendor form did not build');
    await readyAfter(api, uri);
    assert.strictEqual(fs.readFileSync(designerPath, 'utf8'), afterColumns, 'the build changed the saved designer file');
    observations.reopen = { worker: witness(workerFor(api, uri, csproj('Dx252'))) };
  });

  await scenario('R25-06-failing-vendor-control-isolated', async () => {
    // In this copy textName is a DevExpress TextEdit subclass whose constructor throws. The failure stays on that
    // document as a partial preview with the control left out; the healthy document stays interpreted and editable.
    const broken = form('Dx252Broken');
    await open(api, broken);
    const state = api.openDesignerState(broken)!;
    const outcome = { renderReady: state.renderReady, net48RenderMode: state.net48RenderMode,
      renderFailureCause: state.renderFailureCause, renderFailureMessage: state.renderFailureMessage,
      ownerDiagnosticCode: state.ownerDiagnosticCode, controls: state.controls.map(control => control.id) };
    observations.failingVendorControl = outcome;
    assert.strictEqual(state.renderReady, true, JSON.stringify(outcome));
    assert.strictEqual(state.net48RenderMode, 'interpretedPartial', JSON.stringify(outcome));
    for (const id of ['labelTitle', 'xtraTabControl1', 'simpleButtonOk']) {
      assert.ok(state.controls.some(control => control.id === id), `the partial preview lost ${id}: ${JSON.stringify(outcome)}`);
    }
    assert.ok(state.designerText.includes('new DxVendor.FailingEdit()'));
    await activate(api, uri);
    assertInterpreted(api, uri);
    const before = api.openDesignerState(uri)!.designerText;
    await api.editOpenDesignerProperty(uri, 'simpleButtonOk', 'Text', 'System.String', false, 'Apply');
    await waitFor(() => api.openDesignerState(uri)?.designerText.includes('"Apply"') === true, () => api.openDesignerState(uri));
    await history(api, uri, 'undo', before);
    await waitFor(() => api.openDesignerState(uri)?.dirty === false, () => 'Undo did not return the healthy form to its saved state');
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
    await open(api, uri);
  });

  const second = form('Dx212');
  await scenario('R25-05-two-suite-versions-isolated', async () => {
    await open(api, second);
    assertInterpreted(api, second);
    await api.selectOpenDesignerControl(second, 'labelTitle');
    await waitFor(() => api.openDesignerProperties(second)?.type === 'DevExpress.XtraEditors.LabelControl',
      () => api.openDesignerProperties(second));
    await rerendered(api, uri);
    assertInterpreted(api, uri);
    const newer = witness(workerFor(api, uri, csproj('Dx252')));
    const older = witness(workerFor(api, second, csproj('Dx212')));
    assert.notStrictEqual(newer.pid, older.pid, 'two vendor suite versions shared one worker process');
    assert.notStrictEqual(newer.dependencyFingerprint, older.dependencyFingerprint, 'two vendor suite versions shared one graph identity');
    const loaded = { Dx252: await loadedSuite(api, uri), Dx212: await loadedSuite(api, second) };
    assert.deepStrictEqual(loaded, { Dx252: '25.2', Dx212: '21.2' }, 'each document must load the suite its project builds against');
    observations.isolation = { newer, older, loaded };
  });

  await scenario('R25-05-upgrade-invalidates-only-its-graph', async () => {
    // The newer document stays dirty across the upgrade: its buffer, disk bytes and history must be untouched.
    await api.editOpenDesignerProperty(uri, 'labelTitle', 'Text', 'System.String', false, 'Dirty during upgrade');
    await waitFor(() => api.openDesignerState(uri)?.designerText.includes('"Dirty during upgrade"') === true,
      () => api.openDesignerState(uri)?.designerText);
    const dirtyText = api.openDesignerState(uri)!.designerText;
    const newerBefore = witness(workerFor(api, uri, csproj('Dx252')));
    const olderBefore = witness(workerFor(api, second, csproj('Dx212')));
    const project = fs.readFileSync(csproj('Dx212'), 'utf8');
    assert.ok(project.includes('<DxVersion>21.2</DxVersion>'));
    fs.writeFileSync(csproj('Dx212'), project.replace('<DxVersion>21.2</DxVersion>', '<DxVersion>25.2</DxVersion>'));
    const exit = await runBuild();
    assert.strictEqual(exit, 0, 'the upgraded project did not build');
    await rerendered(api, second);
    assertInterpreted(api, second);
    await rerendered(api, uri);
    const olderAfter = witness(workerFor(api, second, csproj('Dx212')));
    const newerAfter = witness(workerFor(api, uri, csproj('Dx252')));
    assert.notStrictEqual(olderAfter.dependencyFingerprint, olderBefore.dependencyFingerprint,
      'the upgraded project kept its old graph identity');
    assert.strictEqual(newerAfter.dependencyFingerprint, newerBefore.dependencyFingerprint,
      'an upgrade of another project changed this document\'s graph identity');
    const loaded = { upgraded: await loadedSuite(api, second) };
    assert.deepStrictEqual(loaded, { upgraded: '25.2' }, 'the upgraded project still renders the old suite');
    assert.strictEqual(api.openDesignerState(uri)?.designerText, dirtyText);
    assert.strictEqual(api.openDesignerState(uri)?.dirty, true);
    assert.strictEqual(fs.readFileSync(designerPath, 'utf8'), afterColumns, 'the upgrade wrote the unsaved buffer');
    await history(api, uri, 'undo', afterColumns);
    await waitFor(() => api.openDesignerState(uri)?.dirty === false, () => 'Undo did not return to the saved state');
    // The coordinated build releases every .NET Framework worker so the build can overwrite outputs; what is scoped to
    // the upgraded project is the graph identity, which the other document keeps along with its buffer and history.
    observations.upgrade = { newerBefore, newerAfter, olderBefore, olderAfter, loaded,
      buildRecycledUnaffectedWorker: newerBefore.pid !== newerAfter.pid };
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
  });

  await scenario('R30-13-engine-usage-recorded', async () => {
    // The safe report the user copies names the engine this workspace used, with no path or project name.
    await vscode.env.clipboard.writeText('');
    await vscode.commands.executeCommand('winformsDesigner.copySafeDiagnostics');
    const report = await vscode.env.clipboard.readText();
    const line = report.split('\n').find(candidate => candidate.startsWith('- This workspace: '));
    assert.ok(line, 'the safe diagnostics report has no workspace engine usage line');
    assert.match(line, /net48 \(last used \d{4}-\d{2}-\d{2}\)/);
    assert.ok(!report.includes(root), 'the safe diagnostics report contains the workspace path');
    observations.engineUsage = line;
  });

  assert.strictEqual(scenarios.length, expectedScenarioCount);
  console.log(`Release 2.4 vendor acceptance (${phase}): ${scenarios.length} scenarios passed.`);
}

async function runReturnLeg(api: Api, scenario: (id: string, body: () => Promise<void>) => Promise<void>,
  observations: Record<string, unknown>, uri: vscode.Uri, designerPath: string): Promise<void> {
  const written = fs.readFileSync(designerPath, 'utf8');
  let edited = '';
  await scenario('R25-07-return-open-visual-studio-source', async () => {
    await open(api, uri);
    assertInterpreted(api, uri);
    assert.strictEqual(api.openDesignerState(uri)?.designerText, written);
    // Visual Studio moved top-level controls; the preview places them where the source it wrote says, relative to
    // each other (the frame offset of the rendered window cancels out).
    const layout = api.openDesignerLayout(uri);
    const rendered = (id: string) => layout.find(control => control.id === id)?.x;
    const writtenLeft = (id: string) => {
      const match = new RegExp(`this\\.${id}\\.Location = new System\\.Drawing\\.Point\\((-?\\d+), (-?\\d+)\\);`).exec(written);
      assert.ok(match, `Visual Studio wrote no Location for ${id}`);
      return Number(match[1]);
    };
    for (const id of ['xtraTabControl1', 'simpleButtonOk']) {
      assert.strictEqual((rendered(id) ?? NaN) - (rendered('labelTitle') ?? NaN), writtenLeft(id) - writtenLeft('labelTitle'),
        `the preview does not place ${id} where Visual Studio wrote it: ${JSON.stringify(layout.map(control => [control.id, control.x]))}`);
    }
  });
  await scenario('R25-07-return-collections-survive', async () => {
    assert.deepStrictEqual((await api.listOpenDesignerTabPages(uri, 'xtraTabControl1')).pages, ['tabGrid', 'tabGeneral', 'xtraTabPage1']);
    assert.deepStrictEqual(columnsOf(await api.listOpenDesignerVendorGridColumns(uri, 'gridView1')),
      ['colCity|Town|City|true|120', 'colName|Name|Name|true|160', 'gridColumn1|Phone|Phone|true|90']);
  });
  await scenario('R25-07-return-edit-save-build', async () => {
    await api.editOpenDesignerProperty(uri, 'labelTitle', 'Text', 'System.String', false, 'Round trip');
    await waitFor(() => api.openDesignerState(uri)?.designerText.includes('"Round trip"') === true,
      () => api.openDesignerState(uri)?.designerText);
    edited = api.openDesignerState(uri)!.designerText;
    const diff = changedLines(written, edited);
    assert.strictEqual(diff.added.length, 1, JSON.stringify(diff));
    assert.strictEqual(diff.removed.length, 1, JSON.stringify(diff));
    assert.match(diff.added[0], /this\.labelTitle\.Text = "Round trip";/);
    await save(api, uri, designerPath);
    const exit = await runBuild();
    assert.strictEqual(exit, 0, 'the form edited after Visual Studio did not build');
    observations.returnLeg = { writtenSha256: digest(written), editedSha256: digest(edited) };
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
  });
}
