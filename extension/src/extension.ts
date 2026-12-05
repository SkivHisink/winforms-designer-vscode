import * as vscode from 'vscode';
import * as path from 'path';
import * as fs from 'fs';
import * as os from 'os';
import { randomUUID } from 'node:crypto';
import {
  EngineBackedV2WorkerSupervisor,
  EngineHandle,
  createEngineBackedV2WorkerSupervisor,
  getCapabilities,
  ping,
  recordV2EngineProbeCrash,
  releaseAllCompiledAssemblies,
  releaseCompiledAssembly,
  resolveAssembly,
  startEngine,
  ComponentDesc,
  DesignerAdornerHitResult,
  HostedDesignerProbeResult,
  HostedServiceKernelProductResult,
  BindingItem,
  BindingItems,
  ColumnItem,
  VendorGridColumnItem,
  ToolStripItemModel,
  DataSourcesResult,
  DataSourceGenerationResult,
} from './engineClient';
import {
  WinFormsDesignerProvider,
  DesignerPanelViewProvider,
  DesignerHub,
  hasDesignerSibling,
  canOpenDesigner,
  resolveOpenTarget,
  resolveDesignerFile,
  EngineKind,
  HighDpiQuickFixPreviewResult,
} from './designerEditor';
import { resolveFrameworkOutput } from './csprojRef';
import { currentLang, setLocale, t } from './i18n';
import { EngineRecoveryPolicy } from './engineRecovery';
import { EngineRegistry } from './engineRegistry';
import { EngineExitReason, latestEngineExit, terminateEngineProcess } from './engineLifecycle';
import { currentEngineRequestContext, engineOwnedByCurrentRequest, engineRequestScopeActive, engineWorkerKey, retainEngineForCurrentRequest } from './engineRequestContext';
import { EngineAdmissionGate } from './engineAdmission';
import { refreshControlSourceStatus } from './controlSourceStatus';
import { SharedEngineStartup, confirmEngineStartupExit } from './engineStartup';
import { BUILD_TASK_ACTIVE, EngineRequestAudit, EngineTransportState, productRequestOutcomes, selectEngineForBudgetRecycle } from './engineTransport';
import { isBuildOrTestTask, taskCoordinationKey } from './taskCoordination';
import { BuildWriteOrigin, classifyOutputEvent, ExternalBuildRelease, intermediateDirCandidates, isAssemblyWrite, OutputFileStamp } from './externalBuild';
import { formSiblingsToDelete } from './formSiblings';
import { shouldSuppressAutoOpen } from './autoOpen';
import {
  createScaffoldPlan,
  detectUsingPlacement,
  normalizeScaffoldTypeName,
  resolveScaffoldProject,
  ScaffoldError,
  ScaffoldErrorCode,
  ScaffoldKind,
  suggestScaffoldTypeName,
} from './scaffolding';
import { atomicCreateLocalFile, atomicWriteLocalFile } from './atomicFile';
import { assertLocalArtifactPath } from './localArtifactPath';
import { sha256Hex } from './documentStore';
import { DesignerResourceTransactionTarget, runDesignerResourceTransaction } from './resourceTransactionCoordinator';
import { recoverPendingTransactions } from './transactionRecovery';
import { planRemoveFormMembership, resolveFormMembershipProject } from './formProjectMembership';
import {
  V2AdapterManifestProductStatus,
  V2AdapterManifestRegistry,
} from './v2AdapterManifestRegistry';
import { buildDesignerDiagnosticBundle, createDesignerDiagnostic, DesignerDiagnostic, engineInstallationDiagnosticCode } from './designerDiagnostics';
import { FormStatusLabels, FormStatusSnapshot, showFormStatusView } from './formStatusView';
import { invalidateProjectCompatibilityCache } from './projectCompatibility';
import { classifyToolboxRequest } from './toolboxRequest';
import type { HostMutationRecord, HostMutationResult } from './mutationOperation';
import { hostMutationAdmissionFrozen, onRollbackPreparationInvalidated, rollbackInvalidationEpoch, ROLLBACK_PREPARED, setHostMutationAdmissionFrozen, settleAllHostMutations, trackHostMutation } from './mutationOperation';
import { prepareRollback, RollbackPreparationResult } from './rollbackPreparation';
import { registerAdapterCommands } from './adapterCommands';

export interface ScaffoldCommandOptions {
  /** Optional non-interactive type name. Explorer calls omit this and keep the normal VS-style prompt. */
  name?: string;
}

export interface ScaffoldCommandResult {
  status: 'created' | 'cancelled' | 'refused';
  kind: ScaffoldKind;
  typeName?: string;
  createdFiles?: readonly string[];
  projectUpdated?: boolean;
  errorCode?: ScaffoldErrorCode;
}

export interface ExtensionHostTestApi {
  selectOpenDesignerProjectContext(source: vscode.Uri, projectPath: string | null): Promise<boolean>;
  openDesignerOwnerEventSourcePaths(source: vscode.Uri): Promise<readonly string[]>;
  adapterManifestRegistryState(): readonly V2AdapterManifestProductStatus[];
  refreshAdapterManifests(): Promise<readonly V2AdapterManifestProductStatus[]>;
  engineLifecycleState(): {
    openDesignerSessions: number;
    mappedEngines: readonly { kind: EngineKind; pid: number; running: boolean }[];
    liveProcessPids: readonly number[];
    idleRecycleScheduled: boolean;
    idleRecycleInFlight: boolean;
    idleRecycleBudgetMs: number;
  };
  /** Test timing only: the next real last-session-close timer uses this bounded delay instead of the product budget. */
  armNextIdleEngineRecycle(delayMs: number): void;
  /** Test trigger only: terminate the actual mapped product worker so Extension Host E2E can observe normal recovery. */
  crashMappedEngineForRecoveryTest(kind: EngineKind, expectedPid?: number): { pid: number; signaled: boolean };
  productWorkerState(): readonly EngineTransportState[];
  productRequestOutcomes(): readonly EngineRequestAudit[];
  delayNextProductReplyForTest(kind: EngineKind, delayMs: number): void;
  saveOpenDesigner(source: vscode.Uri): Promise<void>;
  saveOpenDesignerAs(source: vscode.Uri, destination: vscode.Uri): Promise<void>;
  openDesignerState(source: vscode.Uri): {
    dirty: boolean;
    designerFile: string | null;
    designerText: string;
    /** Bumped by every text mutation — a deterministic "the native history callback ran on this document" signal. */
    revision: number;
    /** VS Code considers this designer's panel the active editor, the object custom-editor Undo/Redo routing uses. */
    panelActive: boolean;
    renderReady: boolean;
    recoveryConflictOffered: boolean;
    engineKind: EngineKind | null; net48RenderMode: 'interpreted' | 'interpretedPartial' | 'compiledFallback' | 'compiled' | null;
    ownerDiagnosticCode: string | null;
    ownerTypeName: string | null;
    ownerProjectPath: string | null;
    ownerAssemblyPath: string | null;
    ownerPaths: readonly string[];
    renderFailureCause: string | null;
    renderFailureMessage: string | null;
    supportFailureCode: string | null;
    lastPropertyPersistenceLane: 'ownedRegion' | 'sourceFirst' | null;
    lastNet48PropertyEditTelemetry: {
      plannerMs: number;
      commitMs: number;
      reconcileMs: number;
      liveMs: number;
      snapshotComponentId: string | null;
      componentInSnapshot: boolean;
      propertiesReconciled: boolean;
      trailingPropertiesMs: number;
    } | null;
    lastModernPropertyEditTelemetry: {
      plannerMs: number;
      commitMs: number;
      reconcileMs: number;
      retainedApplied: boolean;
      trailingPropertiesMs: number;
    } | null;
    lastFullRenderTelemetry: {
      modelMs: number;
      captureMs: number;
      previewMs: number;
      reconciliationMs: number;
      totalMeasuredMs: number;
      displayDpr: number;
      captureScale: 1 | 2;
      controlCount: number;
    } | null;
    lastHostedDesignerProbe: HostedDesignerProbeResult | null;
    lastHostedServiceKernelResult: HostedServiceKernelProductResult | null;
    renderGeneration: number;
    currentId: string;
    currentSelectionIds: readonly string[];
    controls: readonly { id: string; parentId?: string | null; ownership?: 'root' | 'currentSource' | 'inherited' | 'unresolved'; editable?: boolean }[];
    tray: readonly { id: string; name: string; type: string; isStrip?: boolean }[];
    selectedPropertyComponent: {
      id: string;
      name: string;
      type: string;
      properties: readonly { name: string; value: string | null }[];
    } | null;
  } | undefined;
  /** Full metadata most recently published to the real Properties panel for the current selection/revision. */
  openDesignerProperties(source: vscode.Uri): ComponentDesc | null | undefined;
  listOpenDesignerBindings(source: vscode.Uri, id: string): Promise<BindingItems>;
  setOpenDesignerBindings(source: vscode.Uri, id: string, bindings: BindingItem[]): Promise<boolean>;
  listOpenDesignerDataSources(source: vscode.Uri): Promise<DataSourcesResult>;
  generateOpenDesignerDataSource(
    source: vscode.Uri,
    schemaKey: string,
    mode: 'detail' | 'grid',
    parentId: string,
    x: number,
    y: number,
    includeNavigator: boolean,
    existingBindingSourceId: string | null,
    existingGridId: string | null,
  ): Promise<DataSourceGenerationResult>;
  setOpenDesignerProjectImageResource(source: vscode.Uri, id: string, propertyName: string,
    accessor: string): Promise<boolean>;
  tryOpenDesignerProjectImageResource(source: vscode.Uri, id: string, propertyName: string,
    accessor: string): Promise<{ applied: boolean; refusalCode: string | null; reason: string | null }>;
  importOpenDesignerLocalImage(source: vscode.Uri, id: string, propertyName: string,
    propertyType: string, image: vscode.Uri): Promise<boolean>;
  importOpenDesignerLocalImageWithJournalInterleave(source: vscode.Uri, id: string, propertyName: string,
    propertyType: string, image: vscode.Uri, interleave: () => Promise<void>): Promise<boolean>;
  setOpenDesignerImageListImages(source: vscode.Uri, id: string,
    images: readonly { image: vscode.Uri; key?: string }[]): Promise<boolean>;
  setOpenDesignerImageListWithPostconditionFailure(source: vscode.Uri, id: string,
    images: readonly { image: vscode.Uri; key?: string }[]): Promise<{
      applied: boolean;
      failureObserved: boolean;
      refusalCode: 'POSTCONDITION_FAILED_ROLLED_BACK' | null;
    }>;
  setOpenDesignerLocalizationCulture(source: vscode.Uri, culture: string): Promise<boolean>;
  openDesignerLayout(source: vscode.Uri): readonly {
    id: string; type: string; parentId: string | null; x: number; y: number; width: number; height: number;
    clientX?: number; clientY?: number; tableColumnWidths?: number[]; tableRowHeights?: number[]; flowDirection?: string;
  }[];
  moveOpenDesignerGroup(source: vscode.Uri, ids: readonly string[], dx: number, dy: number): Promise<void>;
  alignOpenDesignerControls(
    source: vscode.Uri,
    edits: readonly { id: string; dx: number; dy: number }[],
  ): Promise<void>;
  centerOpenDesignerControls(source: vscode.Uri, axis: 'h' | 'v', ids: readonly string[]): Promise<void>;
  resizeOpenDesignerControls(
    source: vscode.Uri,
    sizeEdits: readonly { id: string; width: number; height: number }[],
  ): Promise<void>;
  resizeOpenDesignerControl(source: vscode.Uri, id: string, width: number, height: number): Promise<void>;
  editOpenDesignerProperty(
    source: vscode.Uri,
    id: string,
    propertyName: string,
    propertyType: string,
    isEnum: boolean,
    value: string,
  ): Promise<void>;
  editOpenDesignerPropertyWithOperation(source: vscode.Uri, id: string, propertyName: string,
    propertyType: string, isEnum: boolean, value: string, operationId: string): Promise<HostMutationResult>;
  observeOpenDesignerOperation(source: vscode.Uri, operationId: string): HostMutationRecord | undefined;
  runOpenDesignerOperation(source: vscode.Uri, operationId: string,
    intent: Parameters<WinFormsDesignerProvider['runOpenDocumentOperation']>[2]): Promise<HostMutationResult>;
  editOpenDesignerColorUiTypeEditor(
    source: vscode.Uri,
    id: string,
    propertyName: string,
    outcome: 'apply-blue' | 'dismiss',
  ): Promise<{
      applied: boolean;
      dismissed: boolean;
      resultConsumed: boolean;
      editorType: string | null;
      refusalCode: 'CANCELLED' | null;
    }>;
  editOpenDesignerCertifiedVendorUiTypeEditor(
    source: vscode.Uri,
    id: string,
    propertyName: string,
  ): Promise<{
      applied: boolean;
      brokerApplied: boolean;
      dismissed: boolean;
      ok: boolean;
      errorCode: string | null;
      invariantValue: string | null;
      editorType: string | null;
      assemblyPath: string | null;
      assemblySha256: string | null;
      certificationId: string | null;
    }>;
  editOpenDesignerCertifiedVendorCollectionEditor(
    source: vscode.Uri,
    id: string,
    propertyName: string,
    tamperOutsideOwnedComponent: boolean,
  ): Promise<{
      applied: boolean;
      brokerApplied: boolean;
      dismissed: boolean;
      ok: boolean;
      errorCode: string | null;
      collectionItems: string[];
      editorType: string | null;
      assemblyPath: string | null;
      assemblySha256: string | null;
      certificationId: string | null;
      persistenceLane: 'ownedRegion' | 'sourceFirst' | null;
      refusalReason: string | null;
    }>;
  editOpenDesignerActionProperty(
    source: vscode.Uri,
    id: string,
    displayName: string,
    value: string,
  ): Promise<{
      applied: boolean;
      displayName: string | null;
      category: string | null;
      propertyName: string | null;
      propertyType: string | null;
    }>;
  hitOpenDesignerAdorner(
    source: vscode.Uri,
    id: string,
    adornerId: string,
    x: number,
    y: number,
  ): Promise<DesignerAdornerHitResult>;
  editOpenDesignerPropertyWithResourceInterleave(
    source: vscode.Uri,
    id: string,
    propertyName: string,
    propertyType: string,
    isEnum: boolean,
    value: string,
    interleave: () => Promise<void>,
  ): Promise<boolean>;
  reparentOpenDesignerControl(source: vscode.Uri, id: string, parentId: string): Promise<string | null>;
  addOpenDesignerControl(source: vscode.Uri, controlType: string, parentId: string,
    x?: number, y?: number, width?: number, height?: number): Promise<void>;
  removeOpenDesignerControl(source: vscode.Uri, id: string): Promise<number>;
  renameOpenDesignerControl(source: vscode.Uri, id: string, newName: string): Promise<void>;
  selectOpenDesignerControl(source: vscode.Uri, id: string): Promise<void>;
  probeOpenDesignerHostedDesigner(source: vscode.Uri, id: string): Promise<HostedDesignerProbeResult>;
  invokeOpenDesignerHostedServiceAction(
    source: vscode.Uri,
    id: string,
    commandId: string,
    certificationId: string,
  ): Promise<HostedServiceKernelProductResult>;
  rerenderOpenDesigner(source: vscode.Uri): Promise<void>;
  setOpenDesignerDpi(source: vscode.Uri, displayDpr: number): Promise<void>;
  sendOpenDesignerCanvasInput(
    source: vscode.Uri,
    kind: 'pick' | 'nudge',
    id: string,
    generation: number,
  ): Promise<{ accepted: boolean; refusalCode: 'STALE_CANVAS' | null; renderGeneration: number }>;
  moveOpenDesignerLayoutChild(source: vscode.Uri, id: string, dropX: number, dropY: number): Promise<boolean>;
  listOpenDesignerColumns(source: vscode.Uri, id: string): Promise<{
    ok: boolean;
    columns: ColumnItem[];
    reason: string;
  }>;
  setOpenDesignerColumns(source: vscode.Uri, id: string, columns: ColumnItem[]): Promise<boolean>;
  listOpenDesignerTabPages(source: vscode.Uri, hostId: string): Promise<{
    ok: boolean;
    pages: string[];
    reason: string;
  }>;
  setOpenDesignerTabPages(source: vscode.Uri, hostId: string, pageIds: string[]): Promise<boolean>;
  addOpenDesignerTabPage(source: vscode.Uri, hostId: string): Promise<string | null>;
  listOpenDesignerVendorGridColumns(source: vscode.Uri, id: string): Promise<{
    ok: boolean;
    columns: VendorGridColumnItem[];
    reason: string;
  }>;
  setOpenDesignerVendorGridColumns(source: vscode.Uri, id: string, columns: VendorGridColumnItem[]): Promise<boolean>;
  listOpenDesignerToolStripItems(source: vscode.Uri, id: string): Promise<{
    ok: boolean;
    items: ToolStripItemModel[];
    reason: string;
  }>;
  setOpenDesignerToolStripItems(source: vscode.Uri, id: string, items: ToolStripItemModel[]): Promise<boolean>;
  moveOpenDesignerToolStripItem(
    source: vscode.Uri,
    hostId: string,
    itemId: string,
    targetParentItemId: string | null,
    targetIndex: number,
  ): Promise<{ applied: boolean; reason: string | null }>;
  copyOpenDesignerControls(source: vscode.Uri, ids: readonly string[]): Promise<void>;
  pasteOpenDesignerControls(source: vscode.Uri, targetId?: string): Promise<void>;
  setOpenDesignerHandler(source: vscode.Uri, id: string, eventName: string, handlerName: string): Promise<void>;
  setOpenDesignerHandlerWithInterleave(
    source: vscode.Uri,
    id: string,
    eventName: string,
    handlerName: string,
    interleave: () => Promise<void>,
  ): Promise<void>;
  createOpenDesignerHandler(source: vscode.Uri, id: string, eventName: string): Promise<void>;
  createOpenDesignerHandlerWithInterleave(
    source: vscode.Uri,
    id: string,
    eventName: string,
    interleave: () => Promise<void>,
  ): Promise<void>;
  createOpenDesignerDefaultHandler(source: vscode.Uri, id: string): Promise<void>;
  focusOpenDesigner(source: vscode.Uri): Promise<void>;
  runOpenDesignerResourceRace(
    source: vscode.Uri,
    kind: 'journaled' | 'ordinary',
    resource: vscode.Uri,
    interleave: () => Promise<void>,
  ): Promise<boolean>;
  makeOpenDesignerLocalizableWithJournalFailure(
    source: vscode.Uri,
    state: 'applied' | 'undoRegistered' | 'committed',
  ): Promise<{ result: boolean; failureObserved: boolean }>;
  addScaffoldWithInjectedWriteFailure(
    kind: ScaffoldKind,
    resource: vscode.Uri,
    name: string,
    failWriteFileName: string,
  ): Promise<ScaffoldCommandResult>;
}

// Two engine processes, started lazily and keyed by kind: 'modern' (the default WinForms/Roslyn engine) and
// 'net48' (the .NET Framework compiled-render engine for DevExpress/Framework projects). A form routes to one
// by the runtime of its resolved control assembly (see DesignerSession.engineKind).
const engines = new EngineRegistry<EngineHandle>();
const engineStarts = new EngineRegistry<SharedEngineStartup<EngineHandle>>();
const engineAdmission = new EngineAdmissionGate();
// Every child spawned via startEngine that has NOT yet exited — registered at spawn (onSpawn), before it becomes an
// EngineHandle, and self-removed on 'exit'. A start can sit in its ≤10s pipe-connect wait when the host deactivates;
// deactivate() only disposes handles already in `engines`, so without this a still-connecting child would outlive the
// host still pinning the user's dll. Reuses EngineHandle's ChildProcess type — no new import.
const liveProcs = new Set<EngineHandle['process']>();
const engineRecovery = new EngineRecoveryPolicy();
const v2WorkerRecovery = new EngineRecoveryPolicy();
let v2WorkerSupervisor: EngineBackedV2WorkerSupervisor | undefined;
interface EngineHealth {
  starts: number;
  lastStartupMs?: number;
  lastStartedAt?: string;
  lastExit?: string;
}
const engineHealth = new Map<EngineKind, EngineHealth>();
/** Observed workspace task only: do not attribute success to the active form or its current assembly. */
let lastSuccessfulWorkspaceBuild: string | undefined;
const coordinatedTasks = new Map<vscode.TaskExecution, Promise<boolean>>();
const preReleasedTaskKeys = new Map<string, number>();
let shuttingDown = false;
/** VS-like worker residency: keep a warm worker briefly, then return every child/process handle after the last form closes. */
const ENGINE_IDLE_RECYCLE_MS = 30_000;
let idleEngineRecycleTimer: ReturnType<typeof setTimeout> | undefined;
let idleEngineRecycleInFlight: Promise<number> | null = null;
let nextIdleEngineRecycleDelayForTest: number | undefined;
let output: vscode.OutputChannel;
const pendingDeleteProjectSaves = new Map<string, { projectPath: string; expectedText: string; expiresAt: number }>();

/** Read-only documents backing the High-DPI advisor diff. Unlike untitled editors these snapshots can never become
 * dirty or enter hot exit. Keep a bounded recent set so repeated previews cannot grow the Extension Host forever. */
class HighDpiAdvisorContentProvider implements vscode.TextDocumentContentProvider {
  static readonly scheme = 'winforms-designer-advisor';
  private readonly snapshots = new Map<string, string>();
  private nextId = 0;

  provideTextDocumentContent(uri: vscode.Uri): string {
    return this.snapshots.get(uri.toString()) ?? '';
  }

  addPreview(designerFile: string, before: string, after: string): {
    original: vscode.Uri;
    modified: vscode.Uri;
  } {
    const id = ++this.nextId;
    const fileName = path.basename(designerFile).replace(/[^A-Za-z0-9._-]/g, '_');
    const original = vscode.Uri.from({
      scheme: HighDpiAdvisorContentProvider.scheme,
      path: `/high-dpi/${id}/before/${fileName}`,
    });
    const modified = vscode.Uri.from({
      scheme: HighDpiAdvisorContentProvider.scheme,
      path: `/high-dpi/${id}/after/${fileName}`,
    });
    this.snapshots.set(original.toString(), before);
    this.snapshots.set(modified.toString(), after);
    while (this.snapshots.size > 64) {
      const oldest = this.snapshots.keys().next().value as string | undefined;
      if (!oldest) break;
      this.snapshots.delete(oldest);
    }
    return { original, modified };
  }
}

/** Files the user explicitly chose to view as code — auto-open must not re-hijack them into the designer. */
const codeIntent = new Set<string>();
/** Re-entrancy guard while an auto-open's openWith is in flight. */
const autoOpening = new Set<string>();
/**
 * Files we've already auto-redirected to the designer once this open-lifecycle. After that, seeing the
 * file in a TEXT editor again means the user deliberately reopened it as code (e.g. native "Reopen
 * Editor With… → Text Editor"), so we respect it instead of fighting back into the designer. Cleared
 * when the file is genuinely closed (no designer tab left), so a later fresh open auto-opens again.
 */
const autoOpenedOnce = new Set<string>();

/** The active extension context — backs the per-form control-source overrides (workspaceState) so
 *  `getAssemblyOverride` (a free function) can read them without threading context everywhere. */
let extContext: vscode.ExtensionContext | undefined;
/** Status bar item showing the active designer's control source; click → select a project/assembly. */
let controlStatus: vscode.StatusBarItem | undefined;

/** Per-form explicit control-assembly choices, keyed by the .Designer.cs path (case-insensitive on Windows). */
function controlSourceMap(): Record<string, string> {
  return extContext?.workspaceState.get<Record<string, string>>('controlSources', {}) ?? {};
}
function csKey(file: string): string { return process.platform === 'win32' ? file.toLowerCase() : file; }
/** The user's explicit control assembly for a form, or undefined (auto). A stale (deleted) path is ignored. */
function getControlSource(file: string): string | undefined {
  const p = controlSourceMap()[csKey(file)];
  return p && fs.existsSync(p) ? p : undefined;
}
async function setControlSource(file: string, dll: string | undefined): Promise<void> {
  const m = { ...controlSourceMap() };
  if (dll) m[csKey(file)] = dll; else delete m[csKey(file)];
  await extContext?.workspaceState.update('controlSources', m);
}

/** Reflect the active designer's control source in the status bar (explicit override, or the auto-resolved dll). */
function updateControlStatus(): void {
  refreshControlSourceStatus(controlStatus, DesignerHub.instance.activeSession ?? undefined, getControlSource, t);
}

export async function activate(context: vscode.ExtensionContext): Promise<ExtensionHostTestApi | undefined> {
  output = vscode.window.createOutputChannel('WinForms Designer');
  context.subscriptions.push(output);
  extContext = context;
  const adapterManifestRegistry = new V2AdapterManifestRegistry(
    String(context.extension.packageJSON.version ?? '0.0.0'),
    output,
  );
  context.subscriptions.push(
    adapterManifestRegistry,
    vscode.commands.registerCommand(
      'winformsDesigner.refreshAdapterManifests',
      () => adapterManifestRegistry.refresh(),
    ),
  );
  await adapterManifestRegistry.refresh();
  v2WorkerSupervisor = createEngineBackedV2WorkerSupervisor(
    (kind) => getEngine(context, kind),
    {
      sessionId: `extension:${process.pid}:${Date.now()}`,
      buildId: `extension-${String(context.extension.packageJSON.version ?? 'dev').replace(/[^A-Za-z0-9._:-]+/g, '-')}`,
      recoveryPolicy: v2WorkerRecovery,
    },
  );

  // Resolve the UI language from the `winformsDesigner.language` setting (default English). It is driven
  // ONLY by the setting — it never auto-follows the VS Code display language. Refreshed on config change below.
  setLocale();

  // Recover durable multi-file edits before any custom document can open. A process can die after replacing one
  // target but before recording it in appliedTargets, so recovery compares every target with the exact before/after
  // byte images in the journal. Conflicting files are retained for manual resolution and are never overwritten.
  if (['file', 'vscode-userdata'].includes(context.globalStorageUri.scheme)
    && path.isAbsolute(context.globalStorageUri.fsPath)) {
    const recovered = await recoverPendingTransactions(context.globalStorageUri.fsPath, {
      log: (message) => output.appendLine(message),
    });
    if (recovered.rolledBack > 0) {
      output.appendLine(`[transaction recovery] restored ${recovered.rolledBack} interrupted transaction(s)`);
    }
    const manualCount = recovered.manual + recovered.corrupt;
    if (manualCount > 0) {
      void vscode.window.showErrorMessage(t('host.transactionRecovery.manual', { count: manualCount }));
    }
  }

  // Persist toolbox additions/removals/custom tabs in workspace state. The reflection cache remains global because
  // it is keyed by absolute assembly path plus file metadata and is safe to reuse across workspaces.
  await DesignerHub.instance.initState(context.globalState, context.workspaceState);

  const compatibilityWatcher = vscode.workspace.createFileSystemWatcher('**/*.{csproj,props,targets,dll,exe,deps.json}');
  context.subscriptions.push(
    compatibilityWatcher,
    compatibilityWatcher.onDidCreate(() => invalidateProjectCompatibilityCache()),
    compatibilityWatcher.onDidChange(() => invalidateProjectCompatibilityCache()),
    compatibilityWatcher.onDidDelete(() => invalidateProjectCompatibilityCache()),
  );

  // 1.0.0 — teach the hub how to hand a .NET Framework build output back, so the LAST designer using one releases
  // it on close (the engine holds the user's dlls open until then; see releaseNet48Output). The engines live here,
  // so the doer does too — the hub only owns the refcount.
  DesignerHub.instance.setNet48Release(releaseNet48Output);
  DesignerHub.instance.setNet48RunningProbe(() => {
    const eng = engines.get('net48');
    return !!eng && !shuttingDown && eng.process.exitCode == null && eng.process.signalCode == null;
  });
  context.subscriptions.push(DesignerHub.instance.onDidChangeSessionCount((count) => {
    if (count === 0) scheduleIdleEngineRecycle();
    else cancelIdleEngineRecycle();
  }));

  // The unified VS-style designer: a custom editor on *.cs (the sibling .Designer.cs gate is enforced at
  // resolve time). priority "option" keeps the C# text editor the default; the designer opens via
  // auto-open below, the "Open Designer" action, or "Reopen Editor With…".
  const designerProvider = new WinFormsDesignerProvider(
    context,
    (kind?: EngineKind) => getEngine(context, kind),
    getAssemblyOverride,
    output,
    doViewCode,
    (file, dll) => setControlSource(file, dll),
  );
  registerAdapterCommands(context, designerProvider, output);
  const highDpiAdvisorDocuments = new HighDpiAdvisorContentProvider();
  context.subscriptions.push(
    vscode.workspace.registerTextDocumentContentProvider(
      HighDpiAdvisorContentProvider.scheme,
      highDpiAdvisorDocuments,
    ),
    vscode.window.registerCustomEditorProvider(
      WinFormsDesignerProvider.viewType,
      designerProvider,
      { webviewOptions: { retainContextWhenHidden: true }, supportsMultipleEditorsPerDocument: false },
    ),
  );

  // The Properties + Toolbox live in ONE native, dockable VS Code WebviewView (in the "WinForms Designer"
  // view container), switched by a bottom tab strip. It mirrors whichever designer editor is focused.
  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(
      DesignerPanelViewProvider.viewType, new DesignerPanelViewProvider(context.extensionUri),
      { webviewOptions: { retainContextWhenHidden: true } },
    ),
  );

  // F4 (VS-style): reveal the designer panel and switch it to the Properties tab for the current selection.
  context.subscriptions.push(
    vscode.commands.registerCommand('winformsDesigner.showProperties', async () => {
      await vscode.commands.executeCommand('winformsDesigner.panel.focus');
      DesignerHub.instance.toPanel({ type: 'showTab', tab: 'props' });
    }),
  );

  // "Open Designer" for the active file. Works from a form .cs AND from a .Designer.cs (opens the
  // designer on the partner .cs) so the action is there however the user got to the file.
  context.subscriptions.push(
    vscode.commands.registerCommand('winformsDesigner.open', () => {
      const uri = vscode.window.activeTextEditor?.document.uri ?? activeCustomEditorUri();
      const target = uri ? resolveOpenTarget(uri.fsPath) : null;
      if (!target) {
        vscode.window.showErrorMessage(t('host.notify.openDesigner.noForm'));
        return;
      }
      const targetUri = vscode.Uri.file(target);
      const k = normalize(target);
      codeIntent.delete(k);
      autoOpenedOnce.add(k); // explicit open counts as the one auto-open, so a later switch to text is respected
      void vscode.commands.executeCommand('vscode.openWith', targetUri, WinFormsDesignerProvider.viewType);
    }),
  );

  // "View Code": open the form's .cs as a plain text editor (and suppress auto-open for it).
  context.subscriptions.push(
    vscode.commands.registerCommand('winformsDesigner.viewCode', () => {
      const uri = activeCustomEditorUri() ?? vscode.window.activeTextEditor?.document.uri;
      if (uri) doViewCode(uri);
    }),
  );

  // VS-style advisor quick fix: build an exact source proposal through the normal safe planner, show it in a
  // read-only diff, then apply that SAME revision-bound proposal through the normal CustomDocument commit funnel.
  // Preview is mutation-free; Apply creates one native Undo/Redo unit and refuses if the baseline went stale.
  context.subscriptions.push(
    vscode.commands.registerCommand('winformsDesigner.previewHighDpiQuickFix', async () => {
      const session = DesignerHub.instance.activeSession;
      if (!session) {
        void vscode.window.showInformationMessage(t('advisor.highDpi.noActive'));
        return { status: 'notApplicable', reason: 'no active WinForms designer document' } as HighDpiQuickFixPreviewResult;
      }
      const preview = await session.previewHighDpiQuickFix();
      if (preview.status !== 'previewed') {
        output.appendLine(`[advisor] High-DPI quick fix ${preview.status}: ${preview.reason}`);
        const message = preview.status === 'refused'
          ? t('advisor.highDpi.refused')
          : t('advisor.highDpi.notApplicable');
        if (preview.status === 'refused') void vscode.window.showWarningMessage(message);
        else void vscode.window.showInformationMessage(message);
        return preview;
      }

      const documents = highDpiAdvisorDocuments.addPreview(
        preview.designerFile,
        preview.before,
        preview.after,
      );
      const title = t('advisor.highDpi.diffTitle', { file: path.basename(preview.designerFile) });
      await vscode.commands.executeCommand(
        'vscode.diff',
        documents.original,
        documents.modified,
        title,
        { preview: false },
      );
      const applyLabel = t('advisor.highDpi.apply');
      void vscode.window.showInformationMessage(t('advisor.highDpi.previewReady'), applyLabel).then(async (choice) => {
        if (choice !== applyLabel) return;
        const applied = await session.applyPendingHighDpiQuickFix();
        if (applied.status === 'applied') {
          void vscode.window.showInformationMessage(t('advisor.highDpi.applied'));
        } else {
          output.appendLine(`[advisor] High-DPI quick fix refused on Apply: ${applied.reason}`);
          void vscode.window.showWarningMessage(t('advisor.highDpi.refused'));
        }
      });
      return { ...preview, originalUri: documents.original, modifiedUri: documents.modified, title };
    }),
    // Non-contributed deterministic ingress used by Extension Host acceptance. It calls the exact same pending-plan
    // method as the notification button; normal users see only the contributed preview command.
    vscode.commands.registerCommand('winformsDesigner.applyPendingHighDpiQuickFix', async () => {
      const session = DesignerHub.instance.activeSession;
      return session
        ? session.applyPendingHighDpiQuickFix()
        : { status: 'refused', reason: 'no active WinForms designer document' };
    }),
  );

  // GitHub #4 — VS-style Explorer `Add` submenu. Each command resolves one unambiguous owning project, plans every
  // companion file before writing, and applies generated files plus any classic-project items through the v2 rollback
  // host. That prevents a failed Form/UserControl create from leaving only part of its Visual Studio template set.
  // Components are complete code components; the extension deliberately does
  // not advertise Visual Studio's separate non-visual ComponentDesigner surface, which it cannot render.
  const scaffoldCommands: readonly [string, ScaffoldKind][] = [
    ['winformsDesigner.addForm', 'form'],
    ['winformsDesigner.addUserControl', 'userControl'],
    ['winformsDesigner.addComponent', 'component'],
    ['winformsDesigner.addClass', 'class'],
  ];
  for (const [command, kind] of scaffoldCommands) {
    context.subscriptions.push(
      vscode.commands.registerCommand(
        command,
        (resource?: vscode.Uri, options?: ScaffoldCommandOptions) => addScaffoldFromExplorer(kind, resource, options),
      ),
    );
  }

  // Support commands capture the designer before opening another editor. Exports use structured safe facts only.
  context.subscriptions.push(
    vscode.commands.registerCommand('winformsDesigner.exportDiagnostics', () => exportDiagnostics(context, adapterManifestRegistry)),
    vscode.commands.registerCommand('winformsDesigner.copySafeDiagnostics', async (documentId?: unknown) => {
      if (documentId !== undefined && documentId !== DesignerHub.instance.activeSession?.documentUri.toString()) {
        void vscode.window.showWarningMessage(t('support.contextChanged'));
        return;
      }
      const report = await collectSafeDiagnosticReport(context, adapterManifestRegistry);
      await vscode.env.clipboard.writeText(report);
      void vscode.window.showInformationMessage(t('status.diagnosticsCopied'));
    }),
    vscode.commands.registerCommand('winformsDesigner.showFormStatus', () => openFormStatus(context, adapterManifestRegistry)),
    vscode.commands.registerCommand('winformsDesigner.showRecoveryTimeline', (uri?: vscode.Uri) => designerProvider.showRecoveryTimeline(uri)),
    vscode.commands.registerCommand('winformsDesigner.reloadDesignerFromDisk', async (uri?: vscode.Uri) => {
      try {
        const reloaded = await designerProvider.reloadDesignerFromDisk(uri);
        if (!reloaded) void vscode.window.showInformationMessage(t('host.recoveryTimeline.noDocument'));
        return reloaded;
      } catch {
        const review = t('host.recoveryTimeline.review');
        void vscode.window.showErrorMessage(t('host.recoveryHistory.failed'), review).then((selected) => {
          if (selected === review) void designerProvider.showRecoveryTimeline(uri);
        });
        return false;
      }
    }),
    ...(['undo', 'redo'] as const).map((direction) => vscode.commands.registerCommand(
      direction === 'undo' ? 'winformsDesigner.undoDesignerHistory' : 'winformsDesigner.redoDesignerHistory',
      async () => {
        const uri = DesignerHub.instance.activeSession?.documentUri;
        try { await designerProvider.handleDesignerHistoryKey(direction); }
        catch {
          const review = t('host.recoveryTimeline.review');
          void vscode.window.showErrorMessage(t('host.recoveryHistory.failed'), review).then((selected) => {
            if (selected === review) void designerProvider.showRecoveryTimeline(uri);
          });
        }
      },
    )),
    ...(['undo', 'redo'] as const).map((direction) => vscode.commands.registerCommand(
      direction === 'undo' ? 'winformsDesigner.undoRecoveredAction' : 'winformsDesigner.redoRecoveredAction',
      async (uri?: vscode.Uri) => {
        try {
          const applied = direction === 'undo' ? await designerProvider.undoRecoveredAction(uri)
            : await designerProvider.redoRecoveredAction(uri);
          if (!applied) void vscode.window.showInformationMessage(t('host.recoveryHistory.unavailable'));
          return applied;
        } catch {
          const review = t('host.recoveryTimeline.review');
          void vscode.window.showErrorMessage(t('host.recoveryHistory.failed'), review).then((selected) => {
            if (selected === review) void designerProvider.showRecoveryTimeline(uri);
          });
          return false;
        }
      },
    )),
    vscode.commands.registerCommand('winformsDesigner.rebuildToolboxCache', async () => {
      const session = DesignerHub.instance.activeSession;
      await DesignerHub.instance.clearToolboxMetadataCache();
      if (session) await session.refreshToolbox(true);
      void vscode.window.showInformationMessage(t('support.cacheRebuilt'));
    }),
    vscode.commands.registerCommand('winformsDesigner.refreshToolbox', async () => {
      const session = DesignerHub.instance.activeSession;
      if (!session) { void vscode.window.showInformationMessage(t('support.noActiveForm')); return; }
      await session.refreshToolbox(true);
      void vscode.window.showInformationMessage(t('support.toolboxRefreshed'));
    }),
    vscode.commands.registerCommand('winformsDesigner.requestToolboxItems', async (scope: unknown = 'net') => {
      const request = classifyToolboxRequest(scope);
      if (request.status === 'refused') {
        void vscode.window.showWarningMessage(scope === 'com' ? t('support.comUnsupported')
          : scope === 'wpf' ? t('support.wpfUnsupported') : t('diagnostics.reason.UNKNOWN_REASON'));
        return request;
      }
      const session = DesignerHub.instance.activeSession;
      if (!session) {
        void vscode.window.showInformationMessage(t('support.noActiveForm'));
        return { status: 'refused', reasonCode: 'NO_ACTIVE_FORM', message: t('support.noActiveForm') };
      }
      await session.openChooseItems();
      return request;
    }),
  );

  // "Select Control Assembly": point the active form at the project/assembly that builds its (custom) controls.
  // Reuses the engine's single-assembly override — the chosen dll's controls then populate the toolbox
  // (Project Controls) and render, exactly like an auto-resolved project. Persisted per form (workspaceState).
  context.subscriptions.push(
    vscode.commands.registerCommand('winformsDesigner.selectControlAssembly', () => selectControlAssembly(context)),
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('winformsDesigner.selectProjectContext',
      () => DesignerHub.instance.activeSession?.selectProjectContext()),
  );

  // v1.5.0 VS-style Language selector: neutral plus discovered/created culture-specific sibling .resx files.
  context.subscriptions.push(
    vscode.commands.registerCommand('winformsDesigner.selectLocalizationCulture',
      () => DesignerHub.instance.activeSession?.selectLocalizationCulture()),
  );

  // 0.11.0 ImageList editor — edit the selected ImageList's images (add/remove) on the active designer.
  context.subscriptions.push(
    vscode.commands.registerCommand('winformsDesigner.editImageListImages',
      () => DesignerHub.instance.activeSession?.editImageListImages()),
  );

  // 1.0.0 "Release .NET Framework Assembly (for Rebuild)": free the build output the net48 preview holds open, so
  // the user can rebuild WITHOUT closing the designer. Deliberately NOT in the commandPalette `when` list: unlike
  // its siblings (which act ON the focused designer), this one is needed exactly when the designer is NOT focused —
  // the user is at the terminal / build output staring at MSB3027. See releaseFrameworkAssemblies.
  context.subscriptions.push(
    vscode.commands.registerCommand('winformsDesigner.releaseAssembly', () => releaseFrameworkAssemblies()),
  );

  // Coordinated Build/Test commands provide a hard pre-start barrier: choose the existing VS Code task first, await
  // the net48 AppDomain release, then execute it. Ctrl+Shift+B is routed here while a designer is active; tasks started
  // elsewhere still use the earliest onDidStartTask best-effort hook registered below.
  context.subscriptions.push(
    vscode.commands.registerCommand('winformsDesigner.runBuildTask', () => runCoordinatedTask('build')),
    vscode.commands.registerCommand('winformsDesigner.runTestTask', () => runCoordinatedTask('test')),
  );

  // 1.0.1 "Stop the Designer Preview Engine": an immediate off switch for the resident engine process(es). They start
  // lazily, stay warm for bounded idle reuse, then recycle; this command lets the user shut them down immediately. Always in
  // the palette (no `when`) — it's needed precisely when no designer is focused. See stopPreviewEngines.
  // A native Undo/Redo or Revert during a prepared rollback cancels it (it cannot be refused): say so, and retire the
  // older Resume action, which no longer has a freeze to lift.
  onRollbackPreparationInvalidated(() => {
    rollbackGeneration++;
    output.appendLine('[rollback] preparation cancelled: a form changed through Undo, Redo or Revert');
    void vscode.window.showWarningMessage(t('host.rollback.cancelled'));
  });
  context.subscriptions.push({ dispose: () => onRollbackPreparationInvalidated(undefined) });
  context.subscriptions.push(
    vscode.commands.registerCommand('winformsDesigner.stopEngines', () => stopPreviewEngines()),
    vscode.commands.registerCommand('winformsDesigner.prepareRollback',
      (options?: { interactive?: boolean; acceptUnresolved?: boolean }) => prepareRollbackCommand(context, options)),
  );

  // 1.0.2 "Restart the Designer Preview Engine": one-click clean engine — stop the resident process(es) and reload the
  // active designer so a fresh engine comes straight back (a bare Stop only restarts on the next render). For a wedged
  // or stale engine. Always in the palette. See restartPreviewEngines.
  context.subscriptions.push(
    vscode.commands.registerCommand('winformsDesigner.restartEngines', () => restartPreviewEngines()),
  );

  // Status bar: show which assembly is providing controls for the focused form; click → change it.
  controlStatus = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 90);
  controlStatus.command = 'winformsDesigner.selectControlAssembly';
  context.subscriptions.push(controlStatus);
  context.subscriptions.push(DesignerHub.instance.onDidChangeActive(() => updateControlStatus()));
  updateControlStatus();

  // Keep the external-build watch in step with what the open designers actually pin. onDidChangeActive is the one
  // signal that already fires for every relevant transition: a designer opened/closed/focused, a render decided the
  // engine kind, or the control source changed (see DesignerHub.refreshStatus).
  context.subscriptions.push(DesignerHub.instance.onDidChangeActive(() => syncExternalBuildWatch()));
  context.subscriptions.push({ dispose: () => closeExternalBuildWatch() });
  syncExternalBuildWatch();

  // 1.0.0 — release the net48 build-output lock when VS Code loses OS focus, so a build started in an EXTERNAL
  // Visual Studio is not blocked by the open designer, and re-render on return if that build produced a new output.
  //
  // 1.2.x — OFF by default (`winformsDesigner.net48.releaseOnFocusLoss`). It charges every alt-tab for a case only
  // external-VS users have: releasing unloads the AppDomain, so the first edit after coming back — a drag, a
  // property change — waits for the whole assembly graph (a DevExpress one especially) to load again. Builds
  // started INSIDE VS Code already release the output themselves through the task coordination below, and
  // "Release .NET Framework Assembly (for Rebuild)" stays available for anything else.
  let blurReleaseTimer: ReturnType<typeof setTimeout> | undefined;
  let pendingBlurRelease: Promise<boolean> | undefined;
  const releaseOnFocusLoss = () =>
    vscode.workspace.getConfiguration('winformsDesigner').get<boolean>('net48.releaseOnFocusLoss', false);
  context.subscriptions.push(
    vscode.window.onDidChangeWindowState((st) => {
      if (!releaseOnFocusLoss()) return;
      if (!st.focused) {
        if (blurReleaseTimer || pendingBlurRelease) return; // already scheduled / released for this away-stint
        blurReleaseTimer = setTimeout(() => {
          blurReleaseTimer = undefined;
          pendingBlurRelease = autoReleaseNet48OnBlur();
        }, 500);
      } else {
        if (blurReleaseTimer) { clearTimeout(blurReleaseTimer); blurReleaseTimer = undefined; } // quick alt-tab: never really left
        const p = pendingBlurRelease;
        pendingBlurRelease = undefined;
        if (p) void p.then((released) => {
          if (!released) return;
          // The active preview's domain was unloaded while away; its picture may predate the user's rebuild. Re-render
          // it (only the active net48 preview — a no-op for anything else) so they see what they just built.
          const s = DesignerHub.instance.activeSession;
          if (!s?.isCompiledPreview) return;
          // Re-render unconditionally. A "did the output change?" shortcut was tempting — it was the churn fix before
          // this whole path became opt-in — but the main assembly's size+mtime cannot see a changed dependency, a
          // resource-only rebuild, a same-size copy with a preserved timestamp, or a build still running when the user
          // comes back. Guessing wrong leaves pre-build pixels on the canvas with no disclosure, so the conservative
          // render wins; the churn it used to cause is gone because the release itself no longer happens by default.
          void s.rerenderFromDoc();
        });
      }
    }),
  );

  // 1.1.0 — VS Code build/test coordination. onDidStartTask catches tasks launched by any extension/UI and immediately
  // makes every net48 canvas view-only while unloading its compiled domains. The contributed Build/Test commands add a
  // hard pre-start barrier; this lifecycle fallback cannot delay a task started by an unrelated command.
  // When the task ends, wait for that release barrier, invalidate the stale fallback by virtue of the unload, and
  // re-render every open net48 form from the new output. Manual Release/Stop/Restart remain recovery controls.
  context.subscriptions.push(
    vscode.tasks.onDidStartTask((event) => {
      const task = event.execution.task;
      if (!isBuildOrTestTask({
        groupId: task.group?.id,
        name: task.name,
        definitionType: typeof task.definition?.type === 'string' ? task.definition.type : undefined,
      })) return;
      // Track the task even when no .NET Framework preview exists yet: a form opened while it runs must not load
      // and pin the output the build is about to overwrite. Only the release itself depends on running workers.
      const key = taskCoordinationKey({
        groupId: task.group?.id,
        name: task.name,
        definitionType: typeof task.definition?.type === 'string' ? task.definition.type : undefined,
        source: task.source,
      });
      const preReleased = preReleasedTaskKeys.get(key) ?? 0;
      if (preReleased > 0) {
        if (preReleased === 1) preReleasedTaskKeys.delete(key);
        else preReleasedTaskKeys.set(key, preReleased - 1);
        coordinatedTasks.set(event.execution, Promise.resolve(true));
        return;
      }
      DesignerHub.instance.beginNet48Task(task.name);
      const release = releaseNet48ForTask(task.name);
      coordinatedTasks.set(event.execution, release);
    }),
    vscode.tasks.onDidEndTask((event) => {
      const release = coordinatedTasks.get(event.execution);
      if (!release) return;
      coordinatedTasks.delete(event.execution);
      void release.finally(() => DesignerHub.instance.endNet48Task());
    }),
    vscode.tasks.onDidEndTaskProcess((event) => {
      if (event.exitCode !== 0 || event.execution.task.group?.id !== vscode.TaskGroup.Build.id) return;
      lastSuccessfulWorkspaceBuild = new Date().toISOString();
      invalidateProjectCompatibilityCache();
    }),
  );

  // Deleting a form deletes the whole form (issue #3). `Form1.cs`, its generated `Form1.Designer.cs` and its
  // `Form1.resx` / `Form1.<culture>.resx` are one thing to the user — this extension even nests them under one row —
  // but nesting is display only, so deleting the form used to leave resources behind that no longer belong to
  // anything. Contributed to the SAME operation through onWillDeleteFiles, so it is one confirmation, one undo, and
  // it applies to whatever performs the delete (Explorer, a command, another extension) rather than to one gesture.
  context.subscriptions.push(
    vscode.workspace.onWillDeleteFiles((e) => {
      if (!deleteFormSiblings()) return;
      const covered = e.files.map((f) => f.fsPath);
      const edit = new vscode.WorkspaceEdit();
      let added = 0;
      const membershipFiles = new Map<string, { projectPath: string; files: Set<string> }>();
      for (const file of e.files) {
        // hasDesignerSibling is the "is this a form?" test the rest of the product uses: a .cs with a generated
        // partner. A plain class file has no nest, so nothing is ever taken with it.
        if (!hasDesignerSibling(file.fsPath)) continue;
        let entries: string[];
        try { entries = fs.readdirSync(path.dirname(file.fsPath)); } catch { continue; }
        const siblings = formSiblingsToDelete(file.fsPath, entries, covered);
        for (const sibling of siblings) {
          edit.deleteFile(vscode.Uri.file(sibling), { ignoreIfNotExists: true });
          covered.push(sibling);
          added++;
        }
        const workspace = vscode.workspace.getWorkspaceFolder(file);
        const membershipProject = workspace
          ? resolveFormMembershipProject(file.fsPath, workspace.uri.fsPath)
          : null;
        if (membershipProject) {
          const key = normalize(membershipProject);
          const bucket = membershipFiles.get(key) ?? { projectPath: membershipProject, files: new Set<string>() };
          bucket.files.add(file.fsPath);
          for (const sibling of siblings) bucket.files.add(sibling);
          membershipFiles.set(key, bucket);
        }
      }
      let projectEdits = 0;
      for (const bucket of membershipFiles.values()) {
        const projectUri = vscode.Uri.file(bucket.projectPath);
        const open = vscode.workspace.textDocuments.find(
          (document) => normalize(document.uri.fsPath) === normalize(bucket.projectPath),
        );
        let projectText: string;
        try {
          if (open) projectText = open.getText();
          else {
            const bytes = fs.readFileSync(bucket.projectPath);
            const bom = bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;
            projectText = bytes.subarray(bom ? 3 : 0).toString('utf8');
          }
        } catch (error) {
          output.appendLine(`[delete] project membership read failed: ${bucket.projectPath}: ${String(error)}`);
          continue;
        }
        let membershipEdit;
        try {
          membershipEdit = planRemoveFormMembership(bucket.projectPath, projectText, [...bucket.files]);
        } catch (error) {
          output.appendLine(`[delete] project membership update refused: ${bucket.projectPath}: ${String(error)}`);
          continue;
        }
        if (!membershipEdit) continue;
        const lines = projectText.split(/\r\n|\r|\n/);
        const end = new vscode.Position(lines.length - 1, lines[lines.length - 1].length);
        edit.replace(projectUri, new vscode.Range(new vscode.Position(0, 0), end), membershipEdit.after);
        if (!open?.isDirty) {
          pendingDeleteProjectSaves.set(normalize(bucket.projectPath), {
            projectPath: bucket.projectPath,
            expectedText: membershipEdit.after,
            expiresAt: Date.now() + 30_000,
          });
        }
        projectEdits++;
      }
      if (added === 0 && projectEdits === 0) return;
      output.appendLine(
        `[delete] taking ${added} generated file(s) and updating ${projectEdits} project item file(s) with the form(s) being deleted`,
      );
      e.waitUntil(Promise.resolve(edit));
    }),
    vscode.workspace.onDidDeleteFiles(() => {
      // File-operation participants apply text edits to a TextDocument but do not necessarily flush that clean
      // project back to disk. Persist only our exact calculated image, and only when onWill observed no user WIP.
      // This makes an immediate build see the same project state while never saving unrelated dirty project edits.
      void (async () => {
        for (const [key, pending] of [...pendingDeleteProjectSaves]) {
          if (pending.expiresAt < Date.now()) {
            pendingDeleteProjectSaves.delete(key);
            continue;
          }
          const document = vscode.workspace.textDocuments.find(
            (candidate) => normalize(candidate.uri.fsPath) === key,
          );
          if (document) await persistPendingDeleteProject(document);
        }
      })();
    }),
    vscode.workspace.onDidChangeTextDocument((event) => {
      if (!pendingDeleteProjectSaves.has(normalize(event.document.uri.fsPath))) return;
      void persistPendingDeleteProject(event.document);
    }),
  );

  // Auto-open the designer when a form .cs becomes the active editor (VS-style: open Form1.cs → designer).
  context.subscriptions.push(
    vscode.window.onDidChangeActiveTextEditor((e) => { updateContext(e); autoOpenIfDesigner(e); }),
  );
  // Reset suppression on a GENUINE close so the file auto-opens as the designer again next time. Skip
  // the reset when a designer tab for the file is still open — that "close" was just our own text→designer
  // swap, and resetting there would let auto-open immediately re-hijack (a loop).
  context.subscriptions.push(
    vscode.workspace.onDidCloseTextDocument((d) => {
      const k = normalize(d.uri.fsPath);
      if (hasOpenDesignerTab(k)) return;
      codeIntent.delete(k);
      autoOpenedOnce.delete(k);
    }),
  );
  // re-evaluate auto-open/context when the toggle changes. If a text editor is active, this can redirect
  // it to the designer (or stop doing so); if the designer itself is focused there's nothing to redirect
  // — it's already open — so the no-op is correct and the state self-corrects on the next editor switch.
  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('winformsDesigner.autoOpenDesigner')) {
        const ed = vscode.window.activeTextEditor;
        updateContext(ed);
        autoOpenIfDesigner(ed);
      }
      if (e.affectsConfiguration('winformsDesigner.toolbox.autoDiscoverProjectControls')) {
        void DesignerHub.instance.activeSession?.refreshToolbox();
      }
      if (e.affectsConfiguration('winformsDesigner.placementSnapOverrideModifier')
        || e.affectsConfiguration('winformsDesigner.layoutMode')
        || e.affectsConfiguration('winformsDesigner.gridSize')
        || e.affectsConfiguration('winformsDesigner.showGrid')) {
        DesignerHub.instance.activeSession?.refreshPlacementSettings();
      }
      // Turning the external-build release off must stop watching immediately (and on → start), not at the next
      // designer focus change.
      if (e.affectsConfiguration('winformsDesigner.net48.releaseOnExternalBuild')) syncExternalBuildWatch();
      // Language: refresh the cached locale, then offer a window reload so all webviews (and the VS Code
      // display-language-driven chrome) pick up the new language consistently.
      if (e.affectsConfiguration('winformsDesigner.language')) {
        setLocale();
        // Re-emit open designer/panel webviews so the interactive UI switches language on the spot; the toast
        // then offers a window reload for the manifest "chrome" (palette/settings) that only reloads with it.
        DesignerHub.instance.rebuildOpenWebviews();
        void vscode.window
          .showInformationMessage(t('config.language.reloadPrompt'), t('config.language.reloadButton'))
          .then((pick) => {
            if (pick === t('config.language.reloadButton')) {
              void vscode.commands.executeCommand('workbench.action.reloadWindow');
            }
          });
      }
    }),
  );

  // handle the editor already active at activation time
  const active = vscode.window.activeTextEditor;
  updateContext(active);
  autoOpenIfDesigner(active);

  // The native Save As dialog cannot be driven reliably by @vscode/test-electron. Expose the already-registered
  // provider only to the Extension Host E2E process so the suite can invoke the exact product save-as callback and
  // inspect its open custom document. Packaged/normal extension hosts never receive this surface.
  if (process.env.WFD_EXTENSION_HOST_E2E === '1') {
    return {
      selectOpenDesignerProjectContext: (source, projectPath) => designerProvider.selectOpenDocumentProjectContext(source, projectPath),
      openDesignerOwnerEventSourcePaths: (source) => designerProvider.openDocumentOwnerEventSourcePaths(source),
      adapterManifestRegistryState: () => adapterManifestRegistry.snapshot(),
      refreshAdapterManifests: () => adapterManifestRegistry.refresh(),
      engineLifecycleState: () => engineLifecycleState(),
      productWorkerState: () => [...engines.values()].flatMap((handle) => handle.workerState ? [handle.workerState()] : []),
      productRequestOutcomes,
      delayNextProductReplyForTest: (kind, delayMs) => engines.get(kind)?.delayNextReplyForTest?.(delayMs),
      armNextIdleEngineRecycle: (delayMs) => armNextIdleEngineRecycle(delayMs),
      crashMappedEngineForRecoveryTest: (kind, expectedPid) => crashMappedEngineForRecoveryTest(kind, expectedPid),
      saveOpenDesigner: (source) => designerProvider.saveOpenDocument(source),
      saveOpenDesignerAs: (source, destination) => designerProvider.saveOpenDocumentAs(source, destination),
      openDesignerState: (source) => designerProvider.openDocumentState(source),
      openDesignerProperties: (source) => designerProvider.openDocumentProperties(source),
      listOpenDesignerBindings: (source, id) => designerProvider.listOpenDocumentBindings(source, id),
      setOpenDesignerBindings: (source, id, bindings) =>
        designerProvider.setOpenDocumentBindings(source, id, bindings),
      listOpenDesignerDataSources: (source) => designerProvider.listOpenDocumentDataSources(source),
      generateOpenDesignerDataSource:
        (source, schemaKey, mode, parentId, x, y, includeNavigator, existingBindingSourceId, existingGridId) =>
          designerProvider.generateOpenDocumentDataSource(
            source, schemaKey, mode, parentId, x, y, includeNavigator,
            existingBindingSourceId, existingGridId),
      setOpenDesignerProjectImageResource: (source, id, propertyName, accessor) =>
        designerProvider.setOpenDocumentProjectImageResource(source, id, propertyName, accessor),
      tryOpenDesignerProjectImageResource: (source, id, propertyName, accessor) =>
        designerProvider.tryOpenDocumentProjectImageResource(source, id, propertyName, accessor),
      importOpenDesignerLocalImage: (source, id, propertyName, propertyType, image) =>
        designerProvider.importOpenDocumentLocalImage(source, id, propertyName, propertyType, image),
      importOpenDesignerLocalImageWithJournalInterleave: (source, id, propertyName, propertyType, image, interleave) =>
        designerProvider.importOpenDocumentLocalImageWithJournalInterleave(source, id, propertyName, propertyType, image, interleave),
      setOpenDesignerImageListImages: (source, id, images) =>
        designerProvider.setOpenDocumentImageListImages(source, id, images),
      setOpenDesignerImageListWithPostconditionFailure: (source, id, images) =>
        designerProvider.setOpenDocumentImageListWithPostconditionFailure(source, id, images),
      setOpenDesignerLocalizationCulture: (source, culture) =>
        designerProvider.setOpenDocumentLocalizationCulture(source, culture),
      openDesignerLayout: (source) => designerProvider.openDocumentLayout(source),
      moveOpenDesignerGroup: (source, ids, dx, dy) => designerProvider.moveOpenDocumentGroup(source, ids, dx, dy),
      alignOpenDesignerControls: (source, edits) => designerProvider.alignOpenDocumentControls(source, edits),
      centerOpenDesignerControls: (source, axis, ids) =>
        designerProvider.centerOpenDocumentControls(source, axis, ids),
      resizeOpenDesignerControls: (source, sizeEdits) =>
        designerProvider.resizeOpenDocumentControls(source, sizeEdits),
      resizeOpenDesignerControl: (source, id, width, height) =>
        designerProvider.resizeOpenDocumentControl(source, id, width, height),
      editOpenDesignerProperty: (source, id, propertyName, propertyType, isEnum, value) =>
        designerProvider.editOpenDocumentProperty(source, id, propertyName, propertyType, isEnum, value),
      editOpenDesignerPropertyWithOperation: (source, id, propertyName, propertyType, isEnum, value, operationId) =>
        designerProvider.editOpenDocumentPropertyWithOperation(source, id, propertyName, propertyType, isEnum, value, operationId),
      observeOpenDesignerOperation: (source, operationId) => designerProvider.observeOpenDocumentOperation(source, operationId),
      runOpenDesignerOperation: (source, operationId, intent) => designerProvider.runOpenDocumentOperation(source, operationId, intent),
      editOpenDesignerColorUiTypeEditor: (source, id, propertyName, outcome) =>
        designerProvider.editOpenDocumentColorUiTypeEditor(source, id, propertyName, outcome),
      editOpenDesignerCertifiedVendorUiTypeEditor: (source, id, propertyName) =>
        designerProvider.editOpenDocumentCertifiedVendorUiTypeEditor(source, id, propertyName),
      editOpenDesignerCertifiedVendorCollectionEditor:
        (source, id, propertyName, tamperOutsideOwnedComponent) =>
          designerProvider.editOpenDocumentCertifiedVendorCollectionEditor(
            source, id, propertyName, tamperOutsideOwnedComponent),
      editOpenDesignerActionProperty: (source, id, displayName, value) =>
        designerProvider.editOpenDocumentDesignerActionProperty(source, id, displayName, value),
      hitOpenDesignerAdorner: (source, id, adornerId, x, y) =>
        designerProvider.hitOpenDocumentDesignerAdorner(source, id, adornerId, x, y),
      editOpenDesignerPropertyWithResourceInterleave:
        (source, id, propertyName, propertyType, isEnum, value, interleave) =>
          designerProvider.editOpenDocumentPropertyWithResourceInterleave(
            source, id, propertyName, propertyType, isEnum, value, interleave),
      reparentOpenDesignerControl: (source, id, parentId) =>
        designerProvider.reparentOpenDocumentControl(source, id, parentId),
      addOpenDesignerControl: (source, controlType, parentId, x, y, width, height) =>
        designerProvider.addOpenDocumentControl(source, controlType, parentId, x, y, width, height),
      removeOpenDesignerControl: (source, id) => designerProvider.removeOpenDocumentControl(source, id),
      renameOpenDesignerControl: (source, id, newName) =>
        designerProvider.renameOpenDocumentControl(source, id, newName),
      selectOpenDesignerControl: (source, id) => designerProvider.selectOpenDocumentControl(source, id),
      probeOpenDesignerHostedDesigner: (source, id) =>
        designerProvider.probeOpenDocumentHostedDesigner(source, id),
      invokeOpenDesignerHostedServiceAction: (source, id, commandId, certificationId) =>
        designerProvider.invokeOpenDocumentHostedServiceAction(source, id, commandId, certificationId),
      rerenderOpenDesigner: (source) => designerProvider.rerenderOpenDocument(source),
      setOpenDesignerDpi: (source, displayDpr) => designerProvider.setOpenDocumentDpi(source, displayDpr),
      sendOpenDesignerCanvasInput: (source, kind, id, generation) =>
        designerProvider.sendOpenDocumentCanvasInput(source, kind, id, generation),
      moveOpenDesignerLayoutChild: (source, id, dropX, dropY) =>
        designerProvider.moveOpenDocumentLayoutChild(source, id, dropX, dropY),
      listOpenDesignerColumns: (source, id) => designerProvider.listOpenDocumentColumns(source, id),
      setOpenDesignerColumns: (source, id, columns) => designerProvider.setOpenDocumentColumns(source, id, columns),
      listOpenDesignerTabPages: (source, hostId) => designerProvider.listOpenDocumentTabPages(source, hostId),
      setOpenDesignerTabPages: (source, hostId, pageIds) =>
        designerProvider.setOpenDocumentTabPages(source, hostId, pageIds),
      addOpenDesignerTabPage: (source, hostId) => designerProvider.addOpenDocumentTabPage(source, hostId),
      listOpenDesignerVendorGridColumns: (source, id) => designerProvider.listOpenDocumentVendorGridColumns(source, id),
      setOpenDesignerVendorGridColumns: (source, id, columns) =>
        designerProvider.setOpenDocumentVendorGridColumns(source, id, columns),
      listOpenDesignerToolStripItems: (source, id) => designerProvider.listOpenDocumentToolStripItems(source, id),
      setOpenDesignerToolStripItems: (source, id, items) =>
        designerProvider.setOpenDocumentToolStripItems(source, id, items),
      moveOpenDesignerToolStripItem: (source, hostId, itemId, targetParentItemId, targetIndex) =>
        designerProvider.moveOpenDocumentToolStripItem(source, hostId, itemId, targetParentItemId, targetIndex),
      copyOpenDesignerControls: (source, ids) => designerProvider.copyOpenDocumentControls(source, ids),
      pasteOpenDesignerControls: (source, targetId) => designerProvider.pasteOpenDocumentControls(source, targetId),
      setOpenDesignerHandler: (source, id, eventName, handlerName) =>
        designerProvider.setOpenDocumentHandler(source, id, eventName, handlerName),
      setOpenDesignerHandlerWithInterleave: (source, id, eventName, handlerName, interleave) =>
        designerProvider.setOpenDocumentHandlerWithInterleave(source, id, eventName, handlerName, interleave),
      createOpenDesignerHandler: (source, id, eventName) =>
        designerProvider.createOpenDocumentHandler(source, id, eventName),
      createOpenDesignerHandlerWithInterleave: (source, id, eventName, interleave) =>
        designerProvider.createOpenDocumentHandlerWithInterleave(source, id, eventName, interleave),
      createOpenDesignerDefaultHandler: (source, id) =>
        designerProvider.createOpenDocumentDefaultHandler(source, id),
      focusOpenDesigner: (source) => designerProvider.focusOpenDocument(source),
      runOpenDesignerResourceRace: (source, kind, resource, interleave) =>
        designerProvider.runOpenDocumentResourceRace(source, kind, resource, interleave),
      makeOpenDesignerLocalizableWithJournalFailure: (source, state) =>
        designerProvider.makeOpenDocumentLocalizableWithJournalFailure(source, state),
      addScaffoldWithInjectedWriteFailure: (kind, resource, name, failWriteFileName) =>
        addScaffoldFromExplorer(kind, resource, { name }, { failWriteFileName }),
    };
  }
  return undefined;
}

/** Open a file as a plain text editor and remember the user wants it as code (no auto-redirect). With a
 *  position, reveal it there (the "double-click event → go to handler body" navigation). Either way the
 *  file is marked code-intent first, so auto-open won't yank it back into the designer. */
function doViewCode(uri: vscode.Uri, position?: vscode.Position): void {
  codeIntent.add(normalize(uri.fsPath));
  if (!position) {
    void vscode.commands.executeCommand('vscode.openWith', uri, 'default');
    return;
  }
  void vscode.workspace.openTextDocument(uri).then((doc) =>
    vscode.window.showTextDocument(doc, { preview: false }).then((ed) => {
      ed.selection = new vscode.Selection(position, position);
      ed.revealRange(new vscode.Range(position, position), vscode.TextEditorRevealType.InCenter);
    }));
}

function scaffoldKindLabel(kind: ScaffoldKind): string {
  return t(`host.scaffold.kind.${kind}`);
}

const scaffoldErrorKeys: Record<ScaffoldErrorCode, string> = {
  invalidName: 'host.scaffold.error.invalidName',
  outsideWorkspace: 'host.scaffold.error.projectUnsupported',
  noProject: 'host.scaffold.error.projectUnsupported',
  ambiguousProject: 'host.scaffold.error.projectUnsupported',
  sharedProjectUnsupported: 'host.scaffold.error.projectUnsupported',
  outsideProject: 'host.scaffold.error.projectUnsupported',
  malformedProject: 'host.scaffold.error.projectUnsupported',
  dynamicProjectProperty: 'host.scaffold.error.projectUnsupported',
  notWinFormsProject: 'host.scaffold.error.projectUnsupported',
  unsupportedProjectItems: 'host.scaffold.error.projectUnsupported',
  fileCollision: 'host.scaffold.error.fileCollision',
  applyFailed: 'host.scaffold.error.applyFailed',
};

function showScaffoldError(error: unknown): void {
  if (error instanceof ScaffoldError) {
    void vscode.window.showErrorMessage(t(scaffoldErrorKeys[error.code], {
      reason: error.code,
      detail: error.detail,
    }));
    return;
  }
  const message = error instanceof Error ? error.message : String(error);
  void vscode.window.showErrorMessage(t('host.scaffold.error.unexpected', { error: message }));
}

/** Create one issue-#4 item from an Explorer resource without ever guessing between projects. */
async function addScaffoldFromExplorer(
  kind: ScaffoldKind,
  resource?: vscode.Uri,
  options?: ScaffoldCommandOptions,
  testHooks?: { readonly failWriteFileName?: string },
): Promise<ScaffoldCommandResult> {
  try {
    if (!resource || resource.scheme !== 'file') {
      void vscode.window.showErrorMessage(t('host.scaffold.error.noResource'));
      return { status: 'refused', kind, errorCode: 'noProject' };
    }

    let stat: vscode.FileStat;
    try { stat = await vscode.workspace.fs.stat(resource); }
    catch { throw new ScaffoldError('noProject', resource.fsPath); }
    const isDirectory = (stat.type & vscode.FileType.Directory) !== 0;
    const targetDir = isDirectory ? resource.fsPath : path.dirname(resource.fsPath);
    const workspaceFolder = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(targetDir));
    if (!workspaceFolder) throw new ScaffoldError('outsideWorkspace', targetDir);
    await assertLocalArtifactPath(workspaceFolder.uri.fsPath, targetDir);
    const selectedProject = !isDirectory && /\.csproj$/i.test(resource.fsPath) ? resource.fsPath : undefined;
    const projectPath = resolveScaffoldProject(targetDir, workspaceFolder.uri.fsPath, selectedProject);
    await assertLocalArtifactPath(workspaceFolder.uri.fsPath, projectPath);

    let entries: string[];
    try { entries = fs.readdirSync(targetDir); }
    catch { throw new ScaffoldError('noProject', targetDir); }
    const label = scaffoldKindLabel(kind);
    const suggested = suggestScaffoldTypeName(kind, entries);
    const input = options?.name ?? await vscode.window.showInputBox({
        title: t('host.scaffold.prompt.title', { kind: label }),
        prompt: t('host.scaffold.prompt.description', { kind: label }),
        value: suggested,
        valueSelection: [0, suggested.length],
        validateInput: (value) => {
          try { normalizeScaffoldTypeName(value); return undefined; }
          catch { return t('host.scaffold.error.invalidName'); }
        },
      });
    if (input == null) return { status: 'cancelled', kind };

    const projectUri = vscode.Uri.file(projectPath);
    // Do not open a hidden TextDocument just to read a project: an atomic disk replacement would then depend on an
    // asynchronous file-watcher reload before that stale buffer could ever be saved. Respect a project document the
    // user already has open (and refuse its unsaved WIP), but bind normal planning directly to exact on-disk bytes.
    const projectDocument = vscode.workspace.textDocuments.find((document) => document.uri.toString() === projectUri.toString());
    if (projectDocument?.isDirty) throw new ScaffoldError('applyFailed', t('host.scaffold.error.projectChanged'));
    const projectBytes = await fs.promises.readFile(projectPath);
    const projectHadBom = projectBytes.length >= 3
      && projectBytes[0] === 0xef && projectBytes[1] === 0xbb && projectBytes[2] === 0xbf;
    const projectText = projectBytes.subarray(projectHadBom ? 3 : 0).toString('utf8');
    if (projectDocument && projectDocument.getText() !== projectText) {
      throw new ScaffoldError('applyFailed', t('host.scaffold.error.projectChanged'));
    }
    const projectVersion = projectDocument?.version;
    // Re-read immediately before planning: the prompt may have been open long enough for another process to create
    // one of the companion files. The pure planner compares all names case-insensitively.
    entries = fs.readdirSync(targetDir);
    const plan = createScaffoldPlan({
      kind,
      typeName: input,
      targetDir,
      projectPath,
      projectText,
      existingEntries: entries,
      usingPlacement: detectUsingPlacement(targetDir, workspaceFolder.uri.fsPath),
      seedSdkResx: kind === 'form',
    });

    // The files and project edit are durable writes: held to rollback admission like any designer operation.
    if (!extContext || !['file', 'vscode-userdata'].includes(extContext.globalStorageUri.scheme)) {
      throw new ScaffoldError('applyFailed', t('host.scaffold.error.projectChanged'));
    }
    const liveProject = vscode.workspace.textDocuments.find((document) => document.uri.toString() === projectUri.toString());
    if (liveProject?.isDirty || (projectDocument && liveProject === projectDocument && liveProject.version !== projectVersion)
      || (liveProject && liveProject.getText() !== projectText)) throw new ScaffoldError('applyFailed', t('host.scaffold.error.projectChanged'));
    const targets: DesignerResourceTransactionTarget[] = plan.files.map((file) => ({
      filePath: path.join(plan.targetDir, file.name), before: null, after: file.content, bom: false,
    }));
    if (plan.projectInsertion) {
      const insertion = plan.projectInsertion;
      targets.push({ filePath: projectPath, before: projectText,
        after: projectText.slice(0, insertion.offset) + insertion.text + projectText.slice(insertion.offset), bom: projectHadBom });
    }
    const transaction = await trackHostMutation(() => runDesignerResourceTransaction({
      label: `Add ${plan.kind}`, workspaceRoot: workspaceFolder.uri.fsPath,
      journalRoot: path.join(extContext!.globalStorageUri.fsPath, 'v2-transactions', sha256Hex(path.resolve(workspaceFolder.uri.fsPath)).slice(0, 16)),
      targets,
      readBytes: async (filePath) => {
        if (vscode.workspace.textDocuments.some((document) => normalize(document.uri.fsPath) === normalize(filePath) && document.isDirty))
          throw new ScaffoldError('applyFailed', t('host.scaffold.error.projectChanged'));
        try { return await fs.promises.readFile(filePath); }
        catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
      },
      writeBytes: async (filePath, bytes) => {
        if (testHooks?.failWriteFileName === path.basename(filePath)) throw new Error(`Extension Host injected write failure for ${path.basename(filePath)}`);
        if (normalize(filePath) === normalize(projectPath)) await atomicWriteLocalFile(filePath, bytes);
        else await atomicCreateLocalFile(filePath, bytes);
      },
      deleteFile: (filePath) => fs.promises.unlink(filePath), registerUndo: () => true,
    }));
    if (transaction.status !== 'committed') throw new ScaffoldError('applyFailed', transaction.error ?? transaction.status);
    const applied = { createdFiles: plan.files.map((file) => path.join(plan.targetDir, file.name)), projectUpdated: !!plan.projectInsertion };

    const mainUri = vscode.Uri.file(path.join(plan.targetDir, plan.mainFileName));
    output.appendLine(
      `[scaffold] ${plan.kind} ${plan.namespace}.${plan.typeName} — ${plan.files.length} file(s), project=${plan.projectPath}`,
    );
    void vscode.window.showInformationMessage(t('host.scaffold.created', { kind: label, name: plan.typeName }));
    if (plan.openInDesigner) {
      const key = normalize(mainUri.fsPath);
      codeIntent.delete(key);
      autoOpenedOnce.add(key);
      await vscode.commands.executeCommand('vscode.openWith', mainUri, WinFormsDesignerProvider.viewType);
    } else {
      doViewCode(mainUri);
    }
    return {
      status: 'created',
      kind,
      typeName: plan.typeName,
      createdFiles: applied.createdFiles,
      projectUpdated: applied.projectUpdated,
    };
  } catch (error) {
    showScaffoldError(error);
    return {
      status: 'refused',
      kind,
      errorCode: error instanceof ScaffoldError ? error.code : 'applyFailed',
    };
  }
}

/** A wedged health RPC must not prevent access to the recovery UI or hold diagnostic export indefinitely. */
async function supportWithinBudget<T>(operation: PromiseLike<T>, budgetMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([Promise.resolve(operation), new Promise<T>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error('Designer support operation timed out.')), budgetMs);
    })]);
  } finally { if (timer !== undefined) clearTimeout(timer); }
}

/** Local inspection may show file identities; only collectSafeDiagnosticReport is shareable by default. */
async function openFormStatus(context: vscode.ExtensionContext, registry: V2AdapterManifestRegistry): Promise<FormStatusSnapshot | undefined> {
  const session = DesignerHub.instance.activeSession;
  if (!session) { void vscode.window.showInformationMessage(t('support.noActiveForm')); return undefined; }
  const getSnapshot = async (): Promise<FormStatusSnapshot> => {
    const support = await supportWithinBudget(session.captureSupportSnapshot(true), 14_000);
    const unknown = t('support.unknown');
    const diagnostics = [...support.diagnostics];
    const engine = engines.get(support.engineKind);
    let caps: Awaited<ReturnType<typeof getCapabilities>> | undefined;
    if (engine) {
      try { caps = await supportWithinBudget(getCapabilities(engine), 2_000); }
      catch (error) { diagnostics.push(createDesignerDiagnostic(engineInstallationDiagnosticCode(error))); }
    }
    const architecture = support.compatibility?.workerArchitecture;
    const adapters = registry.snapshotForContext({ runtime: support.engineKind,
      architecture: architecture === 'x64' || architecture === 'arm64' ? architecture : undefined });
    for (const adapter of adapters) for (const code of adapter.diagnosticCodes)
      diagnostics.push(createDesignerDiagnostic(code, { assembly: adapter.adapterId }));
    const evaluated = support.compatibility?.evaluated;
    const field = (name: string, value: string | undefined): { label: string; value: string } =>
      ({ label: t(`support.field.${name}`), value: value || unknown });
    const current = await supportWithinBudget(session.captureSupportSnapshot(), 14_000);
    if (DesignerHub.instance.activeSession !== session || current.documentId !== support.documentId
      || current.revision !== support.revision || current.engineKind !== support.engineKind
      || current.culture !== support.culture || current.assemblyPath !== support.assemblyPath
      || current.previewAuthority !== support.previewAuthority || current.renderOk !== support.renderOk)
      throw new Error('The inspected designer context changed.');
    return {
      documentId: support.documentId, revision: support.revision,
      title: `${t('support.title')} — ${path.basename(session.documentUri.fsPath)}`,
      fields: [
        field('project', support.projectPath), field('framework', evaluated?.targetFramework),
        field('engine', `${support.engineKind}${caps ? ` / ${caps.runtime}` : ''}`),
        field('architecture', architecture), field('configuration', evaluated?.configuration),
        field('platformTarget', evaluated?.platformTarget),
        field('prefer32Bit', evaluated?.prefer32Bit == null ? unknown : String(evaluated.prefer32Bit)),
        field('culture', support.culture || t('support.defaultCulture')),
        field('preview', t(support.previewAuthority === 'liveSource' ? 'support.sourceLive'
          : support.previewAuthority === 'compiled' ? 'support.sourceCompiled' : 'support.sourceStale')),
        field('document', t(support.dirty ? 'support.dirty' : 'support.clean')),
        field('lastBuild', lastSuccessfulWorkspaceBuild
          ? t('support.buildObserved', { time: lastSuccessfulWorkspaceBuild }) : t('support.buildUnknown')),
        field('assembly', support.assemblyPath),
        field('capabilities', caps ? `render=${caps.render}; edit=${caps.edit}; livePreviewUnsavedEdits=${caps.livePreviewUnsavedEdits}` : unknown),
        { label: t('support.details'), value: support.compatibility?.limitations.join('\n') || unknown },
      ],
      diagnostics: diagnostics.map(item => ({ ...item, message: t(`diagnostics.reason.${item.code}`) })),
      adapterRows: adapters.map(adapter => ({ id: adapter.adapterId ?? unknown, state: t('support.metadataOnly'),
        message: adapter.diagnosticCodes.length
          ? adapter.diagnostics.map(item => `${t(`diagnostics.reason.${item.code}`)} ${item.message}`).join('\n')
          : t('support.noDiagnostics') })),
    };
  };
  // Open the loading panel immediately; a slow evaluation or dead RPC cannot hide the recovery surface.
  const initial = getSnapshot();
  let first: Promise<FormStatusSnapshot> | undefined = initial;
  const labels: FormStatusLabels = {
    title: t('support.title'), fieldsHeading: t('support.fieldsHeading'), diagnosticsHeading: t('support.diagnosticsHeading'),
    adaptersHeading: t('support.adaptersHeading'), noDiagnostics: t('support.noDiagnostics'), noAdapters: t('support.noAdapters'),
    details: t('support.details'), target: t('support.target', { target: '' }), loading: t('support.loading'),
    loadFailed: t('support.loadFailed'), actionFailed: t('support.actionFailed'), language: currentLang(),
    severity: { info: t('support.severity.info'), warning: t('support.severity.warning'), error: t('support.severity.error') },
    actions: { retry: t('support.action.retry'), rebuild: t('support.action.rebuild'), chooseAssembly: t('support.action.chooseAssembly'),
      chooseProjectContext: t('designer.ownerContext.choose'),
      viewCode: t('support.action.viewCode'), clearCache: t('support.action.clearCache'), restart: t('support.action.restart'),
      reinstall: t('support.action.reinstall'), refresh: t('support.action.refresh') },
  };
  const panel = showFormStatusView(context.extensionUri, async () => {
    if (first) { const result = first; first = undefined; return result; }
    return getSnapshot();
  }, async (action, displayed) => {
    const current = await supportWithinBudget(session.captureSupportSnapshot(), 14_000);
    if (DesignerHub.instance.activeSession !== session || current.documentId !== displayed.documentId || current.revision !== displayed.revision) {
      void vscode.window.showWarningMessage(t('support.contextChanged')); return;
    }
    switch (action) {
      case 'viewCode': doViewCode(session.documentUri); break;
      case 'retry': await supportWithinBudget(session.rerenderFromDoc(), 20_000); break;
      case 'rebuild': await runCoordinatedTask('build'); break;
      case 'chooseAssembly': await selectControlAssembly(context); break;
      case 'chooseProjectContext': await session.selectProjectContext(); break;
      case 'clearCache':
        await supportWithinBudget(DesignerHub.instance.clearToolboxMetadataCache(), 10_000);
        await supportWithinBudget(session.refreshToolbox(true), 20_000);
        void vscode.window.showInformationMessage(t('support.cacheRebuilt')); break;
      case 'restart': await supportWithinBudget(restartPreviewEngines(), 30_000); break;
      // A broken or mismatched engine payload cannot be repaired by restarting it: open this extension in the
      // Extensions view, where it can be reinstalled; the diagnostic text says to reload the window afterwards.
      case 'reinstall': await vscode.commands.executeCommand('extension.open', context.extension.id); break;
    }
  }, labels);
  context.subscriptions.push(panel);
  return initial.catch(() => undefined);
}

/** Shareable report: a fixed Markdown envelope plus bounded complete JSON from allowlisted live facts. */
async function collectSafeDiagnosticReport(context: vscode.ExtensionContext, registry: V2AdapterManifestRegistry): Promise<string> {
  const session = DesignerHub.instance.activeSession;
  let support: Awaited<ReturnType<NonNullable<typeof session>['captureSupportSnapshot']>> | undefined;
  const diagnostics: DesignerDiagnostic[] = [];
  if (session) {
    try { support = await supportWithinBudget(session.captureSupportSnapshot(), 14_000); diagnostics.push(...support.diagnostics); }
    catch { diagnostics.push(createDesignerDiagnostic('UNKNOWN_REASON')); }
  }
  const architecture = support?.compatibility?.workerArchitecture;
  for (const adapter of registry.snapshotForContext({ runtime: support?.engineKind,
    architecture: architecture === 'x64' || architecture === 'arm64' ? architecture : undefined }))
    for (const code of adapter.diagnosticCodes) diagnostics.push(createDesignerDiagnostic(code));
  let engine: EngineHandle | undefined;
  let caps: Awaited<ReturnType<typeof getCapabilities>> | undefined;
  let pingMs: number | undefined;
  let engineGreeting = 'unavailable';
  try {
    const started = performance.now();
    // Keep the established modern-engine health probe even without an active form.
    engine = await supportWithinBudget(getEngine(context), 12_000);
    const response = await supportWithinBudget(ping(engine), 2_000);
    pingMs = Math.round((performance.now() - started) * 10) / 10;
    // An RPC response is not safe arbitrary text: accept only the bundled greeting and numeric runtime version.
    if (typeof response === 'string' && /^winforms-engine ok \/ \.NET(?: Framework| Core)? \d{1,6}\.\d{1,6}(?:\.\d{1,6}){0,2}$/.test(response))
      engineGreeting = response;
    try { caps = await supportWithinBudget(getCapabilities(engine), 2_000); }
    catch (error) { diagnostics.push(createDesignerDiagnostic(engineInstallationDiagnosticCode(error))); }
  } catch (error) { diagnostics.push(createDesignerDiagnostic(engineInstallationDiagnosticCode(error))); }
  let sessionCaps = caps;
  if (support?.engineKind === 'net48') {
    const activeEngine = engines.get('net48');
    sessionCaps = undefined;
    if (activeEngine) {
      try { sessionCaps = await supportWithinBudget(getCapabilities(activeEngine), 2_000); }
      catch (error) { diagnostics.push(createDesignerDiagnostic(engineInstallationDiagnosticCode(error))); }
    }
  }
  const result = buildDesignerDiagnosticBundle({
    generatedAt: new Date().toISOString(), correlationId: randomUUID(),
    versions: { extension: String(context.extension.packageJSON.version ?? ''), vscode: vscode.version, node: process.versions.node },
    platform: process.platform, architecture: process.arch, workspaceTrusted: vscode.workspace.isTrusted,
    engines: (['modern', 'net48'] as const).map(kind => {
      const exit = latestEngineExit(kind);
      return { kind, running: engines.has(kind), starts: engineHealth.get(kind)?.starts ?? 0,
        recentCrashes: engineRecovery.recentCrashCount(kind), lastStartupMs: engineHealth.get(kind)?.lastStartupMs,
        lastExitCode: exit?.code, lastExitReason: exit?.reason, lastExitIntentional: exit?.intentional };
    }),
    session: support ? { engineKind: support.engineKind, net48RenderMode: support.net48RenderMode ?? undefined,
      renderOk: support.renderOk, dirty: support.dirty, revision: support.revision,
      controlCount: support.controlCount, componentCount: support.componentCount } : undefined,
    capabilities: sessionCaps, timings: { ...support?.timings, ...(pingMs === undefined ? {} : { pingMs }) }, diagnostics,
    engineUsage: DesignerHub.instance.engineUsage(),
  }, { maxBytes: 60 * 1024 });
  const safe = result.bundle;
  const probeCaps = buildDesignerDiagnosticBundle({ capabilities: caps }).bundle.capabilities;
  const lines = [
    '# WinForms Designer — Diagnostics', '', `- Generated: ${safe.generatedAt ?? 'unavailable'}`,
    `- Extension: ${safe.versions?.extension ?? 'unavailable'}`, `- VS Code: ${safe.versions?.vscode ?? 'unavailable'}`,
    `- Platform: ${safe.environment?.platform ?? 'unknown'} ${safe.environment?.architecture ?? 'unknown'}, Node ${safe.versions?.node ?? 'unknown'}`,
    `- Extension Host memory: ${Math.round(process.memoryUsage().rss / 1024 / 1024)} MiB RSS`,
    `- Engine: ${engineGreeting}`, `- Engine ping: ${pingMs === undefined ? 'unavailable' : `${pingMs} ms`}`,
    `- Engine PID: ${Number.isSafeInteger(engine?.process.pid) ? engine!.process.pid : 'unavailable'}`,
    `- Engine capabilities: ${probeCaps?.engine ?? 'unavailable'}; edit=${probeCaps?.edit ?? 'unknown'}; livePreviewUnsavedEdits=${probeCaps?.livePreviewUnsavedEdits ?? 'unknown'}`,
    '', '## Engine lifecycle',
  ];
  for (const kind of ['modern', 'net48'] as const) {
    const health = safe.engines?.find(item => item.kind === kind);
    const pid = engines.get(kind)?.process.pid;
    const priorExit = engineHealth.get(kind)?.lastExit;
    const exit = priorExit === undefined ? 'n/a' : priorExit.includes('RPC connection closed') ? 'RPC connection closed'
      : priorExit.includes('process exit') ? 'process exit' : 'unknown';
    lines.push(`- ${kind}: ${health?.running && Number.isSafeInteger(pid) ? `running (pid ${pid})` : 'stopped'}; starts=${health?.starts ?? 0}; `
      + `lastStartup=${health?.lastStartupMs === undefined ? 'n/a' : `${health.lastStartupMs} ms`}; recentCrashes=${health?.recentCrashes ?? 0}; lastExit=${exit}`);
  }
  const usage = (entries: readonly { kind: string; lastUsed: string }[] | undefined): string =>
    entries?.length ? entries.map((entry) => `${entry.kind} (last used ${entry.lastUsed})`).join(', ') : 'none recorded';
  lines.push('', '## Engine usage history', '',
    `- This installation: ${usage(safe.engineUsage?.installation)}`, `- This workspace: ${usage(safe.engineUsage?.workspace)}`);
  lines.push('', '## Diagnostic bundle', '', '```json', result.json, '```');
  const report = lines.join('\n');
  if (Buffer.byteLength(report, 'utf8') > 64 * 1024) throw new Error('Diagnostic report exceeded its size limit.');
  return report;
}

async function exportDiagnostics(context: vscode.ExtensionContext, registry: V2AdapterManifestRegistry): Promise<void> {
  const content = await collectSafeDiagnosticReport(context, registry);
  const doc = await vscode.workspace.openTextDocument({ language: 'markdown', content });
  await vscode.window.showTextDocument(doc, { preview: false });
}

/** Drives the "Open Designer" editor-title action (shown on a form .cs OR a .Designer.cs partner). */
function updateContext(editor: vscode.TextEditor | undefined): void {
  const canOpen = !!editor && canOpenDesigner(editor.document.uri.fsPath);
  void vscode.commands.executeCommand('setContext', 'winformsDesigner.canOpen', canOpen);
}

/**
 * Every URI shown by an ACTIVE comparison tab. Diffs only: `TabInputTextMerge` is not in the declared API floor
 * (@types/vscode 1.84, matching `engines.vscode`), so the 3-way merge editor is not enumerated here. Its base and
 * both input panes are still covered — they carry `git:` / `conflictResolution:` schemes, which the predicate
 * rejects outright — leaving only its `file:`-backed RESULT pane unguarded.
 */
function activeComparisonUris(): string[] {
  const uris: string[] = [];
  for (const group of vscode.window.tabGroups.all) {
    const input = group.activeTab?.input;
    if (input instanceof vscode.TabInputTextDiff) {
      uris.push(input.original.toString(), input.modified.toString());
    }
  }
  return uris;
}

function autoOpenIfDesigner(editor: vscode.TextEditor | undefined): void {
  if (!editor) return;
  // Reviewing a change is not a request to edit it: never take over a diff (either side) or a virtual document.
  // Checked BEFORE the once-per-file bookkeeping below, so merely looking at a diff leaves no trace that would
  // change how the file behaves when it is later opened for real.
  if (shouldSuppressAutoOpen({
    scheme: editor.document.uri.scheme,
    uri: editor.document.uri.toString(),
    comparisonUris: activeComparisonUris(),
  })) return;
  const file = editor.document.uri.fsPath;
  if (!hasDesignerSibling(file)) return;
  const cfg = vscode.workspace.getConfiguration('winformsDesigner', editor.document.uri);
  if (!cfg.get<boolean>('autoOpenDesigner', true)) return;
  const key = normalize(file);
  if (codeIntent.has(key) || autoOpening.has(key)) return;
  if (autoOpenedOnce.has(key)) {
    // already auto-opened once and the user is back on a TEXT editor for it → they want code; respect it
    // (and remember it) instead of yanking the tab back into the designer.
    codeIntent.add(key);
    return;
  }
  autoOpening.add(key);
  autoOpenedOnce.add(key);
  void vscode.commands
    .executeCommand('vscode.openWith', editor.document.uri, WinFormsDesignerProvider.viewType)
    .then(() => autoOpening.delete(key), () => autoOpening.delete(key));
}

/** The .cs/.Designer.cs URI behind the active custom-editor tab, if the designer is focused. */
function activeCustomEditorUri(): vscode.Uri | undefined {
  const input = vscode.window.tabGroups.activeTabGroup?.activeTab?.input;
  if (input instanceof vscode.TabInputCustom && input.viewType === WinFormsDesignerProvider.viewType) {
    return input.uri;
  }
  return undefined;
}

/** True when any tab group still shows the designer (custom editor) for this file. */
function hasOpenDesignerTab(key: string): boolean {
  for (const group of vscode.window.tabGroups.all) {
    for (const tab of group.tabs) {
      const input = tab.input;
      if (input instanceof vscode.TabInputCustom
        && input.viewType === WinFormsDesignerProvider.viewType
        && normalize(input.uri.fsPath) === key) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Start the engine at most once even under concurrent renders, and self-heal if it dies.
 * Without the shared startup promise two first-renders could each spawn an engine and leak one.
 */
async function getEngine(context: vscode.ExtensionContext, kind: EngineKind = 'modern', admissionDeadline = Date.now() + 8_000): Promise<EngineHandle> {
  // A last-session idle recycle removes/signals the resident processes before it awaits exit. A designer opened in
  // that small window waits for the bounded teardown and starts one fresh worker instead of receiving a dying handle.
  const idleRecycle = idleEngineRecycleInFlight;
  if (idleRecycle) await idleRecycle;
  // Never start a net48 engine while one is being recycled — that would re-pin the very output the recycle is freeing
  // Wait for the confirmed teardown; and if the teardown could NOT confirm the old process exited, stay
  // fail-closed rather than start a replacement beside a process that may still hold the dll.
  if (kind === 'net48') {
    if (net48Recycling.size > 0) { try { await Promise.all(net48Recycling.values()); } catch { /* check process facts below */ } }
    if (blockedNet48Processes.size > 0) throw new Error(t('host.net48.recycleBlocked'));
  }
  // Refuse to start once the host is shutting down. The idle/net48 waits above can suspend a start until AFTER
  // deactivate() snapshotted liveProcs; without this recheck it could resume and spawn a child that escapes teardown,
  // still pinning the user's dll after the extension host has exited.
  // The recheck is synchronous from here through the spawn (no await), so any process onSpawn registers is guaranteed
  // to land in deactivate()'s snapshot instead. Covers both engine kinds; deactivate()'s late guard remains a backstop.
  if (shuttingDown) throw new Error('extension is shutting down');
  // A prepared rollback released every worker on purpose: nothing may start a replacement before the host restarts.
  if (hostMutationAdmissionFrozen()) throw Object.assign(new Error(t('host.rollback.frozen')), { code: ROLLBACK_PREPARED });
  const requestContext = currentEngineRequestContext();
  if (requestContext?.cancellation?.aborted) throw Object.assign(new Error('REQUEST_CANCELLED'), { code: 'REQUEST_CANCELLED' });
  if (requestContext && !engineRequestScopeActive()) throw Object.assign(new Error('WORKER_REQUEST_SCOPE_COMPLETED'), { code: 'WORKER_REQUEST_SCOPE_COMPLETED' });
  let start = engineStarts.get(kind);
  if (start?.isAbandoned) {
    await start.waitForCleanup(admissionDeadline, requestContext?.cancellation);
    return getEngine(context, kind, admissionDeadline);
  }
  const running = engines.get(kind);
  // Liveness = the process has NOT terminated. Test the actual exit facts (exitCode for a normal exit, signalCode for a
  // signal-kill), never `process.killed` — Node's `killed` only means a signal was SENT, not that the child ended
  //, so it would call a still-alive process dead and hand back a broken handle.
  if (running && running.process.exitCode == null && running.process.signalCode == null) {
    if (running.workerState?.().state === 'disposed') throw new Error('WORKER_SUPERVISOR_DISPOSED');
    return retainEngineForCurrentRequest(running);
  }
  if (running) {
    engines.delete(kind);
    engineStarts.delete(kind);
    start = undefined;
  }
  if (!start) {
    if (Date.now() >= admissionDeadline) throw Object.assign(new Error('REQUEST_DEADLINE_EXCEEDED'), { code: 'REQUEST_DEADLINE_EXCEEDED' });
    const configuredLimit = vscode.workspace.getConfiguration('winformsDesigner').get<number>('workers.maximumResidentProcesses', 4);
    const processLimit = Number.isFinite(configuredLimit) ? Math.max(1, Math.min(16, Math.trunc(configuredLimit))) : 4;
    if (liveProcs.size >= processLimit) {
      const background = requestContext?.admissionPriority === 'background';
      const residentEntries = [...engines.entries()];
      const victim = selectEngineForBudgetRecycle(residentEntries.map(([, handle]) => handle), background);
      const idle = residentEntries.find(([, handle]) => handle === victim);
      if (!idle) {
        const resident = [...engines.values()];
        if (resident.length === liveProcs.size && resident.every(engineOwnedByCurrentRequest)) {
          throw new Error('WORKER_PROCESS_BUDGET_EXCEEDED'); // the caller must release its own unused handles
        }
        await engineAdmission.wait(() => shuttingDown || !!engines.get(kind) || !!engineStarts.get(kind)
          || liveProcs.size < processLimit || !!selectEngineForBudgetRecycle(engines.values(), background),
          admissionDeadline, currentEngineRequestContext()?.cancellation);
        return getEngine(context, kind, admissionDeadline);
      }
      const [idleKind, idleHandle] = idle;
      engines.deleteValue(idleHandle);
      // Remove the resolved startup promise of the same graph before recycling it.
      for (const pending of engineStarts.values()) if (pending.value === idleHandle) engineStarts.deleteValue(pending);
      if (idleKind === 'net48') await recycleNet48Engine(idleHandle, 'budgetRecycle');
      else {
        const exited = new Promise<boolean>((resolve) => idleHandle.process.once('exit', () => resolve(true)));
        idleHandle.dispose('budgetRecycle');
        const gone = idleHandle.process.exitCode != null || idleHandle.process.signalCode != null
          || await Promise.race([exited, new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 5_000))]);
        if (!gone) throw new Error('WORKER_PROCESS_RECYCLE_BLOCKED');
      }
      if (shuttingDown) throw new Error('extension is shutting down');
      return getEngine(context, kind, admissionDeadline); // recheck shared starts and physical count after awaited teardown
    }
    if (Date.now() >= admissionDeadline) throw Object.assign(new Error('REQUEST_DEADLINE_EXCEEDED'), { code: 'REQUEST_DEADLINE_EXCEEDED' });
    const entry = resolveEngineEntry(context, kind);
    const startedAt = Date.now();
    const startupKey = engineWorkerKey(kind);
    let startupChild: EngineHandle['process'] | undefined;
    output.show(true); // reveal the log on first engine start so startup/render issues are visible
    output.appendLine(`starting ${kind} engine: ` + entry);
    start = new SharedEngineStartup<EngineHandle>({
      start: () => startEngine(entry, {
      runtime: kind,
      workerKey: startupKey,
      onLog: (l) => output.appendLine(l),
      probeDirs: kind === 'net48' ? getProbeDirectories() : undefined,
      admission: kind === 'net48' ? net48BuildAdmission : undefined,
      visibleRenderWindows: kind === 'net48' && !isolateRenderWindows(),
      // Own the child from the instant it spawns (before it becomes a handle) so deactivate() can kill it even if this
      // start is still connecting. Self-remove on 'close' AS WELL AS 'exit': an OS-level spawn
      // failure (ENOENT — dotnet/apphost missing) emits 'error' + 'close' but NEVER 'exit', so an exit-only listener
      // would leak that dead process forever. Set.delete is idempotent, so both firing is fine.
      onSpawn: (proc) => {
        startupChild = proc;
        liveProcs.add(proc);
        const drop = (): void => { liveProcs.delete(proc); };
        proc.once('exit', drop);
        proc.once('close', drop);
        if (start?.isAbandoned) terminateEngineProcess(proc, 'startupCancelled');
      },
      }),
      publish: (handle) => {
        // The window/extension can deactivate while this start is still connecting; deactivate() only disposes handles
        // already in the map, so a start that resolves afterward would reinsert and LEAK a live process + pinned dll
        // Refuse to install it — dispose and throw a shutdown error instead.
        if (shuttingDown) { try { handle.dispose('shutdown'); } catch { /* ignore */ } throw new Error('extension is shutting down'); }
        engines.set(kind, handle, startupKey);
        const health = engineHealth.get(kind) ?? { starts: 0 };
        health.starts += 1;
        health.lastStartupMs = Date.now() - startedAt;
        health.lastStartedAt = new Date().toISOString();
        engineHealth.set(kind, health);
        let lost = false;
        const onLost = (reason: string, confirmedExit: boolean): void => {
          if (lost) return;
          lost = true;
          if (!engines.deleteValue(handle)) return;
          if (start) engineStarts.deleteValue(start);
          health.lastExit = `${new Date().toISOString()} (${reason})`;
          output.appendLine(`[engine:${kind}] handle cleared: ${reason}`);
          if (shuttingDown) return;
          if (handle.wasUnexpectedlyLost?.() === false) return;
          const scheduleRecovery = (): void => {
            const decision = engineRecovery.recordCrash(kind);
            recordV2EngineProbeCrash(v2WorkerSupervisor, kind);
            output.appendLine(decision.restart
              ? `[engine:${kind}] automatic recovery ${decision.recentCrashes}/2 in ${decision.delayMs} ms`
              : `[engine:${kind}] crash-loop guard stopped automatic recovery (${decision.recentCrashes} crashes/30s)`);
            DesignerHub.instance.handleEngineCrash(kind, decision.restart ? decision.delayMs : null);
          };
          // A net48 RPC-connection close does NOT prove the process exited — it may still be alive and pinning the
          // user's dll. Confirm it is gone (kill + await a real exit) BEFORE recovering, so
          // an automatic re-render can never start a replacement beside a live process that still holds the lock. If
          // exit can't be confirmed, recycleNet48Engine leaves net48Blocked set and getEngine('net48') stays
          // fail-closed until the exit lands. A confirmed process exit (or any modern-engine loss) recovers directly.
          if (kind === 'net48' && !confirmedExit) {
            // Recover EXACTLY ONCE, whichever confirms the exit first: recycle within its deadline (freed=true), OR the
            // process exiting LATER, past that deadline. Without the late-exit
            // path, a process that dies after the 5s recycle window unblocks net48 but never re-renders, so an idle
            // designer sits on its stale canvas until the next manual op.
            let recovered = false;
            const recoverOnce = (): void => { if (recovered || shuttingDown) return; recovered = true; scheduleRecovery(); };
            handle.process.once('exit', recoverOnce);
            void recycleNet48Engine(handle, 'transportFailure').then((freed) => { if (freed) recoverOnce(); });
          } else {
            scheduleRecovery();
          }
        };
        handle.process.once('exit', (code, signal) => onLost(`process exit code=${code ?? 'null'} signal=${signal ?? 'none'}`, true));
        handle.connection.onClose(() => onLost('RPC connection closed', false));
      },
      cancelPending: () => { if (startupChild) terminateEngineProcess(startupChild, shuttingDown ? 'shutdown' : 'startupCancelled'); },
      confirmStopped: () => confirmEngineStartupExit(startupChild),
      remove: () => {
        if (start?.value) engines.deleteValue(start.value);
        if (start) engineStarts.deleteValue(start);
      },
    });
    engineStarts.set(kind, start, startupKey);
  }
  return start.acquire(retainEngineForCurrentRequest, requestContext?.cancellation);
}

const warnedAssemblyPaths = new Set<string>();

/**
 * Optional explicit control-assembly override from `winformsDesigner.assemblyPath` (resource-scoped, so a
 * folder-level setting wins). Empty → undefined (engine auto-discovers). A leading `~` expands to the home
 * dir; a relative path resolves against the file's workspace folder, or the file's own directory in
 * single-file mode. If the resolved path doesn't exist we warn once and return undefined (graceful
 * fallback to auto-discovery) rather than letting a typo silently render the wrong assembly. (Env-var
 * expansion is intentionally not done — see the setting's description.)
 */
/**
 * Prompt the user to select the control source (project or assembly) for the ACTIVE designer, and apply it.
 * A project (.csproj) is resolved to its build output via the engine; a .dll is used directly. Cleared → the
 * engine auto-detects again. The choice is persisted per form and takes effect immediately (re-render).
 */
async function selectControlAssembly(context: vscode.ExtensionContext): Promise<void> {
  const session = DesignerHub.instance.activeSession;
  const file = session?.designerFilePath ?? null;
  if (!file || !session) {
    void vscode.window.showInformationMessage(t('host.notify.selectAssembly.noSession'));
    return;
  }
  const PROJECT = t('host.controlSource.project');
  const BROWSE = t('host.controlSource.browse');
  const CLEAR = t('host.controlSource.clear');
  const cur = getControlSource(file);
  const choice = await vscode.window.showQuickPick([PROJECT, BROWSE, CLEAR], {
    title: t('host.controlSource.title'),
    placeHolder: cur ? t('host.controlSource.current', { name: path.basename(cur) }) : t('host.controlSource.currentAuto'),
  });
  if (!choice) return;

  let dll: string | undefined;
  let projectPath: string | undefined;
  if (choice === CLEAR) {
    dll = undefined;
  } else if (choice === BROWSE) {
    const picked = await vscode.window.showOpenDialog({
      canSelectMany: false, openLabel: t('host.dialog.selectAssembly.openLabel'),
      title: t('host.dialog.selectAssembly.title'), filters: { Assemblies: ['dll', 'exe'] },
    });
    if (!picked || !picked.length) return;
    dll = picked[0].fsPath;
  } else {
    const csprojs = await vscode.workspace.findFiles('**/*.csproj', '**/{bin,obj,node_modules}/**', 200);
    if (!csprojs.length) {
      void vscode.window.showWarningMessage(t('host.notify.selectProject.notFound'));
      return;
    }
    const proj = await vscode.window.showQuickPick(
      csprojs.map((u) => ({ label: '$(project) ' + path.basename(u.fsPath), description: vscode.workspace.asRelativePath(u), uri: u })),
      { title: t('host.dialog.selectProject.title'), placeHolder: t('host.dialog.selectProject.placeholder') },
    );
    if (!proj) return;
    try {
      // The net9 engine resolves .NET (Core) output; for a .NET Framework project (net4x, often OutputType=Exe)
      // it returns null by design — fall back to the Framework output finder so a net48 control source resolves.
      let resolved = await resolveAssembly(await getEngine(context), proj.uri.fsPath);
      if (!resolved || !fs.existsSync(resolved)) {
        resolved = resolveFrameworkOutput(proj.uri.fsPath) ?? null;
      }
      if (!resolved || !fs.existsSync(resolved)) {
        void vscode.window.showWarningMessage(
          t('host.notify.resolveProject.error', { name: path.basename(proj.uri.fsPath) }),
        );
        return;
      }
      dll = resolved;
      projectPath = proj.uri.fsPath;
    } catch (e) {
      void vscode.window.showWarningMessage(t('host.notify.resolveEngine.error', { error: e instanceof Error ? e.message : String(e) }));
      return;
    }
  }

  // Capture the net48 output this form pins BEFORE setControlSource mutates the override, so reloadControlSource can
  // release it if the new route no longer uses it.
  const priorNet48Output = session.pinnedNet48Output;
  await setControlSource(file, dll);
  void vscode.window.showInformationMessage(dll ? t('host.notify.controlSource.set', { name: path.basename(dll) }) : t('host.notify.controlSource.cleared'));
  // While the form is refused because several projects compile it, a project picked here is also the user's project
  // context. The engine still proves its membership; a refused or failed choice leaves only the control source applied,
  // and the ordinary reload below reports whatever stops the render.
  const contextAdopted = projectPath !== undefined && session.isProjectContextCandidate(projectPath)
    && await session.selectProjectContext(projectPath, priorNet48Output).catch(() => false);
  if (!contextAdopted) await session.reloadControlSource(priorNet48Output);
  updateControlStatus();
}

/**
 * 1.0.0 — release every handle the net48 engine holds on `assemblyPath`'s output directory (it unloads the child
 * AppDomain that loaded it). True = a domain was actually unloaded, i.e. that output is now free to overwrite.
 *
 * Never STARTS an engine: one that isn't running (or has already exited, or is being torn down at shutdown) holds
 * no handles, so there is nothing to release and spawning a process to say so would be pure cost. Never throws —
 * both callers (the last-session-closed release from DesignerHub, and the command below) read a failure as "not
 * released", which is the honest answer.
 */
async function releaseNet48Output(assemblyPath: string): Promise<boolean> {
  let released = false;
  for (const engine of runningNet48Engines()) released = await releaseNet48OutputFrom(engine, assemblyPath) || released;
  return released;
}

function runningNet48Engines(): EngineHandle[] {
  return [...engines.entries()].filter(([kind, handle]) => kind === 'net48'
    && handle.process.exitCode == null && handle.process.signalCode == null).map(([, handle]) => handle);
}

async function releaseNet48OutputFrom(engine: EngineHandle, assemblyPath: string): Promise<boolean> {
  // Terminated? Check the real exit facts (exitCode / signalCode), never `process.killed` — it only means a signal was
  // SENT (Node docs), so a still-alive process would be wrongly treated as gone.
  if (shuttingDown || !engine || engine.process.exitCode != null || engine.process.signalCode != null) return false;
  try {
    const r = await releaseCompiledAssembly(engine, assemblyPath);
    if (r.failed > 0) {
      // The domain was found but its AppDomain.Unload FAILED — it is quarantined (never reused) but STILL pins the
      // dll. "Nothing was loaded" would be a lie. Recycle the exact engine process to free
      // the handles the OS way; do NOT block on it (this path is fire-and-forget from a session close).
      output.appendLine(`[engine:net48] release ${assemblyPath}: unload FAILED (still pinning) — recycling engine`);
      void recycleNet48Engine(engine, 'buildRelease');
      return false;
    }
    output.appendLine(`[engine:net48] release ${assemblyPath}: `
      + (r.released > 0 ? 'AppDomain unloaded — the build output is free to rebuild' : 'nothing was loaded from that output'));
    return r.released > 0;
  } catch (e) {
    output.appendLine(`[engine:net48] release ${assemblyPath} failed: ${e instanceof Error ? e.message : String(e)}`);
    return false;
  }
}

/**
 * 1.0.0 — auto-release the net48 build-output lock the moment VS Code loses OS focus, so the user can switch to
 * Visual Studio and rebuild WITHOUT first running the release command. The net48 preview pins the user's dlls in
 * place (ShadowCopyFiles must stay OFF for delay-signed vendor graphs like DevExpress), which fails their own build
 * with MSB3027 for the lifetime of an open designer. Releasing on window blur means the lock only ever exists while
 * the designer window is actually in the foreground — which matches the mental model and covers the overwhelmingly
 * common "alt-tab to VS and Build" flow. Silent (log only, no popups) since it fires on every focus change.
 *
 * Gated to cost nothing normally: only acts when a net48 engine is live AND an open designer is currently a compiled
 * preview (something is genuinely pinned by an open tab). Reuses the same engine-side ReleaseAllCompiledAssemblies +
 * bounded-RPC + recycle-on-stuck-unload the manual command does, so the release is as robust. Returns true if handles
 * were freed (so the caller can re-render the active preview on refocus to pick up the just-built output).
 */

async function autoReleaseNet48OnBlur(): Promise<boolean> {
  let released = false;
  for (const engine of runningNet48Engines()) released = await autoReleaseNet48WorkerOnBlur(engine) || released;
  return released;
}

async function autoReleaseNet48WorkerOnBlur(eng: EngineHandle): Promise<boolean> {
  // Same "process is really alive" facts releaseNet48Output checks; never start an engine just to release.
  if (!eng || shuttingDown || eng.process.exitCode != null || eng.process.signalCode != null) return false;
  // Nothing an OPEN designer pins ⇒ nothing to do. (A source-switched leak that no session names is left to the
  // manual command, exactly as today — auto-release deliberately stays cheap and only fires for open previews.)
  const inUse = DesignerHub.instance.net48OutputsInUse();
  if (inUse.length === 0) return false;
  let result;
  try {
    // Bound the RPC like the command: a wedged STA dispatcher must not hang the release with the dll still pinned.
    result = await Promise.race([
      releaseAllCompiledAssemblies(eng),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('release RPC timed out')), 5000)),
    ]);
  } catch (err) {
    output.appendLine('[release:blur] engine did not answer in time; recycling: ' + String(err));
    await recycleNet48Engine(eng, 'buildRelease'); // frees the handles the OS way
    return true;
  }
  if (result.failed > 0) {
    output.appendLine(`[release:blur] ${result.failed}/${result.attempted} domains would not unload; recycling engine`);
    await recycleNet48Engine(eng, 'buildRelease');
    return true;
  }
  if (result.released > 0) {
    output.appendLine(`[release:blur] released ${result.released} .NET Framework build output(s) on focus loss — you can rebuild in Visual Studio now`);
    return true;
  }
  return false;
}

/** What a net48 worker may still run while a build owns the .NET Framework output: the release itself and protocol
 * housekeeping. Everything else — render, describe, live edit, toolbox reflection — can load the user's assemblies and
 * re-pin the very output the build is about to overwrite (MSB3027), so it waits until the build ends. */
const NET48_BUILD_SAFE_METHODS = new Set(['ReleaseAllCompiledAssemblies', 'ReleaseCompiledAssembly', 'Ping', 'GetCapabilities']);

function net48BuildAdmission(method: string): string | undefined {
  return DesignerHub.instance.net48TaskActive && !NET48_BUILD_SAFE_METHODS.has(method) ? BUILD_TASK_ACTIVE : undefined;
}

/** Build/test-task release path. It shares the same bounded unload/recycle guarantees as the manual command but is
 * silent UI-wise: the canvas itself explains that its last-good frame is view-only while the task owns the output. */
async function releaseNet48ForTask(taskName: string): Promise<boolean> {
  const workers = runningNet48Engines();
  if (workers.length === 0) return false;
  let released = true;
  for (const engine of workers) released = await releaseNet48WorkerForTask(engine, taskName) && released;
  return released;
}

async function releaseNet48WorkerForTask(eng: EngineHandle, taskName: string): Promise<boolean> {
  if (!eng || shuttingDown || eng.process.exitCode != null || eng.process.signalCode != null) return false;
  try {
    const result = await Promise.race([
      releaseAllCompiledAssemblies(eng),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('release RPC timed out')), 5000)),
    ]);
    if (result.failed > 0) {
      output.appendLine(`[release:task] ${taskName}: ${result.failed}/${result.attempted} domains would not unload; recycling engine`);
      return recycleNet48Engine(eng, 'buildRelease');
    }
    output.appendLine(`[release:task] ${taskName}: released ${result.released} net48 output(s) for the task`);
    return true;
  } catch (err) {
    output.appendLine(`[release:task] ${taskName}: release failed/timed out; recycling engine: ${String(err)}`);
    return recycleNet48Engine(eng, 'buildRelease');
  }
}

// ---------------------------------------------------------------------------------------------------------------
// 1.8.0 — release the .NET Framework output for a build started OUTSIDE VS Code (Visual Studio, an external
// `msbuild`, another IDE).
//
// Why this exists. The net48 preview loads the user's dlls IN PLACE and pins them (ShadowCopyFiles must stay off for
// delay-signed vendor graphs — see DomainManager). Everything that released that pin so far needed the build to be
// visible to VS Code: the task coordination above only sees VS Code tasks, and the focus-loss release is opt-in and
// charges every alt-tab. A user who edits in VS Code and builds in Visual Studio therefore hit
//   MSB3027: ... The file is locked by: "WinFormsDesigner.Engine.Net48"
// with nothing in the product releasing it for them.
//
// The trigger is the build itself, not the user's focus: watch the intermediate `obj` directory MSBuild compiles
// into, plus the pinned output directory, and release the moment an assembly is written. The compiler writes
// obj\…\App.exe seconds before MSBuild copies it over bin\…\App.exe, and the Copy task retries for ~10s even if we
// are late, so the handles are gone before the copy needs them. Costs nothing when no build runs — unlike a
// focus-loss release, the only reload it forces is one the new build made necessary anyway.
//
// The `obj` watch is the load-bearing one, and it is derived from the FORM's own project (DesignerHub
// .net48BuildWatchTargets) rather than guessed from the output path. Watching only the output directory cannot work
// on its own: if the copy is refused because we still pin the destination, the destination never changes, so no
// event is ever raised — the signal has to come from something the build CAN write.
const externalBuildWatchers = new Map<string, fs.FSWatcher>();
let externalBuildResync: ReturnType<typeof setTimeout> | undefined;
/** Retry cadence for a watch that could not be armed — a Clean deletes `obj`/`bin` and recreates it moments later,
 * and without this the directory would stay unwatched until some unrelated editor event happened to re-sync. */
const EXTERNAL_BUILD_REARM_MS = 5000;

/** The release state machine (ordering + bounded waiting live in externalBuild.ts, where they are unit-tested);
 * this file owns the watchers that feed it and the engine calls it makes. */
const externalBuild = new ExternalBuildRelease({
  outputsInUse: () => DesignerHub.instance.net48OutputsInUse(),
  stamp: (file) => outputStamp(file),
  begin: () => DesignerHub.instance.beginNet48Task(t('host.buildTask.external')),
  release: () => releaseNet48ForTask('external build'),
  end: async () => {
    await DesignerHub.instance.endNet48Task();
    syncExternalBuildWatch(); // outputs may have moved while the previews were view-only
  },
});

function releaseOnExternalBuild(): boolean {
  return vscode.workspace.getConfiguration('winformsDesigner').get<boolean>('net48.releaseOnExternalBuild', true);
}

/** Existing `obj` directories to watch for a target: the owning project's own (authoritative — it holds even for a
 * custom OutputPath), else the conventional guess from a `bin\<Config>[\<Tfm>]` output. */
function intermediateDirsFor(target: { output: string; projectDir?: string }): string[] {
  const candidates = target.projectDir
    ? [path.join(target.projectDir, 'obj'), ...intermediateDirCandidates(path.dirname(target.output))]
    : intermediateDirCandidates(path.dirname(target.output));
  const found: string[] = [];
  for (const dir of candidates) {
    if (found.includes(dir)) continue;
    try { if (fs.statSync(dir).isDirectory()) found.push(dir); } catch { /* not there → nothing to watch */ }
  }
  return found;
}

/** (Re)build the watch set from the outputs open designers currently pin. Idempotent — safe to call on any signal
 * that a designer opened, closed, switched control source or changed engine. */
function syncExternalBuildWatch(): void {
  if (externalBuildResync) { clearTimeout(externalBuildResync); externalBuildResync = undefined; }
  const wanted = new Map<string, boolean>(); // dir → watch recursively
  if (!shuttingDown && releaseOnExternalBuild()) {
    for (const target of DesignerHub.instance.net48BuildWatchTargets()) {
      wanted.set(path.dirname(target.output), false);
      // recursive: the compiled assembly sits under obj\<Config>\<Tfm>\
      for (const obj of intermediateDirsFor(target)) wanted.set(obj, true);
    }
  }
  for (const [dir, watcher] of [...externalBuildWatchers]) {
    if (wanted.has(dir)) continue;
    try { watcher.close(); } catch { /* already closed */ }
    externalBuildWatchers.delete(dir);
    outputBaselines.delete(dir);
  }
  let armed = 0;
  for (const [dir, recursive] of wanted) {
    if (externalBuildWatchers.has(dir)) { armed++; continue; }
    try {
      if (!recursive) outputBaselines.set(dir, snapshotOutputDir(dir));
      const watcher = fs.watch(dir, { recursive, persistent: false },
        (event, name) => onExternalBuildWrite(event, name, recursive ? 'intermediate' : 'output', dir));
      // A watch dies under us when its directory is deleted — exactly what a Clean does before recreating it. Drop
      // it and schedule a re-arm; leaving it out until the next unrelated editor event is how a Clean+Rebuild would
      // slip past the release entirely.
      watcher.on('error', () => {
        try { watcher.close(); } catch { /* already closed */ }
        externalBuildWatchers.delete(dir);
        scheduleExternalBuildRearm();
      });
      externalBuildWatchers.set(dir, watcher);
      armed++;
    } catch {
      // Unwatchable right now (deleted mid-Clean, permissions, watch limits): retry, and meanwhile the manual
      // release command and the task coordination still cover the user.
    }
  }
  if (armed < wanted.size) scheduleExternalBuildRearm();
}

/** Try the watch set again shortly — for a directory that did not exist (or died) at sync time. Self-cancelling:
 * syncExternalBuildWatch only re-arms while something is still missing. */
function scheduleExternalBuildRearm(): void {
  if (externalBuildResync || shuttingDown) return;
  externalBuildResync = setTimeout(() => {
    externalBuildResync = undefined;
    syncExternalBuildWatch();
  }, EXTERNAL_BUILD_REARM_MS);
}

function closeExternalBuildWatch(): void {
  for (const [dir, watcher] of [...externalBuildWatchers]) {
    try { watcher.close(); } catch { /* already closed */ }
    externalBuildWatchers.delete(dir);
  }
  outputBaselines.clear();
  if (externalBuildResync) { clearTimeout(externalBuildResync); externalBuildResync = undefined; }
  externalBuild.dispose();
}

/** Content stamps of the files in each watched OUTPUT directory, taken when the watch is armed and advanced on every
 * event, so a metadata-only event (see isOutputBuildActivity) can be told apart from a write. */
const outputBaselines = new Map<string, Map<string, OutputFileStamp>>();

function contentStamp(file: string): OutputFileStamp {
  try {
    const st = fs.statSync(file);
    return { content: `${st.mtimeMs}:${st.size}`, readOnly: (st.mode & 0o200) === 0 };
  } catch { return { content: 'absent', readOnly: false }; }
}

function snapshotOutputDir(dir: string): Map<string, OutputFileStamp> {
  const stamps = new Map<string, OutputFileStamp>();
  try {
    for (const entry of fs.readdirSync(dir)) stamps.set(entry.toLowerCase(), contentStamp(path.join(dir, entry)));
  } catch { /* unreadable now → every named change counts until the next arm */ }
  return stamps;
}

function onExternalBuildWrite(eventType: string, rawName: string | Buffer | null, where: BuildWriteOrigin, dir: string): void {
  const name = rawName == null ? null : rawName.toString();
  // In the INTERMEDIATE tree only a written assembly means a copy over our pinned output is coming — reacting to the
  // rest (.cache / .AssemblyInfo.cs / .editorconfig, rewritten constantly by design-time builds) would unload the
  // preview for nothing.
  if (where === 'intermediate' && !isAssemblyWrite(name)) return;
  let copyLanded = true;
  if (where === 'output') {
    const baseline = name ? outputBaselines.get(dir) : undefined;
    const key = name?.toLowerCase() ?? '';
    const after = name ? contentStamp(path.join(dir, name)) : { content: 'absent', readOnly: false };
    const activity = classifyOutputEvent(eventType, name, baseline?.get(key), after);
    if (name) baseline?.set(key, after);
    if (!activity) return;
    // Only a written assembly proves the copy landed; a signal starts or extends the release without ending the wait.
    copyLanded = activity === 'write' && isAssemblyWrite(name);
  }
  const starting = !externalBuild.active;
  externalBuild.onWrite(where, copyLanded);
  // Name what started a release, so a preview that went view-only without a build in sight can be explained.
  if (starting && externalBuild.active) {
    output.appendLine(`[release:task] external build detected: ${eventType} of ${name ?? '<unnamed>'} in ${dir} (${where})`);
  }
}

function outputStamp(file: string): number {
  try { const st = fs.statSync(file); return st.mtimeMs + st.size; } catch { return -1; }
}

async function runCoordinatedTask(group: 'build' | 'test'): Promise<void> {
  const tasks = (await vscode.tasks.fetchTasks()).filter((task) => {
    const id = task.group?.id?.toLowerCase();
    if (id === group) return true;
    // Some C# extensions omit Task.group. Keep the fallback narrow to the requested group.
    const name = task.name.toLowerCase();
    return group === 'build' ? /\b(build|rebuild)\b/.test(name) : /\btest\b/.test(name);
  });
  if (!tasks.length) {
    void vscode.window.showInformationMessage(t('host.task.none', { group }));
    return;
  }
  let task = tasks[0];
  if (tasks.length > 1) {
    const pick = await vscode.window.showQuickPick(
      tasks.map((candidate) => ({
        label: candidate.name,
        description: candidate.source,
        detail: candidate.scope === vscode.TaskScope.Global ? t('host.task.scope.global')
          : candidate.scope === vscode.TaskScope.Workspace ? t('host.task.scope.workspace') : '',
        task: candidate,
      })),
      { title: group === 'build' ? t('host.task.pickBuild') : t('host.task.pickTest') },
    );
    if (!pick) return;
    task = pick.task;
  }

  // Coordinate every build/test task, not only while a .NET Framework preview is open (see onDidStartTask).
  const key = taskCoordinationKey({
    groupId: task.group?.id,
    name: task.name,
    definitionType: typeof task.definition?.type === 'string' ? task.definition.type : undefined,
    source: task.source,
  });
  DesignerHub.instance.beginNet48Task(task.name);
  await releaseNet48ForTask(task.name); // hard barrier: executeTask is not called until every domain is free/recycled
  preReleasedTaskKeys.set(key, (preReleasedTaskKeys.get(key) ?? 0) + 1);
  try {
    await vscode.tasks.executeTask(task);
  } catch (err) {
    const pending = preReleasedTaskKeys.get(key) ?? 0;
    // If the lifecycle event consumed the reservation, it owns the matching endTask transition. Otherwise execute
    // failed before start and this command must unwind the view-only task depth itself.
    if (pending > 0) {
      if (pending === 1) preReleasedTaskKeys.delete(key);
      else preReleasedTaskKeys.set(key, pending - 1);
      await DesignerHub.instance.endNet48Task();
    }
    void vscode.window.showErrorMessage(t('host.task.startFailed', { error: String(err) }));
  }
}

/**
 * "Release .NET Framework Assembly (for Rebuild)": free the build output(s) the net48 preview is holding open, so
 * the user's own `dotnet build` / VS build stops failing with MSB3027 — without closing the designer. The preview
 * keeps showing its current picture; the next render reloads the output from disk (paying a domain reload).
 *
 * Releases EVERY net48 output in use rather than just the active designer's. That is both simpler and more correct:
 *   • a rebuild is a project/solution-wide action — releasing one output while another open designer still pins its
 *     own leaves the build failing with the identical error, so a per-designer release would look broken;
 *   • there is no ambiguity to resolve. The user reaches for this from the terminal / build output, where there is
 *     no active designer at all — the very case a "the active one" rule would have to guess about;
 *   • it costs nothing but a domain reload on the next render of the affected designers, which the rebuild the user
 *     is about to run forces anyway.
 *
 * A no-op with a clear message (never an error) when nothing is held — no net48 designer open, no net48 engine
 * running, or the engine has no domain for that output.
 */
async function releaseFrameworkAssemblies(): Promise<void> {
  const workers = runningNet48Engines();
  if (workers.length === 0 || shuttingDown) {
    void vscode.window.showInformationMessage(t('host.notify.releaseAssembly.none'));
    return;
  }
  for (const engine of workers) await releaseFrameworkWorkerAssemblies(engine);
}

async function releaseFrameworkWorkerAssemblies(eng: EngineHandle): Promise<void> {
  // Ask the ENGINE to release everything it holds, rather than releasing the outputs the HOST believes are in use.
  // net48OutputsInUse() can only name the assembly each open session is CURRENTLY routed to — but a session that
  // switched control source (or moved net48 → modern) silently forgets the output it previously pinned, and then no
  // session names it. That output stayed locked until the engine process exited, and this very command reported
  // "nothing to release" while the user's rebuild kept failing. Only the engine knows what it actually loaded.
  if (!eng || shuttingDown) { // never START an engine just to release: no engine ⇒ nothing is held
    void vscode.window.showInformationMessage(t('host.notify.releaseAssembly.none'));
    return;
  }
  // Bound the RPC: a net48 render can wedge the child's single-threaded STA dispatcher (a stuck ctor/paint
  // does an unconditional Wait()), and StreamJsonRpc serializes synchronous requests — so a release queued behind it
  // would never return, and the command would hang with the dll still pinned. On timeout we recycle the engine, which
  // frees the handles the OS way.
  let result;
  try {
    result = await Promise.race([
      releaseAllCompiledAssemblies(eng),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('release RPC timed out')), 5000)),
    ]);
  } catch (err) {
    output.appendLine('[release] engine did not answer in time; recycling: ' + String(err));
    await reportRecycle(eng);
    return;
  }
  if (result.failed > 0) {
    // Some AppDomains refused to unload (a control spun a non-cooperative thread) and STILL pin their dlls — reporting
    // success would send the user to a rebuild that fails with the same lock. Recycling the process is the
    // only sure release.
    output.appendLine(`[release] ${result.failed}/${result.attempted} domains would not unload; recycling engine`);
    await reportRecycle(eng);
    return;
  }
  // failed === 0: every held domain unloaded cleanly (or nothing was held). Both are honestly "you can rebuild now".
  void vscode.window.showInformationMessage(
    result.released > 0 ? t('host.notify.releaseAssembly.done') : t('host.notify.releaseAssembly.none'));
}

/** Recycle the net48 engine that was captured for THIS release, and report the TRUTH: success only if the process is
 *  confirmed gone (its handles are then freed); otherwise a warning, because a lingering process still pins the dll and
 *  the rebuild would still fail. */
async function reportRecycle(handle: EngineHandle | undefined): Promise<void> {
  const freed = await recycleNet48Engine(handle, 'buildRelease');
  if (freed) void vscode.window.showInformationMessage(t('host.notify.releaseAssembly.recycled'));
  else void vscode.window.showWarningMessage(t('host.notify.releaseAssembly.stuck'));
}

/** In-flight net48 recycle, so getEngine('net48') and a second Release invocation share the ONE teardown instead of
 * racing it. Null when not recycling. */
const net48Recycling = new Map<EngineHandle, Promise<boolean>>();
/** Set true when a recycle could NOT confirm the old process exited: it may still pin the dll, so getEngine('net48')
 * must NOT start a replacement beside it. Cleared if that process's exit finally arrives. */
const blockedNet48Processes = new Set<EngineHandle['process']>();

/**
 * 1.0.0 — force-recycle the net48 engine: kill the EXACT captured process and WAIT for a CONFIRMED exit, so the OS
 * actually releases every pinned dll handle before we tell the user rebuilding is safe. Returns true only when the
 * process is known to have exited.
 *
 * Barriered: concurrent callers (and getEngine) share the one in-flight recycle. Takes the exact handle captured for
 * this operation rather than re-reading the map — an `onLost` (which also fires on a mere RPC-connection close) can
 * clear the map entry while the process is still alive, so the map is not a reliable source of the process to kill.
 */
function recycleNet48Engine(handle: EngineHandle | undefined, reason: EngineExitReason = 'recycle'): Promise<boolean> {
  const target = handle ?? engines.get('net48');
  if (!target) return Promise.resolve(true);
  const existing = net48Recycling.get(target);
  if (existing) return existing;
  const pending = doRecycleNet48(target, reason).finally(() => { net48Recycling.delete(target); });
  net48Recycling.set(target, pending);
  return pending;
}

async function doRecycleNet48(handle: EngineHandle | undefined, reason: EngineExitReason): Promise<boolean> {
  const target = handle ?? engines.get('net48');
  if (target) engines.deleteValue(target);
  for (const pending of engineStarts.values()) if (pending.value === target) engineStarts.deleteValue(pending);
  if (!target) return true; // nothing to recycle → the handles are already free
  const proc = target.process;
  // Already terminated? A signal-killed child keeps exitCode === null but records signalCode (Node docs), and its
  // single 'exit' event may have fired BEFORE we attach the listener below — so a stale listener-only wait would hang
  // and latch net48Blocked forever. Check both fields first.
  if (proc.exitCode != null || proc.signalCode != null) { blockedNet48Processes.delete(proc); return true; }
  blockedNet48Processes.add(proc); // block a replacement start until every pinned old process has exited
  proc.once('exit', () => { blockedNet48Processes.delete(proc); });
  // `process.killed` only means a signal was SENT, not that the process ended (Node docs), so resolve exit ONLY from a
  // real exit event or an already-recorded exit/signal code — never from `killed`.
  const exited = new Promise<boolean>((resolve) => proc.once('exit', () => resolve(true)));
  const deadline = (ms: number) => new Promise<boolean>((r) => setTimeout(() => r(false), ms));
  try { target.dispose(reason); } catch { /* already dead */ }
  if (await Promise.race([exited, deadline(3000)])) return true;
  // Lingering (a wedged native thread) — escalate to an unconditional kill and wait a little longer.
  terminateEngineProcess(proc, reason, 'SIGKILL');
  return Promise.race([exited, deadline(2000)]); // if this resolves false, net48Blocked stays true until the exit lands
}

/**
 * 1.0.1 "Stop the Designer Preview Engine": shut down every resident engine process on demand. The modern and net48
 * engines start lazily, stay warm for the bounded idle-reuse window, and recycle after the last designer closes. This
 * command remains the immediate explicit off switch when the user does not want to wait for the idle budget to elapse.
 * It also provides the common bounded stop implementation reused by the automatic idle lifecycle.
 *
 * Deliberately does NOT set shuttingDown: the engine is meant to come back on the next open/render (getEngine restarts
 * it). net48 goes through the careful recycle (kill + confirmed-exit wait) which ALSO frees any build output it had
 * pinned and clears the restart-block flag on the confirmed exit; the modern engine is disposed and awaited with the
 * same SIGKILL escalation. Pending startups are cancelled and awaited as well, even with live consumers.
 */
/** Roadmap 2.2.0 rollback: freeze admission, settle running operations, refuse undecided durable state, release worker
 * ownership — then the user installs the previous version and reloads. Interactive by default; the installed
 * upgrade/downgrade acceptance calls it with `interactive: false` and an explicit answer for undecided outcomes. */
/** Identifies the newest preparation: a Resume offered by an older one must not thaw a freeze a newer one relies on. */
let rollbackGeneration = 0;
let rollbackCommandRunning = false;

async function prepareRollbackCommand(context: vscode.ExtensionContext,
  options: { interactive?: boolean; acceptUnresolved?: boolean } = {}): Promise<RollbackPreparationResult> {
  const interactive = options.interactive !== false;
  if (rollbackCommandRunning) {
    // Neither a new generation nor a Resume: the running preparation owns the freeze until it answers.
    const blockers = [{ kind: 'operationsRunning' as const, id: 'preparation', detail: 'a rollback preparation is already running' }];
    if (interactive) void vscode.window.showWarningMessage(t('host.rollback.blocked', { count: 1, detail: blockers[0].detail }));
    return { ready: false, blockers, acknowledged: [], stoppedWorkers: 0 };
  }
  rollbackCommandRunning = true;
  try { return await runRollbackPreparation(context, interactive, options.acceptUnresolved === true); }
  finally { rollbackCommandRunning = false; }
}

async function runRollbackPreparation(context: vscode.ExtensionContext, interactive: boolean,
  acceptUnresolved: boolean): Promise<RollbackPreparationResult> {
  const generation = ++rollbackGeneration;
  const resume = (choice: string | undefined): void => {
    if (choice === t('host.rollback.resume') && generation === rollbackGeneration) setHostMutationAdmissionFrozen(false);
  };
  const result = await prepareRollback({
    storageRoot: context.globalStorageUri.fsPath,
    isFrozen: () => hostMutationAdmissionFrozen(),
    invalidationEpoch: () => rollbackInvalidationEpoch(),
    freeze: () => setHostMutationAdmissionFrozen(true),
    thaw: () => setHostMutationAdmissionFrozen(false),
    settleInFlight: (timeoutMs) => settleAllHostMutations(timeoutMs),
    // With auto-save on, VS Code would write these after the switch was certified (or fail against the freeze).
    unsavedAutoSaveTargets: () => {
      const autoSaves = (uri: vscode.Uri): boolean =>
        vscode.workspace.getConfiguration('files', uri).get<string>('autoSave', 'off') !== 'off';
      const texts = vscode.workspace.textDocuments.filter((d) => d.isDirty && !d.isUntitled && autoSaves(d.uri));
      return texts.length + DesignerHub.instance.dirtyDesignerUris().filter(autoSaves).length;
    },
    stopWorkers: () => stopEnginesConfirmed(),
    confirmUnresolved: async (items) => {
      if (!interactive) return acceptUnresolved;
      const choice = await vscode.window.showWarningMessage(t('host.rollback.confirmUnresolved', { count: items.length }),
        { modal: true }, t('host.rollback.switchAnyway'));
      return choice === t('host.rollback.switchAnyway');
    },
  });
  output.appendLine(`[rollback] ${result.ready ? 'ready' : 'refused'}: stopped=${result.stoppedWorkers}; `
    + `blockers=${result.blockers.map((b) => `${b.kind}:${b.id}`).join(',') || 'none'}; acknowledged=${result.acknowledged.length}`);
  if (interactive) {
    if (result.ready) {
      void vscode.window.showInformationMessage(t('host.rollback.ready'), t('host.rollback.resume')).then(resume);
    } else {
      // A refusal keeps an earlier successful preparation's freeze; this notice then carries the way back.
      const stillFrozen = hostMutationAdmissionFrozen();
      void vscode.window.showWarningMessage(t('host.rollback.blocked',
        { count: result.blockers.length, detail: result.blockers[0]?.detail ?? '' }),
      ...(stillFrozen ? [t('host.rollback.resume')] : [])).then(resume);
    }
  }
  return result;
}

async function stopEnginesCore(reason: EngineExitReason = 'manualStop'): Promise<number> {
  return (await stopEnginesConfirmed(reason)).stopped;
}

/** Stop every engine and report how many processes still have no confirmed exit — the mapped handles, and any spawned
 * child (a failed recycle may already have dropped its handle from the map while the process lives on). */
async function stopEnginesConfirmed(reason: EngineExitReason = 'manualStop'): Promise<{ stopped: number; survivors: number }> {
  const stopped = await stopMappedEngines(reason);
  const survivors = [...liveProcs].filter((proc) => proc.exitCode == null && proc.signalCode == null).length;
  return { stopped, survivors };
}

async function stopMappedEngines(reason: EngineExitReason): Promise<number> {
  const live = (h: EngineHandle | undefined): boolean =>
    !!h && h.process.exitCode == null && h.process.signalCode == null;
  const net48 = [...engines.entries()].filter(([kind, handle]) => kind === 'net48' && live(handle)).map(([, handle]) => handle);
  const modern = [...engines.entries()].filter(([k, h]) => k !== 'net48' && live(h)).map(([, h]) => h);
  const pendingStarts = [...engineStarts.values()].filter((startup) => !startup.value);
  const running = net48.length + modern.length;
  if (running === 0 && pendingStarts.length === 0) return 0;
  for (const startup of pendingStarts) startup.stop();
  // net48 first: recycle also releases the pinned dll and clears net48Blocked once the exit is confirmed.
  for (const handle of net48) await recycleNet48Engine(handle, reason);
  const deadline = (ms: number) => new Promise<boolean>((r) => setTimeout(() => r(false), ms));
  for (const h of modern) {
    const proc = h.process;
    // Drop from the maps BEFORE disposing so a concurrent getEngine sees it gone and starts fresh rather than handing
    // back a dying handle (mirrors doRecycleNet48's remove-first ordering).
    engines.deleteValue(h);
    for (const pending of engineStarts.values()) if (pending.value === h) engineStarts.deleteValue(pending);
    if (proc.exitCode != null || proc.signalCode != null) continue;
    const exited = new Promise<boolean>((resolve) => proc.once('exit', () => resolve(true)));
    try { h.dispose(reason); } catch { /* already dead */ }
    if (await Promise.race([exited, deadline(3000)])) continue;
    terminateEngineProcess(proc, reason, 'SIGKILL');
    await Promise.race([exited, deadline(2000)]);
  }
  await Promise.all(pendingStarts.map((startup) => startup.waitForCleanup()));
  return running + pendingStarts.length;
}

function cancelIdleEngineRecycle(): void {
  if (!idleEngineRecycleTimer) return;
  clearTimeout(idleEngineRecycleTimer);
  idleEngineRecycleTimer = undefined;
}

function engineLifecycleState(): {
  openDesignerSessions: number;
  mappedEngines: readonly { kind: EngineKind; pid: number; running: boolean }[];
  liveProcessPids: readonly number[];
  idleRecycleScheduled: boolean;
  idleRecycleInFlight: boolean;
  idleRecycleBudgetMs: number;
} {
  const mappedEngines = [...engines.entries()]
    .map(([kind, handle]) => ({
      kind,
      pid: handle.process.pid ?? -1,
      running: handle.process.exitCode == null && handle.process.signalCode == null,
    }))
    .sort((a, b) => a.kind.localeCompare(b.kind));
  return {
    openDesignerSessions: DesignerHub.instance.openSessionCount,
    mappedEngines,
    liveProcessPids: [...liveProcs].map((proc) => proc.pid ?? -1).filter((pid) => pid > 0).sort((a, b) => a - b),
    idleRecycleScheduled: idleEngineRecycleTimer !== undefined,
    idleRecycleInFlight: idleEngineRecycleInFlight !== null,
    idleRecycleBudgetMs: ENGINE_IDLE_RECYCLE_MS,
  };
}

/** Extension Host E2E fault trigger. It deliberately does not clear maps, record a crash, start a replacement, or
 * touch a session: the real ChildProcess exit/connection-loss handlers above must perform every recovery step. This
 * function is reachable only through activate()'s WFD_EXTENSION_HOST_E2E return value, never as a product command. */
function crashMappedEngineForRecoveryTest(kind: EngineKind, expectedPid?: number): { pid: number; signaled: boolean } {
  if (expectedPid !== undefined && (!Number.isSafeInteger(expectedPid) || expectedPid <= 0)) {
    throw new Error('expected engine process id must be a positive safe integer');
  }
  const handle = expectedPid === undefined ? engines.get(kind)
    : [...engines.entries()].find(([runtime, candidate]) => runtime === kind && candidate.process.pid === expectedPid)?.[1];
  if (!handle || handle.process.exitCode != null || handle.process.signalCode != null) {
    throw new Error(`no running ${kind} engine${expectedPid === undefined ? '' : ` with process id ${expectedPid}`} is mapped`);
  }
  const pid = handle.process.pid;
  if (!pid || pid <= 0) throw new Error(`${kind} engine has no operating-system process id`);
  return { pid, signaled: handle.process.kill('SIGKILL') };
}

/** Arm only the next schedule delay; the timer, zero-session gate, stop path, and process-exit waits stay product code. */
function armNextIdleEngineRecycle(delayMs: number): void {
  if (!Number.isFinite(delayMs)) throw new Error('idle recycle delay must be finite');
  nextIdleEngineRecycleDelayForTest = Math.max(25, Math.min(5_000, Math.round(delayMs)));
  if (DesignerHub.instance.openSessionCount === 0) scheduleIdleEngineRecycle();
}

function scheduleIdleEngineRecycle(): void {
  cancelIdleEngineRecycle();
  if (shuttingDown || DesignerHub.instance.openSessionCount !== 0 || idleEngineRecycleInFlight) return;
  const delayMs = nextIdleEngineRecycleDelayForTest ?? ENGINE_IDLE_RECYCLE_MS;
  nextIdleEngineRecycleDelayForTest = undefined;
  idleEngineRecycleTimer = setTimeout(() => {
    idleEngineRecycleTimer = undefined;
    if (shuttingDown || DesignerHub.instance.openSessionCount !== 0 || idleEngineRecycleInFlight) return;
    const run = stopEnginesCore('idle').then((stopped) => {
      if (stopped > 0) output.appendLine(`[engine:idle] recycled ${stopped} preview engine(s) after the last designer closed`);
      return stopped;
    }, (error) => {
      output.appendLine(`[engine:idle] recycle failed: ${String(error)}`);
      return 0;
    });
    idleEngineRecycleInFlight = run;
    void run.finally(() => {
      if (idleEngineRecycleInFlight === run) idleEngineRecycleInFlight = null;
    });
  }, delayMs);
}

async function stopPreviewEngines(): Promise<void> {
  if (await stopEnginesCore() === 0) {
    void vscode.window.showInformationMessage(t('host.notify.stopEngines.none'));
    return;
  }
  output.appendLine('[stop] preview engine(s) stopped on request');
  void vscode.window.showInformationMessage(t('host.notify.stopEngines.done'));
}

/**
 * 1.0.2 "Restart the Designer Preview Engine": stop every resident engine, then bring a fresh one straight back by
 * re-rendering the active designer (a stopped engine otherwise only restarts on the next render, so a bare Stop is not
 * a restart). This is the one-click "give me a clean engine" affordance for a wedged or stale engine; net48 also drops
 * the pinned build output and reloads it. With no designer open there is nothing to render against, so it just reports
 * the stop and the engine starts fresh on the next open/render.
 */
async function restartPreviewEngines(): Promise<void> {
  const session = DesignerHub.instance.activeSession;
  const stopped = await stopEnginesCore('recycle');
  // The user chose to restart (often from the crash-loop notice): give the new processes a fresh recovery budget.
  for (const kind of ['modern', 'net48'] as const) engineRecovery.reset(kind);
  if (session) {
    // rerenderFromDoc → the render pipeline → getEngine → a brand-new engine process; net48 may fail-closed if the
    // recycle above could not confirm the old exit (net48Blocked), in which case the next render recovers.
    try { await session.rerenderFromDoc(); } catch { /* the next render will start the engine */ }
    output.appendLine('[restart] preview engine restarted + active designer reloaded');
    void vscode.window.showInformationMessage(t('host.notify.restartEngines.done'));
  } else if (stopped > 0) {
    output.appendLine('[restart] preview engine(s) stopped; will start fresh on the next render');
    void vscode.window.showInformationMessage(t('host.notify.restartEngines.pending'));
  } else {
    void vscode.window.showInformationMessage(t('host.notify.stopEngines.none'));
  }
}

export function getAssemblyOverride(file: string): string | undefined {
  // an explicit per-form choice (Select Control Assembly) wins over the config setting and auto-detection.
  const picked = getControlSource(file);
  if (picked) return picked;
  const uri = vscode.Uri.file(file);
  const raw = vscode.workspace.getConfiguration('winformsDesigner', uri).get<string>('assemblyPath');
  if (!raw || !raw.trim()) {
    return undefined;
  }
  let p = raw.trim();
  if (p === '~' || p.startsWith('~/') || p.startsWith('~\\')) {
    p = path.join(os.homedir(), p.slice(1));
  }
  if (!path.isAbsolute(p)) {
    const folder = vscode.workspace.getWorkspaceFolder(uri);
    p = path.join(folder ? folder.uri.fsPath : path.dirname(file), p);
  }
  if (!fs.existsSync(p)) {
    warnMissingAssembly(p);
    return undefined; // fall back to auto-discovery, but the user is told why (vs a silent wrong render)
  }
  return p;
}

/**
 * Extra assembly-probe dirs for the net48 engine (`winformsDesigner.net48.probeDirectories`) — where a vendor SDK's
 * assemblies live when they are neither next to the target's build output nor in the GAC.
 *
 * Window-scoped and read once per engine START (not per render): the engine caches one child AppDomain per target
 * bin dir and binds probe dirs when that domain is created, so a mid-session change can't retroactively apply —
 * the setting description tells the user to reload. Missing dirs are NOT warned about here; the engine drops
 * non-existent entries, and unlike `assemblyPath` (one path, silently wrong render if unset) a stale probe dir is
 * inert.
 */
function getProbeDirectories(): string[] {
  const raw = vscode.workspace.getConfiguration('winformsDesigner').get<string[]>('net48.probeDirectories');
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((d): d is string => typeof d === 'string')
    .map((d) => {
      let p = d.trim();
      if (p === '~' || p.startsWith('~/') || p.startsWith('~\\')) p = path.join(os.homedir(), p.slice(1));
      return p;
    })
    .filter((d) => d.length > 0);
}

/**
 * Whether deleting a form also deletes the generated files that only exist for it (default: yes) — its
 * `.Designer.cs` and its `.resx` / `.<culture>.resx`. Off leaves them behind, which is what happened before this
 * existed: the form was gone and its resources stayed as orphans (issue #3).
 */
function deleteFormSiblings(): boolean {
  return vscode.workspace.getConfiguration('winformsDesigner').get<boolean>('deleteFormSiblings', true);
}

/**
 * Whether the net48 engine confines its preview windows to a desktop that is never displayed (default: yes).
 *
 * A compiled preview realizes the REAL form, so the form's own Load/Shown code runs and can open windows of its own —
 * a splash screen, a docking panel, a dialog — which used to appear on the user's screen next to VS Code. Turning
 * this off makes them visible again, and exists only to diagnose a vendor control that misbehaves off-desktop.
 * Read once per engine START (the desktop is chosen when the process is created), so a change needs the engine to be
 * restarted — the setting description says so.
 */
function isolateRenderWindows(): boolean {
  return vscode.workspace.getConfiguration('winformsDesigner').get<boolean>('net48.isolateRenderWindows', true);
}

/** One warning per missing path (config is read on every render — don't spam on each save/re-render). */
function warnMissingAssembly(resolved: string): void {
  if (warnedAssemblyPaths.has(resolved)) {
    return;
  }
  warnedAssemblyPaths.add(resolved);
  output.appendLine('winformsDesigner.assemblyPath not found, using auto-discovery: ' + resolved);
  void vscode.window.showWarningMessage(
    t('host.notify.assemblyPath.missing', { path: resolved }),
  );
}

function resolveEngineEntry(context: vscode.ExtensionContext, kind: EngineKind = 'modern'): string {
  const preferDevelopmentBuild = context.extensionMode !== vscode.ExtensionMode.Production;
  if (kind === 'net48') {
    // The net48 engine is a native .exe. Dev builds are Debug by default; prefer Release, then Debug, then bundled.
    const devRel = context.asAbsolutePath(path.join('..', 'engine-net48', 'bin', 'Release', 'net48', 'WinFormsDesigner.Engine.Net48.exe'));
    const devDbg = context.asAbsolutePath(path.join('..', 'engine-net48', 'bin', 'Debug', 'net48', 'WinFormsDesigner.Engine.Net48.exe'));
    if (preferDevelopmentBuild) {
      if (fs.existsSync(devRel)) return devRel;
      if (fs.existsSync(devDbg)) return devDbg;
    }
    const bundled48 = context.asAbsolutePath(path.join('engine-net48', 'WinFormsDesigner.Engine.Net48.exe'));
    if (fs.existsSync(bundled48)) return bundled48;
    return fs.existsSync(devRel) ? devRel : devDbg;
  }
  // Dev layout: <repo>/extension and <repo>/engine are siblings — run the Release build directly. Prefer the
  // architecture-specific apphost, but keep the DLL fallback for contributors who built without an apphost.
  const devExe = context.asAbsolutePath(
    path.join('..', 'engine', 'bin', 'Release', 'net10.0-windows', 'WinFormsDesigner.Engine.exe'),
  );
  const devDll = context.asAbsolutePath(
    path.join('..', 'engine', 'bin', 'Release', 'net10.0-windows', 'WinFormsDesigner.Engine.dll'),
  );
  // In the F5 dev loop, always prefer the freshly-built sibling engine. Otherwise a stale bundled
  // extension/engine/ (left behind by `npm run bundle-engine` / `vsce package`) would shadow the
  // engine a contributor just rebuilt, and their engine edits would silently not take effect.
  if (preferDevelopmentBuild) {
    if (fs.existsSync(devExe)) return devExe;
    if (fs.existsSync(devDll)) return devDll;
  }
  // Packaged layout: the engine is published into <extension>/engine/ at package time
  // (see the "bundle-engine" / "vscode:prepublish" scripts). Prefer it so an installed VSIX is
  // self-contained.
  const bundledExe = context.asAbsolutePath(path.join('engine', 'WinFormsDesigner.Engine.exe'));
  if (fs.existsSync(bundledExe)) return bundledExe;
  const bundledDll = context.asAbsolutePath(path.join('engine', 'WinFormsDesigner.Engine.dll'));
  if (fs.existsSync(bundledDll)) return bundledDll;
  return fs.existsSync(devExe) ? devExe : devDll;
}

/** Normalize a path for set keys (case-insensitive on Windows). */
function normalize(fsPath: string): string {
  const p = path.normalize(fsPath);
  return process.platform === 'win32' ? p.toLowerCase() : p;
}

async function persistPendingDeleteProject(document: vscode.TextDocument): Promise<void> {
  const key = normalize(document.uri.fsPath);
  const pending = pendingDeleteProjectSaves.get(key);
  if (!pending) return;
  if (pending.expiresAt < Date.now()) {
    pendingDeleteProjectSaves.delete(key);
    return;
  }
  // A WorkspaceEdit may report more than one text-change event. Wait for the exact whole-project image rather than
  // interpreting an intermediate event as user interference.
  if (document.getText() !== pending.expectedText) return;
  pendingDeleteProjectSaves.delete(key); // claim it before await so onDidDelete cannot save it twice
  try {
    if (!await document.save()) {
      output.appendLine(`[delete] project membership save was refused: ${pending.projectPath}`);
      return;
    }
    output.appendLine(`[delete] project membership persisted: ${pending.projectPath}`);
  } catch (error) {
    output.appendLine(`[delete] project membership save failed: ${pending.projectPath}: ${String(error)}`);
  }
}

export function deactivate(): void | Promise<void> {
  shuttingDown = true;
  cancelIdleEngineRecycle();
  nextIdleEngineRecycleDelayForTest = undefined;
  v2WorkerSupervisor?.dispose('shutdown');
  v2WorkerSupervisor = undefined;
  closeExternalBuildWatch(); // a watch that fires during teardown would only try to release engines already going away
  // dispose() already kills the mapped engines' processes; remember which so the pending-scan below does NOT signal them
  // a second time (a redundant failed kill on every normal shutdown). Startup children that never
  // became a handle aren't in this set, so they still get their one kill.
  const disposedProcs = new Set<EngineHandle['process']>();
  for (const handle of engines.values()) {
    disposedProcs.add(handle.process);
    try { handle.dispose('shutdown'); } catch { /* ignore */ }
  }
  for (const startup of engineStarts.values()) if (!startup.value) startup.stop();
  engines.clear();
  engineStarts.clear();
  // Await EVERY spawned child — including one still in its pipe-connect wait that never became a handle the loop above
  // could dispose — else it outlives the host still pinning the user's dll. Kill only the ones
  // dispose() didn't already signal. Return a bounded Promise so VS Code keeps the host alive until those children
  // actually exit (a `void` return declares the cleanup synchronous, which it isn't once a process must be awaited); the
  // timeout guarantees teardown is never unbounded.
  const pending = [...liveProcs];
  if (pending.length === 0) return;
  const exits = pending.map((proc) => new Promise<void>((resolve) => {
    if (proc.exitCode != null || proc.signalCode != null) { resolve(); return; }
    proc.once('exit', () => resolve());
    // Kill only a child neither dispose() (mapped handles) nor an in-flight recycle already signalled. `disposedProcs`
    // misses a recycling process — doRecycleNet48 removes it from `engines` before disposing — so ALSO skip one that is
    // already `killed`. Here `killed` means "a termination signal was already SENT" (its correct Node meaning), used to
    // avoid a redundant second signal — NOT as proof of exit (that stays exitCode/signalCode/'exit').
    if (!disposedProcs.has(proc) && !proc.killed) terminateEngineProcess(proc, 'shutdown');
  }));
  return Promise.race([
    Promise.all(exits).then(() => undefined),
    new Promise<void>((resolve) => setTimeout(resolve, 3000)),
  ]);
}
