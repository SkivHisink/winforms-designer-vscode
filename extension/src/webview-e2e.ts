// Live-webview regression tests (T2.3). Drives the REAL media/designer.js and media/panel.js in a headless jsdom
// window (see webviewHarness.ts) and asserts on the messages each webview posts to the host + the resulting DOM.
// This is the automated replacement for the recurring "F5 debt": the interaction layer (keyboard nudge, the T2.2
// diagnostics banner, selection, context menu, zoom, the property-grid editors) that engine-level e2e can't reach.
//
// Style mirrors e2e.ts: plain throw-on-failure assertions, run sequentially, print a PASS/FAIL summary and exit.
// Run: `npm run webview-e2e` (after `npm run build`). jsdom is a devDependency (never shipped in the VSIX).

import { loadDesigner, loadPanel, loadChooseItems, delay, drainHarnesses, Harness } from './webviewHarness';
import { ScenarioEvidenceRecorder } from './scenarioEvidence';

let checks = 0;
const scenarioEvidence = new ScenarioEvidenceRecorder({ suite: 'webview' });
function ok(cond: boolean, msg: string): void {
  scenarioEvidence.recordAssertion('webview.ok', ok);
  if (!cond) throw new Error(msg);
  checks++;
}
function eq(actual: unknown, expected: unknown, msg: string): void {
  scenarioEvidence.recordAssertion('webview.eq', eq);
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(`${msg} — got ${JSON.stringify(actual)}, want ${JSON.stringify(expected)}`);
  }
  checks++;
}
function payloadMessages<T extends { type: string }>(posted: T[]): T[] {
  // Existing payload assertions stay exact; webviewMutationIdentity.test.ts checks the optional envelope IDs
  // on the original messages emitted by the shipped scripts.
  return posted.map((m) => {
    const { operationId: _operationId, requestAttemptId: _requestAttemptId, ...payload } = m as T & {
      operationId?: string; requestAttemptId?: string;
    };
    return payload as T;
  });
}
function only<T extends { type: string }>(posted: T[], type: string): T[] {
  return payloadMessages(posted.filter((m) => m.type === type));
}
function hClick(h: Harness, id: string): void { h.click(h.el(id)); }
/* eslint-disable @typescript-eslint/no-explicit-any */
/** Find a rendered context-menu item (.mi) by a substring of its label (with an empty i18n catalog the label IS the key). */
function findMenuItem(h: Harness, menuId: string, labelSubstr: string): any {
  return (Array.from(h.el(menuId).querySelectorAll('.mi')) as any[]).find((d) => d.textContent.indexOf(labelSubstr) >= 0);
}
function toolboxDragEvent(h: Harness, type: string, init: Record<string, any>, controlType: string): Event {
  const ev = new h.window.Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(ev, 'offsetX', { value: init.offsetX ?? 0, configurable: true });
  Object.defineProperty(ev, 'offsetY', { value: init.offsetY ?? 0, configurable: true });
  Object.defineProperty(ev, 'dataTransfer', {
    value: {
      types: ['application/vnd.winforms-toolbox-item'],
      dropEffect: '',
      effectAllowed: '',
      getData(name: string) { return name === 'application/vnd.winforms-toolbox-item' ? controlType : ''; },
      setData() {},
    },
  });
  h.el('surface').dispatchEvent(ev);
  return ev;
}
function dataSourceDragEvent(h: Harness, type: string, init: Record<string, any>, payload: Record<string, unknown>): Event {
  const raw = JSON.stringify(payload);
  const ev = new h.window.Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(ev, 'offsetX', { value: init.offsetX ?? 0, configurable: true });
  Object.defineProperty(ev, 'offsetY', { value: init.offsetY ?? 0, configurable: true });
  Object.defineProperty(ev, 'dataTransfer', {
    value: {
      types: ['application/vnd.winforms-data-source'],
      dropEffect: '',
      effectAllowed: '',
      getData(name: string) { return name === 'application/vnd.winforms-data-source' ? raw : ''; },
      setData() {},
    },
  });
  h.el('surface').dispatchEvent(ev);
  return ev;
}
/* eslint-enable @typescript-eslint/no-explicit-any */

const tests: Array<[string, () => void | Promise<void>]> = [];
function test(name: string, fn: () => void | Promise<void>): void {
  tests.push([name, fn]);
}

// ---- fixtures -------------------------------------------------------------------------------------------------
/* eslint-disable @typescript-eslint/no-explicit-any */
function mkCtrl(over: Record<string, any> = {}): any {
  return {
    id: 'button1',
    name: 'button1',
    type: 'System.Windows.Forms.Button',
    x: 10,
    y: 20,
    width: 80,
    height: 24,
    parentId: 'this',
    ...over,
  };
}
/** Put a single control on the surface, select it, and (optionally) mark it movable/resizable — the state the
 *  host establishes via layout/select/manip before the user nudges/drags. */
function setupSelected(h: Harness, ctrl: any, move = true, resize = true): void {
  h.send({ type: 'layout', controls: [ctrl] });
  h.send({ type: 'select', id: ctrl.id });
  h.send({ type: 'manip', id: ctrl.id, move, resize });
  h.resetPosted();
}
function setupSnapPair(h: Harness): void {
  const moving = mkCtrl();
  const sibling = mkCtrl({ id: 'button2', name: 'button2', x: 100, y: 20 });
  h.send({ type: 'layout', controls: [moving, sibling] });
  h.send({ type: 'select', id: moving.id });
  h.send({ type: 'manip', id: moving.id, move: true, resize: true });
  h.resetPosted();
}
function visibleSnapGuides(h: Harness): number {
  return (Array.from(h.document.querySelectorAll('.snapguide')) as any[])
    .filter((el) => el.style.display !== 'none').length;
}
/** Deterministically commit a pending keyboard-nudge series WITHOUT waiting out the 250ms debounce: a competing
 *  gesture force-flushes it (designer.js:876 runs flushNudge() on a left-button mousedown, before hit-test). A
 *  mousedown on an empty canvas point only starts a harmless rubber-band, so it commits the nudge and posts nothing
 *  else. This also makes the guard tests non-vacuous: if a guard were broken, a nudge series would exist and this
 *  flush would surface its commit. */
function flushNudge(h: Harness): void {
  h.mouse('mousedown', { button: 0, offsetX: 5000, offsetY: 5000 }, h.el('surface'));
}

// ================================================================================================================
// DESIGNER (media/designer.js)
// ================================================================================================================

test('smoke: designer loads and posts ready', () => {
  const h = loadDesigner();
  ok(only(h.posted, 'ready').length === 1, 'designer posted exactly one ready on load');
  h.destroy();
});

test('toolbox discovery yields when the user starts filtering the toolbox', () => {
  const h = loadPanel();
  h.resetPosted();
  const search = h.el('tbSearch');
  search.value = 'Button';
  search.dispatchEvent(new h.window.Event('input', { bubbles: true }));
  eq(only(h.posted, 'toolboxInteraction'), [{ type: 'toolboxInteraction' }],
    'toolbox filtering tells the host to cancel its background discovery pass');
  h.destroy();
});

test('v1.12 toolbox panel: single-click selects a visual item, click-click-dblclick posts one default add, host clear resets it', () => {
  const h = loadPanel();
  h.send({
    type: 'toolbox',
    items: [
      { name: 'Button', fqn: 'System.Windows.Forms.Button', category: 'Common Controls' },
      { name: 'Timer', fqn: 'System.Windows.Forms.Timer', category: 'Common Controls', isComponent: true },
    ],
  });
  h.click(h.el('mainTabToolbox'));
  h.resetPosted();

  let button = h.el('tbList').querySelector('.tbItem') as any;
  ok(!!button, 'toolbox rendered a visual item');
  h.click(button);
  ok(button.classList.contains('selected'), 'single-click gives the visual toolbox item selected state without replacing the DOM node');
  eq(only(h.posted, 'selectToolboxControl'), [{ type: 'selectToolboxControl', controlType: 'Button' }],
    'single-click arms rectangle placement through the host');

  h.send({ type: 'toolboxSelection', controlType: 'Button' });
  ok(h.el('tbList').querySelector('.tbItem') === button, 'host selection echo updates selected state without replacing the click target');
  ok(button.classList.contains('selected'), 'host selection echo keeps the same toolbox item selected');

  h.click(button);
  h.mouse('dblclick', {}, button);
  eq(only(h.posted, 'addControl').length, 1, 'the real click-click-dblclick sequence posts exactly one add');
  eq(only(h.posted, 'addControl')[0].controlType, 'Button', 'double-click inserts the selected item at default size');

  h.send({
    type: 'toolbox',
    items: [
      { name: 'Button', fqn: 'System.Windows.Forms.Button', category: 'Common Controls' },
      { name: 'Timer', fqn: 'System.Windows.Forms.Timer', category: 'Common Controls', isComponent: true },
    ],
  });
  const rerenderedButton = h.el('tbList').querySelector('.tbItem') as any;
  ok(rerenderedButton.classList.contains('selected'), 'a later toolbox re-render preserves the host-owned selection state');

  h.resetPosted();
  const timer = h.el('tbList').querySelector('[data-add-key="Timer"]') as any;
  h.click(timer);
  ok(!rerenderedButton.classList.contains('selected'), 'choosing a tray component immediately disarms the visual toolbox item');
  eq(only(h.posted, 'addComponent'), [{ type: 'addComponent', componentType: 'Timer' }],
    'the component still uses its dedicated no-position add route');

  h.send({ type: 'toolboxSelection', controlType: null });
  const clearedButton = h.el('tbList').querySelector('.tbItem') as any;
  ok(!clearedButton.classList.contains('selected'), 'successful host add clears toolbox selection');
  h.destroy();
});

test('v1.12 toolbox canvas: selected item draws an exact rectangle payload and Escape cancels selection', () => {
  const h = loadDesigner();
  const root = mkCtrl({
    id: 'this', name: 'Form1', type: 'System.Windows.Forms.Form', parentId: null, isRoot: true,
    x: 0, y: 0, width: 320, height: 240, depth: 0,
  });
  const panel = mkCtrl({ id: 'panel1', name: 'panel1', type: 'System.Windows.Forms.Panel', x: 20, y: 20, width: 150, height: 100, depth: 1 });
  const child = mkCtrl({ id: 'button1', name: 'button1', type: 'System.Windows.Forms.Button', parentId: 'panel1', x: 30, y: 30, width: 50, height: 20, depth: 2 });
  h.send({ type: 'layout', controls: [child, panel, root] });
  h.send({ type: 'toolboxSelection', controlType: 'TextBox' });
  h.resetPosted();

  h.mouse('mousedown', { button: 0, offsetX: 35, offsetY: 35, clientX: 35, clientY: 35 }, h.el('surface'));
  h.mouse('mousemove', { clientX: 75, clientY: 65 });
  h.mouse('mouseup', { clientX: 75, clientY: 65 });
  eq(only(h.posted, 'dropControl'), [{
    type: 'dropControl', controlType: 'TextBox', hitId: 'button1', x: 35, y: 35, width: 40, height: 30,
  }], 'rectangle placement posts exact logical bounds and the hit target for host parent resolution');

  h.send({ type: 'toolboxSelection', controlType: 'Label' });
  h.resetPosted();
  h.key('keydown', { key: 'Escape' });
  eq(only(h.posted, 'cancelToolboxSelection'), [{ type: 'cancelToolboxSelection' }],
    'Escape synchronizes toolbox selection cancellation back through the host');
  h.destroy();
});

test('toolbox canvas: a plain click with a selected item places it at its default size, as Visual Studio does', () => {
  const h = loadDesigner();
  const root = mkCtrl({
    id: 'this', name: 'Form1', type: 'System.Windows.Forms.Form', parentId: null, isRoot: true,
    x: 0, y: 0, width: 320, height: 240, depth: 0,
  });
  const panel = mkCtrl({ id: 'panel1', name: 'panel1', type: 'System.Windows.Forms.Panel', x: 20, y: 20, width: 150, height: 100, depth: 1 });
  h.send({ type: 'layout', controls: [panel, root] });
  h.send({ type: 'toolboxSelection', controlType: 'Button' });
  h.resetPosted();
  h.mouse('mousedown', { button: 0, offsetX: 60, offsetY: 50, clientX: 60, clientY: 50 }, h.el('surface'));
  h.mouse('mouseup', { clientX: 61, clientY: 51 });
  eq(only(h.posted, 'dropControl'), [{ type: 'dropControl', controlType: 'Button', hitId: 'panel1', x: 60, y: 50 }],
    'a click posts a point drop into the container under it, without a size');
  h.send({ type: 'toolboxSelection', controlType: null });
  h.resetPosted();
  h.mouse('mousedown', { button: 0, offsetX: 60, offsetY: 50, clientX: 60, clientY: 50 }, h.el('surface'));
  h.mouse('mouseup', { clientX: 60, clientY: 50 });
  eq(only(h.posted, 'dropControl'), [], 'without a selected item a click places nothing');
  h.destroy();
});

test('toolbox canvas: a double-click with a selected item places it once and asks for no event handler', () => {
  const h = loadDesigner();
  const root = mkCtrl({
    id: 'this', name: 'Form1', type: 'System.Windows.Forms.Form', parentId: null, isRoot: true,
    x: 0, y: 0, width: 320, height: 240, depth: 0,
  });
  const button = mkCtrl({ id: 'button1', name: 'button1', type: 'System.Windows.Forms.Button', x: 20, y: 20, width: 80, height: 30, depth: 1 });
  h.send({ type: 'layout', controls: [button, root] });
  h.send({ type: 'toolboxSelection', controlType: 'Label' });
  h.resetPosted();
  for (let click = 0; click < 2; click++) {
    h.mouse('mousedown', { button: 0, offsetX: 40, offsetY: 30, clientX: 40, clientY: 30 }, h.el('surface'));
    h.mouse('mouseup', { clientX: 40, clientY: 30 });
  }
  h.mouse('dblclick', { offsetX: 40, offsetY: 30, clientX: 40, clientY: 30 }, h.el('surface'));
  eq(only(h.posted, 'dropControl').length, 1, 'the second click does not place the item again');
  eq(only(h.posted, 'createDefaultHandler'), [], 'the placement double-click does not create a handler for the control under it');
  h.mouse('dblclick', { offsetX: 60, offsetY: 40, clientX: 60, clientY: 40 }, h.el('surface'));
  eq(only(h.posted, 'createDefaultHandler').length, 1, 'a separate double-click elsewhere still opens the handler');
  h.destroy();
});

test('v1.12 toolbox canvas: ordinary cross-webview drag still posts a point drop without size', () => {
  const h = loadDesigner();
  h.send({ type: 'layout', controls: [mkCtrl({ id: 'this', name: 'Form1', type: 'System.Windows.Forms.Form', parentId: null, isRoot: true, width: 320, height: 240 })] });
  h.resetPosted();
  const over = toolboxDragEvent(h, 'dragover', { offsetX: 40, offsetY: 50 }, 'Button');
  ok(over.defaultPrevented, 'toolbox dragover still enables the drop target');
  toolboxDragEvent(h, 'drop', { offsetX: 40, offsetY: 50 }, 'Button');
  eq(only(h.posted, 'dropControl'), [{ type: 'dropControl', controlType: 'Button', hitId: 'this', x: 40, y: 50 }],
    'cross-webview drag-to-point keeps the old payload shape');
  h.destroy();
});

test('v2.0 toolbox canvas: empty SplitterPanel is an exact highlighted point/rectangle drop surface', () => {
  const h = loadDesigner();
  const root = mkCtrl({
    id: 'this', name: 'Form1', type: 'System.Windows.Forms.Form', parentId: null, isRoot: true,
    x: 0, y: 0, width: 340, height: 220, clientX: 0, clientY: 0, clientWidth: 340, clientHeight: 220, depth: 0,
  });
  const split = mkCtrl({
    id: 'splitContainer1', name: 'splitContainer1', type: 'System.Windows.Forms.SplitContainer', parentId: 'this',
    x: 20, y: 20, width: 300, height: 180, clientX: 20, clientY: 20, clientWidth: 300, clientHeight: 180, depth: 1,
  });
  const panel1 = mkCtrl({
    id: 'splitContainer1.Panel1', name: 'Panel1', type: 'System.Windows.Forms.SplitterPanel', parentId: 'splitContainer1',
    x: 20, y: 20, width: 140, height: 180, clientX: 20, clientY: 20, clientWidth: 140, clientHeight: 180, depth: 2,
  });
  const panel2 = mkCtrl({
    id: 'splitContainer1.Panel2', name: 'Panel2', type: 'System.Windows.Forms.SplitterPanel', parentId: 'splitContainer1',
    x: 164, y: 20, width: 156, height: 180, clientX: 164, clientY: 20, clientWidth: 156, clientHeight: 180, depth: 2,
  });
  h.send({ type: 'layout', controls: [panel1, panel2, split, root] });
  h.resetPosted();

  const over = toolboxDragEvent(h, 'dragover', { offsetX: 190, offsetY: 60 }, 'Button');
  ok(over.defaultPrevented, 'SplitterPanel dragover enables the drop');
  const feedback = h.document.querySelector('.toolboxdroptarget') as any;
  ok(!!feedback && feedback.style.display === 'block', 'cross-webview drag highlights the exact container surface');
  eq([feedback?.style.left, feedback?.style.top, feedback?.style.width, feedback?.style.height],
    ['164px', '20px', '156px', '180px'], 'drop feedback follows Panel2 client bounds, not the whole SplitContainer');
  ok((feedback?.textContent || '').includes('Panel2'), 'drop feedback names Panel2');
  toolboxDragEvent(h, 'drop', { offsetX: 190, offsetY: 60 }, 'Button');
  eq(only(h.posted, 'dropControl'), [{
    type: 'dropControl', controlType: 'Button', hitId: 'splitContainer1.Panel2', x: 190, y: 60,
  }], 'point drop preserves the synthetic Panel2 identity for host-side client-coordinate conversion');
  ok(feedback?.style.display === 'none', 'drop feedback is removed after the drop');

  h.send({ type: 'toolboxSelection', controlType: 'Label' });
  h.resetPosted();
  h.mouse('mousedown', { button: 0, offsetX: 180, offsetY: 40, clientX: 180, clientY: 40 }, h.el('surface'));
  h.mouse('mousemove', { clientX: 220, clientY: 70 });
  h.mouse('mouseup', { clientX: 220, clientY: 70 });
  eq(only(h.posted, 'dropControl'), [{
    type: 'dropControl', controlType: 'Label', hitId: 'splitContainer1.Panel2', x: 180, y: 40, width: 40, height: 30,
  }], 'selected-toolbox rectangle placement also targets an otherwise empty Panel2');
  h.destroy();
});

test('v1.15 data-source canvas: a bounded schema drag posts one detail/grid generation intent at the hit point', () => {
  const h = loadDesigner();
  h.send({ type: 'layout', controls: [mkCtrl({ id: 'this', name: 'Form1', type: 'System.Windows.Forms.Form', parentId: null, isRoot: true, width: 320, height: 240 })] });
  h.resetPosted();
  const intent = { schemaKey: 'schema:customer', mode: 'grid', includeNavigator: true, existingBindingSourceId: 'customerBindingSource' };
  const over = dataSourceDragEvent(h, 'dragover', { offsetX: 64, offsetY: 72 }, intent);
  ok(over.defaultPrevented, 'data-source drag enables the same canvas drop surface');
  dataSourceDragEvent(h, 'drop', { offsetX: 64, offsetY: 72 }, intent);
  eq(only(h.posted, 'dropDataSource'), [{
    type: 'dropDataSource', schemaKey: 'schema:customer', mode: 'grid', includeNavigator: true,
    existingBindingSourceId: 'customerBindingSource', hitId: 'this', x: 64, y: 72,
  }], 'the canvas forwards only the opaque schema key, closed mode/options, hit target, and logical point');
  h.destroy();
});

test('Choose Items scope guard: COM/WPF cannot browse/apply; .NET still emits scoped messages', () => {
  const h = loadChooseItems();
  eq(only(h.posted, 'ready').length, 1, 'Choose Items posts ready');
  h.send({
    type: 'items', tab: 'General', chosen: [], check: [],
    items: [{ name: 'Widget', namespace: 'Demo', assemblyName: 'Demo.Controls', assemblyPath: 'C:\\Demo.Controls.dll', checked: false }],
  });

  const tabs = Array.from(h.document.querySelectorAll('#ciTabs .t')) as any[];
  const net = tabs.find((x) => x.getAttribute('data-tab') === 'net');
  const com = tabs.find((x) => x.getAttribute('data-tab') === 'com');
  const wpf = tabs.find((x) => x.getAttribute('data-tab') === 'wpf');
  for (const unsupported of [com, wpf]) {
    h.click(unsupported);
    ok(h.el('ciBrowse').disabled && h.el('ciOk').disabled, 'unsupported scope visibly disables Browse and OK');
    h.resetPosted();
    // Harness dispatches even on a disabled button, pinning the script-side guard as defense in depth.
    h.click(h.el('ciBrowse'));
    h.click(h.el('ciOk'));
    eq(only(h.posted, 'browse'), [], 'unsupported scope cannot browse');
    eq(only(h.posted, 'applyChooseItems'), [], 'unsupported scope cannot apply');
  }

  h.click(net);
  ok(!h.el('ciBrowse').disabled && !h.el('ciOk').disabled, '.NET restores its original enabled action state');
  h.resetPosted();
  h.click(h.el('ciBrowse'));
  h.click(h.el('ciOk'));
  eq(only(h.posted, 'browse'), [{ type: 'browse', scope: 'net' }], '.NET Browse carries the bounded scope');
  const apply = only(h.posted, 'applyChooseItems');
  eq(apply.length, 1, '.NET Apply is still posted');
  eq(apply[0].scope, 'net', '.NET Apply carries the bounded scope');
  h.destroy();
});

test('HiDPI 1.4: reports fractional monitor changes exactly and keeps canvas hit-testing in logical pixels', () => {
  const h = loadDesigner();
  eq(only(h.posted, 'ready')[0]?.dpr, 1, 'initial ready carries the exact jsdom DPR');
  h.resetPosted();

  Object.defineProperty(h.window, 'devicePixelRatio', { value: 1.25, configurable: true });
  h.window.dispatchEvent(new h.window.Event('resize'));
  eq(only(h.posted, 'dprChanged').map((m) => m.dpr), [1.25], '125% is reported without integer rounding');

  // A normal viewport resize on the same monitor is not a scale event and must not trigger an engine refresh.
  h.window.dispatchEvent(new h.window.Event('resize'));
  eq(only(h.posted, 'dprChanged').length, 1, 'unchanged DPR is suppressed');

  Object.defineProperty(h.window, 'devicePixelRatio', { value: 1.5, configurable: true });
  h.window.dispatchEvent(new h.window.Event('resize'));
  eq(only(h.posted, 'dprChanged').map((m) => m.dpr), [1.25, 1.5], '150% monitor transition is exact');

  h.send({ type: 'layout', controls: [mkCtrl()] });
  h.resetPosted();
  h.mouse('click', { offsetX: 20, offsetY: 30 }, h.el('surface'));
  eq(only(h.posted, 'pick')[0]?.id, 'button1', 'fractional display DPR does not scale logical control hit boxes');
  h.destroy();
});

test('V2-FND-001-S122: a logical dirty patch composites into the exact 2x backing rectangle', () => {
  const h = loadDesigner();
  h.setImageAutoLoad(false);
  h.send({ type: 'render', png: 'frame', width: 100, height: 50, gen: 1 });
  h.flushImages(200, 100);
  h.canvasCalls.length = 0;

  h.send({ type: 'patch', png: 'patch', x: 10, y: 5, width: 20, height: 10, gen: 2 });
  h.flushImages(40, 20);

  const clear = h.canvasCalls.find((call) => call.method === 'clearRect');
  const draw = h.canvasCalls.find((call) => call.method === 'drawImage');
  eq(clear?.args, [20, 10, 40, 20], 'logical dirty rectangle maps to physical 2x backing pixels');
  eq(draw?.args.slice(1), [20, 10, 40, 20], '2x patch bitmap is composited into the same physical rectangle');
  h.destroy();
});

test('daily loop 1.9: double-click invokes a control default event while tab headers keep rename priority', () => {
  const h = loadDesigner();
  h.send({ type: 'layout', controls: [mkCtrl()] });
  h.resetPosted();
  h.mouse('dblclick', { offsetX: 20, offsetY: 30 }, h.el('surface'));
  eq(only(h.posted, 'createDefaultHandler'), [{ type: 'createDefaultHandler', id: 'button1' }],
    'ordinary control double-click asks the host for the real default event');
  h.destroy();

  const tab = loadDesigner();
  tab.send({ type: 'layout', controls: [mkCtrl({ id: 'tabs', isTabHost: true })] });
  tab.resetPosted();
  tab.mouse('dblclick', { offsetX: 20, offsetY: 30 }, tab.el('surface'));
  eq(only(tab.posted, 'tabRename').length, 1, 'tab host keeps its header rename gesture');
  eq(only(tab.posted, 'createDefaultHandler').length, 0, 'tab rename does not also create a default handler');
  tab.destroy();
});

test('daily loop 1.9: F2 renames an ordinary selected component and respects read-only ownership', () => {
  const h = loadDesigner();
  setupSelected(h, mkCtrl());
  h.key('keydown', { key: 'F2' });
  eq(only(h.posted, 'renameComponent'), [{ type: 'renameComponent', id: 'button1' }],
    'F2 routes a visible control to the host rename transaction');
  h.destroy();

  const blocked = loadDesigner();
  setupSelected(blocked, mkCtrl({ editable: false, ownership: 'inherited' }));
  blocked.key('keydown', { key: 'F2' });
  eq(only(blocked.posted, 'renameComponent').length, 0, 'inherited/read-only controls expose no rename gesture');
  blocked.destroy();
});

test('daily loop 1.9: Tab traversal, Esc parent selection, and Ctrl+A stay inside the current sibling scope', () => {
  const h = loadDesigner();
  const root = mkCtrl({ id: 'this', name: 'Form1', type: 'System.Windows.Forms.Form', x: 0, y: 0, width: 400, height: 300, parentId: null, isRoot: true });
  const panel = mkCtrl({ id: 'panel1', name: 'panel1', type: 'System.Windows.Forms.Panel', x: 5, y: 5, width: 200, height: 150, parentId: 'this' });
  const first = mkCtrl({ id: 'button1', parentId: 'panel1' });
  const second = mkCtrl({ id: 'button2', name: 'button2', x: 10, y: 60, parentId: 'panel1' });
  const outside = mkCtrl({ id: 'outside', name: 'outside', x: 250, y: 20, parentId: 'this' });
  h.send({ type: 'layout', controls: [root, panel, first, second, outside] });
  h.send({ type: 'select', id: 'button1' });
  h.resetPosted();

  h.key('keydown', { key: 'Tab' });
  eq(only(h.posted, 'pick').map((m) => m.id), ['button2'], 'Tab selects the next sibling');
  h.resetPosted();
  h.key('keydown', { key: 'Tab', shiftKey: true });
  eq(only(h.posted, 'pick').map((m) => m.id), ['button1'], 'Shift+Tab selects the previous sibling');
  h.resetPosted();
  h.key('keydown', { key: 'Escape' });
  eq(only(h.posted, 'pick').map((m) => m.id), ['panel1'], 'Escape selects the parent container');

  h.send({ type: 'select', id: 'button1' });
  h.resetPosted();
  h.key('keydown', { key: 'a', ctrlKey: true });
  h.key('keydown', { key: 'Delete' });
  eq(only(h.posted, 'removeControls')[0]?.ids, ['button1', 'button2'],
    'Ctrl+A selects only siblings in the current container, excluding the parent and outside controls');
  h.destroy();
});

test('nudge: Arrow moves 1px and commits exactly one manipulate after the idle debounce', async () => {
  // This is the SOLE test that waits out the real 250ms debounce (to prove the idle-commit actually fires). The
  // margin is deliberately generous so a loaded CI runner / GC pause can't make it flaky; every OTHER nudge test
  // commits deterministically via flushNudge() (a competing gesture) with no wall-clock dependency.
  const h = loadDesigner();
  setupSelected(h, mkCtrl());
  h.key('keydown', { key: 'ArrowRight' });
  eq(only(h.posted, 'manipulate').length, 0, 'nudge is optimistic — no commit before the debounce fires');
  await delay(700);
  const commits = only(h.posted, 'manipulate');
  eq(commits.length, 1, 'exactly one manipulate commit for the key series');
  eq(commits[0].mode, 'move', 'move mode');
  eq(commits[0].x, 11, 'x nudged +1px');
  eq(commits[0].y, 20, 'y unchanged');
  h.destroy();
});

test('nudge: Ctrl+Arrow uses the 8px grid step', () => {
  const h = loadDesigner();
  setupSelected(h, mkCtrl());
  h.key('keydown', { key: 'ArrowDown', ctrlKey: true });
  flushNudge(h);
  const commits = only(h.posted, 'manipulate');
  eq(commits.length, 1, 'one commit');
  eq(commits[0].y, 28, 'y nudged +8px (grid step)');
  h.destroy();
});

test('nudge: Shift+Arrow resizes instead of moving', () => {
  const h = loadDesigner();
  setupSelected(h, mkCtrl());
  h.key('keydown', { key: 'ArrowRight', shiftKey: true });
  flushNudge(h);
  const commits = only(h.posted, 'manipulate');
  eq(commits.length, 1, 'one commit');
  eq(commits[0].mode, 'resize', 'resize mode');
  eq(commits[0].width, 81, 'width grew +1px');
  eq(commits[0].x, 10, 'x unchanged on resize');
  h.destroy();
});

test('nudge: several arrows in one series commit ONE undo unit (accumulated)', () => {
  const h = loadDesigner();
  setupSelected(h, mkCtrl());
  h.key('keydown', { key: 'ArrowRight' });
  h.key('keydown', { key: 'ArrowRight' });
  h.key('keydown', { key: 'ArrowRight' });
  flushNudge(h);
  const commits = only(h.posted, 'manipulate');
  eq(commits.length, 1, 'three arrows → ONE commit');
  eq(commits[0].x, 13, 'x moved +3px total');
  h.destroy();
});

test('nudge: does NOT move when the host has not granted move (canMove=false)', () => {
  const h = loadDesigner();
  setupSelected(h, mkCtrl(), /*move*/ false, /*resize*/ false);
  h.key('keydown', { key: 'ArrowRight' });
  flushNudge(h); // a broken canMove gate would have started a nudge series → this flush would surface its commit
  eq(only(h.posted, 'manipulate').length, 0, 'no commit when not movable');
  h.destroy();
});

test('V2-FND-001-S027: Alt move bypasses snaplines and commits the raw pointer delta', () => {
  const h = loadDesigner();
  setupSnapPair(h);
  h.mouse('mousedown', { button: 0, offsetX: 20, offsetY: 30, clientX: 20, clientY: 30 }, h.el('surface'));
  h.mouse('mousemove', { clientX: 24, clientY: 30 });
  ok(visibleSnapGuides(h) > 0, 'normal move shows snap guides');
  eq(h.el('status').textContent, 'designer.status.geometry', 'normal move shows live x/y/w/h');
  h.mouse('mouseup', { clientX: 24, clientY: 30 });
  eq(only(h.posted, 'manipulate')[0]?.x, 20, 'normal move snapped right edge to sibling left');
  h.destroy();

  const raw = loadDesigner();
  setupSnapPair(raw);
  raw.mouse('mousedown', { button: 0, offsetX: 20, offsetY: 30, clientX: 20, clientY: 30 }, raw.el('surface'));
  raw.mouse('mousemove', { clientX: 24, clientY: 30, altKey: true });
  eq(visibleSnapGuides(raw), 0, 'Alt move draws no snap guides');
  eq(raw.el('status').textContent, 'designer.status.freePlacement', 'Alt move uses the localized raw x/y/w/h status');
  raw.mouse('mouseup', { clientX: 24, clientY: 30, altKey: true });
  eq(only(raw.posted, 'manipulate')[0]?.x, 14, 'Alt move commits the unsnapped raw x');
  raw.destroy();
});

test('placement snap override: normal resize snaps, Alt resize stays raw and draws no guides', () => {
  const h = loadDesigner();
  setupSnapPair(h);
  const east = h.el('sel').querySelector('.h-e');
  h.mouse('mousedown', { button: 0, clientX: 90, clientY: 32 }, east);
  h.mouse('mousemove', { clientX: 94, clientY: 32 });
  ok(visibleSnapGuides(h) > 0, 'normal resize shows snap guides');
  eq(h.el('status').textContent, 'designer.status.geometry', 'normal resize shows live x/y/w/h');
  h.mouse('mouseup', { clientX: 94, clientY: 32 });
  eq(only(h.posted, 'manipulate')[0]?.width, 90, 'normal resize snapped right edge to sibling left');
  h.destroy();

  const raw = loadDesigner();
  setupSnapPair(raw);
  const rawEast = raw.el('sel').querySelector('.h-e');
  raw.mouse('mousedown', { button: 0, clientX: 90, clientY: 32 }, rawEast);
  raw.mouse('mousemove', { clientX: 94, clientY: 32, altKey: true });
  eq(visibleSnapGuides(raw), 0, 'Alt resize draws no snap guides');
  eq(raw.el('status').textContent, 'designer.status.freePlacement', 'Alt resize uses the localized raw x/y/w/h status');
  raw.mouse('mouseup', { clientX: 94, clientY: 32, altKey: true });
  eq(only(raw.posted, 'manipulate')[0]?.width, 84, 'Alt resize commits the unsnapped raw width');
  raw.destroy();
});

test('placement snap override: host setting can disable Alt override and invalid values fall back to Alt', () => {
  const h = loadDesigner();
  setupSnapPair(h);
  h.send({ type: 'placementSettings', snapOverrideModifier: 'disabled' });
  h.mouse('mousedown', { button: 0, offsetX: 20, offsetY: 30, clientX: 20, clientY: 30 }, h.el('surface'));
  h.mouse('mousemove', { clientX: 24, clientY: 30, altKey: true });
  ok(visibleSnapGuides(h) > 0, 'disabled setting keeps normal snap guides even with Alt held');
  h.mouse('mouseup', { clientX: 24, clientY: 30, altKey: true });
  eq(only(h.posted, 'manipulate')[0]?.x, 20, 'disabled setting keeps snapping enabled');
  h.destroy();

  const fallback = loadDesigner();
  setupSnapPair(fallback);
  fallback.send({ type: 'placementSettings', snapOverrideModifier: 'bogus' });
  fallback.mouse('mousedown', { button: 0, offsetX: 20, offsetY: 30, clientX: 20, clientY: 30 }, fallback.el('surface'));
  fallback.mouse('mousemove', { clientX: 24, clientY: 30, altKey: true });
  eq(visibleSnapGuides(fallback), 0, 'invalid setting is sanitized to default Alt override');
  fallback.mouse('mouseup', { clientX: 24, clientY: 30, altKey: true });
  eq(only(fallback.posted, 'manipulate')[0]?.x, 14, 'invalid setting falls back to unsnapped Alt behavior');
  fallback.destroy();
});

test('V2-FND-001-S026: Snap to Grid rounds movement and resize to the configured lattice', () => {
  const grid = loadDesigner();
  setupSelected(grid, mkCtrl({
    id: 'gridLabel', name: 'gridLabel', type: 'System.Windows.Forms.Label',
    x: 13, y: 25, width: 57, height: 15,
  }));
  grid.send({ type: 'placementSettings', layoutMode: 'snapToGrid', gridSize: 8, showGrid: false });
  grid.mouse('mousedown', { button: 0, offsetX: 20, offsetY: 30, clientX: 20, clientY: 30 }, grid.el('surface'));
  grid.mouse('mousemove', { clientX: 40, clientY: 30 });
  grid.mouse('mouseup', { clientX: 40, clientY: 30 });
  const moved = only(grid.posted, 'manipulate')[0];
  eq(
    [moved?.x, moved?.y, moved?.width, moved?.height],
    [32, 24, 57, 15],
    'actual VS S026 drag (13,25)+(+20,0) rounds to (32,24) without changing Label size',
  );
  grid.destroy();

  const resize = loadDesigner();
  setupSelected(resize, mkCtrl());
  resize.send({ type: 'placementSettings', layoutMode: 'snapToGrid', gridSize: 8 });
  const east = resize.el('sel').querySelector('.h-e');
  resize.mouse('mousedown', { button: 0, clientX: 90, clientY: 32 }, east);
  resize.mouse('mousemove', { clientX: 93, clientY: 32 });
  resize.mouse('mouseup', { clientX: 93, clientY: 32 });
  eq(only(resize.posted, 'manipulate')[0]?.width, 86, 'resize snaps the dragged edge to the grid without moving the fixed edge');
  resize.destroy();

  const none = loadDesigner();
  setupSnapPair(none);
  none.send({ type: 'placementSettings', layoutMode: 'none', gridSize: 8 });
  none.mouse('mousedown', { button: 0, offsetX: 20, offsetY: 30, clientX: 20, clientY: 30 }, none.el('surface'));
  none.mouse('mousemove', { clientX: 24, clientY: 30 });
  none.mouse('mouseup', { clientX: 24, clientY: 30 });
  eq(only(none.posted, 'manipulate')[0]?.x, 14, 'None preserves the raw pointer coordinate near a sibling');
  eq(visibleSnapGuides(none), 0, 'None draws no snaplines');
  none.destroy();
});

test('V2-FND-001-S028: grid visibility toggles as a view-only overlay without posting edits', () => {
  const h = loadDesigner();
  const root = mkCtrl({
    id: 'this', name: 'Form1', type: 'System.Windows.Forms.Form', parentId: null, isRoot: true,
    x: 0, y: 0, width: 320, height: 240, clientX: 8, clientY: 31, clientWidth: 304, clientHeight: 201,
  });
  h.send({ type: 'layout', controls: [root] });
  h.send({ type: 'placementSettings', layoutMode: 'snapToGrid', gridSize: 10, showGrid: true });
  const grid = h.el('designerGrid');
  eq([grid.style.left, grid.style.top, grid.style.width, grid.style.height, grid.style.backgroundSize],
    ['8px', '31px', '304px', '201px', '10px 10px'], 'grid is clipped to the exact root client rectangle');
  eq(h.posted.filter((m) => m.type !== 'ready'), [], 'showing the grid posts no mutation or host command');
  h.send({ type: 'canvasViewState', state: { zoom: 2, lockedIds: [] } });
  eq([grid.style.left, grid.style.top, grid.style.backgroundSize], ['16px', '62px', '20px 20px'],
    'grid origin and cell size scale exactly once with zoom');
  h.send({ type: 'placementSettings', layoutMode: 'snapLines', gridSize: 10, showGrid: false });
  eq(grid.style.display, 'none', 'grid visibility is independent and can be disabled');
  eq(h.posted.filter((m) => m.type !== 'ready'), [], 'hiding the grid is also view-only');
  h.destroy();
});

test('nudge: host Undo render cancels a pending optimistic nudge before its debounce commits', async () => {
  const h = loadDesigner();
  setupSelected(h, mkCtrl());
  h.key('keydown', { key: 'ArrowRight' });
  eq(only(h.posted, 'manipulate').length, 0, 'nudge is still pending when Undo begins');

  // Native CustomDocument Undo causes the host to publish a fresh render/layout. Model the real message order and
  // then outwait the old timer: no stale manipulate may resurrect the undone position.
  h.send({ type: 'render', png: '', width: 400, height: 300, gen: 2 });
  h.send({ type: 'layout', controls: [mkCtrl()] });
  await delay(700);

  eq(only(h.posted, 'manipulate').length, 0, 'the pre-Undo nudge timer was cancelled');
  h.destroy();
});

test('V2-FND-001-S025: SnapLine aligns the actual VS Button/TextBox baseline scenario', () => {
  const margin = loadDesigner();
  const moving = mkCtrl({ margin: { left: 0, top: 0, right: 6, bottom: 0 } });
  const sibling = mkCtrl({ id: 'button2', name: 'button2', x: 100, y: 20, margin: { left: 4, top: 0, right: 0, bottom: 0 } });
  margin.send({ type: 'layout', controls: [moving, sibling] });
  margin.send({ type: 'select', id: moving.id });
  margin.send({ type: 'manip', id: moving.id, move: true, resize: true });
  margin.resetPosted();
  margin.mouse('mousedown', { button: 0, offsetX: 20, offsetY: 30, clientX: 20, clientY: 30 }, margin.el('surface'));
  margin.mouse('mousemove', { clientX: 23, clientY: 30 });
  margin.mouse('mouseup', { clientX: 23, clientY: 30 });
  eq(only(margin.posted, 'manipulate')[0]?.x, 14, 'adjacent controls stop at max(right Margin, left Margin)');
  margin.destroy();
  const baseline = loadDesigner();
  // VS offsets are Button=21/TextBox=16; full-frame window Y 67→66 maps raw source Y 36→snapped Y 35.
  const button = mkCtrl({ id: 'snapButton', name: 'snapButton', type: 'System.Windows.Forms.Button', x: 40, y: 111, width: 100, height: 30, textBaseline: 132 });
  const text = mkCtrl({ id: 'referenceTextBox', name: 'referenceTextBox', type: 'System.Windows.Forms.TextBox', x: 188, y: 71, width: 120, height: 23, textBaseline: 87 });
  baseline.send({ type: 'layout', controls: [button, text] });
  baseline.send({ type: 'select', id: button.id });
  baseline.send({ type: 'manip', id: button.id, move: true, resize: true });
  baseline.resetPosted();
  baseline.mouse('mousedown', { button: 0, offsetX: 90, offsetY: 126, clientX: 90, clientY: 126 }, baseline.el('surface'));
  baseline.mouse('mousemove', { clientX: 90, clientY: 82 });
  ok(visibleSnapGuides(baseline) > 0, 'the one-pixel correction publishes a guide'); const guide = Array.from(baseline.document.querySelectorAll('.snapguide.horz')).find((el: any) => el.style.display !== 'none') as any; eq(guide?.style.top, '87px', 'guide uses the engine TextBox baseline');
  baseline.mouse('mouseup', { clientX: 90, clientY: 82 }); const committed = only(baseline.posted, 'manipulate')[0]; eq([committed?.id, committed?.x, committed?.y, committed?.width, committed?.height], ['snapButton', 40, 66, 100, 30], 'raw source Y=36 snaps to VS source Y=35');
  baseline.destroy();
});

test('V2-FND-001-S029: Align Left posts one deterministic multi-selection delta set', () => {
  const h = loadDesigner();
  const a = mkCtrl({ id: 'button1', name: 'button1', x: 12, y: 10, width: 40, height: 20 });
  const b = mkCtrl({ id: 'button2', name: 'button2', x: 42, y: 45, width: 40, height: 20 });
  const c = mkCtrl({ id: 'button3', name: 'button3', x: 77, y: 80, width: 40, height: 20 });
  h.send({ type: 'render', png: '', width: 320, height: 200, gen: 1 });
  h.send({ type: 'layout', controls: [a, b, c] });
  h.send({ type: 'select', id: 'button1', ids: ['button1', 'button2', 'button3'] });
  h.resetPosted();
  hClick(h, 'alignLeft');
  eq(only(h.posted, 'alignControls')[0]?.edits, [
    { id: 'button2', dx: -30, dy: 0 },
    { id: 'button3', dx: -65, dy: 0 },
  ], 'every non-primary control is moved to the primary X in one host transaction');
  h.destroy();
});

test('V2-FND-001-S030: Make Same Width changes widths and preserves heights', () => {
  const h = loadDesigner();
  const a = mkCtrl({ id: 'button1', name: 'button1', x: 10, y: 10, width: 100, height: 20 });
  const b = mkCtrl({ id: 'button2', name: 'button2', x: 20, y: 40, width: 40, height: 25 });
  const c = mkCtrl({ id: 'button3', name: 'button3', x: 30, y: 75, width: 70, height: 32 });
  h.send({ type: 'render', png: '', width: 320, height: 200, gen: 1 });
  h.send({ type: 'layout', controls: [a, b, c] });
  h.send({ type: 'select', id: 'button1', ids: ['button1', 'button2', 'button3'] });
  h.resetPosted();
  hClick(h, 'sameW');
  eq(only(h.posted, 'resizeControls')[0]?.sizeEdits, [
    { id: 'button2', width: 100, height: 25 },
    { id: 'button3', width: 100, height: 32 },
  ], 'same-width preserves each target height while matching the primary width');
  h.destroy();
});

test('V2-FND-001-S031: Center Horizontally delegates parent-client-area placement to the host', () => {
  const h = loadDesigner();
  const panel = mkCtrl({
    id: 'panel1', name: 'panel1', type: 'System.Windows.Forms.Panel',
    x: 10, y: 10, width: 220, height: 120, clientX: 18, clientY: 18, clientWidth: 196, clientHeight: 96,
  });
  const button = mkCtrl({ id: 'button1', name: 'button1', x: 35, y: 40, width: 80, height: 24, parentId: 'panel1' });
  h.send({ type: 'render', png: '', width: 320, height: 200, gen: 1 });
  h.send({ type: 'layout', controls: [panel, button] });
  h.send({ type: 'select', id: 'button1' });
  h.resetPosted();
  hClick(h, 'centerFormH');
  eq(only(h.posted, 'centerInForm'), [{ type: 'centerInForm', axis: 'h', ids: ['button1'] }],
    'the webview sends the exact selection and lets the host use engine client bounds/rounding');
  h.destroy();
});

test('v1.11 Ctrl+drag duplicates the snapped selection and takes priority over Control snap override', () => {
  const h = loadDesigner();
  setupSnapPair(h);
  h.send({ type: 'placementSettings', snapOverrideModifier: 'control', layoutMode: 'snapLines', gridSize: 8 });
  h.mouse('mousedown', { button: 0, offsetX: 20, offsetY: 30, clientX: 20, clientY: 30, ctrlKey: true }, h.el('surface'));
  h.mouse('mousemove', { clientX: 24, clientY: 30, ctrlKey: true });
  h.mouse('mouseup', { clientX: 24, clientY: 30, ctrlKey: true });
  eq(only(h.posted, 'duplicateDrag'), [{ type: 'duplicateDrag', ids: ['button1'], dx: 10, dy: 0 }],
    'Ctrl+drag emits one exact duplicate transaction using the snapped delta');
  eq(only(h.posted, 'manipulate').length, 0, 'Ctrl+drag never moves the originals');
  h.destroy();
});

test('V2-FND-001-S032: spacing commands are deterministic and refuse mixed parents', () => {
  function spacingHarness(): Harness {
    const h = loadDesigner();
    const items = [
      mkCtrl({ id: 'a', name: 'a', x: 10, y: 10, width: 10, height: 10 }),
      mkCtrl({ id: 'b', name: 'b', x: 30, y: 10, width: 10, height: 10 }),
      mkCtrl({ id: 'c', name: 'c', x: 50, y: 10, width: 10, height: 10 }),
    ];
    h.send({ type: 'layout', controls: items });
    h.send({ type: 'select', id: 'c', ids: ['a', 'b', 'c'] });
    h.send({ type: 'placementSettings', gridSize: 8 });
    h.resetPosted(); return h;
  }
  const inc = spacingHarness(); hClick(inc, 'spaceHInc');
  eq(only(inc.posted, 'alignControls')[0]?.edits, [{ id: 'b', dx: 8, dy: 0 }, { id: 'c', dx: 16, dy: 0 }],
    'Increase adds one grid cell to every original gap'); inc.destroy();
  const dec = spacingHarness(); hClick(dec, 'spaceHDec');
  eq(only(dec.posted, 'alignControls')[0]?.edits, [{ id: 'b', dx: -8, dy: 0 }, { id: 'c', dx: -16, dy: 0 }],
    'Decrease subtracts one grid cell from every gap'); dec.destroy();
  const remove = spacingHarness(); hClick(remove, 'spaceHRemove');
  eq(only(remove.posted, 'alignControls')[0]?.edits, [{ id: 'b', dx: -10, dy: 0 }, { id: 'c', dx: -20, dy: 0 }],
    'Remove makes every gap zero'); remove.destroy();

  const mixed = spacingHarness();
  mixed.send({ type: 'layout', controls: [mkCtrl({ id: 'a' }), mkCtrl({ id: 'b', parentId: 'panel1' })] });
  mixed.send({ type: 'select', id: 'b', ids: ['a', 'b'] }); mixed.resetPosted(); hClick(mixed, 'spaceVInc');
  eq(only(mixed.posted, 'alignControls').length, 0, 'mixed-parent spacing posts no edit');
  eq(mixed.el('status').textContent, 'designer.status.spacingSameParent', 'mixed-parent refusal is visible');
  mixed.destroy();

  const dist = spacingHarness();
  dist.send({ type: 'layout', controls: [mkCtrl({ id: 'a' }), mkCtrl({ id: 'b', parentId: 'panel1' }), mkCtrl({ id: 'c' })] });
  dist.send({ type: 'select', id: 'c', ids: ['a', 'b', 'c'] }); dist.resetPosted(); hClick(dist, 'distH');
  eq(only(dist.posted, 'alignControls').length, 0, 'mixed-parent horizontal distribute posts no edit');
  eq(dist.el('status').textContent, 'designer.status.spacingSameParent', 'mixed-parent distribute refusal is visible');
  dist.destroy();
});

test('v1.11 Align to Grid context command is enabled and posts exact deltas', () => {
  const h = loadDesigner();
  setupSelected(h, mkCtrl({ x: 11, y: 19 }));
  h.send({ type: 'placementSettings', gridSize: 8 });
  h.mouse('contextmenu', { clientX: 20, clientY: 30 }, h.el('surfaceWrap'));
  const item = findMenuItem(h, 'ctxMenu', 'designer.menu.alignToGrid');
  ok(item && !item.classList.contains('disabled'), 'Align to Grid is active for an editable control');
  h.click(item);
  eq(only(h.posted, 'alignControls')[0]?.edits, [{ id: 'button1', dx: -3, dy: -3 }],
    'Align to Grid uses the configured grid origin and one host transaction');
  h.destroy();
});

test('nudge: ignored while typing in an input (arrow keys belong to the field)', () => {
  const h = loadDesigner();
  setupSelected(h, mkCtrl());
  const input = h.document.createElement('input');
  h.document.body.appendChild(input);
  input.focus();
  eq(h.document.activeElement.tagName, 'INPUT', 'input is focused');
  h.key('keydown', { key: 'ArrowRight' });
  flushNudge(h);
  eq(only(h.posted, 'manipulate').length, 0, 'no nudge while an input has focus');
  h.destroy();
});

test('diag banner (T2.2): warn shows, toggle expands, dismiss latches, changed set re-shows, clean render resets', () => {
  const h = loadDesigner();
  const setA = [{ category: 'missingType', target: 'this.foo', text: 'this.foo = new Bar();', detail: 'Bar' }];
  const setB = [{ category: 'initError', target: 'this.baz', text: 'this.baz.Init();', detail: 'boom' }];

  h.send({ type: 'renderDiag', items: setA });
  ok(h.el('diag').style.display !== 'none', 'banner visible on a partial render');
  eq(h.el('diag').className, 'warn', 'warn styling');
  ok(h.el('diagList').children.length >= 1, 'categorized list rendered');
  ok(/this\.foo/.test(h.el('diagList').textContent || ''), 'affected target is visible next to the statement/cause');

  // details toggle
  h.click(h.el('diagToggle'));
  ok(h.el('diagList').style.display !== 'none', 'list expands on toggle');

  // dismiss latches the exact set
  h.click(h.el('diagDismiss'));
  eq(h.el('diag').style.display, 'none', 'hidden after dismiss');
  h.send({ type: 'renderDiag', items: setA });
  eq(h.el('diag').style.display, 'none', 'the SAME set stays dismissed (no re-nag)');

  // a different problem set re-surfaces
  h.send({ type: 'renderDiag', items: setB });
  ok(h.el('diag').style.display !== 'none', 'a changed set re-shows');

  // a clean render clears the banner AND resets the dismiss latch
  h.send({ type: 'renderDiag', items: [] });
  eq(h.el('diag').style.display, 'none', 'clean render hides the banner');
  h.send({ type: 'renderDiag', items: setA });
  ok(h.el('diag').style.display !== 'none', 'the once-dismissed set shows again after a clean render reset the latch');
  h.destroy();
});

test('diag actions (1.1.0): Retry/Rebuild/Choose Assembly/Copy post explicit recovery actions', () => {
  const h = loadDesigner();
  h.send({
    type: 'renderDiag',
    items: [{ category: 'missingType', target: 'this.vendorGrid', text: 'this.vendorGrid = new Vendor.Grid();', detail: 'Vendor.Grid' }],
  });
  h.resetPosted();

  h.click(h.el('diagRetry'));
  h.click(h.el('diagRebuild'));
  h.click(h.el('diagChooseAssembly'));
  h.click(h.el('diagCopy'));

  const actions = only(h.posted, 'diagnosticAction').map((m) => m.action);
  eq(actions.join(','), 'retry,rebuild,chooseAssembly,copy', 'all recovery actions are wired in display order');
  eq(h.el('diagChooseProjectContext').style.display, 'none', 'an ordinary diagnostic does not offer a project context');
  h.destroy();
});

test('diag actions: an owner-project refusal offers Choose Project Context instead of Choose Assembly and Rebuild', () => {
  const h = loadDesigner();
  for (const cause of ['AMBIGUOUS_OWNER', 'STALE_PROJECT_CONTEXT']) {
    h.send({ type: 'error', message: `refused (${cause})`, renderFailure: true, target: 'this', cause });
    ok(h.el('diag').style.display !== 'none', `${cause}: the refusal banner shows`);
    eq(h.el('diagChooseAssembly').style.display, 'none',
      `${cause}: another control assembly cannot resolve the owner, so it is not offered`);
    eq(h.el('diagRebuild').style.display, 'none',
      `${cause}: a build does not change Compile membership, so it is not offered`);
    ok(h.el('diagRetry').style.display !== 'none', `${cause}: Retry stays for a project file edited by hand`);
    const choose = h.el('diagChooseProjectContext');
    ok(choose.style.display !== 'none', `${cause}: the project-context choice is offered`);
    ok((choose.getAttribute('aria-label') || '').length > 0, `${cause}: the project-context choice has an accessible name`);
    h.resetPosted();
    h.click(choose);
    eq(only(h.posted, 'diagnosticAction').map((m) => m.action).join(','), 'chooseProjectContext',
      `${cause}: the button posts the project-context action`);
  }

  // Any other failure restores the assembly choice.
  h.send({ type: 'error', message: 'Vendor.Grid missing', renderFailure: true, target: 'this.grid', cause: 'MISSING_TYPE' });
  ok(h.el('diagChooseAssembly').style.display !== 'none', 'a type failure offers the assembly choice again');
  ok(h.el('diagRebuild').style.display !== 'none', 'a type failure offers Rebuild again');
  eq(h.el('diagChooseProjectContext').style.display, 'none', 'a type failure does not offer a project context');
  h.destroy();
});

test('formNotice: persistent context strip shows on a kind, hides on null, coexists with #diag, honors a custom icon', () => {
  const h = loadDesigner();

  // localizable resource context → the persistent strip shows with the given text
  h.send({ type: 'formNotice', kind: 'localizable', icon: '🌐', text: 'Localized resources are editable — culture: fr-FR.' });
  ok(h.el('formNotice').style.display !== 'none', 'formNotice visible when a kind is set');
  eq(h.el('formNoticeMsg').textContent, 'Localized resources are editable — culture: fr-FR.', 'notice text set');

  // independence from #diag: a partial-render warning and the resource-context strip remain visible together
  h.send({ type: 'renderDiag', items: [{ category: 'unsupported', text: 'resources.ApplyResources(this.b, "b")', detail: '' }] });
  ok(h.el('diag').style.display !== 'none', 'diag banner shows alongside…');
  ok(h.el('formNotice').style.display !== 'none', '…the formNotice strip (neither overwrites the other)');

  // a custom icon (reused by later fidelity notices) updates the glyph
  h.send({ type: 'formNotice', kind: 'inherited', text: 'Inherited base — preview incomplete.', icon: '⚠' });
  eq(h.el('formNoticeIcon').textContent, '⚠', 'custom icon applied');
  eq(h.el('formNoticeMsg').textContent, 'Inherited base — preview incomplete.', 'notice text updated');

  // A later notice with NO icon resets to the kind's legacy default instead of leaking the prior warning glyph.
  h.send({ type: 'formNotice', kind: 'localizable', text: 'Localized resources are editable.' });
  eq(h.el('formNoticeIcon').textContent, '🔒', 'icon resets to the kind default when a notice supplies none (no leak)');

  // null kind clears it (a clean / non-localizable render)
  h.send({ type: 'formNotice', kind: null });
  eq(h.el('formNotice').style.display, 'none', 'formNotice hidden when kind is null');
  h.destroy();
});

test('formNotice (0.10.0 S2): inherited-base notice shows the ⚠️ warning glyph + interpolated base name, then clears', () => {
  const h = loadDesigner();

  // the exact payload the host posts for a net9 inherited/unresolved-base form (designerEditor.ts): a distinct
  // ⚠️ warning glyph (NOT the localizable lock) and the base type name interpolated into the honest banner text.
  h.send({ type: 'formNotice', kind: 'inheritedBase', icon: '⚠️', text: 'Preview may be incomplete — this form inherits from BaseForm. The .NET preview can’t resolve the base type, so controls it defines aren’t shown.' });
  ok(h.el('formNotice').style.display !== 'none', 'inherited-base notice visible');
  eq(h.el('formNoticeIcon').textContent, '⚠️', 'inherited-base uses the warning glyph, not the lock');
  ok(/inherits from BaseForm/.test(h.el('formNoticeMsg').textContent || ''), 'the base type name is interpolated into the notice text');

  // a following localizable render (precedence: localizable wins) supplies the globe and cannot leak the warning glyph
  h.send({ type: 'formNotice', kind: 'localizable', icon: '🌐', text: 'Localized resources are editable.' });
  eq(h.el('formNoticeIcon').textContent, '🌐', 'switching to the localizable context applies the globe (no warning-icon leak)');

  h.send({ type: 'formNotice', kind: null });
  eq(h.el('formNotice').style.display, 'none', 'inherited-base notice clears on a clean render');
  h.destroy();
});

test('formNotice: binary-resx notice shows ⚠️ + count, and a composed localization+binary message keeps 🌐', () => {
  const h = loadDesigner();

  // binaryResx-only: the exact host payload for a form whose .resx has binary/ImageStream resources (net9).
  h.send({ type: 'formNotice', kind: 'binaryResx', icon: '⚠️', text: 'Preview may be incomplete — this form has 2 binary/ImageStream resource(s) the .NET preview can’t render.' });
  ok(h.el('formNotice').style.display !== 'none', 'binaryResx notice visible');
  eq(h.el('formNoticeIcon').textContent, '⚠️', 'binaryResx uses the warning glyph');
  ok(/2 binary\/ImageStream/.test(h.el('formNoticeMsg').textContent || ''), 'the resource count is shown');

  // composed (localizable + binaryResx): the host keeps the 🌐 culture glyph and appends the binaryResx clause.
  h.send({ type: 'formNotice', kind: 'localizable', icon: '🌐', text: 'Localized resources are editable. This form has 1 binary/ImageStream resource(s) the .NET preview can’t render.' });
  eq(h.el('formNoticeIcon').textContent, '🌐', 'the composed localization+binaryResx notice keeps the culture glyph');
  ok(/binary\/ImageStream/.test(h.el('formNoticeMsg').textContent || ''), 'the binaryResx disclosure is composed into the localization message (not hidden)');

  h.send({ type: 'formNotice', kind: null });
  eq(h.el('formNotice').style.display, 'none', 'binaryResx notice clears on a clean render');
  h.destroy();
});

test('error (T2.2): overlay before first render, err-banner on a real render failure, footer status on an action error', () => {
  const h = loadDesigner();

  // (1) nothing rendered yet → a blocking error overlay
  h.send({ type: 'error', message: 'engine died' });
  ok(h.el('overlay').style.display !== 'none', 'overlay shown when nothing has rendered');
  eq(h.el('overlay').className, 'err', 'overlay in error styling');

  // simulate a first successful render so a prior preview exists on the canvas
  h.send({ type: 'render', png: '', width: 100, height: 100, gen: 0 });

  // (2) a real render failure with a prior preview → persistent "last successful preview" err banner
  h.send({ type: 'error', message: 'render died', renderFailure: true });
  eq(h.el('diag').className, 'err', 'renderFailure → err banner');
  ok(h.el('diag').style.display !== 'none', 'err banner visible');
  eq(h.el('diagList').querySelector('.diagTarget')?.title, 'this', 'hard failure names the affected target');

  // (3) a failed user ACTION (no renderFailure) → unobtrusive footer status, NOT the scary stale-preview banner
  h.send({ type: 'renderDiag', items: [] }); // clear the err banner first
  h.send({ type: 'error', message: 'edit rejected' });
  ok((h.el('status').textContent || '').length > 0, 'action error surfaced in the footer status');
  ok(
    h.el('diag').className !== 'err' || h.el('diag').style.display === 'none',
    'no stale-preview banner for a plain action error',
  );
  h.destroy();
});

test('zoom: zoomIn raises the label and persists the zoom to webview state', () => {
  const h = loadDesigner();
  const before = h.el('zoomLabel').textContent;
  h.click(h.el('zoomIn'));
  ok(h.el('zoomLabel').textContent !== before, `zoom label changed from ${before}`);
  ok(typeof h.state.zoom === 'number' && h.state.zoom > 1, 'zoom > 1 persisted to state');
  // clicking the % label resets to 100%
  h.click(h.el('zoomLabel'));
  eq(h.el('zoomLabel').textContent, '100%', 'label click resets to 100%');
  h.destroy();
});

test('per-form canvas state (1.1.0): host-restored zoom and Lock Controls survive a webview reopen', () => {
  const h = loadDesigner();
  setupSelected(h, mkCtrl());
  h.send({ type: 'canvasViewState', state: { zoom: 1.5, lockedIds: ['button1'] } });
  eq(h.el('zoomLabel').textContent, '150%', 'restored zoom is applied to the reopened canvas');

  h.key('keydown', { key: 'ArrowRight' });
  flushNudge(h);
  eq(only(h.posted, 'manipulate').length, 0, 'restored lock blocks a nudge before any new user setting change');
  h.destroy();
});

test('selection: a canvas click hit-tests the control under the cursor and posts pick', () => {
  const h = loadDesigner();
  h.send({ type: 'layout', controls: [mkCtrl()] });
  h.resetPosted();
  h.mouse('click', { offsetX: 20, offsetY: 30 }, h.el('surface')); // inside button1 (10,20,80,24)
  const picks = only(h.posted, 'pick');
  eq(picks.length, 1, 'one pick posted');
  eq(picks[0].id, 'button1', 'picked the control under the cursor');
  eq(picks[0].ids, ['button1'], 'the host receives the exact single-object selection snapshot');
  h.destroy();
});

test('V2-FND-001-S017: marquee selects intersecting controls from the active container only', () => {
  const h = loadDesigner();
  const root = mkCtrl({ id: 'this', name: 'Form1', type: 'System.Windows.Forms.Form', x: 0, y: 0, width: 360, height: 240, parentId: null, isRoot: true });
  const panel = mkCtrl({ id: 'panel1', name: 'panel1', type: 'System.Windows.Forms.Panel', x: 20, y: 20, width: 180, height: 120, parentId: 'this' });
  const b1 = mkCtrl({ id: 'button1', name: 'button1', x: 40, y: 40, width: 30, height: 20, parentId: 'panel1' });
  const b2 = mkCtrl({ id: 'button2', name: 'button2', x: 90, y: 40, width: 30, height: 20, parentId: 'panel1' });
  const partial = mkCtrl({ id: 'button3', name: 'button3', x: 115, y: 40, width: 30, height: 20, parentId: 'panel1' });
  const lower = mkCtrl({ id: 'button4', name: 'button4', x: 40, y: 85, width: 30, height: 20, parentId: 'panel1' });
  const outsideOverlap = mkCtrl({ id: 'outside1', name: 'outside1', x: 45, y: 42, width: 30, height: 20, parentId: 'this' });
  const outsideOther = mkCtrl({ id: 'outside2', name: 'outside2', x: 230, y: 40, width: 30, height: 20, parentId: 'this' });
  h.send({ type: 'layout', controls: [b1, b2, partial, lower, outsideOverlap, outsideOther, panel, root] });
  h.resetPosted();

  h.mouse('mousedown', { button: 0, offsetX: 30, offsetY: 30, clientX: 30, clientY: 30 }, h.el('surface'));
  h.mouse('mousemove', { clientX: 121, clientY: 65 });
  h.mouse('mouseup', { clientX: 121, clientY: 65 });
  const pick = only(h.posted, 'pick')[0];
  eq(pick?.ids, ['button1', 'button2', 'button3'], 'panel-scope marquee includes partial intersections but ignores outside siblings');
  eq(pick?.id, 'button3', 'primary is deterministic: the last intersecting control in layout order');
  h.key('keydown', { key: 'Delete' });
  eq(only(h.posted, 'removeControls')[0]?.ids, ['button1', 'button2', 'button3'], 'delete uses exactly the scoped marquee selection');

  h.resetPosted();
  h.mouse('mousedown', { button: 0, offsetX: 220, offsetY: 30, clientX: 220, clientY: 30 }, h.el('surface'));
  h.mouse('mousemove', { clientX: 270, clientY: 70 });
  h.mouse('mouseup', { clientX: 270, clientY: 70 });
  eq(only(h.posted, 'pick')[0]?.ids, ['outside2'], 'form-scope marquee does not descend into Panel children');
  h.destroy();
});

test('V2-FND-001-S018: keyboard traversal stays inside nested container scope and keeps a visible focus rectangle', () => {
  const h = loadDesigner();
  const root = mkCtrl({ id: 'this', name: 'Form1', type: 'System.Windows.Forms.Form', x: 0, y: 0, width: 360, height: 240, parentId: null, isRoot: true });
  const group = mkCtrl({ id: 'groupBox1', name: 'groupBox1', type: 'System.Windows.Forms.GroupBox', x: 15, y: 15, width: 220, height: 120, parentId: 'this' });
  const text = mkCtrl({ id: 'textBox1', name: 'textBox1', type: 'System.Windows.Forms.TextBox', x: 30, y: 45, width: 80, height: 23, parentId: 'groupBox1', tabIndex: 0 });
  const button = mkCtrl({ id: 'button1', name: 'button1', x: 120, y: 45, width: 75, height: 23, parentId: 'groupBox1', tabIndex: 2 });
  const check = mkCtrl({ id: 'checkBox1', name: 'checkBox1', type: 'System.Windows.Forms.CheckBox', x: 30, y: 85, width: 90, height: 23, parentId: 'groupBox1', tabIndex: 1 });
  const outside = mkCtrl({ id: 'outside', name: 'outside', x: 260, y: 40, width: 60, height: 23, parentId: 'this', tabIndex: 0 });
  h.send({ type: 'layout', controls: [button, text, check, outside, group, root] });
  h.send({ type: 'select', id: 'textBox1' });
  h.resetPosted();

  h.key('keydown', { key: 'Tab' });
  h.key('keydown', { key: 'Tab' });
  h.key('keydown', { key: 'Tab' });
  h.key('keydown', { key: 'Tab', shiftKey: true });
  h.key('keydown', { key: 'Escape' });
  eq(only(h.posted, 'pick').map((m) => m.id), ['checkBox1', 'button1', 'textBox1', 'button1', 'groupBox1'],
    'Tab traversal follows WinForms TabIndex, wraps, Shift+Tab reverses, and Esc stays in the nested GroupBox scope');
  ok(h.el('sel').style.display === 'block', 'selection rectangle remains visible after keyboard traversal');
  eq([h.el('sel').style.left, h.el('sel').style.top], ['15px', '15px'], 'focus rectangle lands on the parent container after Esc');
  h.destroy();
});

test('V2-FND-001-S019: Ctrl-click toggles multi-selection without losing the primary anchor', () => {
  const h = loadDesigner();
  const b1 = mkCtrl({ id: 'button1', name: 'button1', x: 10, y: 20 });
  const b2 = mkCtrl({ id: 'button2', name: 'button2', x: 110, y: 20 });
  const b3 = mkCtrl({ id: 'button3', name: 'button3', x: 210, y: 20 });
  h.send({ type: 'layout', controls: [b1, b2, b3] });
  h.resetPosted();

  h.mouse('click', { offsetX: 20, offsetY: 30 }, h.el('surface'));
  h.mouse('click', { offsetX: 120, offsetY: 30, ctrlKey: true }, h.el('surface'));
  h.mouse('click', { offsetX: 220, offsetY: 30, ctrlKey: true }, h.el('surface'));
  const picks = only(h.posted, 'pick');
  eq(picks.map((m) => m.id), ['button1', 'button1', 'button1'], 'the first selected control remains the primary anchor');
  eq(picks[picks.length - 1].ids, ['button1', 'button2', 'button3'], 'the multi-selection set still includes every Ctrl-click target in order');
  eq([h.el('sel').style.left, h.el('sel').style.top], ['10px', '20px'], 'primary selection box remains on the anchor');

  h.resetPosted();
  h.mouse('click', { offsetX: 20, offsetY: 30, ctrlKey: true }, h.el('surface'));
  eq(only(h.posted, 'pick')[0], { type: 'pick', id: 'button3', ids: ['button2', 'button3'], token: 4 },
    'removing the primary chooses the last remaining selected control deterministically');
  h.destroy();
});

test('V2-FND-001-S020: stale canvas input is ignored until the newer render generation is visible', () => {
  const h = loadDesigner();
  h.setImageAutoLoad(false);
  h.send({ type: 'render', png: '', width: 320, height: 200, gen: 10 });
  h.flushImages(320, 200);
  const root = mkCtrl({ id: 'this', name: 'Form1', type: 'System.Windows.Forms.Form', x: 0, y: 0, width: 320, height: 200, parentId: null, isRoot: true });
  const b1 = mkCtrl({ id: 'button1', name: 'button1', x: 10, y: 20 });
  const b2 = mkCtrl({ id: 'button2', name: 'button2', x: 110, y: 20 });
  h.send({ type: 'layout', controls: [b1, b2, root] });
  h.send({ type: 'select', id: 'button1' });
  h.send({ type: 'manip', id: 'button1', move: true, resize: true });
  h.resetPosted();

  h.send({ type: 'render', png: '', width: 320, height: 200, gen: 11 });
  h.mouse('click', { offsetX: 120, offsetY: 30 }, h.el('surface'));
  h.mouse('contextmenu', { clientX: 120, clientY: 30, button: 2 }, h.el('surfaceWrap'));
  h.key('keydown', { key: 'Tab' });
  h.key('keydown', { key: 'a', ctrlKey: true });
  h.key('keydown', { key: 'Escape' });
  h.key('keydown', { key: 'ArrowRight' });
  eq(only(h.posted, 'pick'), [], 'click and context selection do not post while a newer frame is pending');
  eq(only(h.posted, 'manipulate'), [], 'keyboard nudge does not post while a newer frame is pending');
  eq(h.el('status').textContent, 'STALE_CANVAS', 'stale canvas input emits the named refusal status');
  eq([h.el('sel').style.left, h.el('sel').style.top], ['10px', '20px'], 'stale input leaves the existing focus rectangle in place');

  h.flushImages(320, 200);
  h.mouse('click', { offsetX: 120, offsetY: 30 }, h.el('surface'));
  eq(only(h.posted, 'pick')[0]?.id, 'button2', 'selection resumes after the newer generation is visible');
  eq(only(h.posted, 'pick')[0]?.gen, 11, 'the resumed canvas pick carries the exact drawn generation to the host');
  h.send({ type: 'layout', controls: [b1, b2, root] });
  eq([h.el('sel').style.left, h.el('sel').style.top], ['110px', '20px'], 'rerender/layout retains focus for the still-existing selection');
  h.destroy();
});

test('V2-FND-001-S015: overlapping label hit-test uses explicit WinForms z-order before layout order', () => {
  const h = loadDesigner();
  const root = mkCtrl({ id: 'this', name: 'Form1', type: 'System.Windows.Forms.Form', x: 0, y: 0, width: 240, height: 160, parentId: null, isRoot: true, depth: 0, zOrder: 2147483647 });
  const bottom = mkCtrl({ id: 'bottomLabel', name: 'bottomLabel', type: 'System.Windows.Forms.Label', x: 24, y: 24, width: 96, height: 24, depth: 1, zOrder: 1 });
  const top = mkCtrl({ id: 'topLabel', name: 'topLabel', type: 'System.Windows.Forms.Label', x: 24, y: 24, width: 96, height: 24, depth: 1, zOrder: 0 });
  h.send({ type: 'layout', controls: [bottom, top, root] });
  h.resetPosted();

  h.mouse('click', { offsetX: 32, offsetY: 30 }, h.el('surface'));

  eq(only(h.posted, 'pick')[0]?.id, 'topLabel', 'the top z-order label wins the overlapping pixel even when it arrived after a same-size sibling');
  h.destroy();
});

test('V2-FND-001-S021: dragging a multi-selection posts one group transaction with the exact delta', () => {
  const h = loadDesigner();
  const a = mkCtrl({ id: 'button1', name: 'button1', x: 10, y: 20, width: 80, height: 24 });
  const b = mkCtrl({ id: 'button2', name: 'button2', x: 120, y: 60, width: 80, height: 24 });
  h.send({ type: 'layout', controls: [a, b] });
  h.send({ type: 'placementSettings', layoutMode: 'none', gridSize: 8 });
  h.send({ type: 'select', id: 'button1', ids: ['button1', 'button2'] });
  h.send({ type: 'manip', id: 'button1', move: true, resize: true });
  h.resetPosted();

  h.mouse('mousedown', { button: 0, offsetX: 20, offsetY: 30, clientX: 20, clientY: 30 }, h.el('surface'));
  h.mouse('mousemove', { clientX: 37, clientY: 39 });
  h.mouse('mouseup', { clientX: 37, clientY: 39 });

  eq(only(h.posted, 'manipulateGroup'), [{ type: 'manipulateGroup', ids: ['button1', 'button2'], dx: 17, dy: 9 }],
    'one host message carries the complete ordered group move');
  eq(only(h.posted, 'manipulate').length, 0, 'the drag does not emit per-control move commits');
  h.destroy();
});

test('hover hint and secondary selection boxes cover the full control rect (border-box overlays)', () => {
  const h = loadDesigner();
  const a = mkCtrl({ id: 'button1', name: 'button1', x: 10, y: 20, width: 80, height: 24 });
  const b = mkCtrl({ id: 'button2', name: 'button2', x: 120, y: 60, width: 75, height: 23 });
  const c = mkCtrl({ id: 'button3', name: 'button3', x: 10, y: 120, width: 60, height: 30 });
  h.send({ type: 'layout', controls: [a, b, c] });
  h.send({ type: 'select', id: 'button1', ids: ['button1', 'button2'] });

  const sec = (Array.from(h.document.querySelectorAll('.selsec')) as any[]).find((el) => el.style.display !== 'none');
  eq([sec?.style.left, sec?.style.top, sec?.style.width, sec?.style.height], ['120px', '60px', '75px', '23px'],
    'a border-box secondary selection box spans the whole control, not 2px short at the right/bottom');

  h.mouse('mousemove', { offsetX: 20, offsetY: 130 }, h.el('surface'));
  const hover = h.document.querySelector('.hoverhint') as any;
  eq([hover?.style.display, hover?.style.left, hover?.style.top, hover?.style.width, hover?.style.height],
    ['block', '10px', '120px', '60px', '30px'],
    'the border-box hover hint spans the whole hovered control, not 2px short at the right/bottom');
  h.destroy();
});

test('V2-FND-001-S109: designer toolbar and diagnostics commands are keyboard-focusable and named', () => {
  const h = loadDesigner();
  h.send({ type: 'render', png: '', width: 320, height: 200, gen: 1 });
  h.send({ type: 'layout', controls: [
    mkCtrl({ id: 'button1', name: 'button1', x: 10, y: 20 }),
    mkCtrl({ id: 'button2', name: 'button2', x: 120, y: 20 }),
  ] });
  h.send({ type: 'select', id: 'button1', ids: ['button1', 'button2'] });
  h.send({ type: 'renderDiag', items: [{ category: 'unsupported', target: 'this.button1', text: 'synthetic', detail: 'repo static check' }] });

  eq(h.el('toolbar').getAttribute('role'), 'toolbar', 'toolbar exposes a toolbar role');
  const commandIds = [
    'zoomOut', 'zoomLabel', 'zoomIn', 'zoomFit',
    'alignLeft', 'alignRight', 'alignTop', 'alignBottom', 'alignCenterH', 'alignCenterV',
    'distH', 'distV', 'spaceHInc', 'spaceHDec', 'spaceHRemove', 'spaceVInc', 'spaceVDec', 'spaceVRemove',
    'sameW', 'sameH', 'sameWH', 'centerFormH', 'centerFormV', 'tabOrder', 'rulerToggle', 'deleteCtl',
    'diagDismiss', 'diagRetry', 'diagRebuild', 'diagChooseAssembly', 'diagCopy',
  ];
  for (const id of commandIds) {
    const button = h.el(id);
    ok(!!button, `${id} exists`);
    ok(button.tabIndex >= 0, `${id} is in the keyboard tab order`);
    ok((button.getAttribute('aria-label') || '').length > 0, `${id} has an accessible name`);
    button.focus();
    ok(h.document.activeElement === button, `${id} can receive keyboard focus`);
  }
  h.destroy();
});

test('V2-FND-001-S110: accessible mirror tree and tray expose component/control names and selection state', () => {
  const panel = loadPanel();
  const root = mkCtrl({ id: 'this', name: 'Form1', type: 'System.Windows.Forms.Form', isRoot: true, parentId: null, depth: 0 });
  const menu = mkCtrl({ id: 'menuStrip1', name: 'menuStrip1', type: 'System.Windows.Forms.MenuStrip', parentId: 'this', depth: 1 });
  const button = mkCtrl({ id: 'button1', name: 'button1', type: 'System.Windows.Forms.Button', parentId: 'this', depth: 1 });
  const text = mkCtrl({ id: 'textBox1', name: 'textBox1', type: 'System.Windows.Forms.TextBox', parentId: 'this', depth: 1 });
  panel.send({ type: 'layout', controls: [button, text, menu, root] });
  panel.send({ type: 'select', id: 'button1' });
  panel.click(panel.el('mainTabOutline'));

  eq(panel.el('outlineTree').getAttribute('role'), 'tree', 'outline is exposed as an ARIA tree');
  const names = (Array.from(panel.el('outlineTree').querySelectorAll('[role="treeitem"]')) as any[])
    .map((n) => n.textContent);
  ok(names.some((n) => /button1 : Button/.test(n)), 'mirror tree names the Button control');
  ok(names.some((n) => /textBox1 : TextBox/.test(n)), 'mirror tree names the TextBox control');
  ok(names.some((n) => /menuStrip1 : MenuStrip/.test(n)), 'mirror tree names the MenuStrip control');
  ok((panel.el('outlineTree').querySelector('[data-id="button1"]') as any).getAttribute('aria-selected') === 'true',
    'selected control is announced in the mirror tree');
  panel.destroy();

  const designer = loadDesigner();
  designer.send({ type: 'tray', items: [{ id: 'timer1', name: 'timer1', type: 'System.Windows.Forms.Timer', isStrip: false }] });
  const chip = designer.el('tray').querySelector('.trayItem') as any;
  eq(designer.el('tray').getAttribute('role'), 'list', 'component tray exposes a list role');
  ok(/timer1 : Timer/.test(chip.getAttribute('aria-label') || ''), 'tray chip names the Timer component');
  designer.resetPosted();
  designer.key('keydown', { key: ' ' }, chip);
  eq(only(designer.posted, 'pick')[0]?.id, 'timer1', 'keyboard activation selects the tray component');
  ok(chip.getAttribute('aria-selected') === 'true', 'tray chip exposes selected state after keyboard activation');
  designer.destroy();
});

test('V2-FND-001-S111: forced-colors style keeps selection handles and adorners in system colors', () => {
  const h = loadDesigner();
  const style = h.document.getElementById('wfd-designer-a11y-style');
  ok(!!style, 'designer injected the static accessibility stylesheet');
  const css = style.textContent || '';
  ok(css.indexOf('@media (forced-colors: active)') >= 0, 'stylesheet has a forced-colors branch');
  ok(css.indexOf('#sel') >= 0 && css.indexOf('.handle') >= 0 && css.indexOf('.snapguide') >= 0 && css.indexOf('.smarttag') >= 0,
    'selection handles, snaplines, and adorners are covered by the high-contrast rule');
  ok(css.indexOf('Highlight') >= 0 && css.indexOf('CanvasText') >= 0, 'forced-colors uses system color tokens');
  h.destroy();
});

test('V2-FND-001-S112: 200/400 percent zoom keeps keyboard focus target and context menu path usable', () => {
  const h = loadDesigner();
  setupSelected(h, mkCtrl());

  h.send({ type: 'canvasViewState', state: { zoom: 2, lockedIds: [] } });
  h.el('surfaceWrap').focus();
  ok(h.document.activeElement === h.el('surfaceWrap'), 'surface wrapper is keyboard focusable at 200 percent zoom');
  h.key('keydown', { key: 'Tab' });
  eq(only(h.posted, 'pick')[0]?.id, 'button1', 'keyboard traversal still resolves the focused control at 200 percent zoom');

  h.resetPosted();
  h.send({ type: 'canvasViewState', state: { zoom: 4, lockedIds: [] } });
  h.key('keydown', { key: 'ContextMenu' });
  ok(h.el('ctxMenu').className.indexOf('open') >= 0, 'keyboard context menu opens at 400 percent zoom');
  const handle = h.el('sel').querySelector('.handle') as any;
  ok(handle && handle.getAttribute('role') === 'button', 'resize handles remain keyboard-addressable controls');
  ok((handle.getAttribute('aria-label') || '').indexOf('Resize') === 0, 'resize handle exposes an accessible name');
  h.destroy();
});

test('nudge: a multi-selection moves as a group (one manipulateGroup)', () => {
  const h = loadDesigner();
  const b1 = mkCtrl();
  const b2 = mkCtrl({ id: 'button2', name: 'button2', x: 10, y: 60 });
  h.send({ type: 'layout', controls: [b1, b2] });
  h.mouse('click', { offsetX: 20, offsetY: 30 }, h.el('surface')); // button1
  h.mouse('click', { offsetX: 20, offsetY: 70, ctrlKey: true }, h.el('surface')); // + button2
  eq(only(h.posted, 'pick').slice(-1)[0].ids, ['button1', 'button2'],
    'the primary pick carries the complete ordered multi-selection to the property host');
  h.send({ type: 'manip', id: 'button1', move: true, resize: true }); // host grants move for the primary anchor
  h.resetPosted();
  h.key('keydown', { key: 'ArrowRight' });
  flushNudge(h);
  const g = only(h.posted, 'manipulateGroup');
  eq(g.length, 1, 'one group commit');
  eq(g[0].ids.length, 2, 'both controls moved');
  eq([g[0].dx, g[0].dy], [1, 0], 'accumulated delta dx=1, dy=0');
  h.destroy();
});

test('duplicate: Ctrl+D posts duplicate for the selection (no clipboard involved)', () => {
  const h = loadDesigner();
  setupSelected(h, mkCtrl());
  h.key('keydown', { key: 'd', ctrlKey: true });
  const dup = only(h.posted, 'duplicate');
  eq(dup.length, 1, 'one duplicate posted');
  eq(dup[0].ids, ['button1'], 'duplicates the selection');
  h.destroy();
});

test('copy: Ctrl+C posts copy for a single selection', () => {
  const h = loadDesigner();
  setupSelected(h, mkCtrl());
  h.key('keydown', { key: 'c', ctrlKey: true });
  const c = only(h.posted, 'copy');
  eq(c.length, 1, 'one copy posted');
  eq(c[0].id, 'button1', 'copies the selected control');
  h.destroy();
});

test('context menu: right-click selects the control, builds the VS menu, and Delete posts removeControl', () => {
  const h = loadDesigner();
  h.send({ type: 'layout', controls: [mkCtrl()] });
  h.send({ type: 'manip', id: 'button1', move: true, resize: true });
  h.resetPosted();
  h.mouse('contextmenu', { clientX: 20, clientY: 30, button: 2 }, h.el('surfaceWrap'));
  ok(h.el('ctxMenu').className.indexOf('open') >= 0, 'menu opened');
  eq(only(h.posted, 'pick')[0]?.id, 'button1', 'right-click selected the hit control'); // transform itself is covered separately
  const items = Array.from(h.el('ctxMenu').querySelectorAll('.mi')) as any[];
  ok(items.length > 5, 'menu has the expected items');
  const del = items.find((d) => d.querySelector('.acc')?.textContent === 'Del');
  ok(!!del && del.className.indexOf('disabled') < 0, 'Delete item present and enabled for a non-root control');
  h.resetPosted();
  h.click(del);
  eq(only(h.posted, 'removeControl').length, 1, 'clicking Delete posts removeControl');
  eq(h.posted[0].id, 'button1', 'removeControl targets the control');
  h.destroy();
});

test('context menu: the hit-test applies the canvas client→surface offset (getBoundingClientRect origin)', () => {
  const h = loadDesigner();
  h.setCanvasRect(8, 8); // the canvas sits at (8,8) in the webview (the toolbar / diag strip is above it)
  h.send({ type: 'layout', controls: [mkCtrl({ x: 2, y: 2, width: 12, height: 12 })] }); // surface bounds x∈[2,14), y∈[2,14)
  h.resetPosted();
  // client (16,16): the corrected surface point (16-8, 16-8) = (8,8) is INSIDE the control → picks button1.
  // If the '- rect.left / - rect.top' correction were dropped, the raw (16,16) is OUTSIDE → the form ('this').
  h.mouse('contextmenu', { clientX: 16, clientY: 16 }, h.el('surfaceWrap'));
  eq(only(h.posted, 'pick')[0]?.id, 'button1', 'the offset-corrected right-click hit the control (a dropped correction would miss → form)');
  h.destroy();
});

test('lock controls (T1.2): the menu locks every control, then a locked control cannot be nudged', () => {
  const h = loadDesigner();
  h.send({ type: 'layout', controls: [mkCtrl()] });
  h.send({ type: 'select', id: 'button1' });
  h.send({ type: 'manip', id: 'button1', move: true, resize: true });
  h.mouse('contextmenu', { clientX: 20, clientY: 30 }, h.el('surfaceWrap'));
  const lock = findMenuItem(h, 'ctxMenu', 'designer.menu.lockControls');
  ok(!!lock && lock.className.indexOf('disabled') < 0, 'Lock Controls is enabled');
  h.click(lock);
  // re-open (a plain click leaves no active band) → Lock Controls now shows a check
  h.mouse('contextmenu', { clientX: 20, clientY: 30 }, h.el('surfaceWrap'));
  ok(findMenuItem(h, 'ctxMenu', 'designer.menu.lockControls').textContent.indexOf('✓') >= 0, 'Lock Controls is now checked');
  // and the locked control no longer nudges
  h.resetPosted();
  h.key('keydown', { key: 'ArrowRight' });
  flushNudge(h); // a broken lock gate would have started a nudge series → this flush would surface its commit
  eq(only(h.posted, 'manipulate').length, 0, 'a locked control cannot be nudged (mouse move/resize/nudge blocked)');
  h.destroy();
});

test('strip slots (on-canvas Type Here): a layout with toolStripItems draws one .typehereslot per strip at the slot rect (zoom=1)', () => {
  const h = loadDesigner();
  h.send({ type: 'render', png: '', width: 300, height: 100, gen: 0 }); // set hasRendered so overlays draw
  const strip = mkCtrl({ id: 'menuStrip1', type: 'System.Windows.Forms.MenuStrip', x: 8, y: 8, width: 284, height: 24, isStripHost: true });
  h.send({
    type: 'layout',
    controls: [strip],
    toolStripItems: [
      { ownerId: 'menuStrip1', itemId: 'fileMenu', itemType: 'System.Windows.Forms.ToolStripMenuItem', x: 14, y: 10, width: 37, height: 20, isTypeHere: false },
      { ownerId: 'menuStrip1', itemId: '', itemType: '', x: 53, y: 10, width: 66, height: 20, isTypeHere: true },
    ],
  });
  const shown = Array.prototype.filter.call(h.document.querySelectorAll('.typehereslot'), (s: any) => s.style.display !== 'none');
  eq(shown.length, 1, 'exactly one Type-Here slot drawn (the isTypeHere item, NOT the real item)');
  eq(shown[0].style.left, '53px', 'slot left = slot.x × zoom(1)');
  eq(shown[0].style.width, '66px', 'slot width = slot.w × zoom(1)');
  eq(shown[0].textContent, '+', 'slot shows the add glyph');
  // a fresh layout with NO strip items retracts every slot (no stale overlay after e.g. deleting the strip)
  h.send({ type: 'layout', controls: [strip], toolStripItems: [] });
  const stillShown = Array.prototype.filter.call(h.document.querySelectorAll('.typehereslot'), (s: any) => s.style.display !== 'none');
  eq(stillShown.length, 0, 'slots retract when the layout carries no strip items');
  h.destroy();
});

/** Layout a strip host with a real item + a trailing Type-Here slot, and return the visible slot element. */
function setupStripSlot(h: Harness, ownerType: string): any {
  h.send({ type: 'render', png: '', width: 300, height: 100, gen: 0 }); // hasRendered → overlays draw
  const strip = mkCtrl({ id: 'strip1', type: ownerType, x: 8, y: 8, width: 284, height: 24, isStripHost: true });
  h.send({
    type: 'layout',
    controls: [strip],
    toolStripItems: [
      { ownerId: 'strip1', itemId: 'existingItem', itemType: 'System.Windows.Forms.ToolStripButton', x: 10, y: 10, width: 40, height: 20, isTypeHere: false },
      { ownerId: 'strip1', itemId: '', itemType: '', x: 52, y: 10, width: 66, height: 20, isTypeHere: true },
    ],
  });
  h.resetPosted();
  return Array.prototype.filter.call(h.document.querySelectorAll('.typehereslot'), (s: any) => s.style.display !== 'none')[0];
}

test('on-canvas Type Here: clicking the slot opens the inline editor; Enter posts a stripAdd with the chosen type + typed text', () => {
  const h = loadDesigner();
  const slot = setupStripSlot(h, 'System.Windows.Forms.MenuStrip');
  ok(!!slot, 'the Type-Here slot is drawn and visible');
  h.click(slot);
  const editor = h.document.querySelector('.slotedit') as any;
  ok(!!editor, 'clicking the slot opens the inline add-editor');
  const sel = editor.querySelector('select.slotEditType') as any;
  const input = editor.querySelector('input.slotEditInput') as any;
  ok(!!sel && !!input, 'the editor has a type <select> and a text <input>');
  eq(sel.options[0].value, 'ToolStripMenuItem', 'a MenuStrip owner defaults the new item to ToolStripMenuItem');
  eq(sel.value, 'ToolStripMenuItem', 'the default type is preselected');
  input.value = 'Help';
  h.key('keydown', { key: 'Enter' }, input);
  const add = only(h.posted, 'stripAdd');
  eq(add.length, 1, 'Enter posts exactly one stripAdd gesture');
  eq([add[0].hostId, add[0].itemType, add[0].text], ['strip1', 'ToolStripMenuItem', 'Help'], 'the gesture carries the owner id, the chosen type, and the typed text');
  eq(add[0].parentItemId, undefined, 'a TOP-LEVEL add carries NO parentItemId (nested-ADD must not leak into the top-level path)');
  ok(!h.document.querySelector('.slotedit'), 'the editor is dismissed after committing');
  h.destroy();
});

test('on-canvas Type Here: the type <select> is owner-appropriate and a Separator commits with no text', () => {
  const h = loadDesigner();
  const slot = setupStripSlot(h, 'System.Windows.Forms.ToolStrip');
  h.click(slot);
  const editor = h.document.querySelector('.slotedit') as any;
  const sel = editor.querySelector('select.slotEditType') as any;
  const input = editor.querySelector('input.slotEditInput') as any;
  eq(sel.options[0].value, 'ToolStripButton', 'a ToolStrip owner defaults the new item to ToolStripButton');
  const optionValues = Array.prototype.map.call(sel.options, (o: any) => o.value);
  ok(optionValues.indexOf('ToolStripSeparator') >= 0, 'the toolbar type list offers a Separator');
  // choosing a Separator hides the text field (a separator carries no Text)
  sel.value = 'ToolStripSeparator';
  sel.dispatchEvent(new h.window.Event('change', { bubbles: true }));
  eq(input.style.display, 'none', 'the text input is hidden for a Separator');
  h.key('keydown', { key: 'Enter' }, editor);
  const add = only(h.posted, 'stripAdd');
  eq(add.length, 1, 'Enter posts the separator add');
  eq([add[0].itemType, add[0].text], ['ToolStripSeparator', ''], 'the separator gesture carries the separator type and an empty text');
  h.destroy();
});

test('on-canvas Type Here: Escape cancels, and an empty caption commits nothing', () => {
  const h = loadDesigner();
  const slot = setupStripSlot(h, 'System.Windows.Forms.MenuStrip');
  // Escape dismisses without posting
  h.click(slot);
  (h.document.querySelector('input.slotEditInput') as any).value = 'Discarded';
  h.key('keydown', { key: 'Escape' }, h.document.querySelector('.slotedit'));
  eq(only(h.posted, 'stripAdd').length, 0, 'Escape posts nothing');
  ok(!h.document.querySelector('.slotedit'), 'Escape dismisses the editor');
  // an empty (whitespace-only) caption on a non-separator commits nothing
  h.click(slot);
  (h.document.querySelector('input.slotEditInput') as any).value = '   ';
  h.key('keydown', { key: 'Enter' }, h.document.querySelector('.slotedit'));
  eq(only(h.posted, 'stripAdd').length, 0, 'an empty caption adds no item');
  ok(!h.document.querySelector('.slotedit'), 'the editor still dismisses on an empty commit');
  h.destroy();
});

test('on-canvas Type Here: a late manip/select push does NOT dismiss the open editor (typed text survives); a layout does', () => {
  const h = loadDesigner();
  const slot = setupStripSlot(h, 'System.Windows.Forms.MenuStrip');
  h.send({ type: 'select', id: 'strip1' }); // the strip is the current selection, as right after clicking its body
  h.click(slot);
  const input = h.document.querySelector('input.slotEditInput') as any;
  ok(!!input, 'the editor opened while the strip is selected');
  input.value = 'Draft';
  // the async move/resize-flag push ('manip') that arrives AFTER selecting the strip must NOT eat the typed caption
  h.send({ type: 'manip', id: 'strip1', move: true, resize: false });
  ok(!!h.document.querySelector('.slotedit'), 'a manip push (same id) keeps the editor open');
  eq((h.document.querySelector('input.slotEditInput') as any).value, 'Draft', 'the typed caption survives the manip push');
  // a genuine geometry change (layout) DOES dismiss the (now potentially drifting) editor
  h.send({ type: 'layout', controls: [mkCtrl({ id: 'strip1', type: 'System.Windows.Forms.MenuStrip', isStripHost: true })], toolStripItems: [] });
  ok(!h.document.querySelector('.slotedit'), 'a layout (geometry change) dismisses the editor');
  h.destroy();
});

test('on-canvas Type Here: a StatusStrip owner defaults to ToolStripStatusLabel, and a click-away dismisses the editor', () => {
  const h = loadDesigner();
  const slot = setupStripSlot(h, 'System.Windows.Forms.StatusStrip');
  h.click(slot);
  const sel = h.document.querySelector('select.slotEditType') as any;
  eq(sel.options[0].value, 'ToolStripStatusLabel', 'a StatusStrip owner defaults the new item to ToolStripStatusLabel');
  // a mousedown OUTSIDE the editor (click-away, capture-phase document listener) dismisses it without posting
  h.mouse('mousedown', {}, h.el('surface'));
  ok(!h.document.querySelector('.slotedit'), 'a click-away (mousedown outside the editor) dismisses it');
  eq(only(h.posted, 'stripAdd').length, 0, 'click-away commits nothing');
  h.destroy();
});

/** Render + layout a strip host carrying the given item geometry, then clear the posted log. */
function setupStripItems(h: Harness, ownerType: string, items: any[]): void {
  h.send({ type: 'render', png: '', width: 300, height: 100, gen: 0 }); // hasRendered → overlays draw
  const strip = mkCtrl({ id: 'strip1', type: ownerType, x: 8, y: 8, width: 284, height: 24, isStripHost: true });
  h.send({ type: 'layout', controls: [strip], toolStripItems: items });
  h.resetPosted();
}

test('on-canvas item rename: double-clicking a top-level item opens the inline editor prefilled with its caption; Enter posts stripRename', () => {
  const h = loadDesigner();
  setupStripItems(h, 'System.Windows.Forms.MenuStrip', [
    { ownerId: 'strip1', itemId: 'fileMenu', itemType: 'System.Windows.Forms.ToolStripMenuItem', text: '&File', x: 14, y: 10, width: 37, height: 20, isTypeHere: false },
    { ownerId: 'strip1', itemId: '', itemType: '', text: '', x: 53, y: 10, width: 66, height: 20, isTypeHere: true },
  ]);
  h.mouse('dblclick', { offsetX: 20, offsetY: 15 }, h.el('surface')); // inside fileMenu (14,10,37,20)
  const editor = h.document.querySelector('.slotedit') as any;
  ok(!!editor, 'double-clicking an item opens the inline rename editor');
  ok(!!editor.querySelector('select.slotEditType'), 'a top-level leaf item’s rename editor offers a type <select> (retype); a text-only edit still renames');
  const input = editor.querySelector('input.slotEditInput') as any;
  ok(!!input, 'the rename editor has a text <input>');
  eq(input.value, '&File', 'the input is prefilled with the item’s live caption');
  input.value = '&Edit';
  h.key('keydown', { key: 'Enter' }, input);
  const ren = only(h.posted, 'stripRename');
  eq(ren.length, 1, 'Enter (type unchanged) posts exactly one stripRename gesture');
  eq([ren[0].hostId, ren[0].itemId, ren[0].text], ['strip1', 'fileMenu', '&Edit'], 'the gesture carries the owner id, the item id, and the new caption');
  ok(!h.document.querySelector('.slotedit'), 'the editor is dismissed after committing');
  h.destroy();
});

test('on-canvas item rename: double-clicking a Separator does not open the editor (a separator has no Text)', () => {
  const h = loadDesigner();
  setupStripItems(h, 'System.Windows.Forms.ToolStrip', [
    { ownerId: 'strip1', itemId: 'sep1', itemType: 'System.Windows.Forms.ToolStripSeparator', text: '', x: 14, y: 10, width: 6, height: 20, isTypeHere: false },
    { ownerId: 'strip1', itemId: '', itemType: '', text: '', x: 22, y: 10, width: 66, height: 20, isTypeHere: true },
  ]);
  h.mouse('dblclick', { offsetX: 16, offsetY: 15 }, h.el('surface')); // inside the separator (14,10,6,20)
  ok(!h.document.querySelector('.slotedit'), 'a separator is not renamable → no editor opens');
  eq(only(h.posted, 'stripRename').length, 0, 'nothing is posted for a separator double-click');
  h.destroy();
});

test('on-canvas item rename: Escape cancels, and a blank caption commits nothing', () => {
  const h = loadDesigner();
  setupStripItems(h, 'System.Windows.Forms.MenuStrip', [
    { ownerId: 'strip1', itemId: 'fileMenu', itemType: 'System.Windows.Forms.ToolStripMenuItem', text: 'File', x: 14, y: 10, width: 37, height: 20, isTypeHere: false },
    { ownerId: 'strip1', itemId: '', itemType: '', text: '', x: 53, y: 10, width: 66, height: 20, isTypeHere: true },
  ]);
  // Escape dismisses without posting
  h.mouse('dblclick', { offsetX: 20, offsetY: 15 }, h.el('surface'));
  (h.document.querySelector('input.slotEditInput') as any).value = 'Discarded';
  h.key('keydown', { key: 'Escape' }, h.document.querySelector('.slotedit'));
  eq(only(h.posted, 'stripRename').length, 0, 'Escape posts nothing');
  ok(!h.document.querySelector('.slotedit'), 'Escape dismisses the editor');
  // a blank (whitespace-only) caption renames nothing (VS keeps the old text)
  h.mouse('dblclick', { offsetX: 20, offsetY: 15 }, h.el('surface'));
  (h.document.querySelector('input.slotEditInput') as any).value = '   ';
  h.key('keydown', { key: 'Enter' }, h.document.querySelector('.slotedit'));
  eq(only(h.posted, 'stripRename').length, 0, 'a blank caption renames nothing');
  ok(!h.document.querySelector('.slotedit'), 'the editor still dismisses on a blank commit');
  h.destroy();
});

test('on-canvas item rename: a late manip push keeps the rename editor open (edited text survives); a layout dismisses it', () => {
  const h = loadDesigner();
  setupStripItems(h, 'System.Windows.Forms.MenuStrip', [
    { ownerId: 'strip1', itemId: 'fileMenu', itemType: 'System.Windows.Forms.ToolStripMenuItem', text: 'File', x: 14, y: 10, width: 37, height: 20, isTypeHere: false },
  ]);
  h.send({ type: 'select', id: 'strip1' }); // the strip is the current selection (as right after clicking its body)
  h.mouse('dblclick', { offsetX: 20, offsetY: 15 }, h.el('surface'));
  const input = h.document.querySelector('input.slotEditInput') as any;
  ok(!!input, 'the rename editor opened');
  input.value = 'Edited';
  h.send({ type: 'manip', id: 'strip1', move: true, resize: false });
  ok(!!h.document.querySelector('.slotedit'), 'a manip push (same id) keeps the rename editor open');
  eq((h.document.querySelector('input.slotEditInput') as any).value, 'Edited', 'the edited caption survives the manip push');
  h.send({ type: 'layout', controls: [mkCtrl({ id: 'strip1', type: 'System.Windows.Forms.MenuStrip', isStripHost: true })], toolStripItems: [] });
  ok(!h.document.querySelector('.slotedit'), 'a layout (geometry change) dismisses the rename editor');
  h.destroy();
});

test('on-canvas item rename: opening the editor and pressing Enter WITHOUT editing posts nothing (no silent source mutation on a no-op confirm)', () => {
  const h = loadDesigner();
  setupStripItems(h, 'System.Windows.Forms.ToolStrip', [
    { ownerId: 'strip1', itemId: 'padItem', itemType: 'System.Windows.Forms.ToolStripButton', text: 'Save ', x: 14, y: 10, width: 40, height: 20, isTypeHere: false },
    { ownerId: 'strip1', itemId: '', itemType: '', text: '', x: 56, y: 10, width: 66, height: 20, isTypeHere: true },
  ]);
  h.mouse('dblclick', { offsetX: 20, offsetY: 15 }, h.el('surface')); // inside padItem (14,10,40,20)
  const input = h.document.querySelector('input.slotEditInput') as any;
  eq(input.value, 'Save ', 'the editor prefills the caption verbatim (trailing space preserved)');
  // press Enter with NO edit → the trim would otherwise strip the space and rewrite the source; the dirty-check blocks it
  h.key('keydown', { key: 'Enter' }, input);
  eq(only(h.posted, 'stripRename').length, 0, 'an unedited confirm posts no rename (even though trim would change "Save " → "Save")');
  ok(!h.document.querySelector('.slotedit'), 'the editor still dismisses on the no-op confirm');
  // an ACTUAL edit still posts the (trimmed) new caption
  h.mouse('dblclick', { offsetX: 20, offsetY: 15 }, h.el('surface'));
  (h.document.querySelector('input.slotEditInput') as any).value = 'Store';
  h.key('keydown', { key: 'Enter' }, h.document.querySelector('.slotedit'));
  const ren = only(h.posted, 'stripRename');
  eq(ren.length, 1, 'a real edit posts exactly one stripRename');
  eq(ren[0].text, 'Store', 'the edited caption is posted');
  h.destroy();
});

test('on-canvas retype (Tier 4): a top-level leaf item’s rename editor offers a type <select> prefilled with its (short) type; changing it posts stripRetype, not stripRename', () => {
  const h = loadDesigner();
  setupStripItems(h, 'System.Windows.Forms.ToolStrip', [
    { ownerId: 'strip1', itemId: 'saveBtn', itemType: 'System.Windows.Forms.ToolStripButton', text: 'Save', x: 14, y: 10, width: 40, height: 20, isTypeHere: false },
    { ownerId: 'strip1', itemId: '', itemType: '', text: '', x: 56, y: 10, width: 66, height: 20, isTypeHere: true },
  ]);
  h.mouse('dblclick', { offsetX: 20, offsetY: 15 }, h.el('surface')); // inside saveBtn (14,10,40,20)
  const editor = h.document.querySelector('.slotedit') as any;
  const sel = editor.querySelector('select.slotEditType') as any;
  ok(!!sel, 'a top-level leaf item’s rename editor has a type <select> (retype)');
  eq(sel.value, 'ToolStripButton', 'the select is pre-selected on the item’s current (short) type — an untouched confirm won’t retype');
  sel.value = 'ToolStripLabel';
  h.key('keydown', { key: 'Enter' }, editor.querySelector('input.slotEditInput'));
  const rt = only(h.posted, 'stripRetype');
  eq(rt.length, 1, 'changing the type + Enter posts exactly one stripRetype');
  eq([rt[0].hostId, rt[0].itemId, rt[0].itemType, rt[0].text], ['strip1', 'saveBtn', 'ToolStripLabel', 'Save'], 'stripRetype carries owner, item, the NEW short type, and the carried text');
  eq(only(h.posted, 'stripRename').length, 0, 'no stripRename is posted for a retype');
  h.destroy();
});

test('on-canvas retype: keeping the SAME type but editing the text posts stripRename (not stripRetype)', () => {
  const h = loadDesigner();
  setupStripItems(h, 'System.Windows.Forms.ToolStrip', [
    { ownerId: 'strip1', itemId: 'saveBtn', itemType: 'System.Windows.Forms.ToolStripButton', text: 'Save', x: 14, y: 10, width: 40, height: 20, isTypeHere: false },
  ]);
  h.mouse('dblclick', { offsetX: 20, offsetY: 15 }, h.el('surface'));
  (h.document.querySelector('input.slotEditInput') as any).value = 'Store';
  h.key('keydown', { key: 'Enter' }, h.document.querySelector('.slotedit'));
  eq(only(h.posted, 'stripRetype').length, 0, 'unchanged type → no stripRetype');
  const ren = only(h.posted, 'stripRename');
  eq(ren.length, 1, 'a text-only edit still posts one stripRename');
  eq(ren[0].text, 'Store', 'the new caption is posted');
  h.destroy();
});

test('on-canvas retype: an item WITH a submenu (parent) offers no type <select> (can’t retype a submenu owner)', () => {
  const h = loadDesigner();
  setupStripItems(h, 'System.Windows.Forms.MenuStrip', [
    { ownerId: 'strip1', itemId: 'fileMenu', itemType: 'System.Windows.Forms.ToolStripMenuItem', text: 'File', x: 14, y: 10, width: 37, height: 20, isTypeHere: false,
      children: [{ ownerId: 'strip1', itemId: 'openItem', itemType: 'System.Windows.Forms.ToolStripMenuItem', text: 'Open' }] },
  ]);
  h.mouse('dblclick', { offsetX: 20, offsetY: 15 }, h.el('surface')); // inside fileMenu (a parent)
  const editor = h.document.querySelector('.slotedit') as any;
  ok(!!editor, 'the rename editor still opens for a parent item');
  ok(!editor.querySelector('select.slotEditType'), 'a parent item (has a submenu) offers no retype select');
  h.destroy();
});

test('on-canvas retype: changing the type to Separator posts stripRetype with empty text', () => {
  const h = loadDesigner();
  setupStripItems(h, 'System.Windows.Forms.ToolStrip', [
    { ownerId: 'strip1', itemId: 'saveBtn', itemType: 'System.Windows.Forms.ToolStripButton', text: 'Save', x: 14, y: 10, width: 40, height: 20, isTypeHere: false },
  ]);
  h.mouse('dblclick', { offsetX: 20, offsetY: 15 }, h.el('surface'));
  const editor = h.document.querySelector('.slotedit') as any;
  const sel = editor.querySelector('select.slotEditType') as any;
  sel.value = 'ToolStripSeparator';
  sel.dispatchEvent(new h.window.Event('change', { bubbles: true }));
  h.key('keydown', { key: 'Enter' }, editor.querySelector('input.slotEditInput'));
  const rt = only(h.posted, 'stripRetype');
  eq(rt.length, 1, 'retype to Separator posts stripRetype');
  eq([rt[0].itemType, rt[0].text], ['ToolStripSeparator', ''], 'a separator target carries no text');
  h.destroy();
});

test('on-canvas item select: a single click on a top-level item highlights it (a .stripitemsel box at its rect) without selecting the container strip', () => {
  const h = loadDesigner();
  setupStripItems(h, 'System.Windows.Forms.MenuStrip', [
    { ownerId: 'strip1', itemId: 'fileMenu', itemType: 'System.Windows.Forms.ToolStripMenuItem', text: 'File', x: 14, y: 10, width: 37, height: 20, isTypeHere: false },
    { ownerId: 'strip1', itemId: '', itemType: '', text: '', x: 53, y: 10, width: 66, height: 20, isTypeHere: true },
  ]);
  h.mouse('click', { offsetX: 20, offsetY: 15 }, h.el('surface')); // inside fileMenu (14,10,37,20)
  const hl = h.document.querySelector('.stripitemsel') as any;
  ok(!!hl && hl.style.display !== 'none', 'the clicked item is highlighted');
  eq([hl.style.left, hl.style.top, hl.style.width, hl.style.height], ['14px', '10px', '37px', '20px'], 'the highlight box sits on the item rect (zoom=1)');
  eq(only(h.posted, 'pick').length, 0, 'clicking an item does NOT pick the container strip as a control');
  eq(only(h.posted, 'stripAdd').length + only(h.posted, 'stripRename').length + only(h.posted, 'stripDelete').length, 0, 'a plain select posts no mutation');
  h.destroy();
});

test('on-canvas item delete: Delete on a selected item posts stripDelete {hostId,itemId}; a separator is deletable too', () => {
  const h = loadDesigner();
  setupStripItems(h, 'System.Windows.Forms.ToolStrip', [
    { ownerId: 'strip1', itemId: 'saveButton', itemType: 'System.Windows.Forms.ToolStripButton', text: 'Save', x: 14, y: 10, width: 40, height: 20, isTypeHere: false },
    { ownerId: 'strip1', itemId: 'sep1', itemType: 'System.Windows.Forms.ToolStripSeparator', text: '', x: 56, y: 10, width: 6, height: 20, isTypeHere: false },
  ]);
  h.mouse('click', { offsetX: 20, offsetY: 15 }, h.el('surface')); // inside saveButton
  h.key('keydown', { key: 'Delete' });
  let del = only(h.posted, 'stripDelete');
  eq(del.length, 1, 'Delete posts exactly one stripDelete');
  eq([del[0].hostId, del[0].itemId], ['strip1', 'saveButton'], 'the gesture carries the owner id and the item id');
  // a separator is not renamable but IS deletable
  h.resetPosted();
  h.mouse('click', { offsetX: 58, offsetY: 15 }, h.el('surface')); // inside sep1 (56,10,6,20)
  h.key('keydown', { key: 'Delete' });
  del = only(h.posted, 'stripDelete');
  eq(del.length, 1, 'a separator is deletable');
  eq(del[0].itemId, 'sep1', 'the separator delete carries its id');
  h.destroy();
});

test('on-canvas item rename: F2 on a selected item opens the inline editor prefilled; F2 on a separator does nothing', () => {
  const h = loadDesigner();
  setupStripItems(h, 'System.Windows.Forms.MenuStrip', [
    { ownerId: 'strip1', itemId: 'fileMenu', itemType: 'System.Windows.Forms.ToolStripMenuItem', text: '&File', x: 14, y: 10, width: 37, height: 20, isTypeHere: false },
    { ownerId: 'strip1', itemId: 'sep1', itemType: 'System.Windows.Forms.ToolStripSeparator', text: '', x: 53, y: 10, width: 6, height: 20, isTypeHere: false },
  ]);
  h.mouse('click', { offsetX: 20, offsetY: 15 }, h.el('surface')); // select fileMenu
  h.key('keydown', { key: 'F2' });
  const editor = h.document.querySelector('.slotedit') as any;
  ok(!!editor, 'F2 opens the inline rename editor for the selected item');
  ok(!!editor.querySelector('select.slotEditType'), 'a top-level leaf item’s F2 editor offers a retype type <select>');
  eq((editor.querySelector('input.slotEditInput') as any).value, '&File', 'the editor is prefilled with the item’s caption');
  h.key('keydown', { key: 'Escape' }, editor);
  // F2 on a separator does nothing (no Text to rename)
  h.mouse('click', { offsetX: 55, offsetY: 15 }, h.el('surface')); // select sep1 (53,10,6,20)
  h.key('keydown', { key: 'F2' });
  ok(!h.document.querySelector('.slotedit'), 'F2 on a separator opens no editor');
  h.destroy();
});

test('on-canvas item menu: right-clicking an item selects it and shows Rename + Delete Item; Delete Item posts stripDelete', () => {
  const h = loadDesigner();
  setupStripItems(h, 'System.Windows.Forms.MenuStrip', [
    { ownerId: 'strip1', itemId: 'fileMenu', itemType: 'System.Windows.Forms.ToolStripMenuItem', text: 'File', x: 14, y: 10, width: 37, height: 20, isTypeHere: false },
  ]);
  h.mouse('contextmenu', { clientX: 20, clientY: 15, button: 2 }, h.el('surfaceWrap')); // default canvas rect (0,0) → px=clientX
  ok(h.el('ctxMenu').className.indexOf('open') >= 0, 'the item context menu opened');
  ok((h.document.querySelector('.stripitemsel') as any)?.style.display !== 'none', 'right-click selected (highlighted) the item');
  eq(only(h.posted, 'pick').length, 0, 'the item menu does not pick the strip as a control');
  ok(!!findMenuItem(h, 'ctxMenu', 'designer.menu.renameItem'), 'the menu offers Rename');
  const delItem = findMenuItem(h, 'ctxMenu', 'designer.menu.deleteItem');
  ok(!!delItem, 'the menu offers Delete Item');
  h.click(delItem);
  const del = only(h.posted, 'stripDelete');
  eq(del.length, 1, 'clicking Delete Item posts one stripDelete');
  eq([del[0].hostId, del[0].itemId], ['strip1', 'fileMenu'], 'Delete Item carries the owner + item id');
  h.destroy();
});

test('on-canvas item select: selecting a control clears the item highlight (and Delete then targets the control, not the item)', () => {
  const h = loadDesigner();
  setupStripItems(h, 'System.Windows.Forms.MenuStrip', [
    { ownerId: 'strip1', itemId: 'fileMenu', itemType: 'System.Windows.Forms.ToolStripMenuItem', text: 'File', x: 14, y: 10, width: 37, height: 20, isTypeHere: false },
  ]);
  h.mouse('click', { offsetX: 20, offsetY: 15 }, h.el('surface')); // select the item
  ok((h.document.querySelector('.stripitemsel') as any)?.style.display !== 'none', 'the item is highlighted');
  // a host control-selection supersedes the item highlight
  h.send({ type: 'select', id: 'strip1' });
  eq((h.document.querySelector('.stripitemsel') as any).style.display, 'none', 'a host select clears the item highlight');
  h.send({ type: 'manip', id: 'strip1', move: false, resize: false });
  h.key('keydown', { key: 'Delete' });
  eq(only(h.posted, 'stripDelete').length, 0, 'with the item deselected, Delete no longer posts a stripDelete');
  h.destroy();
});

test('on-canvas item select: an item that vanishes from a fresh layout drops the highlight (and Delete becomes a no-op)', () => {
  const h = loadDesigner();
  setupStripItems(h, 'System.Windows.Forms.ToolStrip', [
    { ownerId: 'strip1', itemId: 'saveButton', itemType: 'System.Windows.Forms.ToolStripButton', text: 'Save', x: 14, y: 10, width: 40, height: 20, isTypeHere: false },
  ]);
  h.mouse('click', { offsetX: 20, offsetY: 15 }, h.el('surface'));
  ok((h.document.querySelector('.stripitemsel') as any)?.style.display !== 'none', 'the item is highlighted');
  // a re-render whose layout no longer carries the item (e.g. it was just deleted) must clear the selection
  h.send({ type: 'layout', controls: [mkCtrl({ id: 'strip1', type: 'System.Windows.Forms.ToolStrip', isStripHost: true })], toolStripItems: [] });
  eq((h.document.querySelector('.stripitemsel') as any).style.display, 'none', 'the highlight is dropped when the item is gone');
  h.resetPosted();
  h.key('keydown', { key: 'Delete' });
  eq(only(h.posted, 'stripDelete').length, 0, 'Delete posts nothing once the selected item vanished');
  h.destroy();
});

test('on-canvas item select: an anonymous item (empty itemId) is NOT selectable — click/right-click fall through to the container strip', () => {
  const h = loadDesigner();
  setupStripItems(h, 'System.Windows.Forms.StatusStrip', [
    // an item with no designer field (e.g. statusStrip1.Items.Add("Ready")) — real, painted, but has no resolvable id
    { ownerId: 'strip1', itemId: '', itemType: 'System.Windows.Forms.ToolStripStatusLabel', text: 'Ready', x: 14, y: 10, width: 40, height: 20, isTypeHere: false },
  ]);
  // a plain click on the anonymous item must NOT highlight it — it selects the container strip instead (no dead zone)
  h.mouse('click', { offsetX: 20, offsetY: 15 }, h.el('surface'));
  eq((h.document.querySelector('.stripitemsel') as any)?.style.display ?? 'none', 'none', 'an anonymous item is not highlighted');
  eq(only(h.posted, 'pick')[0]?.id, 'strip1', 'the click falls through to selecting the container strip');
  // a right-click on the anonymous item must build the CONTROL menu (Properties, NOT the Rename/Delete-Item menu) — so
  // the earlier wrong-target delete (a stale item/control selection surviving under a control menu) can't happen
  h.resetPosted();
  h.mouse('contextmenu', { clientX: 20, clientY: 15, button: 2 }, h.el('surfaceWrap'));
  ok(!findMenuItem(h, 'ctxMenu', 'designer.menu.deleteItem'), 'no "Delete Item" — the anonymous item did not become the item selection');
  ok(!!findMenuItem(h, 'ctxMenu', 'designer.menu.properties'), 'the control menu is shown for the strip under the cursor');
  eq((h.document.querySelector('.stripitemsel') as any)?.style.display ?? 'none', 'none', 'still no item highlight after the right-click');
  h.destroy();
});

test('on-canvas item rename: a bare re-render layout (item still present, no trailing select) KEEPS the item highlighted — the host suppresses reselect for item ops', () => {
  const h = loadDesigner();
  setupStripItems(h, 'System.Windows.Forms.MenuStrip', [
    { ownerId: 'strip1', itemId: 'fileMenu', itemType: 'System.Windows.Forms.ToolStripMenuItem', text: 'File', x: 14, y: 10, width: 37, height: 20, isTypeHere: false },
  ]);
  h.mouse('click', { offsetX: 20, offsetY: 15 }, h.el('surface')); // select fileMenu
  ok((h.document.querySelector('.stripitemsel') as any)?.style.display !== 'none', 'the item is highlighted');
  // the host's on-canvas rename commit re-renders (render+layout, NO trailing pushSelect thanks to skipReselect); the
  // renamed item is still present → the highlight must survive so a follow-up F2/Delete still targets it
  h.send({ type: 'layout', controls: [mkCtrl({ id: 'strip1', type: 'System.Windows.Forms.MenuStrip', isStripHost: true })], toolStripItems: [
    { ownerId: 'strip1', itemId: 'fileMenu', itemType: 'System.Windows.Forms.ToolStripMenuItem', text: 'Files', x: 14, y: 10, width: 40, height: 20, isTypeHere: false },
  ] });
  const hl = h.document.querySelector('.stripitemsel') as any;
  ok(hl && hl.style.display !== 'none', 'the item stays highlighted across the item-op re-render (no snap to the container)');
  eq(hl.style.width, '40px', 'the highlight tracks the renamed item’s new geometry');
  // Delete now still targets the item, not a stale control
  h.key('keydown', { key: 'Delete' });
  const del = only(h.posted, 'stripDelete');
  eq(del.length, 1, 'Delete still targets the item after the re-render');
  eq(del[0].itemId, 'fileMenu', 'the delete carries the re-resolved item id');
  h.destroy();
});

test('on-canvas strip item drag: dragging an existing top-level item posts one stripMove reorder intent with deterministic feedback', () => {
  const h = loadDesigner();
  setupStripItems(h, 'System.Windows.Forms.MenuStrip', [
    { ownerId: 'strip1', itemId: 'fileMenu', itemType: 'System.Windows.Forms.ToolStripMenuItem', text: 'File', x: 14, y: 10, width: 37, height: 20, isTypeHere: false, children: [] },
    { ownerId: 'strip1', itemId: 'editMenu', itemType: 'System.Windows.Forms.ToolStripMenuItem', text: 'Edit', x: 55, y: 10, width: 39, height: 20, isTypeHere: false, children: [] },
    { ownerId: 'strip1', itemId: '', itemType: '', text: '', x: 96, y: 10, width: 66, height: 20, isTypeHere: true },
  ]);
  h.mouse('mousedown', { button: 0, offsetX: 20, offsetY: 15, clientX: 20, clientY: 15 }, h.el('surface'));
  h.mouse('mousemove', { clientX: 90, clientY: 15 }); // second half of Edit ⇒ insert after Edit
  const feedback = h.document.querySelector('.stripdropindicator') as any;
  ok(!!feedback && feedback.style.display !== 'none', 'dragging over Edit shows insertion feedback');
  h.mouse('mouseup', { clientX: 90, clientY: 15 });
  const move = only(h.posted, 'stripMove');
  eq(move.length, 1, 'mouseup posts exactly one stripMove intent');
  eq([move[0].hostId, move[0].itemId, move[0].targetParentItemId, move[0].targetIndex], ['strip1', 'fileMenu', null, 2], 'the intent is keyed by owner, source item, root parent, and exact target index');
  eq(only(h.posted, 'manipulate').length, 0, 'a strip-item drag does not fall through to ordinary control movement');
  eq((h.document.querySelector('.stripdropindicator') as any)?.style.display ?? 'none', 'none', 'drop feedback clears after mouseup');
  h.destroy();
});

test('on-canvas strip item drag: dragging a nested field-backed row to the root Type Here slot posts a reparent intent', () => {
  const h = loadDesigner();
  setupStripItems(h, 'System.Windows.Forms.MenuStrip', [
    {
      ownerId: 'strip1', itemId: 'fileMenu', itemType: 'System.Windows.Forms.ToolStripMenuItem', text: 'File', x: 14, y: 10, width: 37, height: 20, isTypeHere: false,
      children: [
        { ownerId: 'strip1', itemId: 'openItem', itemType: 'System.Windows.Forms.ToolStripMenuItem', text: 'Open', children: [] },
        { ownerId: 'strip1', itemId: 'saveItem', itemType: 'System.Windows.Forms.ToolStripMenuItem', text: 'Save', children: [] },
      ],
    },
    { ownerId: 'strip1', itemId: 'editMenu', itemType: 'System.Windows.Forms.ToolStripMenuItem', text: 'Edit', x: 55, y: 10, width: 39, height: 20, isTypeHere: false, children: [] },
    { ownerId: 'strip1', itemId: '', itemType: '', text: '', x: 96, y: 10, width: 66, height: 20, isTypeHere: true },
  ]);
  h.mouse('click', { offsetX: 20, offsetY: 15 }, h.el('surface')); // open File's flyout
  h.resetPosted();
  const saveRow = Array.prototype.find.call(visibleFlyouts(h)[0].querySelectorAll('.stripflyoutrow'), (r: any) => r.textContent.indexOf('Save') >= 0);
  const rootSlot = Array.prototype.filter.call(h.document.querySelectorAll('.typehereslot'), (s: any) => s.style.display !== 'none')[0];
  h.mouse('mousedown', { button: 0, clientX: 10, clientY: 40 }, saveRow);
  h.mouse('mousemove', { clientX: 120, clientY: 15 }, rootSlot);
  const feedback = h.document.querySelector('.stripdropindicator.append') as any;
  ok(!!feedback && feedback.style.display !== 'none', 'dragging to the root Type Here slot shows append/reparent feedback');
  h.mouse('mouseup', { clientX: 120, clientY: 15 }, rootSlot);
  const move = only(h.posted, 'stripMove');
  eq(move.length, 1, 'nested drop posts exactly one stripMove intent');
  eq([move[0].hostId, move[0].itemId, move[0].targetParentItemId, move[0].targetIndex], ['strip1', 'saveItem', null, 2], 'the nested row is reparented to the strip root append index');
  eq(only(h.posted, 'selectItem').length, 0, 'a drag posts only the move intent, not an extra row selection');
  h.destroy();
});

test('on-canvas strip item drag: anonymous items and the overflow chevron do not start a move', () => {
  const h = loadDesigner();
  setupStripItems(h, 'System.Windows.Forms.ToolStrip', [
    { ownerId: 'strip1', itemId: '', itemType: 'System.Windows.Forms.ToolStripStatusLabel', text: 'Anon', x: 14, y: 10, width: 40, height: 20, isTypeHere: false, children: [] },
    { ownerId: 'strip1', itemId: '', itemType: 'System.Windows.Forms.ToolStripOverflowButton', text: '', x: 60, y: 10, width: 16, height: 20, isTypeHere: false, overflow: true, children: [
      { ownerId: 'strip1', itemId: 'hiddenButton', itemType: 'System.Windows.Forms.ToolStripButton', text: 'Hidden', children: [] },
    ] },
  ]);
  h.mouse('mousedown', { button: 0, offsetX: 20, offsetY: 15, clientX: 20, clientY: 15 }, h.el('surface'));
  h.mouse('mousemove', { clientX: 85, clientY: 15 });
  h.mouse('mouseup', { clientX: 85, clientY: 15 });
  h.mouse('mousedown', { button: 0, offsetX: 64, offsetY: 15, clientX: 64, clientY: 15 }, h.el('surface'));
  h.mouse('mousemove', { clientX: 90, clientY: 15 });
  h.mouse('mouseup', { clientX: 90, clientY: 15 });
  eq(only(h.posted, 'stripMove').length, 0, 'anonymous/overflow-only hit regions never post stripMove');
  h.destroy();
});

/** Count the currently-visible synthetic-flyout level boxes. */
function visibleFlyouts(h: Harness): any[] {
  return Array.prototype.filter.call(h.document.querySelectorAll('.stripflyout'), (b: any) => b.style.display !== 'none');
}

test('on-canvas nested flyout: clicking a top-level item with children opens a synthetic submenu; a leaf-child click posts selectItem with the CHILD id', () => {
  const h = loadDesigner();
  setupStripItems(h, 'System.Windows.Forms.MenuStrip', [
    {
      ownerId: 'strip1', itemId: 'fileMenu', itemType: 'System.Windows.Forms.ToolStripMenuItem', text: 'File', x: 14, y: 10, width: 37, height: 20, isTypeHere: false,
      children: [
        { ownerId: 'strip1', itemId: 'openItem', itemType: 'System.Windows.Forms.ToolStripMenuItem', text: 'Open', children: [] },
        { ownerId: 'strip1', itemId: 'sepItem', itemType: 'System.Windows.Forms.ToolStripSeparator', text: '', children: [] },
        { ownerId: 'strip1', itemId: 'saveItem', itemType: 'System.Windows.Forms.ToolStripMenuItem', text: 'Save', children: [] },
      ],
    },
    { ownerId: 'strip1', itemId: 'editMenu', itemType: 'System.Windows.Forms.ToolStripMenuItem', text: 'Edit', x: 55, y: 10, width: 39, height: 20, isTypeHere: false, children: [] },
  ]);
  h.mouse('click', { offsetX: 20, offsetY: 15 }, h.el('surface')); // click File (14,10,37,20)
  const boxes = visibleFlyouts(h);
  eq(boxes.length, 1, 'a single submenu level opens');
  eq(boxes[0].querySelectorAll('.stripflyoutrow').length, 2, 'two selectable rows (Open, Save) — the separator is not a row');
  eq(boxes[0].querySelectorAll('.stripflyoutsep').length, 1, 'the separator child renders as a divider');
  const selWhenOpened = only(h.posted, 'selectItem');
  eq(selWhenOpened.length, 1, 'opening File also selects the top-level item (its own props load)');
  eq(selWhenOpened[0].itemId, 'fileMenu', 'the open posts the top-level id');
  h.resetPosted();
  const saveRow = Array.prototype.find.call(boxes[0].querySelectorAll('.stripflyoutrow'), (r: any) => r.textContent.indexOf('Save') >= 0);
  h.click(saveRow);
  const sel = only(h.posted, 'selectItem');
  eq(sel.length, 1, 'clicking a child posts exactly one selectItem');
  eq([sel[0].hostId, sel[0].itemId], ['strip1', 'saveItem'], 'the child selectItem carries the strip host + the CHILD id (nested item→Properties)');
  const selRow = visibleFlyouts(h)[0].querySelector('.stripflyoutrow.sel');
  ok(!!selRow && selRow.textContent.indexOf('Save') >= 0, 'the selected child row is highlighted, flyout stays open');
  eq((h.document.querySelector('.stripitemsel') as any)?.style.display ?? 'none', 'none', 'the top-level highlight is dropped — a nested selection is not the Del/F2 target');
  h.destroy();
});

test('on-canvas nested flyout: a child that itself has children opens a nested level; clicking the grandchild posts selectItem with the deepest id', () => {
  const h = loadDesigner();
  setupStripItems(h, 'System.Windows.Forms.MenuStrip', [
    {
      ownerId: 'strip1', itemId: 'fileMenu', itemType: 'System.Windows.Forms.ToolStripMenuItem', text: 'File', x: 14, y: 10, width: 37, height: 20, isTypeHere: false,
      children: [
        {
          ownerId: 'strip1', itemId: 'recentMenu', itemType: 'System.Windows.Forms.ToolStripMenuItem', text: 'Recent',
          children: [{ ownerId: 'strip1', itemId: 'doc1Item', itemType: 'System.Windows.Forms.ToolStripMenuItem', text: 'Doc1', children: [] }],
        },
      ],
    },
  ]);
  h.mouse('click', { offsetX: 20, offsetY: 15 }, h.el('surface')); // open File
  h.resetPosted();
  const recentRow = visibleFlyouts(h)[0].querySelector('.stripflyoutrow');
  ok(!!recentRow.querySelector('.stripflyoutarrow'), 'a parent row shows a submenu arrow');
  h.click(recentRow);
  eq(visibleFlyouts(h).length, 2, 'clicking a parent child opens a second (nested) level');
  eq(only(h.posted, 'selectItem')[0].itemId, 'recentMenu', 'clicking the parent also selects it (a submenu parent has its own props)');
  h.resetPosted();
  const doc1Row = visibleFlyouts(h)[1].querySelector('.stripflyoutrow');
  h.click(doc1Row);
  eq(only(h.posted, 'selectItem')[0].itemId, 'doc1Item', 'clicking the grandchild selects the deepest nested item');
  h.destroy();
});

test('on-canvas nested flyout: a childless item opens no flyout; a control selection and a fresh layout each dismiss an open flyout', () => {
  const h = loadDesigner();
  setupStripItems(h, 'System.Windows.Forms.MenuStrip', [
    {
      ownerId: 'strip1', itemId: 'fileMenu', itemType: 'System.Windows.Forms.ToolStripMenuItem', text: 'File', x: 14, y: 10, width: 37, height: 20, isTypeHere: false,
      children: [{ ownerId: 'strip1', itemId: 'openItem', itemType: 'System.Windows.Forms.ToolStripMenuItem', text: 'Open', children: [] }],
    },
    { ownerId: 'strip1', itemId: 'helpMenu', itemType: 'System.Windows.Forms.ToolStripMenuItem', text: 'Help', x: 55, y: 10, width: 39, height: 20, isTypeHere: false, children: [] },
  ]);
  h.mouse('click', { offsetX: 60, offsetY: 15 }, h.el('surface')); // Help (55,10,39,20) — no children
  eq(visibleFlyouts(h).length, 0, 'a childless item opens no flyout');
  h.mouse('click', { offsetX: 20, offsetY: 15 }, h.el('surface')); // File — opens
  eq(visibleFlyouts(h).length, 1, 'File opens a flyout');
  h.send({ type: 'select', id: 'strip1' }); // a host control-selection supersedes the flyout
  eq(visibleFlyouts(h).length, 0, 'a control selection closes the flyout');
  h.mouse('click', { offsetX: 20, offsetY: 15 }, h.el('surface')); // re-open
  eq(visibleFlyouts(h).length, 1, 're-opened');
  h.send({ type: 'layout', controls: [mkCtrl({ id: 'strip1', type: 'System.Windows.Forms.MenuStrip', isStripHost: true })], toolStripItems: [] });
  eq(visibleFlyouts(h).length, 0, 'a fresh layout (geometry may have moved) closes the flyout');
  h.destroy();
});

test('on-canvas nested flyout: an anonymous nested child (empty itemId) renders a row but a click posts NO selectItem', () => {
  const h = loadDesigner();
  setupStripItems(h, 'System.Windows.Forms.MenuStrip', [
    {
      ownerId: 'strip1', itemId: 'fileMenu', itemType: 'System.Windows.Forms.ToolStripMenuItem', text: 'File', x: 14, y: 10, width: 37, height: 20, isTypeHere: false,
      children: [
        { ownerId: 'strip1', itemId: '', itemType: 'System.Windows.Forms.ToolStripMenuItem', text: 'Ad-hoc', children: [] }, // e.g. DropDownItems.Add("Ad-hoc") — no field
        { ownerId: 'strip1', itemId: 'openItem', itemType: 'System.Windows.Forms.ToolStripMenuItem', text: 'Open', children: [] },
      ],
    },
  ]);
  h.mouse('click', { offsetX: 20, offsetY: 15 }, h.el('surface')); // open File
  h.resetPosted();
  const rows = visibleFlyouts(h)[0].querySelectorAll('.stripflyoutrow');
  eq(rows.length, 2, 'both children (incl. the anonymous one) render as rows');
  const anon = Array.prototype.find.call(rows, (r: any) => r.textContent.indexOf('Ad-hoc') >= 0);
  h.click(anon);
  eq(only(h.posted, 'selectItem').length, 0, 'clicking an anonymous nested item (no field id) posts no selectItem — it can’t be resolved');
  h.resetPosted();
  const openRow = Array.prototype.find.call(rows, (r: any) => r.textContent.indexOf('Open') >= 0);
  h.click(openRow);
  eq(only(h.posted, 'selectItem')[0]?.itemId, 'openItem', 'a sibling with a real id still selects normally');
  h.destroy();
});

/** A MenuStrip whose editMenu → [undoItem, ───, redoItem] gives nested rename/delete + a nested separator to test. */
function setupNestedMenu(h: Harness): void {
  setupStripItems(h, 'System.Windows.Forms.MenuStrip', [
    {
      ownerId: 'strip1', itemId: 'editMenu', itemType: 'System.Windows.Forms.ToolStripMenuItem', text: 'Edit', x: 14, y: 10, width: 39, height: 20, isTypeHere: false,
      children: [
        { ownerId: 'strip1', itemId: 'undoItem', itemType: 'System.Windows.Forms.ToolStripMenuItem', text: 'Undo', children: [] },
        { ownerId: 'strip1', itemId: 'nestedSep', itemType: 'System.Windows.Forms.ToolStripSeparator', text: '', children: [] },
        { ownerId: 'strip1', itemId: 'redoItem', itemType: 'System.Windows.Forms.ToolStripMenuItem', text: 'Redo', children: [] },
      ],
    },
  ]);
  h.mouse('click', { offsetX: 20, offsetY: 15 }, h.el('surface')); // open Edit → flyout
}
function flyoutRow(h: Harness, level: number, caption: string): any {
  return Array.prototype.find.call(visibleFlyouts(h)[level].querySelectorAll('.stripflyoutrow'), (r: any) => r.textContent.indexOf(caption) >= 0);
}

test('on-canvas overflow (Tier 4): a full strip emits an overflow chevron (overflow=true) + no Type-Here; clicking it opens a synthetic flyout of the overflow items, and a row click posts selectItem (top-level item op)', () => {
  const h = loadDesigner();
  setupStripItems(h, 'System.Windows.Forms.ToolStrip', [
    { ownerId: 'strip1', itemId: 'btnOne', itemType: 'System.Windows.Forms.ToolStripButton', text: 'One', x: 14, y: 10, width: 40, height: 20, isTypeHere: false, children: [] },
    { ownerId: 'strip1', itemId: '', itemType: 'System.Windows.Forms.ToolStripOverflowButton', text: '', x: 60, y: 10, width: 16, height: 20, isTypeHere: false, overflow: true, children: [
      { ownerId: 'strip1', itemId: 'btnTwo', itemType: 'System.Windows.Forms.ToolStripButton', text: 'Two', children: [] },
      { ownerId: 'strip1', itemId: 'btnThree', itemType: 'System.Windows.Forms.ToolStripButton', text: 'Three', children: [] },
    ] },
  ]);
  // a full (overflowing) strip carries no trailing Type-Here slot in the geometry → the canvas draws none
  eq(Array.prototype.filter.call(h.document.querySelectorAll('.typehereslot'), (s: any) => s.style.display !== 'none').length, 0, 'no Type Here add-slot is drawn for an overflowing strip');
  h.mouse('click', { offsetX: 64, offsetY: 15 }, h.el('surface')); // inside the chevron (60,10,16,20)
  const flyout = visibleFlyouts(h)[0];
  ok(!!flyout, 'clicking the overflow chevron opens a synthetic flyout');
  const rows = flyout.querySelectorAll('.stripflyoutrow');
  eq(rows.length, 2, 'the flyout lists the two overflow items (Two, Three)');
  ok(!flyout.querySelector('.stripflyouttypehere'), 'the overflow flyout offers no Type-Here add-slot (a full strip is widened to add)');
  eq(only(h.posted, 'pick').length, 0, 'clicking the chevron does NOT select the strip as a control');
  const twoRow = Array.prototype.find.call(rows, (r: any) => r.textContent.indexOf('Two') >= 0) as any;
  h.click(twoRow);
  const sel = only(h.posted, 'selectItem');
  ok(sel.length >= 1, 'clicking an overflow row selects that item');
  eq([sel[0].hostId, sel[0].itemId], ['strip1', 'btnTwo'], 'an overflow item is a normal top-level item op (owner strip + item id)');
  h.destroy();
});

test('on-canvas overflow: the overflow chevron rect is NOT treated as a renamable item (no field id) — a dblclick on it opens no editor', () => {
  const h = loadDesigner();
  setupStripItems(h, 'System.Windows.Forms.ToolStrip', [
    { ownerId: 'strip1', itemId: '', itemType: 'System.Windows.Forms.ToolStripOverflowButton', text: '', x: 60, y: 10, width: 16, height: 20, isTypeHere: false, overflow: true, children: [
      { ownerId: 'strip1', itemId: 'btnTwo', itemType: 'System.Windows.Forms.ToolStripButton', text: 'Two', children: [] },
    ] },
  ]);
  h.mouse('dblclick', { offsetX: 64, offsetY: 15 }, h.el('surface')); // on the chevron
  ok(!h.document.querySelector('.slotedit'), 'the chevron is not renamable (stripItemHit skips it) — no inline editor opens');
  h.destroy();
});

test('on-canvas overflow retype: F2 on an OVERFLOW row (a chevron child, still a top-level item) opens the rename editor WITH a type <select>', () => {
  const h = loadDesigner();
  setupStripItems(h, 'System.Windows.Forms.ToolStrip', [
    { ownerId: 'strip1', itemId: '', itemType: 'System.Windows.Forms.ToolStripOverflowButton', text: '', x: 60, y: 10, width: 16, height: 20, isTypeHere: false, overflow: true, children: [
      { ownerId: 'strip1', itemId: 'ovfBtn', itemType: 'System.Windows.Forms.ToolStripButton', text: 'Two', children: [] },
    ] },
  ]);
  h.mouse('click', { offsetX: 64, offsetY: 15 }, h.el('surface')); // open the overflow flyout
  const row = Array.prototype.find.call(visibleFlyouts(h)[0].querySelectorAll('.stripflyoutrow'), (r: any) => r.textContent.indexOf('Two') >= 0) as any;
  h.click(row); // select the overflow row
  h.key('keydown', { key: 'F2' }); // F2 → rename editor
  const editor = h.document.querySelector('.slotedit') as any;
  ok(!!editor, 'F2 on an overflow row opens the rename editor');
  ok(!!editor.querySelector('select.slotEditType'), 'an overflow item (top-level, childless) offers a retype <select> too');
  h.destroy();
});

test('on-canvas retype: a type-only change carries the caption VERBATIM (no trim — data-loss guard)', () => {
  const h = loadDesigner();
  setupStripItems(h, 'System.Windows.Forms.ToolStrip', [
    { ownerId: 'strip1', itemId: 'padBtn', itemType: 'System.Windows.Forms.ToolStripButton', text: '  Save  ', x: 14, y: 10, width: 50, height: 20, isTypeHere: false },
  ]);
  h.mouse('dblclick', { offsetX: 20, offsetY: 15 }, h.el('surface'));
  const editor = h.document.querySelector('.slotedit') as any;
  (editor.querySelector('select.slotEditType') as any).value = 'ToolStripLabel'; // change ONLY the type, do not touch the input
  h.key('keydown', { key: 'Enter' }, editor.querySelector('input.slotEditInput'));
  const rt = only(h.posted, 'stripRetype');
  eq(rt.length, 1, 'a type-only change posts stripRetype');
  eq(rt[0].text, '  Save  ', 'the padded caption is carried verbatim (not trimmed to "Save")');
  h.destroy();
});

test('auto-reopen (overflow deeper): a nested add inside an overflowed item’s submenu arms an "overflow" reopen with a path; the flyout re-opens to the deep level', () => {
  const h = loadDesigner();
  const chevron = (kids: any[]): any => ({ ownerId: 'strip1', itemId: '', itemType: 'System.Windows.Forms.ToolStripOverflowButton', text: '', x: 60, y: 10, width: 16, height: 20, isTypeHere: false, overflow: true, children: kids });
  setupStripItems(h, 'System.Windows.Forms.ToolStrip', [
    chevron([
      { ownerId: 'strip1', itemId: 'ddBtn', itemType: 'System.Windows.Forms.ToolStripDropDownButton', text: 'More', children: [
        { ownerId: 'strip1', itemId: 'subA', itemType: 'System.Windows.Forms.ToolStripMenuItem', text: 'A', children: [] },
      ] },
    ]),
  ]);
  h.mouse('click', { offsetX: 64, offsetY: 15 }, h.el('surface')); // open the overflow flyout (level 0)
  h.click(Array.prototype.find.call(visibleFlyouts(h)[0].querySelectorAll('.stripflyoutrow'), (r: any) => r.textContent.indexOf('More') >= 0)); // open ddBtn's submenu (level 1)
  eq(visibleFlyouts(h).length, 2, 'the overflowed item’s submenu opened');
  h.click(visibleFlyouts(h)[1].querySelector('.stripflyouttypehere')); // Type-Here at level 1
  const input = h.document.querySelector('.slotedit input.slotEditInput') as any;
  input.value = 'B';
  h.key('keydown', { key: 'Enter' }, input);
  const add = only(h.posted, 'stripAdd').pop() as any;
  eq(add.parentItemId, 'ddBtn', 'the nested add targets the overflowed dropdown');
  ok(typeof add.reopenToken === 'number', 'a deeper add inside an overflow flyout NOW arms a reopen (the overflow-root gap is closed)');
  // host commits → fresh layout with the grown chevron (ddBtn now has A + B), then the token-matched stripAddDone
  const strip = mkCtrl({ id: 'strip1', type: 'System.Windows.Forms.ToolStrip', x: 8, y: 8, width: 284, height: 24, isStripHost: true });
  h.send({ type: 'layout', controls: [strip], toolStripItems: [chevron([
    { ownerId: 'strip1', itemId: 'ddBtn', itemType: 'System.Windows.Forms.ToolStripDropDownButton', text: 'More', children: [
      { ownerId: 'strip1', itemId: 'subA', itemType: 'System.Windows.Forms.ToolStripMenuItem', text: 'A', children: [] },
      { ownerId: 'strip1', itemId: 'subB', itemType: 'System.Windows.Forms.ToolStripMenuItem', text: 'B', children: [] },
    ] },
  ])] });
  h.send({ type: 'stripAddDone', token: add.reopenToken, ok: true });
  const boxes = visibleFlyouts(h);
  eq(boxes.length, 2, 'the overflow flyout re-opened to the deep level (root + ddBtn’s submenu)');
  ok(Array.from(boxes[1].querySelectorAll('.stripflyoutrow')).some((r: any) => r.textContent.indexOf('B') >= 0), 'the new nested item B is visible in the re-opened deep level');
  h.destroy();
});

test('on-canvas nested edit: selecting a nested row then Delete posts stripDelete keyed by the OWNER strip + the nested id', () => {
  const h = loadDesigner();
  setupNestedMenu(h);
  h.click(flyoutRow(h, 0, 'Undo')); // select the nested undoItem (its props load; it becomes the Del/F2 target)
  h.resetPosted();
  h.key('keydown', { key: 'Delete' });
  const sd = only(h.posted, 'stripDelete');
  eq(sd.length, 1, 'Delete on a selected nested row posts exactly one stripDelete');
  eq([sd[0].hostId, sd[0].itemId], ['strip1', 'undoItem'], 'the delete carries the OWNER strip host + the NESTED id (host recurses)');
  eq(only(h.posted, 'removeControl').length, 0, 'no control delete fires — a nested item is not a control');
  h.destroy();
});

test('on-canvas nested edit: F2 on a selected nested row opens the inline editor prefilled with its caption; Enter posts stripRename with the nested id', () => {
  const h = loadDesigner();
  setupNestedMenu(h);
  h.click(flyoutRow(h, 0, 'Redo'));
  h.resetPosted();
  h.key('keydown', { key: 'F2' });
  const editor = h.document.querySelector('.slotedit') as any;
  ok(!!editor, 'F2 opens the inline rename editor for the nested item');
  const input = editor.querySelector('input.slotEditInput') as any;
  eq(input.value, 'Redo', 'the editor is prefilled with the nested item’s live caption');
  ok(!editor.querySelector('select.slotEditType'), 'a NESTED item offers no retype <select> (retype is top-level-only — nested items aren’t in the top-level geometry)');
  input.value = 'Repeat';
  h.key('keydown', { key: 'Enter' }, input);
  const ren = only(h.posted, 'stripRename');
  eq(ren.length, 1, 'Enter posts exactly one stripRename gesture');
  eq([ren[0].hostId, ren[0].itemId, ren[0].text], ['strip1', 'redoItem', 'Repeat'], 'the rename carries the owner strip, the nested id, and the new caption');
  ok(!h.document.querySelector('.slotedit'), 'the editor is dismissed after committing');
  h.destroy();
});

test('on-canvas nested edit: double-clicking a nested row opens the rename editor prefilled with its caption', () => {
  const h = loadDesigner();
  setupNestedMenu(h);
  h.resetPosted();
  h.mouse('dblclick', {}, flyoutRow(h, 0, 'Undo'));
  const editor = h.document.querySelector('.slotedit') as any;
  ok(!!editor, 'a nested double-click opens the rename editor');
  eq((editor.querySelector('input.slotEditInput') as any).value, 'Undo', 'prefilled with the nested caption');
  h.destroy();
});

test('on-canvas nested edit: right-clicking a nested row opens a Rename/Delete Item menu; Delete Item posts stripDelete even after the flyout dismisses (build-time capture)', () => {
  const h = loadDesigner();
  setupNestedMenu(h);
  const undoRow = flyoutRow(h, 0, 'Undo');
  h.resetPosted();
  h.mouse('contextmenu', { clientX: 10, clientY: 40, button: 2 }, undoRow);
  ok(h.el('ctxMenu').className.indexOf('open') >= 0, 'the focused item menu opened');
  ok(!!findMenuItem(h, 'ctxMenu', 'designer.menu.renameItem'), 'the nested menu offers Rename');
  const del = findMenuItem(h, 'ctxMenu', 'designer.menu.deleteItem');
  ok(!!del, 'the nested menu offers Delete Item');
  eq(only(h.posted, 'selectItem')[0]?.itemId, 'undoItem', 'the right-click also selected the nested item (its props load)');
  // The real sequence: a mousedown on the menu item is treated as click-away by the flyout's capture-phase doc listener,
  // which closes the flyout and clears the LIVE selection BEFORE the click action runs. The menu closures captured the
  // descriptor at build time, so the delete still fires with the right id (a live-read closure would post nothing).
  h.mouse('mousedown', {}, del);
  eq(visibleFlyouts(h).length, 0, 'the menu-item mousedown dismissed the flyout (and cleared the live selection)');
  h.resetPosted();
  h.click(del);
  const sd = only(h.posted, 'stripDelete');
  eq(sd.length, 1, 'Delete Item posts one stripDelete despite the flyout having closed');
  eq([sd[0].hostId, sd[0].itemId], ['strip1', 'undoItem'], 'the delete carries the owner strip + the NESTED id from the captured descriptor');
  h.destroy();
});

test('on-canvas nested edit: a nested separator is inert (no rename on F2, no right-click menu) and a nested selection never leaks into a control delete', () => {
  const h = loadDesigner();
  setupNestedMenu(h);
  const sepRow = visibleFlyouts(h)[0].querySelector('.stripflyoutsep');
  h.resetPosted();
  h.mouse('contextmenu', { clientX: 10, clientY: 40, button: 2 }, sepRow); // a separator is not a row → no menu
  ok(h.el('ctxMenu').className.indexOf('open') < 0, 'right-clicking a nested separator opens no item menu');
  // select the separator’s sibling, then a control mousedown dismisses the flyout (capture-phase doc listener) and
  // clears the nested target — a following Delete must hit the control, not the vanished nested item.
  h.click(flyoutRow(h, 0, 'Undo'));
  h.send({ type: 'layout', controls: [mkCtrl({ id: 'button1' }), mkCtrl({ id: 'strip1', type: 'System.Windows.Forms.MenuStrip', isStripHost: true })] });
  eq(visibleFlyouts(h).length, 0, 'a fresh layout closed the flyout');
  h.send({ type: 'select', id: 'button1' });
  h.send({ type: 'manip', id: 'button1', move: true, resize: true });
  h.resetPosted();
  h.key('keydown', { key: 'Delete' });
  eq(only(h.posted, 'stripDelete').length, 0, 'no stale nested stripDelete after the flyout dismissed');
  eq(only(h.posted, 'removeControl')[0]?.id, 'button1', 'Delete now targets the selected control');
  h.destroy();
});

test('on-canvas nested edit: a select-click updates the nested highlight IN PLACE (preserves the row element) so a dblclick can fire', () => {
  const h = loadDesigner();
  setupNestedMenu(h);
  const undoRow = flyoutRow(h, 0, 'Undo');
  h.click(undoRow); // a selection-only click must NOT rebuild the flyout (a rebuilt row would break Chromium's dblclick)
  const afterClick = flyoutRow(h, 0, 'Undo');
  ok(afterClick === undoRow, 'the same row element survives a select-click (in-place highlight, not a full rebuild)');
  ok(afterClick.className.indexOf('sel') >= 0, 'the clicked row is highlighted');
  ok((h.document.querySelector('.stripflyoutrow.sel') as any) === undoRow, 'exactly the clicked row carries the .sel highlight');
  h.destroy();
});

test('on-canvas nested edit: right-click → Rename opens the inline editor prefilled AND anchored at the row, even after the flyout dismisses (build-time capture + stored anchor)', () => {
  const h = loadDesigner();
  setupNestedMenu(h);
  // stub geometry so the anchor is non-zero (jsdom's getBoundingClientRect returns 0 — the anchor logic would be untested)
  const wrap = h.el('surfaceWrap') as any;
  wrap.getBoundingClientRect = () => ({ left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0, x: 0, y: 0, toJSON() {} });
  const redoRow = flyoutRow(h, 0, 'Redo') as any;
  redoRow.getBoundingClientRect = () => ({ left: 120, top: 60, right: 288, bottom: 82, width: 168, height: 22, x: 120, y: 60, toJSON() {} });
  h.resetPosted();
  h.mouse('contextmenu', { clientX: 130, clientY: 65, button: 2 }, redoRow); // selects + measures anchor (ax=120, ay=60)
  const ren = findMenuItem(h, 'ctxMenu', 'designer.menu.renameItem');
  ok(!!ren, 'the nested menu offers Rename');
  h.mouse('mousedown', {}, ren); // the flyout dismisses here (capture-phase doc mousedown) → the live submenuSel is cleared
  eq(visibleFlyouts(h).length, 0, 'the menu-item mousedown dismissed the flyout');
  h.click(ren);
  const editor = h.document.querySelector('.slotedit') as any;
  ok(!!editor, 'Rename opens the inline editor from the captured descriptor despite the cleared live selection');
  eq((editor.querySelector('input.slotEditInput') as any).value, 'Redo', 'the editor is prefilled with the captured nested caption');
  eq([editor.style.left, editor.style.top], ['120px', '60px'], 'the editor is anchored at the row’s stored surface coords (survives the flyout close)');
  h.destroy();
});

test('on-canvas nested ADD ("Type Here" in a submenu): an open level shows a trailing add-slot; clicking it opens the add-editor with the MENU type set; Enter posts stripAdd into the owner submenu', () => {
  const h = loadDesigner();
  setupNestedMenu(h); // opens editMenu → [Undo, ───, Redo]; the open level's owner item is editMenu
  const slot = visibleFlyouts(h)[0].querySelector('.stripflyouttypehere') as any;
  ok(!!slot, 'the open submenu level shows a trailing Type-Here add-slot');
  ok(slot.textContent.length > 0, 'the slot carries a caption (the localized "Type Here")');
  h.resetPosted();
  h.click(slot);
  const editor = h.document.querySelector('.slotedit') as any;
  ok(!!editor, 'clicking the nested slot opens the inline add-editor');
  eq(visibleFlyouts(h).length, 0, 'opening the editor closes the flyout (the editor floats at the captured slot anchor)');
  const sel = editor.querySelector('select.slotEditType') as any;
  ok(!!sel, 'the nested add-editor has a type <select>');
  const types = Array.prototype.map.call(sel.options, (o: any) => o.value);
  eq(types[0], 'ToolStripMenuItem', 'a submenu slot defaults to a menu item');
  ok(types.indexOf('ToolStripSeparator') >= 0 && types.indexOf('ToolStripButton') < 0, 'the type list is the MENU set (no toolbar-only ToolStripButton)');
  const input = editor.querySelector('input.slotEditInput') as any;
  input.value = 'Find';
  h.key('keydown', { key: 'Enter' }, input);
  const add = only(h.posted, 'stripAdd');
  eq(add.length, 1, 'Enter posts exactly one stripAdd');
  eq([add[0].hostId, add[0].itemType, add[0].text, add[0].parentItemId], ['strip1', 'ToolStripMenuItem', 'Find', 'editMenu'],
    'the nested add carries the OWNER strip host, the chosen type, the text, and the submenu PARENT id');
  ok(!h.document.querySelector('.slotedit'), 'the editor dismisses after committing');
  h.destroy();
});

test('on-canvas nested ADD: a Separator commits with no text (still keyed by the parent id); an empty caption / Escape cancels', () => {
  const h = loadDesigner();
  setupNestedMenu(h);
  h.click(visibleFlyouts(h)[0].querySelector('.stripflyouttypehere'));
  let editor = h.document.querySelector('.slotedit') as any;
  const sel = editor.querySelector('select.slotEditType') as any;
  sel.value = 'ToolStripSeparator';
  sel.dispatchEvent(new h.window.Event('change', { bubbles: true }));
  eq((editor.querySelector('input.slotEditInput') as any).style.display, 'none', 'the text input hides for a Separator');
  h.resetPosted();
  h.key('keydown', { key: 'Enter' }, editor);
  const add = only(h.posted, 'stripAdd');
  eq(add.length, 1, 'a nested separator commits an add');
  eq([add[0].itemType, add[0].text, add[0].parentItemId], ['ToolStripSeparator', '', 'editMenu'], 'the separator carries no text and the submenu parent id');
  // re-open the flyout + slot and cancel two ways (Escape, empty caption) — nothing posts
  h.resetPosted();
  h.mouse('click', { offsetX: 20, offsetY: 15 }, h.el('surface')); // re-open editMenu
  h.click(visibleFlyouts(h)[0].querySelector('.stripflyouttypehere'));
  (h.document.querySelector('input.slotEditInput') as any).value = 'Discarded';
  h.key('keydown', { key: 'Escape' }, h.document.querySelector('.slotedit'));
  eq(only(h.posted, 'stripAdd').length, 0, 'Escape on a nested add posts nothing');
  h.mouse('click', { offsetX: 20, offsetY: 15 }, h.el('surface')); // re-open again
  h.click(visibleFlyouts(h)[0].querySelector('.stripflyouttypehere'));
  (h.document.querySelector('input.slotEditInput') as any).value = '   ';
  h.key('keydown', { key: 'Enter' }, h.document.querySelector('.slotedit'));
  eq(only(h.posted, 'stripAdd').length, 0, 'a whitespace-only nested caption adds nothing');
  h.destroy();
});

test('on-canvas nested ADD: a DEEPER submenu level’s add-slot is keyed by that nested parent id (not the top-level one)', () => {
  const h = loadDesigner();
  setupStripItems(h, 'System.Windows.Forms.MenuStrip', [
    {
      ownerId: 'strip1', itemId: 'fileMenu', itemType: 'System.Windows.Forms.ToolStripMenuItem', text: 'File', x: 14, y: 10, width: 37, height: 20, isTypeHere: false,
      children: [
        {
          ownerId: 'strip1', itemId: 'recentMenu', itemType: 'System.Windows.Forms.ToolStripMenuItem', text: 'Recent',
          children: [{ ownerId: 'strip1', itemId: 'doc1Item', itemType: 'System.Windows.Forms.ToolStripMenuItem', text: 'Doc1', children: [] }],
        },
      ],
    },
  ]);
  h.mouse('click', { offsetX: 20, offsetY: 15 }, h.el('surface')); // open File (level 0, owner fileMenu)
  h.click(visibleFlyouts(h)[0].querySelector('.stripflyoutrow'));   // click Recent → opens level 1 (owner recentMenu)
  eq(visibleFlyouts(h).length, 2, 'a nested level opened');
  const l0slot = visibleFlyouts(h)[0].querySelector('.stripflyouttypehere') as any;
  const l1slot = visibleFlyouts(h)[1].querySelector('.stripflyouttypehere') as any;
  ok(!!l0slot && !!l1slot, 'both open levels show their own add-slot');
  h.resetPosted();
  h.click(l1slot);
  (h.document.querySelector('input.slotEditInput') as any).value = 'Doc2';
  h.key('keydown', { key: 'Enter' }, h.document.querySelector('.slotedit'));
  const add = only(h.posted, 'stripAdd');
  eq(add.length, 1, 'the deeper slot posts one stripAdd');
  eq([add[0].hostId, add[0].parentItemId], ['strip1', 'recentMenu'], 'the deeper add targets the NESTED parent (recentMenu), keyed by the top-level strip host');
  h.destroy();
});

test('on-canvas nested ADD: opening the add-editor drops the parent selection so a later Delete cannot delete the PARENT menu', () => {
  const h = loadDesigner();
  setupNestedMenu(h); // clicking Edit selected editMenu (selectedItem) AND opened its flyout
  ok((h.document.querySelector('.stripitemsel') as any)?.style.display !== 'none', 'the parent (editMenu) is selected + highlighted while the flyout is open');
  h.click(visibleFlyouts(h)[0].querySelector('.stripflyouttypehere')); // open the nested add-editor
  ok(!!h.document.querySelector('.slotedit'), 'the nested add-editor is open');
  eq((h.document.querySelector('.stripitemsel') as any)?.style.display ?? 'none', 'none', 'the parent selection/highlight is dropped when the add-editor opens (an add has no delete target)');
  // dismiss the editor, then a Delete must post NOTHING — before the fix selectedItem still pointed at editMenu, so the
  // toolbar Delete (not activeElement-guarded) would delete the parent menu + its whole subtree while the user meant to add
  h.key('keydown', { key: 'Escape' }, h.document.querySelector('.slotedit'));
  ok(!h.document.querySelector('.slotedit'), 'Escape dismissed the add-editor');
  h.resetPosted();
  h.key('keydown', { key: 'Delete' });
  eq(only(h.posted, 'stripDelete').length, 0, 'no stripDelete — the parent menu is not deleted by a Delete after the add-editor closes');
  h.destroy();
});

test('on-canvas nested ADD: the add-editor is anchored at the slot’s measured surface coords (measured before the flyout closes)', () => {
  const h = loadDesigner();
  setupNestedMenu(h);
  const wrap = h.el('surfaceWrap') as any;
  wrap.getBoundingClientRect = () => ({ left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0, x: 0, y: 0, toJSON() {} });
  const slot = visibleFlyouts(h)[0].querySelector('.stripflyouttypehere') as any;
  slot.getBoundingClientRect = () => ({ left: 96, top: 84, right: 264, bottom: 106, width: 168, height: 22, x: 96, y: 84, toJSON() {} });
  h.click(slot);
  const editor = h.document.querySelector('.slotedit') as any;
  ok(!!editor, 'the add-editor opened');
  eq(visibleFlyouts(h).length, 0, 'the flyout closed (the anchor was captured before the close)');
  eq([editor.style.left, editor.style.top], ['96px', '84px'], 'the editor floats at the slot’s measured surface coords');
  h.destroy();
});

test('on-canvas nested ADD: a submenu level owned by an ANONYMOUS parent (no field id) shows NO add-slot (a dead splice target is never offered)', () => {
  const h = loadDesigner();
  setupStripItems(h, 'System.Windows.Forms.MenuStrip', [
    {
      ownerId: 'strip1', itemId: 'fileMenu', itemType: 'System.Windows.Forms.ToolStripMenuItem', text: 'File', x: 14, y: 10, width: 37, height: 20, isTypeHere: false,
      children: [
        // an anonymous submenu parent (e.g. a DropDownItems.Add(...) with no field) that itself has a child
        { ownerId: 'strip1', itemId: '', itemType: 'System.Windows.Forms.ToolStripMenuItem', text: 'Ad-hoc', children: [{ ownerId: 'strip1', itemId: 'kidItem', itemType: 'System.Windows.Forms.ToolStripMenuItem', text: 'Kid', children: [] }] },
      ],
    },
  ]);
  h.mouse('click', { offsetX: 20, offsetY: 15 }, h.el('surface')); // open File (level 0, owner fileMenu → HAS a slot)
  ok(!!visibleFlyouts(h)[0].querySelector('.stripflyouttypehere'), 'the field-backed top level (fileMenu) does show a slot');
  h.click(visibleFlyouts(h)[0].querySelector('.stripflyoutrow')); // click the anonymous "Ad-hoc" row → opens its level
  eq(visibleFlyouts(h).length, 2, 'the anonymous parent still opens a nested level (its child is shown)');
  eq(visibleFlyouts(h)[1].querySelector('.stripflyouttypehere'), null, 'but that level offers NO add-slot — its owner has no splice id');
  h.destroy();
});

// ---- off-tree ContextMenuStrip: its items reached via a synthetic flyout opened from the TRAY chip ----------------

/** Put a component tray on the surface, including one off-tree ContextMenuStrip with its item forest. Returns the
 *  rendered chip elements (index 0 = the strip). */
function setupTrayStrip(h: Harness, trayItems: any[]): any[] {
  h.send({ type: 'render', png: '', width: 300, height: 100, gen: 0 });
  h.send({ type: 'layout', controls: [mkCtrl({ id: 'panel1', type: 'System.Windows.Forms.Panel' })], toolStripItems: [] });
  h.send({ type: 'tray', items: trayItems });
  h.resetPosted();
  return Array.from(h.el('tray').querySelectorAll('.trayItem'));
}
/** A ContextMenuStrip tray descriptor with cutItem/pasteItem (Paste has an Options submenu when withSub). */
function ctxTray(withSub = false): any {
  const paste: any = { ownerId: 'contextMenuStrip1', itemId: 'pasteItem', itemType: 'System.Windows.Forms.ToolStripMenuItem', text: 'Paste', children: [] };
  if (withSub) paste.children = [{ ownerId: 'contextMenuStrip1', itemId: 'optItem', itemType: 'System.Windows.Forms.ToolStripMenuItem', text: 'Options', children: [] }];
  return {
    id: 'contextMenuStrip1', name: 'contextMenuStrip1', type: 'System.Windows.Forms.ContextMenuStrip', isStrip: true,
    items: [
      { ownerId: 'contextMenuStrip1', itemId: 'cutItem', itemType: 'System.Windows.Forms.ToolStripMenuItem', text: 'Cut', children: [] },
      paste,
    ],
  };
}

test('component tray (1.2): framework icon renders and double-click rename posts trayRename', () => {
  const h = loadDesigner();
  const chips = setupTrayStrip(h, [{
    id: 'timer1',
    name: 'timer1',
    type: 'System.Windows.Forms.Timer',
    iconPng: 'AA==',
    isStrip: false,
    items: [],
  }]);
  const icon = chips[0].querySelector('img.trayIcon');
  ok(!!icon, 'a tray icon is rendered when the engine supplies iconPng');
  eq(icon.getAttribute('src'), 'data:image/png;base64,AA==', 'the icon uses the supplied PNG payload');

  h.mouse('dblclick', {}, chips[0]);
  const input = h.el('tray').querySelector('input.trayRename');
  ok(!!input, 'double-click opens the inline tray rename editor');
  input.value = 'refreshTimer';
  h.key('keydown', { key: 'Enter' }, input);
  input.dispatchEvent(new h.window.Event('blur'));
  const rename = only(h.posted, 'trayRename');
  eq(rename.length, 1, 'Enter followed by blur posts exactly one trayRename');
  eq([rename[0].id, rename[0].newName], ['timer1', 'refreshTimer'], 'rename carries the old field id and new identifier');
  h.destroy();
});

// The test above dispatches a bare `dblclick`, which cannot see the bug the real browser hits: Chromium fires dblclick
// only when BOTH clicks land on the same element, and the chip's own click handler used to rebuild the whole tray
// (renderTray -> innerHTML = ''), replacing that element between the two clicks. Drive the real sequence instead.
test('component tray (1.2): the real click-click-dblclick sequence still opens the rename editor — selection is a class update, not a tray rebuild', () => {
  const h = loadDesigner();
  const chips = setupTrayStrip(h, [{
    id: 'timer1',
    name: 'timer1',
    type: 'System.Windows.Forms.Timer',
    iconPng: 'AA==',
    isStrip: false,
    items: [],
  }]);
  const chip = chips[0];

  h.mouse('click', {}, chip);
  h.mouse('click', {}, chip);
  ok(h.el('tray').children[0] === chip, 'the clicked chip is still the same live node after two selection clicks');
  ok(chip.className.indexOf('sel') >= 0, 'selection highlights the chip in place');

  h.mouse('dblclick', {}, chip);
  const input = h.el('tray').querySelector('input.trayRename');
  ok(!!input, 'double-click after a real click sequence opens the inline rename editor');

  // A late host selection echo must not wipe the editor the user is typing into either.
  h.send({ type: 'select', id: 'timer1' });
  ok(h.el('tray').querySelector('input.trayRename') === input, 'a late select echo leaves the open rename editor alive');
  h.destroy();
});

test('off-tree ContextMenuStrip (tray): clicking its chip opens a synthetic flyout of its top-level items; the pick→select echo does NOT close it; a row click posts selectItem with the strip host + item id', () => {
  const h = loadDesigner();
  const chips = setupTrayStrip(h, [ctxTray(), { id: 'timer1', name: 'timer1', type: 'System.Windows.Forms.Timer' }]);
  h.click(chips[0]); // click the ContextMenuStrip chip
  eq(only(h.posted, 'pick').map((m) => m.id), ['contextMenuStrip1'], 'the chip click still selects the strip (its own props load)');
  const boxes = visibleFlyouts(h);
  eq(boxes.length, 1, 'a single flyout level opens for the off-tree strip');
  eq(boxes[0].querySelectorAll('.stripflyoutrow').length, 2, 'both top-level items (Cut, Paste) render as rows');
  // the host echoes a `select` for the strip in response to `pick` — it must NOT snap the just-opened flyout shut
  h.send({ type: 'select', id: 'contextMenuStrip1' });
  eq(visibleFlyouts(h).length, 1, 'the select echo for the OWNING strip keeps the flyout open');
  h.resetPosted();
  const cutRow = Array.prototype.find.call(visibleFlyouts(h)[0].querySelectorAll('.stripflyoutrow'), (r: any) => r.textContent.indexOf('Cut') >= 0);
  h.click(cutRow);
  const sel = only(h.posted, 'selectItem');
  eq(sel.length, 1, 'clicking an item posts exactly one selectItem');
  eq([sel[0].hostId, sel[0].itemId], ['contextMenuStrip1', 'cutItem'], 'the selectItem carries the strip host + the item id (item→Properties on an off-tree strip)');
  h.destroy();
});

test('off-tree ContextMenuStrip (tray): the ROOT flyout level shows a "Type Here" slot; it uses the MENU type set; Enter posts a TOP-LEVEL stripAdd (no parentItemId) keyed by the strip', () => {
  const h = loadDesigner();
  const chips = setupTrayStrip(h, [ctxTray()]);
  h.click(chips[0]);
  const slot = visibleFlyouts(h)[0].querySelector('.stripflyouttypehere') as any;
  ok(!!slot, 'the off-tree strip’s ROOT level offers a top-level "Type Here" add-slot (isStripRoot)');
  h.click(slot);
  const editor = h.document.querySelector('.slotedit') as any;
  ok(!!editor, 'the add-editor opens');
  const opts = Array.prototype.map.call(editor.querySelectorAll('select.slotEditType option'), (o: any) => o.value);
  ok(opts.indexOf('ToolStripMenuItem') >= 0, 'the type set is the MENU set (a ContextMenuStrip holds menu items)');
  ok(opts.indexOf('ToolStripButton') < 0, 'the toolbar-only ToolStripButton is NOT offered for a ContextMenuStrip');
  const input = editor.querySelector('input.slotEditInput') as any;
  input.value = 'Copy';
  h.key('keydown', { key: 'Enter' }, input);
  const add = only(h.posted, 'stripAdd');
  eq(add.length, 1, 'Enter posts one stripAdd');
  eq([add[0].hostId, add[0].text], ['contextMenuStrip1', 'Copy'], 'the add is keyed by the ContextMenuStrip with the typed caption');
  eq(add[0].parentItemId, undefined, 'a ROOT-level add carries NO parentItemId (it appends to the strip’s TOP level, not a submenu)');
  h.destroy();
});

test('off-tree ContextMenuStrip (tray): a nested submenu opens a deeper level whose add-slot IS keyed by the nested parent; a root row renames/deletes keyed by the strip', () => {
  const h = loadDesigner();
  const chips = setupTrayStrip(h, [ctxTray(true)]); // Paste has an Options submenu
  h.click(chips[0]);
  const pasteRow = Array.prototype.find.call(visibleFlyouts(h)[0].querySelectorAll('.stripflyoutrow'), (r: any) => r.textContent.indexOf('Paste') >= 0);
  ok(!!pasteRow.querySelector('.stripflyoutarrow'), 'the Paste row shows a submenu arrow');
  h.click(pasteRow); // opens the nested level (owner pasteItem)
  eq(visibleFlyouts(h).length, 2, 'clicking the parent opens a nested level');
  const l1slot = visibleFlyouts(h)[1].querySelector('.stripflyouttypehere') as any;
  ok(!!l1slot, 'the nested level offers its own add-slot');
  h.click(l1slot);
  h.document.querySelector('.slotedit input.slotEditInput').value = 'Deep';
  h.key('keydown', { key: 'Enter' }, h.document.querySelector('.slotedit input.slotEditInput'));
  const nestedAdd = only(h.posted, 'stripAdd').pop();
  eq([nestedAdd.hostId, nestedAdd.parentItemId], ['contextMenuStrip1', 'pasteItem'], 'a NESTED add is keyed by the strip host + the nested parent id (grows pasteItem.DropDownItems)');
  h.resetPosted();
  // select a ROOT row and delete it → stripDelete keyed by the strip
  h.click(chips[0]); // re-open (the add commit closed the flyout in real life; here just re-open cleanly)
  const cutRow = Array.prototype.find.call(visibleFlyouts(h)[0].querySelectorAll('.stripflyoutrow'), (r: any) => r.textContent.indexOf('Cut') >= 0);
  h.click(cutRow);          // select cutItem (submenuSel)
  h.key('keydown', { key: 'Delete' });
  const del = only(h.posted, 'stripDelete');
  eq(del.length, 1, 'Delete on a selected root row posts stripDelete');
  eq([del[0].hostId, del[0].itemId], ['contextMenuStrip1', 'cutItem'], 'the delete is keyed by the strip host + the item id');
  h.destroy();
});

test('off-tree ContextMenuStrip (tray): a non-strip chip (Timer, no items) opens NO flyout; a select for a DIFFERENT control closes an open tray-strip flyout', () => {
  const h = loadDesigner();
  const chips = setupTrayStrip(h, [ctxTray(), { id: 'timer1', name: 'timer1', type: 'System.Windows.Forms.Timer' }]);
  h.click(chips[1]); // the Timer chip — no items
  eq(visibleFlyouts(h).length, 0, 'a non-strip tray chip opens no flyout');
  const chips2 = Array.from(h.el('tray').querySelectorAll('.trayItem')) as any[];
  h.click(chips2[0]); // open the ContextMenuStrip flyout
  eq(visibleFlyouts(h).length, 1, 'the strip chip opens the flyout');
  h.send({ type: 'select', id: 'panel1' }); // selecting a DIFFERENT control supersedes the flyout
  eq(visibleFlyouts(h).length, 0, 'a select for another control closes the tray-strip flyout');
  h.destroy();
});

test('off-tree ContextMenuStrip (tray): a STALE select echo for a previously-clicked strip does not close the flyout now open for a DIFFERENT strip (rapid chip-to-chip switch)', () => {
  const h = loadDesigner();
  const stripA = ctxTray(); stripA.id = 'ctxA'; stripA.name = 'ctxA'; stripA.items.forEach((it: any) => (it.ownerId = 'ctxA'));
  const stripB = ctxTray(); stripB.id = 'ctxB'; stripB.name = 'ctxB'; stripB.items.forEach((it: any) => (it.ownerId = 'ctxB'));
  const chips = setupTrayStrip(h, [stripA, stripB]);
  h.click(chips[0]); // open A's flyout
  const chips2 = Array.from(h.el('tray').querySelectorAll('.trayItem')) as any[];
  h.click(chips2[1]); // rapidly switch to B (mousedown closed A, click opened B)
  eq(visibleFlyouts(h).length, 1, 'B’s flyout is open after the switch');
  // now the STALE pick→select echo for A arrives (host processed pick A before pick B) — it must NOT close B’s flyout
  h.send({ type: 'select', id: 'ctxA' });
  eq(visibleFlyouts(h).length, 1, 'the stale select for the PREVIOUS strip leaves B’s flyout open (findTray guard, not exact-owner)');
  h.destroy();
});

test('off-tree ContextMenuStrip (tray): the flyout anchors at the VISIBLE surface top-left — the stage→surfaceWrap mapping (not the 8px zero-rect fallback)', () => {
  const h = loadDesigner();
  const chips = setupTrayStrip(h, [ctxTray()]);
  // simulate a scrolled surface: surfaceWrap's top-left is left/above the stage's visible top-left. The flyout must
  // anchor at the VISIBLE top-left (stage) mapped into surfaceWrap surface coords + the inset, NOT the form's (0,0).
  const rect = (left: number, top: number): any => ({ left, top, right: left, bottom: top, width: 0, height: 0, x: left, y: top, toJSON() {} });
  (h.el('surfaceWrap') as any).getBoundingClientRect = () => rect(0, 0);
  (h.el('stage') as any).getBoundingClientRect = () => rect(40, 24); // stage visible top-left is 40,24 into the wrap
  h.click(chips[0]);
  const box = visibleFlyouts(h)[0];
  // ax = max(8, (40-0)/1 + 8) = 48; ay = max(8, (24-0)/1 + 8) = 32 (zoom 1). If the mapping regressed to the zero-rect
  // fallback the box would sit at 8px/8px — this asserts the real formula runs.
  eq([box.style.left, box.style.top], ['48px', '32px'], 'the flyout anchors at the mapped visible top-left + inset, not the (8,8) fallback');
  h.destroy();
});

test('off-tree ContextMenuStrip (tray): the flyout anchor divides the stage→wrap offset by zoom — at 2× the box moves by the SCALED surface offset, not raw display px', () => {
  const h = loadDesigner();
  setupTrayStrip(h, [ctxTray()]);
  h.click(h.el('zoomIn')); h.click(h.el('zoomIn')); h.click(h.el('zoomIn')); h.click(h.el('zoomIn')); // 1 → 1.1 → 1.25 → 1.5 → 2
  eq(h.state.zoom, 2, 'four zoomIn steps land exactly on 2× (guards the fixture, not the product)');
  const rect = (left: number, top: number): any => ({ left, top, right: left, bottom: top, width: 0, height: 0, x: left, y: top, toJSON() {} });
  (h.el('surfaceWrap') as any).getBoundingClientRect = () => rect(0, 0);
  (h.el('stage') as any).getBoundingClientRect = () => rect(40, 24);
  const chips2 = Array.from(h.el('tray').querySelectorAll('.trayItem')) as any[];
  h.click(chips2[0]);
  const box = visibleFlyouts(h)[0];
  // ax = max(8, (40-0)/2 + 8) = 28 surface px; box.left = ax × zoom = 56px.  ay = max(8, (24-0)/2 + 8) = 20; box.top = 40px.
  // If the `/zoom` were dropped, ax = max(8, 40+8) = 48 and box.left = 96px — this asserts the divide-then-remultiply runs.
  eq([box.style.left, box.style.top], ['56px', '40px'], 'the anchor scales the visible-offset by 1/zoom before re-multiplying by zoom — not raw display px');
  h.destroy();
});

test('off-tree ContextMenuStrip (tray): opening the ROOT add-editor disarms Delete so the strip echo (while the editor is open) cannot remove the whole ContextMenuStrip', () => {
  const h = loadDesigner();
  const chips = setupTrayStrip(h, [ctxTray()]);
  h.click(chips[0]); // selects contextMenuStrip1 as the CONTROL AND opens the flyout; posts pick(strip, token)
  const tok = (only(h.posted, 'pick').slice(-1)[0] as any).token; // the chip pick's correlation token
  h.click(visibleFlyouts(h)[0].querySelector('.stripflyouttypehere')); // open the ROOT "Type Here" add-editor
  ok(!!h.document.querySelector('.slotedit'), 'the root add-editor is open');
  // before the fix, openSlotEditor cleared only selectedItem, leaving the strip as the selected CONTROL — the toolbar
  // Delete (not activeElement-guarded) would then removeControl(the whole ContextMenuStrip). openSlotEditor now clears
  // selection/current AND arms suppression of the strip's OWN pick echo BY ITS TOKEN. Inject that exact echo (same token)
  // while the editor is open — it must not restore selection=[strip] and re-arm the Delete.
  h.send({ type: 'select', id: 'contextMenuStrip1', token: tok });
  ok(!!h.document.querySelector('.slotedit'), 'the strip echo leaves the add-editor open');
  h.key('keydown', { key: 'Escape' }, h.document.querySelector('.slotedit'));
  ok(!h.document.querySelector('.slotedit'), 'Escape dismissed the add-editor');
  h.resetPosted();
  h.key('keydown', { key: 'Delete' });
  eq(only(h.posted, 'removeControl').length, 0, 'no removeControl — the add-editor disarmed the strip Delete and its own echo (matched by token) did not re-arm it');
  eq(only(h.posted, 'removeControls').length, 0, 'and no multi-remove either');
  h.destroy();
});

test('off-tree ContextMenuStrip (tray): the strip echo arriving AFTER the add-editor is dismissed still cannot re-arm Delete — matched by token, not editor lifetime', () => {
  const h = loadDesigner();
  const chips = setupTrayStrip(h, [ctxTray()]);
  h.click(chips[0]);
  const tok = (only(h.posted, 'pick').slice(-1)[0] as any).token;
  h.click(visibleFlyouts(h)[0].querySelector('.stripflyouttypehere')); // arms suppression for THIS pick's token
  ok(!!h.document.querySelector('.slotedit'), 'the root add-editor is open');
  h.key('keydown', { key: 'Escape' }, h.document.querySelector('.slotedit'));
  ok(!h.document.querySelector('.slotedit'), 'Escape dismissed the add-editor FIRST');
  // the slow chip echo lands NOW, after the editor closed. A `!slotEditEl` lifetime guard (null by now) would restore
  // selection=[strip] and re-arm Delete; token correlation still matches this exact echo, so the strip stays unselected.
  h.send({ type: 'select', id: 'contextMenuStrip1', token: tok });
  h.resetPosted();
  h.key('keydown', { key: 'Delete' });
  eq(only(h.posted, 'removeControl').length, 0, 'no removeControl — the LATE echo, matched by token, did not re-arm the strip Delete');
  eq(only(h.posted, 'removeControls').length, 0, 'and no multi-remove either');
  h.destroy();
});

test('off-tree ContextMenuStrip (tray): a DIFFERENT control’s (token-less) select applies while the editor is open, and a later delayed strip echo does NOT overwrite it', () => {
  const h = loadDesigner();
  const chips = setupTrayStrip(h, [ctxTray()]);
  h.click(chips[0]); // pick(strip, tok)
  const tok = (only(h.posted, 'pick').slice(-1)[0] as any).token;
  h.click(visibleFlyouts(h)[0].querySelector('.stripflyouttypehere')); // arms suppression for the strip's tok
  ok(!!h.document.querySelector('.slotedit'), 'the root add-editor is open');
  // panel1 is picked in the Properties outline (another webview) — a host-authoritative select with NO token → applies.
  h.send({ type: 'select', id: 'panel1' });
  // the strip's OWN delayed echo lands AFTER → suppressed by token, so it cannot overwrite panel1 and re-arm the strip Delete.
  h.send({ type: 'select', id: 'contextMenuStrip1', token: tok });
  h.key('keydown', { key: 'Escape' }, h.document.querySelector('.slotedit')); // close the (now orphaned) editor
  h.resetPosted();
  h.key('keydown', { key: 'Delete' });
  eq(only(h.posted, 'removeControl')[0]?.id, 'panel1', 'panel1 was applied and NOT overwritten by the delayed strip echo → Delete targets panel1');
  h.destroy();
});

test('off-tree ContextMenuStrip (tray): a `layout` (net48 live edit / skipReselect render — no trailing select) between the add-editor and the delayed strip echo does NOT disarm the token suppression', () => {
  const h = loadDesigner();
  const chips = setupTrayStrip(h, [ctxTray()]);
  h.click(chips[0]);
  const tok = (only(h.posted, 'pick').slice(-1)[0] as any).token;
  h.click(visibleFlyouts(h)[0].querySelector('.stripflyouttypehere')); // arms suppression for tok
  h.key('keydown', { key: 'Escape' }, h.document.querySelector('.slotedit'));
  // an authoritative re-render (e.g. a net48 live property edit, or a skipReselect ToolStrip commit) posts a `layout`
  // with NO trailing `select`. Treating that as proof the pending echo is obsolete would re-open the P1 hole, so the
  // token arm must survive a `layout`.
  h.send({ type: 'layout', controls: [], toolStripItems: [] });
  h.send({ type: 'select', id: 'contextMenuStrip1', token: tok }); // the delayed echo, AFTER the layout
  h.resetPosted();
  h.key('keydown', { key: 'Delete' });
  eq(only(h.posted, 'removeControl').length, 0, 'no removeControl — the intervening layout did not disarm the token suppression');
  h.destroy();
});

test('off-tree ContextMenuStrip (tray): when the strip echo already arrived BEFORE the add-editor opened, a later genuine re-select of the SAME strip is NOT swallowed', () => {
  const h = loadDesigner();
  const chips = setupTrayStrip(h, [ctxTray()]);
  h.click(chips[0]); // pick(strip, tok)
  const tok = (only(h.posted, 'pick').slice(-1)[0] as any).token;
  h.send({ type: 'select', id: 'contextMenuStrip1', token: tok }); // the echo arrives promptly → retires the pending pick
  h.click(visibleFlyouts(h)[0].querySelector('.stripflyouttypehere')); // NOW open the add-editor: no pending pick → arms nothing
  h.key('keydown', { key: 'Escape' }, h.document.querySelector('.slotedit'));
  // the user genuinely re-selects the ContextMenuStrip (a fresh pick / a host select). An id-only suppression would have
  // wrongly swallowed this same-owner select; token correlation does not — this is a real selection, so it applies.
  h.send({ type: 'select', id: 'contextMenuStrip1' });
  h.resetPosted();
  h.key('keydown', { key: 'Delete' });
  eq(only(h.posted, 'removeControl')[0]?.id, 'contextMenuStrip1', 'the genuine re-select applied → Delete targets the strip (the same-owner select was NOT swallowed)');
  h.destroy();
});

test('off-tree ContextMenuStrip (tray): opening a SECOND strip’s add-editor before the FIRST strip’s echo returns keeps BOTH arms — the first strip’s delayed echo cannot re-arm its Delete', () => {
  const h = loadDesigner();
  const stripA = ctxTray(); stripA.id = 'ctxA'; stripA.name = 'ctxA'; stripA.items.forEach((it: any) => (it.ownerId = 'ctxA'));
  const stripB = ctxTray(); stripB.id = 'ctxB'; stripB.name = 'ctxB'; stripB.items.forEach((it: any) => (it.ownerId = 'ctxB'));
  const chips = setupTrayStrip(h, [stripA, stripB]);
  h.click(chips[0]); // pick(ctxA, tokA) — echo NOT delivered yet
  const tokA = (only(h.posted, 'pick').filter((m: any) => m.id === 'ctxA').slice(-1)[0] as any).token;
  h.click(visibleFlyouts(h)[0].querySelector('.stripflyouttypehere')); // open A's add-editor → arms tokA
  h.key('keydown', { key: 'Escape' }, h.document.querySelector('.slotedit')); // cancel A's editor (tokA still armed, echo pending)
  const chips2 = Array.from(h.el('tray').querySelectorAll('.trayItem')) as any[];
  h.click(chips2[1]); // pick(ctxB, tokB) — opens B's flyout
  const tokB = (only(h.posted, 'pick').filter((m: any) => m.id === 'ctxB').slice(-1)[0] as any).token;
  h.click(visibleFlyouts(h)[0].querySelector('.stripflyouttypehere')); // open B's add-editor → arms tokB; a SCALAR would drop tokA here
  h.key('keydown', { key: 'Escape' }, h.document.querySelector('.slotedit')); // cancel B's editor
  ok(tokA !== tokB, 'the two picks carry distinct tokens');
  // NOW A's long-delayed echo finally lands. A scalar arm (overwritten by tokB) would select ctxA and re-arm its Delete;
  // the SET still holds tokA → suppressed.
  h.send({ type: 'select', id: 'ctxA', token: tokA });
  h.resetPosted();
  h.key('keydown', { key: 'Delete' });
  eq(only(h.posted, 'removeControl').length, 0, 'no removeControl — the first strip’s delayed echo stayed suppressed (the SET kept tokA when tokB armed)');
  eq(only(h.posted, 'removeControls').length, 0, 'and no multi-remove either');
  h.destroy();
});

test('off-tree ContextMenuStrip (tray): cancel+reopen the SAME strip’s add-editor before its first echo returns — the first delayed echo still cannot re-arm Delete', () => {
  const h = loadDesigner();
  const chips = setupTrayStrip(h, [ctxTray()]);
  h.click(chips[0]); // pick(strip, tok1)
  const tok1 = (only(h.posted, 'pick').slice(-1)[0] as any).token;
  h.click(visibleFlyouts(h)[0].querySelector('.stripflyouttypehere')); // open editor → arms tok1
  h.key('keydown', { key: 'Escape' }, h.document.querySelector('.slotedit')); // cancel
  const chips2 = Array.from(h.el('tray').querySelectorAll('.trayItem')) as any[];
  h.click(chips2[0]); // re-pick the SAME chip → pick(strip, tok2), reopens the flyout
  const tok2 = (only(h.posted, 'pick').slice(-1)[0] as any).token;
  ok(tok2 !== tok1, 'the re-pick carries a fresh token');
  h.click(visibleFlyouts(h)[0].querySelector('.stripflyouttypehere')); // open editor again → arms tok2; tok1 still armed (its echo is pending)
  h.key('keydown', { key: 'Escape' }, h.document.querySelector('.slotedit')); // cancel
  // the FIRST editor's still-in-flight echo (tok1) lands now. A scalar arm (overwritten by tok2) would re-arm Delete.
  h.send({ type: 'select', id: 'contextMenuStrip1', token: tok1 });
  h.resetPosted();
  h.key('keydown', { key: 'Delete' });
  eq(only(h.posted, 'removeControl').length, 0, 'no removeControl — the first editor’s delayed echo (tok1) stayed suppressed');
  h.destroy();
});

test('on-canvas MenuStrip: a SUPPRESSED strip echo is a true no-op — it does NOT clear a strip-item highlight the user selected meanwhile', () => {
  const h = loadDesigner();
  const slot = setupStripSlot(h, 'System.Windows.Forms.MenuStrip'); // strip1 + existingItem + a trailing Type-Here slot
  h.mouse('click', { offsetX: 200, offsetY: 15 }, h.el('surface')); // pick the strip control (empty area) → pick(strip1, tok)
  const tok = (only(h.posted, 'pick').slice(-1)[0] as any).token;
  h.click(slot); // open the strip's Type Here add-editor → arms tok
  ok(!!h.document.querySelector('.slotedit'), 'the add-editor is open');
  h.key('keydown', { key: 'Escape' }, h.document.querySelector('.slotedit')); // cancel (tok stays armed, its echo pending)
  h.mouse('click', { offsetX: 20, offsetY: 15 }, h.el('surface')); // select existingItem → the item highlight turns on
  ok((h.document.querySelector('.stripitemsel') as any)?.style.display !== 'none', 'the strip item is highlighted');
  // the strip's stale (armed) pick echo lands now. Suppressed → a TRUE no-op: before the fix the handler cleared
  // selectedItem BEFORE deciding suppression, wiping the highlight of whatever the user selected meanwhile.
  h.send({ type: 'select', id: 'strip1', token: tok });
  ok((h.document.querySelector('.stripitemsel') as any)?.style.display !== 'none', 'the suppressed echo did NOT clear the item highlight (no-op)');
  // and the arm was consumed (one-shot): a subsequent NORMAL token-less host select still supersedes the item highlight.
  h.send({ type: 'select', id: 'strip1' });
  eq((h.document.querySelector('.stripitemsel') as any).style.display, 'none', 'a normal token-less host select still clears the item highlight');
  h.destroy();
});

test('off-tree ContextMenuStrip (tray): a hand-authored anonymous item (no field id, no children) renders INERT — not a live-looking dead click', () => {
  const h = loadDesigner();
  const strip = ctxTray();
  strip.items.push({ ownerId: 'contextMenuStrip1', itemId: '', itemType: 'System.Windows.Forms.ToolStripMenuItem', text: 'Ad-hoc', children: [] }); // Items.Add("Ad-hoc")
  const chips = setupTrayStrip(h, [strip]);
  h.click(chips[0]);
  const rows = Array.from(visibleFlyouts(h)[0].querySelectorAll('.stripflyoutrow')) as any[];
  const anon = rows.find((r) => r.textContent.indexOf('Ad-hoc') >= 0);
  ok(!!anon, 'the anonymous item still renders as a row (menu structure stays visible)');
  ok((anon.className as string).indexOf('inert') >= 0, 'but it is marked inert (dimmed, no pointer/hover)');
  h.resetPosted();
  h.click(anon);
  eq(only(h.posted, 'selectItem').length, 0, 'clicking the inert anonymous row posts nothing (no dead affordance)');
  const cutRow = rows.find((r) => r.textContent.indexOf('Cut') >= 0);
  ok((cutRow.className as string).indexOf('inert') < 0, 'a field-backed sibling (Cut) stays interactive');
  // selecting a sibling triggers updateSubmenuSelClasses (an in-place className rebuild) — it must PRESERVE the inert
  // predicate, else the dead anonymous row regains hover/cursor and looks clickable again.
  h.click(cutRow);
  ok((anon.className as string).indexOf('inert') >= 0, 'the anonymous row STAYS inert after a sibling selection (className rebuild preserves inert)');
  h.destroy();
});

test('off-tree ContextMenuStrip (tray): an EMPTY strip (isStrip, no items) still opens a flyout with just a "Type Here" add-first-item slot; a non-strip chip with an identical empty items list opens NOTHING', () => {
  const h = loadDesigner();
  const empty = { id: 'contextMenuStrip1', name: 'contextMenuStrip1', type: 'System.Windows.Forms.ContextMenuStrip', isStrip: true, items: [] };
  const timer = { id: 'timer1', name: 'timer1', type: 'System.Windows.Forms.Timer', items: [] }; // non-strip: same empty items, no isStrip
  const chips = setupTrayStrip(h, [empty, timer]);
  h.click(chips[0]); // the EMPTY strip chip
  const boxes = visibleFlyouts(h);
  eq(boxes.length, 1, 'the empty strip still opens its root flyout level');
  eq(boxes[0].querySelectorAll('.stripflyoutrow').length, 0, 'no item rows (the strip has no items yet)');
  ok(!!boxes[0].querySelector('.stripflyouttypehere'), 'but the ROOT "Type Here" add-first-item slot is present (the only way to seed an empty strip)');
  const chips2 = Array.from(h.el('tray').querySelectorAll('.trayItem')) as any[];
  h.click(chips2[1]); // the Timer chip — identical empty items, but NOT a strip
  eq(visibleFlyouts(h).length, 0, 'a non-strip chip opens nothing — the isStrip flag distinguishes it (items.length alone can\'t)');
  h.destroy();
});

/** The reopenToken the canvas stamped on its LAST posted stripAdd (undefined when it armed no auto-re-open). */
function lastReopenToken(h: Harness): number | undefined {
  const adds = only(h.posted, 'stripAdd') as any[];
  return adds.length ? adds[adds.length - 1].reopenToken : undefined;
}

test('auto-reopen: committing a ROOT "Type Here" add on a tray strip RE-OPENS the flyout on the token-matched stripAddDone (not the ambient tray)', () => {
  const h = loadDesigner();
  const chips = setupTrayStrip(h, [ctxTray()]);
  h.click(chips[0]);
  h.click(visibleFlyouts(h)[0].querySelector('.stripflyouttypehere'));
  const input = h.document.querySelector('.slotedit input.slotEditInput') as any;
  input.value = 'Copy';
  h.key('keydown', { key: 'Enter' }, input); // posts stripAdd (carrying a reopenToken); the editor + flyout close
  const tok = lastReopenToken(h);
  ok(typeof tok === 'number', 'a ROOT add stamps the stripAdd with a reopenToken (it armed a re-open)');
  eq(visibleFlyouts(h).length, 0, 'the flyout is closed right after the commit');
  // the host commits + re-renders (render → layout → tray) THEN posts stripAddDone once the outcome is known.
  const grown = ctxTray();
  grown.items.push({ ownerId: 'contextMenuStrip1', itemId: 'copyItem', itemType: 'System.Windows.Forms.ToolStripMenuItem', text: 'Copy', children: [] });
  h.send({ type: 'layout', controls: [mkCtrl({ id: 'panel1', type: 'System.Windows.Forms.Panel' })], toolStripItems: [] });
  h.send({ type: 'tray', items: [grown] });
  eq(visibleFlyouts(h).length, 0, 'the ambient tray alone does NOT re-open (the correlated stripAddDone drives it, not tray)');
  h.send({ type: 'stripAddDone', token: tok, ok: true });
  const boxes = visibleFlyouts(h);
  eq(boxes.length, 1, 'the flyout auto-re-opened on the matching stripAddDone');
  ok(Array.from(boxes[0].querySelectorAll('.stripflyoutrow')).some((r: any) => r.textContent.indexOf('Copy') >= 0), 'the newly added item (Copy) is now visible in the re-opened flyout');
  h.destroy();
});

test('auto-reopen: committing an add in a menu-bar item’s submenu RE-OPENS that submenu on the matching stripAddDone (keyed by the top-level item id)', () => {
  const h = loadDesigner();
  setupStripItems(h, 'System.Windows.Forms.MenuStrip', [
    { ownerId: 'strip1', itemId: 'fileMenu', itemType: 'System.Windows.Forms.ToolStripMenuItem', text: 'File', x: 14, y: 10, width: 37, height: 20, isTypeHere: false,
      children: [{ ownerId: 'strip1', itemId: 'openItem', itemType: 'System.Windows.Forms.ToolStripMenuItem', text: 'Open', children: [] }] },
  ]);
  h.mouse('click', { offsetX: 20, offsetY: 15 }, h.el('surface')); // open File's submenu
  eq(visibleFlyouts(h).length, 1, 'File’s submenu opened');
  h.click(visibleFlyouts(h)[0].querySelector('.stripflyouttypehere'));
  const input = h.document.querySelector('.slotedit input.slotEditInput') as any;
  input.value = 'Close';
  h.key('keydown', { key: 'Enter' }, input);
  const add = only(h.posted, 'stripAdd').pop() as any;
  eq([add.hostId, add.parentItemId], ['strip1', 'fileMenu'], 'the add grows fileMenu.DropDownItems');
  ok(typeof add.reopenToken === 'number', 'the submenu-root add arms a re-open');
  eq(visibleFlyouts(h).length, 0, 'the submenu closed on commit');
  const strip = mkCtrl({ id: 'strip1', type: 'System.Windows.Forms.MenuStrip', x: 8, y: 8, width: 284, height: 24, isStripHost: true });
  const grown = [
    { ownerId: 'strip1', itemId: 'fileMenu', itemType: 'System.Windows.Forms.ToolStripMenuItem', text: 'File', x: 14, y: 10, width: 37, height: 20, isTypeHere: false,
      children: [
        { ownerId: 'strip1', itemId: 'openItem', itemType: 'System.Windows.Forms.ToolStripMenuItem', text: 'Open', children: [] },
        { ownerId: 'strip1', itemId: 'closeItem', itemType: 'System.Windows.Forms.ToolStripMenuItem', text: 'Close', children: [] },
      ] },
  ];
  h.send({ type: 'layout', controls: [strip], toolStripItems: grown });
  h.send({ type: 'tray', items: [] });
  h.send({ type: 'stripAddDone', token: add.reopenToken, ok: true });
  const boxes = visibleFlyouts(h);
  eq(boxes.length, 1, 'File’s submenu auto-re-opened on the matching stripAddDone');
  ok(Array.from(boxes[0].querySelectorAll('.stripflyoutrow')).some((r: any) => r.textContent.indexOf('Close') >= 0), 'the new item (Close) is visible in the re-opened submenu');
  h.destroy();
});

test('auto-reopen: a CANCELLED add (Escape) arms nothing — no stripAdd, and a stray stripAddDone does not re-open', () => {
  const h = loadDesigner();
  const chips = setupTrayStrip(h, [ctxTray()]);
  h.click(chips[0]);
  h.click(visibleFlyouts(h)[0].querySelector('.stripflyouttypehere'));
  const input = h.document.querySelector('.slotedit input.slotEditInput') as any;
  input.value = 'Copy';
  h.key('keydown', { key: 'Escape' }, input); // cancel — no stripAdd
  eq(only(h.posted, 'stripAdd').length, 0, 'Escape posts no add');
  h.send({ type: 'stripAddDone', token: 1, ok: true }); // a stray/unmatched done can't re-open (nothing armed)
  eq(visibleFlyouts(h).length, 0, 'no flyout re-opens after a cancelled add (only a committed add arms the re-open)');
  h.destroy();
});

test('auto-reopen (deeper-than-root): a DEEPER-level add arms a re-open with a saved path — on the matching stripAddDone the flyout re-opens BOTH levels and the new nested item is visible', () => {
  const h = loadDesigner();
  const chips = setupTrayStrip(h, [ctxTray(true)]); // Paste has an Options submenu (a nested level exists)
  h.click(chips[0]);
  const pasteRow = Array.prototype.find.call(visibleFlyouts(h)[0].querySelectorAll('.stripflyoutrow'), (r: any) => r.textContent.indexOf('Paste') >= 0);
  h.click(pasteRow); // open the nested level (level 1)
  eq(visibleFlyouts(h).length, 2, 'the nested level is open');
  h.click(visibleFlyouts(h)[1].querySelector('.stripflyouttypehere')); // add-slot at level 1
  const input = h.document.querySelector('.slotedit input.slotEditInput') as any;
  input.value = 'Deep';
  h.key('keydown', { key: 'Enter' }, input);
  const add = only(h.posted, 'stripAdd').pop() as any;
  eq(add.parentItemId, 'pasteItem', 'the nested add targets the deeper parent');
  ok(typeof add.reopenToken === 'number', 'a deeper-level add now ALSO arms a re-open (a token is stamped)');
  eq(visibleFlyouts(h).length, 0, 'the flyout closed on commit');
  // the host commits + re-renders → a fresh tray carrying the grown pasteItem (Options + the new Deep), then stripAddDone
  const grownTray = {
    id: 'contextMenuStrip1', name: 'contextMenuStrip1', type: 'System.Windows.Forms.ContextMenuStrip', isStrip: true,
    items: [
      { ownerId: 'contextMenuStrip1', itemId: 'cutItem', itemType: 'System.Windows.Forms.ToolStripMenuItem', text: 'Cut', children: [] },
      { ownerId: 'contextMenuStrip1', itemId: 'pasteItem', itemType: 'System.Windows.Forms.ToolStripMenuItem', text: 'Paste', children: [
        { ownerId: 'contextMenuStrip1', itemId: 'optItem', itemType: 'System.Windows.Forms.ToolStripMenuItem', text: 'Options', children: [] },
        { ownerId: 'contextMenuStrip1', itemId: 'deepItem', itemType: 'System.Windows.Forms.ToolStripMenuItem', text: 'Deep', children: [] },
      ] },
    ],
  };
  h.send({ type: 'layout', controls: [mkCtrl({ id: 'panel1', type: 'System.Windows.Forms.Panel' })], toolStripItems: [] });
  h.send({ type: 'tray', items: [grownTray] });
  h.send({ type: 'stripAddDone', token: add.reopenToken, ok: true });
  const boxes = visibleFlyouts(h);
  eq(boxes.length, 2, 'the deeper add re-opened BOTH levels (root + the nested submenu) by replaying the saved path');
  ok(Array.from(boxes[1].querySelectorAll('.stripflyoutrow')).some((r: any) => r.textContent.indexOf('Deep') >= 0), 'the new nested item (Deep) is visible in the re-opened deep level');
  h.destroy();
});

test('auto-reopen: a REJECTED add (stripAddDone ok:false) clears the arm — no later render can resurrect the flyout', () => {
  const h = loadDesigner();
  const chips = setupTrayStrip(h, [ctxTray()]);
  h.click(chips[0]);
  h.click(visibleFlyouts(h)[0].querySelector('.stripflyouttypehere'));
  const input = h.document.querySelector('.slotedit input.slotEditInput') as any;
  input.value = 'Copy';
  h.key('keydown', { key: 'Enter' }, input);
  const tok = lastReopenToken(h) as number;
  ok(typeof tok === 'number', 'the add armed a re-open');
  // the host REJECTS the add (docChanged / unsafe splice / vanished owner) → stripAddDone ok:false, NO fresh render
  h.send({ type: 'stripAddDone', token: tok, ok: false });
  eq(visibleFlyouts(h).length, 0, 'a rejected add does NOT re-open the flyout');
  // a LATER unrelated render must not resurrect it — the arm was already consumed by the ok:false
  h.send({ type: 'layout', controls: [mkCtrl({ id: 'panel1', type: 'System.Windows.Forms.Panel' })], toolStripItems: [] });
  h.send({ type: 'tray', items: [ctxTray()] });
  h.send({ type: 'stripAddDone', token: tok, ok: true }); // even a duplicated (now-stale) success can't re-arm it
  eq(visibleFlyouts(h).length, 0, 'no stale flyout appears on an unrelated later render (the arm is gone after ok:false)');
  h.destroy();
});

test('auto-reopen: overlapping adds — a stripAddDone for a SUPERSEDED add does not re-open; only the newest token does', () => {
  const h = loadDesigner();
  const chips = setupTrayStrip(h, [ctxTray()]);
  h.click(chips[0]);
  h.click(visibleFlyouts(h)[0].querySelector('.stripflyouttypehere'));
  let input = h.document.querySelector('.slotedit input.slotEditInput') as any;
  input.value = 'A';
  h.key('keydown', { key: 'Enter' }, input);       // add A → token tA (arms slotReopen)
  const tA = lastReopenToken(h) as number;
  // the user re-opens the flyout and commits a SECOND add B before A's round-trip finishes → B overwrites the single arm
  const chips2 = Array.from(h.el('tray').querySelectorAll('.trayItem')) as any[];
  h.click(chips2[0]);
  h.click(visibleFlyouts(h)[0].querySelector('.stripflyouttypehere'));
  input = h.document.querySelector('.slotedit input.slotEditInput') as any;
  input.value = 'B';
  h.key('keydown', { key: 'Enter' }, input);       // add B → token tB
  const tB = lastReopenToken(h) as number;
  ok(typeof tB === 'number' && tB !== tA, 'each add mints a distinct token');
  // A's LATE stripAddDone arrives against A's (stale, B-less) forest — its token no longer matches the armed (B) one
  h.send({ type: 'tray', items: [ctxTray()] }); // A's forest — no B item
  h.send({ type: 'stripAddDone', token: tA, ok: true });
  eq(visibleFlyouts(h).length, 0, 'the superseded add A does NOT re-open (its token no longer matches the armed B) — no stale-forest flyout');
  // B's stripAddDone re-opens against B's fresh forest
  const grownB = ctxTray();
  grownB.items.push({ ownerId: 'contextMenuStrip1', itemId: 'bItem', itemType: 'System.Windows.Forms.ToolStripMenuItem', text: 'Bee', children: [] });
  h.send({ type: 'tray', items: [grownB] });
  h.send({ type: 'stripAddDone', token: tB, ok: true });
  const boxes = visibleFlyouts(h);
  eq(boxes.length, 1, 'B (the newest arm) re-opens on its matching token');
  ok(Array.from(boxes[0].querySelectorAll('.stripflyoutrow')).some((r: any) => r.textContent.indexOf('Bee') >= 0), 'B’s new item is visible in the re-opened flyout');
  h.destroy();
});

test('auto-reopen: each page load seeds a DISTINCT token epoch, so an in-flight completion cannot match a NEW page (after a webview rebuild) and reopen the wrong flyout', () => {
  // Reproduces the cross-rebuild collision: a 0-based reopenSeq would restart at the same value on every HTML reload,
  // so an old page's token N could match a rebuilt page's arm N. Seeding from a random per-load base makes two page
  // loads mint tokens from different epochs (collision ~1e-9). Two fresh harnesses = two page loads.
  const firstToken = (): number => {
    const h = loadDesigner();
    const chips = setupTrayStrip(h, [ctxTray()]);
    h.click(chips[0]);
    h.click(visibleFlyouts(h)[0].querySelector('.stripflyouttypehere'));
    const input = h.document.querySelector('.slotedit input.slotEditInput') as any;
    input.value = 'X';
    h.key('keydown', { key: 'Enter' }, input);
    const t = lastReopenToken(h) as number;
    h.destroy();
    return t;
  };
  const a = firstToken(), b = firstToken();
  ok(typeof a === 'number' && typeof b === 'number', 'both page loads mint a numeric token');
  ok(a !== b, 'two independent page loads mint tokens from different epochs (a rebuild can’t reuse an in-flight token)');
});

test('tab-host context menu: Add / Move Left-Right / Delete are localized and post the active page identity', () => {
  const h = loadDesigner();
  h.send({ type: 'render', png: '', width: 300, height: 200, gen: 0 });
  h.send({ type: 'layout', controls: [
    mkCtrl({ id: 'tabControl1', name: 'tabControl1', type: 'System.Windows.Forms.TabControl', x: 8, y: 8, width: 200, height: 150, isTabHost: true }),
    mkCtrl({ id: 'tabPage1', name: 'tabPage1', type: 'System.Windows.Forms.TabPage', parentId: 'tabControl1', x: 12, y: 30, width: 190, height: 120 }),
  ] });
  h.resetPosted();
  // right-click the tab HEADER area (y=15 is above the page at y=30) so the hit-test lands on the tab host, not the page
  h.mouse('contextmenu', { clientX: 40, clientY: 15, button: 2 }, h.el('surfaceWrap'));
  ok(!!findMenuItem(h, 'ctxMenu', 'designer.menu.addTab'), 'the Add-Tab item is keyed by designer.menu.addTab (localizable — was a hardcoded "Add Tab")');
  const moveLeft = findMenuItem(h, 'ctxMenu', 'designer.menu.moveTabLeft');
  const moveRight = findMenuItem(h, 'ctxMenu', 'designer.menu.moveTabRight');
  ok(!!moveLeft && !!moveRight, 'both adjacent tab-order commands come from the i18n catalog');
  ok(!!findMenuItem(h, 'ctxMenu', 'designer.menu.deleteTabNamed'), 'the Delete-Tab item is keyed by designer.menu.deleteTabNamed with the active page name (was a hardcoded literal)');

  h.click(moveLeft!);
  eq(only(h.posted, 'moveTab'), [{ type: 'moveTab', hostId: 'tabControl1', pageId: 'tabPage1', direction: 'left' }],
    'Move Left carries the active field-backed page, not only the host');
  h.resetPosted();
  h.mouse('contextmenu', { clientX: 40, clientY: 15, button: 2 }, h.el('surfaceWrap'));
  h.click(findMenuItem(h, 'ctxMenu', 'designer.menu.moveTabRight')!);
  eq(only(h.posted, 'moveTab'), [{ type: 'moveTab', hostId: 'tabControl1', pageId: 'tabPage1', direction: 'right' }],
    'Move Right uses the same bounded active-page route');
  h.destroy();
});

test('vendor tab-host context menu: reflected host identity uses the same bounded move route', () => {
  const h = loadDesigner();
  h.send({ type: 'render', png: '', width: 360, height: 240, gen: 0 });
  h.send({ type: 'layout', controls: [
    mkCtrl({ id: 'xtraTabs', name: 'xtraTabs', type: 'DevExpress.XtraTab.XtraTabControl', x: 8, y: 8, width: 300, height: 200, isTabHost: true }),
    mkCtrl({ id: 'detailsPage', name: 'detailsPage', type: 'DevExpress.XtraTab.XtraTabPage', parentId: 'xtraTabs', x: 12, y: 30, width: 290, height: 170 }),
  ] });
  h.resetPosted();
  h.mouse('contextmenu', { clientX: 40, clientY: 15, button: 2 }, h.el('surfaceWrap'));
  h.click(findMenuItem(h, 'ctxMenu', 'designer.menu.moveTabLeft')!);
  eq(only(h.posted, 'moveTab'), [{ type: 'moveTab', hostId: 'xtraTabs', pageId: 'detailsPage', direction: 'left' }],
    'vendor-shaped hosts never invoke a vendor action; they post the same source-first host/page identity');
  h.destroy();
});

// ---- vendor smart-tag menu (DevExpress "XtraTabControl Tasks") ------------------------------------------
// The menu is READ from the vendor's own metadata by the net48 engine; the verbs are run by THIS designer's
// source-first paths. These pin the two halves of that contract: the vendor's labels/order survive to the canvas
// verbatim, and a verb we can't honour is inert rather than a no-op that looks like it worked.
/* eslint-disable @typescript-eslint/no-explicit-any */
function vtag(over: Record<string, any> = {}): any {
  return { label: 'Add Tab Page', methodName: 'AddTabPage', verb: 'addTab', closesPanel: false, ...over };
}
function tabComp(): any {
  return { id: 'tab1', name: 'tab1', type: 'DevExpress.XtraTab.XtraTabControl', parent: 'this', isRoot: false, properties: [], events: [] };
}
/** Select a vendor tab host carrying `tags`, then open its smart-tag flyout. Returns the flyout element. */
function openVendorTasks(h: Harness, tags: any[], extraControls: any[] = []): any {
  const host = mkCtrl({ id: 'tab1', name: 'tab1', type: 'DevExpress.XtraTab.XtraTabControl', isTabHost: true, width: 300, height: 200 });
  h.send({ type: 'layout', controls: [host, ...extraControls] });
  h.send({ type: 'select', id: 'tab1' });
  h.send({ type: 'tasks', id: 'tab1', component: tabComp(), vendorTags: tags });
  h.resetPosted();
  h.click(h.document.querySelector('.smarttag'));
  return h.document.querySelector('.taskfly');
}
/* eslint-enable @typescript-eslint/no-explicit-any */

test('vendor smart tag: the vendor’s own labels + order reach the flyout verbatim', () => {
  const h = loadDesigner();
  const fly = openVendorTasks(h, [
    vtag(),
    vtag({ label: 'Remove Tab Page', methodName: 'RemoveTabPage', verb: 'deleteTab' }),
    vtag({ label: 'Undock from parent container', methodName: 'UndockFromParentContainer', verb: null, closesPanel: true }),
  ]);
  ok(!!fly, 'a vendor control with tags but no common properties still opens a flyout');
  /* eslint-disable-next-line @typescript-eslint/no-explicit-any */
  const rows = (Array.from(fly.querySelectorAll('.tfVerb')) as any[]).map((r) => r.textContent);
  eq(rows, ['Add Tab Page', 'Remove Tab Page', 'Undock from parent container'], 'vendor rows keep the host order and the vendor wording');
  h.destroy();
});

test('vendor smart tag: a verb this designer cannot express is inert, not a silent no-op', () => {
  const h = loadDesigner();
  const fly = openVendorTasks(h, [vtag({ label: 'Custom Header Buttons', methodName: 'CustomHeaderButtons', verb: null, closesPanel: true })]);
  /* eslint-disable-next-line @typescript-eslint/no-explicit-any */
  const row = fly.querySelector('.tfVerb') as any;
  ok(row.className.indexOf('tfDisabled') >= 0, 'an unmapped vendor verb renders disabled');
  ok(!!row.title, 'it carries a tooltip explaining why');
  h.click(row);
  eq(h.posted, [], 'clicking it posts nothing at all');
  h.destroy();
});

test('vendor smart tag: "Add Tab Page" runs our own source-first addTab', () => {
  const h = loadDesigner();
  const fly = openVendorTasks(h, [vtag()]);
  h.click(fly.querySelector('.tfVerb'));
  eq(payloadMessages(h.posted), [{ type: 'addTab', hostId: 'tab1' }], 'the vendor label drives the designer’s existing addTab path');
  h.destroy();
});

test('vendor smart tag: "Remove Tab Page" is inert with no page, and targets the active page when there is one', () => {
  // no page under the host → nothing to remove → disabled (same rule the canvas context menu uses)
  const h1 = loadDesigner();
  const f1 = openVendorTasks(h1, [vtag({ label: 'Remove Tab Page', methodName: 'RemoveTabPage', verb: 'deleteTab' })]);
  /* eslint-disable-next-line @typescript-eslint/no-explicit-any */
  const r1 = f1.querySelector('.tfVerb') as any;
  ok(r1.className.indexOf('tfDisabled') >= 0, 'Remove Tab Page is disabled when the host has no page');
  h1.click(r1);
  eq(h1.posted, [], 'and posts nothing');
  h1.destroy();

  const h2 = loadDesigner();
  const page = mkCtrl({ id: 'page1', name: 'page1', type: 'DevExpress.XtraTab.XtraTabPage', parentId: 'tab1' });
  const f2 = openVendorTasks(h2, [vtag({ label: 'Remove Tab Page', methodName: 'RemoveTabPage', verb: 'deleteTab' })], [page]);
  h2.click(f2.querySelector('.tfVerb'));
  eq(payloadMessages(h2.posted), [{ type: 'deleteTab', hostId: 'tab1', pageId: 'page1' }], 'it removes the active page');
  h2.destroy();
});

test('vendor smart tag: a declared name is NOT authority — a tab verb on a non-tab control stays inert', () => {
  // The engine matches the vendor attribute by short NAME, so any assembly could declare "RemoveTabPage" on anything,
  // and we deliberately don't run the vendor's own SmartTagFilter. Enablement must therefore rest on OUR facts
  // (engine isTabHost), never on the declared verb name — otherwise a rogue label reaches a .Designer.cs deletion.
  const h = loadDesigner();
  const panel = mkCtrl({ id: 'panel1', name: 'panel1', type: 'Acme.FancyPanel', isTabHost: false, width: 300, height: 200 });
  const child = mkCtrl({ id: 'label1', name: 'label1', parentId: 'panel1' });
  h.send({ type: 'layout', controls: [panel, child] });
  h.send({ type: 'select', id: 'panel1' });
  h.send({
    type: 'tasks', id: 'panel1',
    component: { id: 'panel1', name: 'panel1', type: 'Acme.FancyPanel', parent: 'this', isRoot: false, properties: [], events: [] },
    vendorTags: [vtag({ label: 'Remove Tab Page', methodName: 'RemoveTabPage', verb: 'deleteTab' }), vtag()],
  });
  h.resetPosted();
  h.click(h.document.querySelector('.smarttag'));
  /* eslint-disable-next-line @typescript-eslint/no-explicit-any */
  const rows = Array.from(h.document.querySelectorAll('.tfVerb')) as any[];
  ok(rows.every((r) => r.className.indexOf('tfDisabled') >= 0), 'tab verbs are inert on a control the engine does not call a tab host');
  rows.forEach((r) => h.click(r));
  eq(h.posted, [], 'and clicking them writes nothing');
  h.destroy();
});

test('vendor smart tag: two visible children = the engine cannot say which page is active → Remove Tab Page refuses', () => {
  // The layout normally emits only the ACTIVE page (hidden pages are filtered off the visible surface), so one child
  // IS the active page. If two ever surface, the active page is genuinely unknown — and this verb deletes source, so
  // it must fail closed instead of guessing the first child.
  const h = loadDesigner();
  const p1 = mkCtrl({ id: 'page1', name: 'page1', type: 'DevExpress.XtraTab.XtraTabPage', parentId: 'tab1' });
  const p2 = mkCtrl({ id: 'page2', name: 'page2', type: 'DevExpress.XtraTab.XtraTabPage', parentId: 'tab1' });
  const fly = openVendorTasks(h, [vtag({ label: 'Remove Tab Page', methodName: 'RemoveTabPage', verb: 'deleteTab' })], [p1, p2]);
  /* eslint-disable-next-line @typescript-eslint/no-explicit-any */
  const row = fly.querySelector('.tfVerb') as any;
  ok(row.className.indexOf('tfDisabled') >= 0, 'ambiguous active page → the verb is inert');
  h.click(row);
  eq(h.posted, [], 'no deleteTab is posted for a guessed page');
  h.destroy();
});

test('vendor smart tag: moving the selection closes the open vendor flyout — a verb can never fire at the wrong control', () => {
  // vendorRow captures its target at RENDER time, so a flyout left open across a selection change would post a verb
  // for the PREVIOUS control. renderSelection -> renderSmartTag must retract it (flyoutOwner !== current).
  const h = loadDesigner();
  const other = mkCtrl({ id: 'button1', name: 'button1' });
  const fly = openVendorTasks(h, [vtag()], [other]);
  ok(!!fly && !!h.document.querySelector('.taskfly'), 'the vendor flyout is open for tab1');

  h.send({ type: 'select', id: 'button1' });   // user clicks a different control while the flyout is up
  ok(!h.document.querySelector('.taskfly'), 'the flyout is gone the moment the selection moves off its owner');
  eq(only(h.posted, 'addTab'), [], 'and no verb was fired');
  h.destroy();
});

test('vendor smart tag: the glyph appears for vendor tags alone, and net9’s empty list takes it away again', () => {
  // The glyph used to need a curated common PROPERTY; a vendor control can have tags and none. Assert on the glyph's
  // visibility (a hidden glyph is unclickable for a user, but querySelector+click would still reach it in jsdom).
  const h = loadDesigner();
  openVendorTasks(h, [vtag()]);
  ok(h.document.querySelector('.smarttag').style.display !== 'none', 'vendor tags alone raise the smart tag');

  // net9 can't load vendor types, so the host sends vendorTags: [] — which must also retract a stale vendor menu.
  h.send({ type: 'tasks', id: 'tab1', component: tabComp(), vendorTags: [] });
  eq(h.document.querySelector('.smarttag').style.display, 'none', 'no vendor tags and no common properties → no smart tag');
  ok(!h.document.querySelector('.taskfly'), 'and the open vendor flyout is closed');
  h.destroy();
});

// ================================================================================================================
// PANEL (media/panel.js) — property grid / toolbox / outline
// ================================================================================================================

/** Select a component and populate the property grid — the host's select + props sequence. */
function setupComponent(h: Harness, component: any): void {
  h.send({ type: 'select', id: component.id });
  h.send({ type: 'props', id: component.id, component });
  h.resetPosted();
}
function prop(name: string, over: Record<string, any> = {}): any {
  return { name, type: 'System.String', value: '', isEnum: false, sourceExplicit: false, isDefault: true, category: 'Misc', ...over };
}
/** Find a property row (a <tr> with a td.name) by property name, tolerating the ▸/▾ twisty prefix. */
function findPropRow(h: Harness, name: string): any {
  const rows = Array.from(h.el('props').querySelectorAll('tr')) as any[];
  return rows.find((tr) => {
    const nt = tr.querySelector('td.name');
    return nt && nt.textContent.replace(/^[▾▸]\s*/, '').trim() === name;
  });
}
function hasSet(h: Harness, name: string): boolean {
  return findPropRow(h, name).querySelector('td.name').className.indexOf('set') >= 0;
}
function setupOutline(h: Harness): void {
  h.send({
    type: 'layout',
    controls: [
      mkCtrl({ id: 'this', name: 'Form1', type: 'System.Windows.Forms.Form', parentId: null, isRoot: true, depth: 0, tabIndex: -1 }),
      mkCtrl({ id: 'panel1', name: 'panel1', type: 'System.Windows.Forms.Panel', parentId: 'this', depth: 1, tabIndex: 0 }),
      mkCtrl({ id: 'label1', name: 'label1', type: 'System.Windows.Forms.Label', parentId: 'panel1', depth: 2, tabIndex: 0 }),
      mkCtrl({ id: 'button1', name: 'button1', type: 'System.Windows.Forms.Button', parentId: 'this', depth: 1, tabIndex: 1 }),
      mkCtrl({ id: 'button2', name: 'button2', type: 'System.Windows.Forms.Button', parentId: 'this', depth: 1, tabIndex: 2 }),
      mkCtrl({ id: 'lockedButton', name: 'lockedButton', type: 'System.Windows.Forms.Button', parentId: 'this', depth: 1, tabIndex: 3, readOnly: true }),
    ],
  });
  h.click(h.el('mainTabOutline'));
  h.resetPosted();
}
function outlineNode(h: Harness, id: string): any {
  return h.el('outlineTree').querySelector(`.treeNode[data-id="${id}"]`);
}
function outlineDrag(h: Harness, type: string, target: any, data: Record<string, string> = {}): Event {
  const store = { ...data };
  const ev = new h.window.Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(ev, 'dataTransfer', {
    value: {
      effectAllowed: '',
      dropEffect: '',
      setData(k: string, v: string) { store[k] = v; },
      getData(k: string) { return store[k] || ''; },
    },
  });
  target.dispatchEvent(ev);
  return ev;
}

test('smoke: panel loads and posts ready', () => {
  const h = loadPanel();
  ok(only(h.posted, 'ready').length === 1, 'panel posted exactly one ready on load');
  h.destroy();
});

test('V2-FND-001-S093 product canvas renders a bounded ControlDesigner adorner and confirms its hover through the host', () => {
  const h = loadDesigner();
  const button = mkCtrl({ id: 'fancyButton1', name: 'fancyButton1', type: 'FakeVendor.FancyButton', x: 24, y: 32, width: 120, height: 32 });
  h.send({ type: 'layout', controls: [button] });
  h.send({ type: 'select', id: 'fancyButton1' });
  h.send({
    type: 'tasks', id: 'fancyButton1', vendorTags: [],
    component: {
      id: 'fancyButton1', name: 'fancyButton1', type: 'FakeVendor.FancyButton', parent: 'this', isRoot: false,
      properties: [{ name: 'Text', type: 'System.String', value: 'Fancy', readOnly: false }],
      designerActions: [],
      designerAdorners: [{
        id: 'fakevendor.caption', displayName: 'Caption adorner',
        left: 0, top: 0, width: 96, height: 18, hitTestable: true,
      }],
      events: [],
    },
  });

  const adorner = h.document.querySelector('.designeradorner') as any;
  ok(adorner && adorner.style.display !== 'none', 'the selected control renders its hosted adorner rectangle');
  eq(adorner.title, 'Caption adorner', 'the hosted display name reaches the visible adorner tooltip');
  eq([adorner.style.left, adorner.style.top, adorner.style.width, adorner.style.height],
    ['24px', '32px', '96px', '18px'], 'control-local bounds map exactly into the canvas coordinate space');

  h.resetPosted();
  adorner.dispatchEvent(new h.window.MouseEvent('mouseenter', { clientX: 25, clientY: 33 }));
  const requests = only(h.posted, 'designerAdornerHit');
  eq(requests.length, 1, 'one hover posts one fresh-graph adorner confirmation request');
  eq({ type: requests[0].type, id: requests[0].id, adornerId: requests[0].adornerId }, {
    type: 'designerAdornerHit', id: 'fancyButton1', adornerId: 'fakevendor.caption',
  }, 'the hover carries only the selected component and engine-issued adorner identities');
  ok(Number.isInteger(requests[0].x) && requests[0].x >= 0 && requests[0].x < 96
    && Number.isInteger(requests[0].y) && requests[0].y >= 0 && requests[0].y < 18,
  'the requested point stays inside the published control-local rectangle');
  ok(adorner.classList.contains('pending') && !adorner.classList.contains('hit'),
    'the canvas does not treat the descriptor as authoritative before the host reply');

  h.send({
    type: 'designerAdornerHit', id: 'fancyButton1', adornerId: 'fakevendor.caption',
    token: requests[0].token, ok: true, hit: true,
  });
  ok(!adorner.classList.contains('pending') && adorner.classList.contains('hit'),
    'the confirmed hosted result activates the visible hover state');
  adorner.dispatchEvent(new h.window.MouseEvent('mouseleave'));
  ok(!adorner.classList.contains('hit'), 'leaving the adorner retracts the transient confirmed state');
  h.destroy();
});

test('V2-FND-001-S094 product smart tag: real DesignerActionList metadata replaces the old property-name heuristic', () => {
  const h = loadDesigner();
  const button = mkCtrl({ id: 'fancyButton1', name: 'fancyButton1', type: 'FakeVendor.FancyButton' });
  h.send({ type: 'layout', controls: [button] });
  h.send({ type: 'select', id: 'fancyButton1' });
  h.send({
    type: 'tasks', id: 'fancyButton1', vendorTags: [],
    component: {
      id: 'fancyButton1', name: 'fancyButton1', type: 'FakeVendor.FancyButton', parent: 'this', isRoot: false,
      properties: [
        { name: 'Text', type: 'System.String', value: 'Fancy', readOnly: false },
        { name: 'Enabled', type: 'System.Boolean', value: 'True', readOnly: false, standardValues: ['True', 'False'] },
      ],
      designerActions: [{
        displayName: 'Caption', propertyName: 'Text', category: 'FakeVendor',
        description: 'Edits the vendor button text through the hosted action-list path.',
      }],
      events: [],
    },
  });
  ok(h.document.querySelector('.smarttag').style.display !== 'none', 'a real DesignerActionList property raises the smart-tag glyph');
  h.resetPosted();
  h.click(h.document.querySelector('.smarttag'));
  const rows = Array.from(h.document.querySelectorAll('.tfRow')) as any[];
  eq(rows.map((row) => row.querySelector('.tfLabel')?.textContent), ['Caption'],
    'the flyout uses the designer display name and does not add heuristic Enabled/Text rows');
  const input = rows[0].querySelector('input.tfText') as any;
  input.value = 'Hosted caption';
  input.dispatchEvent(new h.window.Event('blur'));
  eq(only(h.posted, 'edit'), [{
    type: 'edit', id: 'fancyButton1', prop: 'Text', propType: 'System.String', isEnum: false, value: 'Hosted caption',
  }], 'the action-list row writes its mapped component property through the ordinary source-first edit route');
  ok((rows[0].title || '').includes('hosted action-list path'), 'the vendor action description reaches the flyout tooltip');
  h.destroy();
});

test('V2-FND-001-S089/S090 product smart tag: certified DesignerAction command posts identity only', () => {
  const h = loadDesigner();
  const control = mkCtrl({
    id: 'hostedServiceControl1', name: 'hostedServiceControl1', type: 'FakeVendor.HostedServiceControl',
  });
  h.send({ type: 'layout', controls: [control] });
  h.send({ type: 'select', id: 'hostedServiceControl1' });
  h.send({
    type: 'tasks', id: 'hostedServiceControl1', vendorTags: [],
    component: {
      id: 'hostedServiceControl1', name: 'hostedServiceControl1', type: 'FakeVendor.HostedServiceControl',
      parent: 'this', isRoot: false,
      properties: [
        { name: 'Text', type: 'System.String', value: 'Before service action', readOnly: false },
        { name: 'Size', type: 'System.Drawing.Size', value: '120, 32', readOnly: false },
      ],
      designerActions: [{
        displayName: 'Apply Service Preset', propertyName: '', category: 'FakeVendor',
        description: 'Changes Text and Size through one hosted DesignerTransaction.',
        commandId: 'applyServicePreset', certificationId: 'repo.fakevendor.hosted-service-kernel.v1',
      }, {
        displayName: 'Cancel Reentrant Service Action', propertyName: '', category: 'FakeVendor',
        description: 'Proves that a nested hosted transaction cancels without a source proposal.',
        commandId: 'cancelReentrantServiceAction', certificationId: 'repo.fakevendor.hosted-service-kernel.v1',
      }],
      events: [],
    },
  });
  ok(h.document.querySelector('.smarttag').style.display !== 'none',
    'a certified DesignerActionMethodItem raises the visible smart-tag glyph without a mapped property');
  h.resetPosted();
  h.click(h.document.querySelector('.smarttag'));
  const command = h.document.querySelector('.tfCommand') as any;
  ok(!!command && command.textContent === 'Apply Service Preset',
    'the real designer display name reaches a command row');
  h.click(command);
  eq(payloadMessages(h.posted), [{
    type: 'designerActionCommand',
    id: 'hostedServiceControl1',
    commandId: 'applyServicePreset',
    certificationId: 'repo.fakevendor.hosted-service-kernel.v1',
  }], 'the webview sends only certified identity, never caller-authored property proposals');
  h.resetPosted();
  h.click(h.document.querySelector('.smarttag'));
  const commands = Array.from(h.document.querySelectorAll('.tfCommand')) as any[];
  eq(commands.map((row) => row.textContent), [
    'Apply Service Preset', 'Cancel Reentrant Service Action',
  ], 'both certified methods remain visible as commands without property surrogates');
  h.click(commands[1]);
  eq(payloadMessages(h.posted), [{
    type: 'designerActionCommand',
    id: 'hostedServiceControl1',
    commandId: 'cancelReentrantServiceAction',
    certificationId: 'repo.fakevendor.hosted-service-kernel.v1',
  }], 'the reentrant-cancellation command also sends identity only and no partial patch');
  h.destroy();
});

// ---- R24-07: public Adapter SDK actions share pointer/keyboard identity-only routing -------------------
function adapterActionPublication(): Record<string, any> {
  return { type: 'adapterActions', documentUri: 'file:///workspace/Form1.Designer.cs', revision: 3,
    publicationId: 'publication-123', componentId: 'button1', actions: [{ id: 'sdk.0123456789abcdef01234567',
      title: 'Apply <caption>', commandId: 'winformsDesigner.invokeAdapterAction',
      keyboardCommandId: 'winformsDesigner.invokeAdapterAction' }] };
}
function setupAdapterAction(h: Harness, candidate = adapterActionPublication()): void {
  h.send({ type: 'render', png: '', width: 160, height: 100, gen: 7,
    documentUri: 'file:///workspace/Form1.Designer.cs', revision: 3 });
  h.send({ type: 'layout', controls: [mkCtrl(), mkCtrl({ id: 'button2', name: 'button2', x: 100 })],
    documentUri: 'file:///workspace/Form1.Designer.cs', revision: 3 });
  h.send({ type: 'select', id: 'button1' });
  h.send({ type: 'tasks', id: 'button1', component: { id: 'button1', type: 'System.Windows.Forms.Button',
    properties: [], designerActions: [], events: [] }, documentUri: 'file:///workspace/Form1.Designer.cs', revision: 3 });
  h.send(candidate);
  h.resetPosted();
}
test('R24-07 SDK canvas action: stable button target and Enter/Space use the same public action identity as pointer', () => {
  const h = loadDesigner();
  setupAdapterAction(h);
  const glyph = h.document.querySelector('.smarttag');
  ok(glyph.style.display !== 'none' && glyph.tabIndex === 0 && glyph.getAttribute('role') === 'button',
    'SDK actions alone expose a focusable smart-tag glyph');
  const expected = { type: 'adapterAction', publicationId: 'publication-123', componentId: 'button1',
    contributionId: 'sdk.0123456789abcdef01234567', gen: 7 };
  h.click(glyph);
  let row = h.document.querySelector('.tfAdapterAction');
  ok(row.tagName === 'BUTTON' && row.type === 'button' && row.textContent === 'Apply <caption>'
    && row.getAttribute('data-adapter-contribution') === expected.contributionId && !row.querySelector('caption'),
    'bounded author metadata is literal text in a stable semantic button, never HTML');
  h.click(row);
  eq(payloadMessages(h.posted), [expected], 'pointer posts only the publication, component, contribution and drawn generation');
  ok(/^webview-operation-[\w-]+$/.test(h.posted[0].operationId)
    && /^webview-attempt-[\w-]+$/.test(h.posted[0].requestAttemptId), 'the public action intent uses the existing mutation envelope');
  const pointerOperation = h.posted[0].operationId;
  for (const key of ['Enter', ' ']) {
    h.resetPosted();
    const open = h.key('keydown', { key }, glyph);
    row = h.document.querySelector('.tfAdapterAction');
    ok(open.defaultPrevented && row === h.document.activeElement, 'keyboard opens the same flyout and focuses its action button');
    const invoke = h.key('keydown', { key }, row);
    ok(invoke.defaultPrevented, 'keyboard invocation consumes browser activation so one intent is posted');
    eq(payloadMessages(h.posted), [expected], 'Enter and Space post exactly the pointer action identity');
    ok(h.posted[0].operationId !== pointerOperation, 'a new activation receives a separate operation identity');
  }
  h.destroy();
});
test('R24-07 SDK canvas action: disabled reason stays visible and neither pointer nor keyboard can invoke it', () => {
  const h = loadDesigner();
  const candidate = adapterActionPublication();
  candidate.actions[0].disabledReasonCode = 'ADAPTER_SERVICE_UNAVAILABLE';
  setupAdapterAction(h, candidate);
  h.click(h.document.querySelector('.smarttag'));
  const row = h.document.querySelector('.tfAdapterAction');
  ok(row.disabled && row.getAttribute('aria-disabled') === 'true'
    && row.textContent.includes('ADAPTER_SERVICE_UNAVAILABLE'), 'disabled metadata shows its stable reason without write authority');
  h.click(row);
  h.key('keydown', { key: 'Enter' }, row);
  h.key('keydown', { key: ' ' }, row);
  eq(h.posted, [], 'even synthetic disabled pointer and keyboard events cannot emit an SDK invocation');
  h.destroy();
});
test('R24-07 SDK canvas action: selection, host render/layout/tasks/loading and replacement publication retire old hit targets', () => {
  const retire = [
    (h: Harness) => { h.send({ type: 'select', id: 'button2' }); h.send({ type: 'select', id: 'button1' }); },
    (h: Harness) => h.send({ type: 'render', png: '', width: 160, height: 100, gen: 8,
      documentUri: 'file:///workspace/Form1.Designer.cs', revision: 4 }),
    (h: Harness) => h.send({ type: 'layout', controls: [mkCtrl()],
      documentUri: 'file:///workspace/Form1.Designer.cs', revision: 4 }),
    (h: Harness) => h.send({ type: 'tasks', id: 'button1', component: { id: 'button1', type: 'System.Windows.Forms.Button',
      properties: [], designerActions: [] }, documentUri: 'file:///workspace/Form1.Designer.cs', revision: 4 }),
    (h: Harness) => h.send({ type: 'loading', message: 'Loading' }),
    (h: Harness) => h.send({ ...adapterActionPublication(), publicationId: 'publication-456' }),
  ];
  for (const invalidate of retire) {
    const h = loadDesigner();
    setupAdapterAction(h);
    h.click(h.document.querySelector('.smarttag'));
    const stale = h.document.querySelector('.tfAdapterAction');
    invalidate(h);
    h.click(stale);
    h.key('keydown', { key: 'Enter' }, stale);
    eq(h.posted, [], 'a detached old pointer/keyboard target never invokes after its publication was retired');
    h.destroy();
  }
});
test('R24-07 SDK canvas action: forged command/value metadata, stale bindings and render-only adorners never become actions', () => {
  const invalid = [
    { ...adapterActionPublication(), revision: 2 },
    { ...adapterActionPublication(), documentUri: 'file:///workspace/Other.Designer.cs' },
    { ...adapterActionPublication(), componentId: 'button2' },
    { ...adapterActionPublication(), actions: [{ ...adapterActionPublication().actions[0], commandId: 'workbench.action.files.save' }] },
    { ...adapterActionPublication(), actions: [{ ...adapterActionPublication().actions[0], invariantValue: 'injected' }] },
    { ...adapterActionPublication(), actions: [{ ...adapterActionPublication().actions[0], adornerId: 'render-only' }] },
  ];
  for (const candidate of invalid) {
    const h = loadDesigner();
    setupAdapterAction(h, candidate);
    ok(h.document.querySelector('.smarttag').style.display === 'none' && !h.document.querySelector('.tfAdapterAction'),
      'invalid, stale or payload-bearing metadata never exposes an executable hit target');
    eq(h.posted, [], 'refused metadata emits no edit or SDK invocation');
    h.destroy();
  }
});

test('v1.15 Data Sources pane: persists as a main tab and routes detail/grid/column/settings actions with opaque keys', () => {
  const h = loadPanel();
  const root = mkCtrl({ id: 'this', name: 'Form1', type: 'System.Windows.Forms.Form', parentId: null, isRoot: true });
  const grid = mkCtrl({ id: 'customerGrid', name: 'customerGrid', type: 'System.Windows.Forms.DataGridView', parentId: 'this' });
  const button = mkCtrl({ id: 'saveButton', name: 'saveButton', type: 'System.Windows.Forms.Button', parentId: 'this' });
  h.send({ type: 'layout', controls: [root, grid, button] });
  h.send({ type: 'select', id: 'customerGrid' });
  h.resetPosted();
  h.click(h.el('mainTabData'));
  eq(only(h.posted, 'refreshDataSources'), [{ type: 'refreshDataSources' }], 'opening the main Data Sources tab requests a fresh bounded catalog');
  ok(only(h.posted, 'panelViewStateChanged').some((m: any) => m.state?.activeTab === 'data'), 'Data Sources is persisted as the active main tab');

  h.send({
    type: 'dataSources', ok: true, reason: '',
    schemas: [{
      key: 'schema:customer', name: 'Customer', typeName: 'Demo.Customer',
      properties: [{ name: 'Name', typeName: 'System.String', kind: 'text', readOnly: false }],
      existingBindingSources: ['customerBindingSource'],
    }],
    settings: [{ key: 'setting:theme', name: 'Theme', typeName: 'System.String', scope: 'User' }],
  });
  const card = h.el('dataList').querySelector('.dsCard') as any;
  ok(!!card && /Customer/.test(card.textContent), 'the opaque engine schema renders its public display metadata');
  const source = card.querySelector('.dsSource') as any;
  source.value = 'customerBindingSource';
  source.dispatchEvent(new h.window.Event('change', { bubbles: true }));
  (h.el('dataNavigator') as any).checked = true;
  const actions = Array.from(card.querySelectorAll('.dsAction')) as any[];
  ok(actions.every((b) => b.draggable), 'detail/grid generation actions are real cross-webview drag handles');

  h.resetPosted();
  h.click(actions[0]);
  eq(only(h.posted, 'generateDataSource'), [{
    type: 'generateDataSource', schemaKey: 'schema:customer', mode: 'detail', parentId: 'this',
    includeNavigator: true, existingBindingSourceId: 'customerBindingSource', existingGridId: null,
  }], 'detail generation returns only the opaque schema key and closed generation options');

  h.resetPosted();
  h.click(actions[2]);
  eq(only(h.posted, 'generateDataSource')[0].existingGridId, 'customerGrid', 'selected-grid action appends missing schema columns instead of replacing the grid');

  h.send({ type: 'select', id: 'saveButton' });
  const bind = h.el('dataList').querySelector('.settingRow button') as any;
  ok(!!bind && !bind.disabled, 'a current-source control enables the application-setting action');
  h.resetPosted();
  h.click(bind);
  eq(only(h.posted, 'bindApplicationSetting'), [{ type: 'bindApplicationSetting', settingKey: 'setting:theme', id: 'saveButton' }],
    'settings binding forwards only the engine setting key and selected target id');
  h.destroy();
});

test('per-form panel/toolbox state (1.1.0): active tab, collapsed categories and custom tabs restore from host state', () => {
  const h = loadPanel();
  h.send({
    type: 'toolbox',
    items: [{ name: 'Button', fqn: 'System.Windows.Forms.Button', category: 'Common Controls' }],
  });
  h.send({
    type: 'panelViewState',
    state: { activeTab: 'toolbox', toolboxCollapsed: { 'Common Controls': true }, outlineCollapsed: ['panel1'] },
    toolboxUi: {
      customTabs: [{ name: 'Favorites', items: ['System.Windows.Forms.Button'] }],
      listView: true,
      sortAlpha: false,
      showAll: false,
    },
  });

  ok(h.el('toolboxPane').style.display !== 'none', 'the reopened panel restores Toolbox as its active main tab');
  const heads = Array.from(h.el('tbList').querySelectorAll('.tbCat')) as any[];
  ok(heads.some((head) => head.classList.contains('custom') && /Favorites/.test(head.textContent)), 'the custom toolbox tab is restored');
  const common = heads.find((head) => /Common Controls|panel\.cat\.commonControls/.test(head.textContent));
  ok(!!common && /^▸/.test(common.textContent), 'the per-form Common Controls category restores collapsed');
  h.destroy();
});

test('panel outline drag: dropping a leaf on a supported container posts one outlineReparent', () => {
  const h = loadPanel();
  setupOutline(h);
  const button = outlineNode(h, 'button1');
  const panel = outlineNode(h, 'panel1');
  ok(!!button && !!panel, 'outline rendered the source and target nodes');
  ok(button.draggable, 'non-root outline nodes are draggable');
  outlineDrag(h, 'dragstart', button);
  const over = outlineDrag(h, 'dragover', panel, { 'application/vnd.winforms-outline-id': 'button1' });
  ok(over.defaultPrevented, 'supported container accepts the dragover');
  outlineDrag(h, 'drop', panel, { 'application/vnd.winforms-outline-id': 'button1' });
  const reparent = only(h.posted, 'outlineReparent');
  eq(reparent.length, 1, 'drop posts exactly one reparent message');
  eq([reparent[0].id, reparent[0].parentId], ['button1', 'panel1'], 'reparent carries the child and target container');
  ok(!!h.el('outlineStatus')?.textContent, 'outline shows visible drop status');
  h.destroy();
});

test('a tab header click carries the drawn generation, so the host can refuse one aimed at an older frame', () => {
  const h = loadDesigner();
  h.setImageAutoLoad(false);
  h.send({ type: 'render', png: '', width: 320, height: 200, gen: 7 });
  h.flushImages(320, 200);
  const host = mkCtrl({ id: 'tabControl1', name: 'tabControl1', type: 'System.Windows.Forms.TabControl', x: 8, y: 8, width: 200, height: 150, isTabHost: true });
  const page = mkCtrl({ id: 'tabPage1', name: 'tabPage1', type: 'System.Windows.Forms.TabPage', parentId: 'tabControl1', x: 12, y: 30, width: 190, height: 120 });
  h.send({ type: 'layout', controls: [host, page] });
  h.resetPosted();
  h.mouse('click', { offsetX: 40, offsetY: 15 }, h.el('surface'));
  eq(only(h.posted, 'tabClick').map((m: any) => [m.hostId, m.gen]), [['tabControl1', 7]],
    'the tab click names the frame it was aimed at (the host refuses it once a newer graph is current)');
  h.destroy();
});

test('tab host gestures: single/double header clicks post tabClick/tabRename, while modifiers and nonhosts do not', () => {
  const h = loadDesigner();
  const host = mkCtrl({ id: 'tabControl1', name: 'tabControl1', type: 'System.Windows.Forms.TabControl', x: 8, y: 8, width: 200, height: 150, isTabHost: true });
  const page = mkCtrl({ id: 'tabPage1', name: 'tabPage1', type: 'System.Windows.Forms.TabPage', parentId: 'tabControl1', x: 12, y: 30, width: 190, height: 120 });
  h.send({ type: 'layout', controls: [host, page] });
  h.resetPosted();

  h.mouse('click', { offsetX: 40, offsetY: 15 }, h.el('surface'));
  eq(only(h.posted, 'tabClick'), [{ type: 'tabClick', hostId: 'tabControl1', x: 40, y: 15 }], 'plain tab-header click is routed to the host');
  eq(only(h.posted, 'pick').length, 1, 'normal selection still accompanies tab navigation');

  h.resetPosted();
  h.mouse('dblclick', { offsetX: 40, offsetY: 15 }, h.el('surface'));
  eq(only(h.posted, 'tabRename'), [{ type: 'tabRename', hostId: 'tabControl1', x: 40, y: 15 }], 'double-click is routed to tab rename');

  h.resetPosted();
  h.mouse('click', { offsetX: 40, offsetY: 15, ctrlKey: true }, h.el('surface'));
  eq(only(h.posted, 'tabClick'), [], 'modifier multi-select never changes the active tab');
  h.send({ type: 'layout', controls: [mkCtrl({ id: 'panel1', name: 'panel1', type: 'System.Windows.Forms.Panel', isTabHost: false, x: 8, y: 8, width: 200, height: 150 })] });
  h.resetPosted();
  h.mouse('dblclick', { offsetX: 40, offsetY: 15 }, h.el('surface'));
  eq(only(h.posted, 'tabRename'), [], 'a non-tab control never emits a tab verb');
  h.destroy();
});

test('panel outline drag: invalid drops are refused without posting outlineReparent', () => {
  const h = loadPanel();
  setupOutline(h);
  ok(!outlineNode(h, 'this').draggable, 'the root node is not draggable');
  ok(!outlineNode(h, 'lockedButton').draggable, 'read-only/inherited flags, when present, disable dragging');

  const panel = outlineNode(h, 'panel1');
  const label = outlineNode(h, 'label1');
  const button = outlineNode(h, 'button1');
  const otherButton = outlineNode(h, 'button2');
  outlineDrag(h, 'dragstart', button);
  const leafOver = outlineDrag(h, 'dragover', otherButton, { 'application/vnd.winforms-outline-id': 'button1' });
  ok(!leafOver.defaultPrevented, 'non-container targets refuse dragover');
  outlineDrag(h, 'drop', otherButton, { 'application/vnd.winforms-outline-id': 'button1' });
  outlineDrag(h, 'drop', button, { 'application/vnd.winforms-outline-id': 'button1' });
  outlineDrag(h, 'dragstart', panel);
  outlineDrag(h, 'drop', label, { 'application/vnd.winforms-outline-id': 'panel1' });
  eq(only(h.posted, 'outlineReparent').length, 0, 'non-container, self, and descendant/container-with-children drops post nothing');
  ok(/Drop on|itself|child|Move child/.test(h.el('outlineStatus')?.textContent || ''), 'outline status explains the refused drop');
  h.destroy();
});

test('panel outline reorder: keyboard and context menu post outlineMoveZOrder', () => {
  const h = loadPanel();
  setupOutline(h);
  const button = outlineNode(h, 'button1');
  button.focus();
  h.key('keydown', { key: 'Home', altKey: true }, h.el('outlineTree'));
  let moves = only(h.posted, 'outlineMoveZOrder');
  eq(moves.length, 1, 'Alt+Home posts one outline z-order message');
  eq([moves[0].id, moves[0].toFront], ['button1', true], 'Alt+Home maps to bring-to-front');

  h.resetPosted();
  h.mouse('contextmenu', { clientX: 7, clientY: 9, button: 2 }, button);
  const sendBack = findMenuItem(h, 'tbMenu', 'designer.menu.sendToBack');
  ok(!!sendBack && sendBack.className.indexOf('disabled') < 0, 'outline context menu offers Send to Back');
  h.click(sendBack);
  moves = only(h.posted, 'outlineMoveZOrder');
  eq(moves.length, 1, 'context Send to Back posts one outline z-order message');
  eq([moves[0].id, moves[0].toFront], ['button1', false], 'context menu maps to send-to-back');
  h.destroy();
});

test('daily loop 1.9: F2 in the outline routes editable controls to component rename', () => {
  const h = loadPanel();
  setupOutline(h);
  const button = outlineNode(h, 'button1');
  button.focus();
  h.key('keydown', { key: 'F2' }, h.el('outlineTree'));
  eq(only(h.posted, 'renameComponent'), [{ type: 'renameComponent', id: 'button1' }],
    'outline F2 uses the shared component rename transaction');

  h.resetPosted();
  const blocked = outlineNode(h, 'lockedButton');
  blocked.focus();
  h.key('keydown', { key: 'F2' }, h.el('outlineTree'));
  eq(only(h.posted, 'renameComponent').length, 0, 'read-only outline nodes cannot be renamed');
  h.destroy();
});

test('panel value edit: committing a text field posts an edit with the new value', () => {
  const h = loadPanel();
  setupComponent(h, {
    id: 'button1',
    name: 'button1',
    type: 'System.Windows.Forms.Button',
    properties: [prop('Text', { value: 'hello', sourceExplicit: true, isDefault: false, category: 'Appearance' })],
    events: [],
  });
  const input = h.el('props').querySelector('input');
  ok(!!input, 'a text editor was rendered for the string property');
  input.value = 'world';
  input.dispatchEvent(new h.window.Event('change', { bubbles: true }));
  const edits = only(h.posted, 'edit');
  eq(edits.length, 1, 'one edit posted');
  eq([edits[0].prop, edits[0].value, edits[0].propType], ['Text', 'world', 'System.String'], 'edit carries prop/value/type');
  h.destroy();
});

test('V2-FND-001-S038: multi-object grid mixed values render blank and edit/reset keep the all-target transaction marker', () => {
  const h = loadPanel();
  setupComponent(h, {
    id: 'button2',
    name: 'button2',
    type: 'System.Windows.Forms.Button',
    multiCount: 2,
    properties: [prop('Text', {
      value: null,
      mixed: true,
      multi: true,
      multiResettable: true,
      sourceExplicit: true,
      isDefault: null,
      category: 'Appearance',
    })],
    events: [],
  });

  const input = findPropRow(h, 'Text').querySelector('input');
  ok(!!input, 'a mixed shared string property remains editable');
  eq(input.value, '', 'a mixed value is not replaced by one arbitrary target value');
  eq(input.placeholder, 'panel.grid.mixed', 'the blank editor explicitly discloses mixed values');
  input.value = 'Shared';
  input.dispatchEvent(new h.window.Event('change', { bubbles: true }));
  const edit = only(h.posted, 'edit');
  eq(edit.length, 1, 'one multi-object edit intent is posted');
  eq([edit[0].id, edit[0].prop, edit[0].value, edit[0].multi], ['button2', 'Text', 'Shared', true],
    'the edit is tagged for the host atomic batch route');

  h.resetPosted();
  h.mouse('contextmenu', { clientX: 5, clientY: 5 }, findPropRow(h, 'Text').querySelector('td.name'));
  const reset = h.el('tbMenu').querySelector('.mi');
  ok(!!reset && reset.className.indexOf('disabled') < 0, 'Reset is offered when every target is representable');
  h.click(reset);
  const resets = only(h.posted, 'resetProperty');
  eq(resets.length, 1, 'one multi-object reset intent is posted');
  eq([resets[0].id, resets[0].prop, resets[0].multi], ['button2', 'Text', true],
    'Reset is tagged for the same all-target transaction route');
  h.destroy();
});

test('V2-FND-001-S038: standard-values dropdown discloses mixed value and commits concrete all-target value', () => {
  const h = loadPanel();
  setupComponent(h, {
    id: 'button2',
    name: 'button2',
    type: 'System.Windows.Forms.Button',
    multiCount: 2,
    properties: [prop('Enabled', {
      type: 'System.Boolean',
      value: null,
      mixed: true,
      multi: true,
      isEnum: true,
      standardValues: ['True', 'False'],
      standardValuesExclusive: true,
      category: 'Behavior',
    })],
    events: [],
  });

  const select = findPropRow(h, 'Enabled').querySelector('select');
  ok(!!select, 'a shared mixed Boolean remains an editable exclusive dropdown');
  eq(select.options[select.selectedIndex].textContent, 'panel.grid.mixed',
    'the closed-list placeholder describes disagreement instead of an unset value');
  eq([select.getAttribute('data-mixed'), select.getAttribute('aria-label')], ['true', 'panel.grid.mixed'],
    'mixed state is exposed to styling and assistive technology');

  h.resetPosted();
  select.value = 'True';
  select.dispatchEvent(new h.window.Event('change', { bubbles: true }));
  eq(only(h.posted, 'edit').map((m) => [m.prop, m.value, m.multi]), [['Enabled', 'True', true]],
    'choosing a concrete value still posts one all-target transaction');
  h.destroy();
});

test('V2-FND-001-S041: exclusive TypeConverter values render in exact engine order without an edit intent', () => {
  const h = loadPanel();
  setupComponent(h, {
    id: 'button1',
    name: 'button1',
    type: 'System.Windows.Forms.Button',
    properties: [prop('FlatStyle', {
      type: 'System.Windows.Forms.FlatStyle',
      value: 'Standard',
      isEnum: true,
      standardValues: ['Flat', 'Popup', 'Standard', 'System'],
      standardValuesExclusive: true,
      category: 'Appearance',
    })],
    events: [],
  });

  const select = findPropRow(h, 'FlatStyle').querySelector('select');
  ok(!!select, 'an exclusive TypeConverter list renders as the VS-style closed dropdown');
  eq(Array.from(select.options).map((option: any) => [option.value, option.textContent]), [
    ['Flat', 'Flat'],
    ['Popup', 'Popup'],
    ['Standard', 'Standard'],
    ['System', 'System'],
  ], 'dropdown value/display pairs preserve the exact engine order');
  eq(select.value, 'Standard', 'the current invariant value is selected');
  h.resetPosted();
  select.dispatchEvent(new h.window.FocusEvent('focus'));
  select.dispatchEvent(new h.window.MouseEvent('mousedown', { bubbles: true }));
  select.dispatchEvent(new h.window.MouseEvent('click', { bubbles: true }));
  eq(only(h.posted, 'edit'), [], 'opening/focusing the dropdown is inspection-only');
  h.destroy();
});

test('V2-FND-001-S037: categorized property grid and search share the same non-mutating property set', () => {
  const h = loadPanel();
  setupComponent(h, {
    id: 'button1',
    name: 'button1',
    type: 'System.Windows.Forms.Button',
    properties: [
      prop('Zeta', { category: 'Layout' }),
      prop('Alpha', { category: 'Appearance' }),
      prop('Beta', { category: 'Layout' }),
    ],
    events: [],
  });
  const names = () => (Array.from(h.el('props').querySelectorAll('tr')) as any[])
    .map((row) => row.querySelector('td.name'))
    .filter(Boolean)
    .map((cell) => cell.textContent.replace(/^[▾▸]\s*/, '').trim());

  ok(h.el('props').querySelectorAll('td.cat').length >= 2, 'categorized mode renders category groups');
  h.click(h.el('sortAlpha'));
  eq(names(), ['Alpha', 'Beta', 'Zeta'], 'alphabetical mode orders the flat property list by name');

  h.el('search').value = 'ta';
  h.el('search').dispatchEvent(new h.window.Event('input', { bubbles: true }));
  eq(names(), ['Beta', 'Zeta'], 'alphabetical mode applies the property search');
  h.el('search').focus();
  h.resetPosted();
  const moved = h.key('keydown', { key: 'ArrowDown' }, h.el('search'));
  ok(moved.defaultPrevented, 'ArrowDown from search moves into the filtered property results');
  ok(h.document.activeElement !== h.el('search'), 'keyboard navigation leaves the search input');
  eq(h.el('propDesc').querySelector('.pdName').textContent, 'Beta', 'keyboard focus selects the first filtered property row');
  eq(h.posted.length, 0, 'keyboard search navigation is read-only and posts no host mutation');
  h.click(h.el('sortCat'));
  eq(names().slice().sort(), ['Beta', 'Zeta'], 'categorized mode applies the identical search predicate');
  h.destroy();
});

test('V2-FND-001-S040: keyboard property search filters live rows and focuses the first result without mutation', () => {
  const h = loadPanel();
  setupComponent(h, {
    id: 'button1',
    name: 'button1',
    type: 'System.Windows.Forms.Button',
    properties: [
      prop('Text', { type: 'System.String', value: 'Move me', category: 'Appearance' }),
      prop('FlatStyle', {
        type: 'System.Windows.Forms.FlatStyle',
        value: 'Standard',
        isEnum: true,
        standardValues: ['Flat', 'Popup', 'Standard', 'System'],
        standardValuesExclusive: true,
        category: 'Appearance',
      }),
      prop('Location', { type: 'System.Drawing.Point', value: '12, 12', category: 'Layout' }),
    ],
    events: [],
  });

  const search = h.el('search');
  search.focus();
  search.value = 'flatstyle';
  search.dispatchEvent(new h.window.InputEvent('input', { bubbles: true, data: 'flatstyle', inputType: 'insertText' }));
  const visibleNames = (Array.from(h.el('props').querySelectorAll('td.name')) as any[])
    .map((cell) => cell.textContent.trim());
  eq(visibleNames, ['FlatStyle'], 'keyboard search leaves only the matching live property row');
  h.resetPosted();
  const moved = h.key('keydown', { key: 'ArrowDown' }, search);
  ok(moved.defaultPrevented, 'ArrowDown is consumed after focus moves to the first filtered result');
  const active = h.document.activeElement as any;
  eq([active?.tagName, active?.value], ['SELECT', 'Standard'],
    'focus order enters the filtered FlatStyle closed-list editor with its current value');
  eq(h.el('propDesc').querySelector('.pdName').textContent, 'FlatStyle',
    'keyboard focus updates the Properties description pane');
  eq(h.posted, [], 'typing, filtering, and keyboard result navigation post no host mutation');
  h.destroy();
});

test('property search clear button and Escape restore the full list, keep focus and post nothing', () => {
  const h = loadPanel();
  setupComponent(h, {
    id: 'button1',
    name: 'button1',
    type: 'System.Windows.Forms.Button',
    properties: [
      prop('Text', { type: 'System.String', value: 'Move me', category: 'Appearance' }),
      prop('Tag', { type: 'System.Object', value: '', category: 'Data' }),
    ],
    events: [{ name: 'Click', type: 'System.EventHandler', category: 'Action', handler: null }],
  });
  const search = h.el('search');
  const clear = h.el('searchClear');
  const names = (pane: string) => (Array.from(h.el(pane).querySelectorAll('td.name')) as any[])
    .map((cell) => cell.textContent.trim());
  const type = (text: string) => {
    search.value = text;
    search.dispatchEvent(new h.window.InputEvent('input', { bubbles: true, data: text, inputType: 'insertText' }));
  };
  h.resetPosted();
  eq(clear.hidden, true, 'no clear button while the search box is empty');

  search.focus();
  type('tex');
  eq(names('props'), ['Text'], 'the search filters the list');
  eq(clear.hidden, false, 'the clear button appears once there is text to clear');
  h.click(clear);
  eq([search.value, clear.hidden], ['', true], 'clicking it empties the box and hides itself');
  eq(names('props').slice().sort(), ['Tag', 'Text'], 'and restores the full list');
  eq(h.document.activeElement, search, 'focus returns to the search box');

  type('tag');
  const esc = h.key('keydown', { key: 'Escape' }, search);
  ok(esc.defaultPrevented, 'Escape clears a non-empty search');
  eq([search.value, names('props').length], ['', 2], 'Escape restores the full list too');
  const idle = h.key('keydown', { key: 'Escape' }, search);
  ok(!idle.defaultPrevented, 'Escape on an empty box is left to the rest of the page');
  eq(h.posted, [], 'searching and clearing properties post no host message');

  h.click(h.el('tabEvents'));
  h.resetPosted(); // opening the Events tab lists handler candidates — that is the tab, not the search
  type('zzz');
  eq(names('events'), [], 'the same search filters the Events tab');
  h.click(clear);
  eq(names('events'), ['Click'], 'and the clear button restores it');
  eq(h.posted, [], 'searching and clearing events post no host message');
  h.destroy();
});

test('V2-FND-001-S039: property reset menu posts resetProperty for explicit values and disables default rows', () => {
  const h = loadPanel();
  setupComponent(h, {
    id: 'button1',
    name: 'button1',
    type: 'System.Windows.Forms.Button',
    properties: [
      prop('Text', { value: 'hi', sourceExplicit: true, isDefault: false, category: 'Appearance' }),
      prop('Tag', { value: '', sourceExplicit: false, isDefault: true, category: 'Data' }),
    ],
    events: [],
  });
  // source-explicit → enabled Reset that posts
  h.mouse('contextmenu', { clientX: 5, clientY: 5 }, findPropRow(h, 'Text').querySelector('td.name'));
  const reset = h.el('tbMenu').querySelector('.mi');
  ok(!!reset && reset.className.indexOf('disabled') < 0, 'Reset enabled for a source-explicit property');
  h.click(reset);
  eq(only(h.posted, 'resetProperty').length, 1, 'Reset posts resetProperty');
  eq(h.posted[0].prop, 'Text', 'resets the right property');
  // a property already at its default → Reset greyed, no message
  h.resetPosted();
  h.mouse('contextmenu', { clientX: 5, clientY: 5 }, findPropRow(h, 'Tag').querySelector('td.name'));
  const reset2 = h.el('tbMenu').querySelector('.mi');
  ok(reset2.className.indexOf('disabled') >= 0, 'Reset disabled for a default property');
  h.click(reset2);
  eq(only(h.posted, 'resetProperty').length, 0, 'a disabled Reset posts nothing');
  h.destroy();
});

test('V2-FND-001-S042: expanded Padding subproperty edit preserves the other subvalues in one bounded edit intent', () => {
  const h = loadPanel();
  setupComponent(h, {
    id: 'button1',
    name: 'button1',
    type: 'System.Windows.Forms.Button',
    properties: [
      prop('Padding', {
        type: 'System.Windows.Forms.Padding',
        value: '3, 4, 5, 6',
        sourceExplicit: true,
        isDefault: false,
        category: 'Layout',
      }),
    ],
    events: [],
  });

  h.click(findPropRow(h, 'Padding').querySelector('.tw'));
  const leftRow = (Array.from(h.el('props').querySelectorAll('tr')) as any[])
    .find((row) => (row.querySelector('td.name.sub')?.textContent || '').trim() === 'panel.field.left');
  ok(!!leftRow, 'the Left subproperty row is rendered when Padding is expanded');
  const input = leftRow.querySelector('input');
  eq(input.value, '3', 'the Left editor starts from the first Padding component');
  input.value = '8';
  input.dispatchEvent(new h.window.Event('change', { bubbles: true }));

  const edits = only(h.posted, 'edit');
  eq(edits.length, 1, 'one Padding edit intent is posted');
  eq([edits[0].id, edits[0].prop, edits[0].propType, edits[0].value],
    ['button1', 'Padding', 'System.Windows.Forms.Padding', '8, 4, 5, 6'],
    'only the requested subvalue changes while the other Padding components are preserved');
  h.destroy();
});

test('V2-FND-001-S037: non-default rows get the set class and ambient/noise props never do', () => {
  const h = loadPanel();
  setupComponent(h, {
    id: 'x',
    name: 'x',
    type: 'System.Windows.Forms.Button',
    properties: [
      prop('Text', { sourceExplicit: true, isDefault: false, category: 'A' }),
      prop('BackColor', { type: 'System.Drawing.Color', value: 'Red', sourceExplicit: false, isDefault: false, category: 'A' }),
      prop('TabIndex', { type: 'System.Int32', value: '3', sourceExplicit: false, isDefault: false, category: 'B' }),
      prop('Tag', { sourceExplicit: false, isDefault: true, category: 'B' }),
    ],
    events: [],
  });
  ok(hasSet(h, 'Text'), 'sourceExplicit → bold');
  ok(hasSet(h, 'BackColor'), 'isDefault=false → bold');
  ok(!hasSet(h, 'TabIndex'), 'TabIndex is in the ambient noise set → never bold even when isDefault=false');
  ok(!hasSet(h, 'Tag'), 'a default property is not bold');
  h.destroy();
});

test('V2-FND-001-S037: selecting a property row shows its name and description', () => {
  const h = loadPanel();
  setupComponent(h, {
    id: 'x',
    name: 'btn',
    type: 'System.Windows.Forms.Button',
    properties: [prop('Text', { value: 'hi', sourceExplicit: true, isDefault: false, description: 'The caption of the control.', category: 'A' })],
    events: [],
  });
  h.mouse('mousedown', {}, findPropRow(h, 'Text'));
  eq(h.el('propDesc').querySelector('.pdName').textContent, 'Text', 'description pane shows the property name');
  ok(
    (h.el('propDesc').querySelector('.pdText').textContent || '').indexOf('The caption of the control.') >= 0,
    'description pane shows the DescriptionAttribute text',
  );
  h.destroy();
});

test('V2-FND-001-S043: converter timeout diagnostic is surfaced without offering a dropdown or mutation', () => {
  const h = loadPanel();
  setupComponent(h, {
    id: 'vendor1',
    name: 'vendor1',
    type: 'FakeVendor.SlowControl',
    properties: [prop('Mode', {
      value: 'Alpha',
      category: 'Behavior',
      metadataDiagnosticCode: 'CONVERTER_TIMEOUT',
      standardValues: null,
      standardValuesExclusive: false,
    })],
    events: [],
  });

  const row = findPropRow(h, 'Mode');
  eq(row.getAttribute('data-diagnostic-code'), 'CONVERTER_TIMEOUT', 'row carries the stable converter diagnostic');
  ok(!row.querySelector('select,datalist'), 'timed-out converter metadata cannot create a dropdown');
  h.mouse('mousedown', {}, row);
  ok((h.el('propDesc').querySelector('.pdText').textContent || '').indexOf('CONVERTER_TIMEOUT') >= 0,
    'the visible description pane surfaces the timeout diagnostic');
  eq(h.posted.length, 0, 'showing the timeout diagnostic performs no mutation');
  h.destroy();
});

test('panel events tab: switching to Events posts listHandlers once and swaps the pane', () => {
  const h = loadPanel();
  setupComponent(h, {
    id: 'btn',
    name: 'btn',
    type: 'System.Windows.Forms.Button',
    properties: [],
    events: [{ name: 'Click', type: 'System.EventHandler', handler: '', category: 'Action' }],
  });
  h.click(h.el('tabEvents'));
  const lh = only(h.posted, 'listHandlers');
  eq(lh.length, 1, 'listHandlers posted on first Events view');
  eq(lh[0].id, 'btn', 'for the current component');
  ok(h.el('events').style.display !== 'none', 'events pane shown');
  eq(h.el('props').style.display, 'none', 'properties pane hidden');
  h.destroy();
});

test('panel collection editor: the "…" button posts listCollection', () => {
  const h = loadPanel();
  setupComponent(h, {
    id: 'lb',
    name: 'listBox1',
    type: 'System.Windows.Forms.ListBox',
    properties: [
      prop('Items', {
        type: 'System.Windows.Forms.ListBox.ObjectCollection',
        value: '(Collection)',
        isCollection: true,
        collectionItemType: 'System.String',
        category: 'Data',
      }),
    ],
    events: [],
  });
  const btn = findPropRow(h, 'Items').querySelector('button.collectionBtn');
  ok(!!btn, 'the "…" collection button is rendered');
  h.click(btn);
  const lc = only(h.posted, 'listCollection');
  eq(lc.length, 1, 'listCollection posted');
  eq([lc[0].id, lc[0].prop], ['lb', 'Items'], 'targets the control + property');
  h.destroy();
});

test('panel generic IList editor: routes the metadata item type through list + one popup commit', () => {
  const h = loadPanel();
  setupComponent(h, {
    id: 'settings1', name: 'settings1', type: 'Acme.SettingsControl',
    properties: [prop('Thresholds', {
      type: 'System.Collections.Generic.IList`1[[System.Int32]]', value: '(Collection)',
      isCollection: true, genericCollection: true, collectionItemType: 'System.Int32', category: 'Data',
    })],
    events: [],
  });
  const btn = findPropRow(h, 'Thresholds').querySelector('button.genericListBtn');
  ok(!!btn, 'generic IList metadata renders its dedicated ellipsis action');
  h.click(btn);
  const list = only(h.posted, 'listGenericList');
  eq(list.length, 1, 'one generic list read is posted');
  eq([list[0].id, list[0].prop, list[0].itemType], ['settings1', 'Thresholds', 'System.Int32'], 'the metadata item type is carried to the host');
  h.resetPosted();
  h.send({ type: 'genericListItems', id: 'settings1', prop: 'Thresholds', itemType: 'System.Int32', ok: true, items: ['1', '2'], reason: '' });
  const popup = h.document.querySelector('.collectionPop') as any;
  ok(!!popup, 'the line editor opens after the matching host reply');
  ok(/Int32/.test(popup.querySelector('.collectionTitle').textContent || ''), 'the popup title discloses the item type');
  const ta = popup.querySelector('textarea') as any;
  ta.value = '3\n5';
  h.click(popup.querySelector('button.collectionOk'));
  const set = only(h.posted, 'setGenericList');
  eq(set.length, 1, 'OK posts exactly one generic collection edit');
  eq([set[0].id, set[0].prop, set[0].itemType], ['settings1', 'Thresholds', 'System.Int32'], 'the write retains the exact metadata item type');
  eq(set[0].items, ['3', '5'], 'the line editor commits invariant item strings');
  h.destroy();
});

test('panel real CollectionEditor: explicit framework editor metadata bypasses the textarea and posts one isolated-worker intent', () => {
  const h = loadPanel();
  setupComponent(h, {
    id: 'settings1', name: 'settings1', type: 'Demo.SettingsControl',
    properties: [prop('Thresholds', {
      type: 'System.Collections.Generic.IList`1[[System.Int32]]',
      value: null,
      isCollection: true,
      genericCollection: true,
      collectionItemType: 'System.Int32',
      uiTypeEditor: 'System.ComponentModel.Design.CollectionEditor',
      category: 'Data',
    })],
    events: [],
  });

  h.click(findPropRow(h, 'Thresholds').querySelector('button.genericListBtn'));

  eq(only(h.posted, 'uiCollectionEditor'), [{
    type: 'uiCollectionEditor', id: 'settings1', prop: 'Thresholds', itemType: 'System.Int32',
    editorType: 'System.ComponentModel.Design.CollectionEditor',
  }], 'the exact [Editor] metadata requests the host-owned isolated framework CollectionEditor');
  eq(only(h.posted, 'listGenericList').length, 0, 'the old line-based approximation is not opened for a real CollectionEditor property');
  ok(!h.document.querySelector('.collectionPop'), 'no webview textarea masquerades as the framework CollectionEditor');
  h.destroy();
});

test('S071 panel vendor CollectionEditor: certified metadata uses the same VS-style ellipsis ingress without a textarea surrogate', () => {
  const h = loadPanel();
  setupComponent(h, {
    id: 'vendorEdit1', name: 'vendorEdit1', type: 'FakeVendor.VendorEdit',
    properties: [prop('Thresholds', {
      type: 'System.Collections.Generic.IList`1[[System.Int32]]',
      value: null,
      isCollection: true,
      genericCollection: true,
      collectionItemType: 'System.Int32',
      uiTypeEditor: 'FakeVendor.VendorThresholdsEditor',
      uiTypeEditorAssemblyPath: 'C:\\fixtures\\FakeVendor.dll',
      uiTypeEditorAssemblySha256: 'a'.repeat(64),
      uiTypeEditorCertificationId: 'repo.fakevendor.thresholds.v1',
      category: 'Data',
    })],
    events: [],
  });

  h.click(findPropRow(h, 'Thresholds').querySelector('button.genericListBtn'));

  eq(only(h.posted, 'uiCollectionEditor'), [{
    type: 'uiCollectionEditor', id: 'vendorEdit1', prop: 'Thresholds', itemType: 'System.Int32',
    editorType: 'FakeVendor.VendorThresholdsEditor',
  }], 'the certified vendor metadata requests the host-owned isolated editor');
  eq(only(h.posted, 'listGenericList').length, 0,
    'the generic textarea does not replace a certified vendor collection editor');
  ok(!h.document.querySelector('.collectionPop'), 'the certified vendor path does not open the webview line editor');
  h.destroy();
});

test('daily loop 1.9: the (Name) design row is editable and tagged for the source rename route', () => {
  const h = loadPanel();
  setupComponent(h, {
    id: 'button1',
    name: 'button1',
    type: 'System.Windows.Forms.Button',
    properties: [prop('(Name)', { value: 'button1', category: 'Design', designTime: true })],
    events: [],
  });
  const input = findPropRow(h, '(Name)').querySelector('input');
  ok(!!input, '(Name) renders as an editable string row');
  input.value = 'saveButton';
  input.dispatchEvent(new h.window.Event('change', { bubbles: true }));
  const edit = only(h.posted, 'edit')[0];
  eq([edit.id, edit.prop, edit.value, edit.designTime], ['button1', '(Name)', 'saveButton', true],
    '(Name) commits through the design-time source route, not SetProperty');
  h.destroy();
});

test('V2-FND-001-S044: expandable TypeConverter metadata is bounded read-only rows with truncation disclosure', () => {
  const h = loadPanel();
  setupComponent(h, {
    id: 'vendor1', name: 'vendor1', type: 'Acme.VendorControl',
    properties: [prop('Options', {
      type: 'Acme.Options', value: 'Acme.Options', category: 'Vendor',
      properties: [{
        name: 'Appearance', propertyPath: 'Options.Appearance', type: 'Acme.AppearanceOptions', value: 'Appearance',
        readOnly: false, sourceEditable: true, category: 'Vendor', description: 'Appearance metadata',
        properties: [{
          name: 'CornerRadius', propertyPath: 'Options.Appearance.CornerRadius', type: 'System.Int32', value: '6',
          readOnly: false, sourceEditable: true, category: 'Layout', description: 'Rounded corner radius',
          properties: [], propertiesTruncated: true,
        }], propertiesTruncated: false,
      }],
      propertiesTruncated: true,
    })],
    events: [],
  });
  h.click(findPropRow(h, 'Options').querySelector('.tw'));
  const nested = Array.from(h.el('props').querySelectorAll('tr.expandableMeta')) as any[];
  ok(nested.some((r) => r.getAttribute('data-property-path') === 'Options.Appearance'), 'first nested property preserves propertyPath');
  const radius = nested.find((r) => r.getAttribute('data-property-path') === 'Options.Appearance.CornerRadius');
  ok(!!radius, 'recursive metadata renders the second level');
  eq(radius.querySelector('td.ro').textContent, '6', 'nested invariant value is displayed');
  ok(/Layout/.test(radius.querySelector('td.name').title || '') && /Rounded corner radius/.test(radius.querySelector('td.name').title || ''), 'category and description remain available');
  ok(nested.filter((r) => r.className.indexOf('expandableTruncated') >= 0).length >= 2, 'root and nested truncation are both disclosed');
  ok(!nested.some((r) => r.querySelector('input,select,textarea,button')), 'sourceEditable metadata never advertises a nested write action');
  h.destroy();
});

/** A DevExpress-style button whose ImageOptions rows carry the engine's nested-edit capability. */
function nestedImageOptionsComponent(over: Record<string, any> = {}, propOver: Record<string, any> = {}): any {
  return {
    id: 'btnInsert', name: 'btnInsert', type: 'Vendor.SimpleButton',
    properties: [prop('ImageOptions', {
      type: 'Vendor.SimpleButtonImageOptions', value: 'Vendor.SimpleButtonImageOptions', category: 'Appearance', readOnly: true,
      properties: [
        { name: 'Location', propertyPath: 'ImageOptions.Location', type: 'Vendor.ImageLocation', value: 'Default',
          readOnly: false, sourceEditable: false, isEnum: true, nestedEditable: true, category: 'Appearance',
          standardValues: ['Default', 'MiddleLeft', 'MiddleCenter', 'TopCenter'], standardValuesExclusive: true },
        { name: 'AllowGlyphSkinning', propertyPath: 'ImageOptions.AllowGlyphSkinning', type: 'System.Boolean', value: 'False',
          readOnly: false, sourceEditable: false, nestedEditable: true, category: 'Appearance',
          standardValues: ['False', 'True'], standardValuesExclusive: true },
        { name: 'ImageToTextIndent', propertyPath: 'ImageOptions.ImageToTextIndent', type: 'System.Int32', value: '4',
          readOnly: false, sourceEditable: false, nestedEditable: true, category: 'Appearance' },
        { name: 'SvgImageSize', propertyPath: 'ImageOptions.SvgImageSize', type: 'System.Drawing.Size', value: '0, 0',
          readOnly: false, sourceEditable: true, nestedEditable: false, category: 'Appearance' },
      ],
      ...propOver,
    })],
    events: [],
    ...over,
  };
}

test('nested property rows the engine marks editable get the top-level editors and post one editNested', () => {
  const h = loadPanel();
  setupComponent(h, nestedImageOptionsComponent());
  h.click(findPropRow(h, 'ImageOptions').querySelector('.tw'));
  const row = (path: string) => (Array.from(h.el('props').querySelectorAll('tr.expandableMeta')) as any[])
    .find((r) => r.getAttribute('data-property-path') === path);

  const location = row('ImageOptions.Location').querySelector('select');
  ok(!!location, 'a nested enum row renders a closed <select> (the DevExpress ImageOptions.Location case)');
  eq(Array.from(location.options).map((o: any) => o.value), ['Default', 'MiddleLeft', 'MiddleCenter', 'TopCenter'],
    'the select offers exactly the engine standard values');
  eq(location.value, 'Default', 'the current value is selected');
  h.resetPosted();
  location.value = 'MiddleLeft';
  location.dispatchEvent(new h.window.Event('change', { bubbles: true }));
  eq(only(h.posted, 'editNested').map((m: any) => [m.id, m.propertyPath, m.value]),
    [['btnInsert', 'ImageOptions.Location', 'MiddleLeft']], 'one nested edit carries the owner id, the full path and the value');
  eq(only(h.posted, 'edit').length, 0, 'a nested row never posts an ordinary top-level edit');

  ok(!!row('ImageOptions.AllowGlyphSkinning').querySelector('select'), 'a nested bool row is a True/False select');
  const indent = row('ImageOptions.ImageToTextIndent').querySelector('input');
  ok(!!indent, 'a nested number row is a text box');
  h.resetPosted();
  indent.value = '8';
  indent.dispatchEvent(new h.window.Event('change', { bubbles: true }));
  eq(only(h.posted, 'editNested')[0]?.propertyPath, 'ImageOptions.ImageToTextIndent', 'the number commits through the nested route');
  ok(!row('ImageOptions.SvgImageSize').querySelector('input,select'), 'a row without the capability stays read-only text');
  h.destroy();
});

test('nested editors are withheld where the nested route does not apply (inherited, multi-selection)', () => {
  for (const [label, component] of [
    ['inherited component', nestedImageOptionsComponent({ ownership: 'inherited', editable: false })],
    ['multi-selection', nestedImageOptionsComponent({}, { multi: true })],
  ] as const) {
    const h = loadPanel();
    setupComponent(h, component);
    const twisty = findPropRow(h, 'ImageOptions').querySelector('.tw');
    if (twisty) h.click(twisty);
    ok(!(Array.from(h.el('props').querySelectorAll('tr.expandableMeta')) as any[]).some((r) => r.querySelector('input,select')),
      `no nested editor on a ${label}`);
    h.destroy();
  }
});

test('V2-FND-001-S045 and V2-FND-001-S046: UITypeEditor metadata adds one accessible ellipsis action with the exact editor type', () => {
  const h = loadPanel();
  setupComponent(h, {
    id: 'label1', name: 'label1', type: 'System.Windows.Forms.Label',
    properties: [prop('Font', {
      type: 'System.Drawing.Font', value: 'Segoe UI, 9pt', category: 'Appearance',
      uiTypeEditor: 'System.Drawing.Design.FontEditor',
    })],
    events: [],
  });
  const btn = findPropRow(h, 'Font').querySelector('button.uiTypeEditorBtn');
  ok(!!btn, 'the existing Font value editor gains a modal ellipsis action');
  ok(/Edit Font/.test(btn.getAttribute('aria-label') || ''), 'the modal action has an accessible property label');
  h.click(btn);
  const posts = only(h.posted, 'uiTypeEditor');
  eq(posts.length, 1, 'one modal editor request is posted');
  eq([posts[0].id, posts[0].prop, posts[0].propType, posts[0].editorType],
    ['label1', 'Font', 'System.Drawing.Font', 'System.Drawing.Design.FontEditor'], 'the request carries current property metadata');
  h.destroy();
});

test('panel ownership: editable=false suppresses scalar, collection, modal, reset, and event creation actions', () => {
  const h = loadPanel();
  setupComponent(h, {
    id: 'baseButton', name: 'baseButton', type: 'System.Windows.Forms.Button', editable: false,
    readOnlyReason: 'Declared by the base form.',
    properties: [
      prop('Text', { value: 'Base', sourceExplicit: true, category: 'Appearance' }),
      prop('Font', { type: 'System.Drawing.Font', value: 'Segoe UI, 9pt', uiTypeEditor: 'System.Drawing.Design.FontEditor', category: 'Appearance' }),
      prop('Values', { type: 'System.Collections.IList', isCollection: true, genericCollection: true, collectionItemType: 'System.Int32', value: '(Collection)', category: 'Data' }),
    ],
    events: [{ name: 'Click', type: 'System.EventHandler', handler: '', category: 'Action' }],
  });
  ok(!!findPropRow(h, 'Text').querySelector('td.ro') && !findPropRow(h, 'Text').querySelector('input'), 'scalar property is display-only');
  ok(!findPropRow(h, 'Font').querySelector('button.uiTypeEditorBtn'), 'modal property editor is suppressed');
  ok(!findPropRow(h, 'Values').querySelector('button.collectionBtn'), 'collection editor is suppressed');
  h.mouse('contextmenu', { clientX: 5, clientY: 5 }, findPropRow(h, 'Text').querySelector('td.name'));
  const reset = h.el('tbMenu').querySelector('.mi');
  ok(reset.className.indexOf('disabled') >= 0, 'Reset is disabled for a read-only component');
  h.click(h.el('tabEvents'));
  ok(!h.el('events').querySelector('input'), 'event creation/wiring input is suppressed');
  h.mouse('dblclick', {}, h.el('events').querySelector('td.name'));
  eq(only(h.posted, 'createHandler').length, 0, 'double-click cannot create an event handler');
  h.destroy();
});

test('panel visual inheritance: one engine-authorized override row is editable without widening component actions', () => {
  const h = loadPanel();
  setupComponent(h, {
    id: 'baseButton', name: 'baseButton', type: 'System.Windows.Forms.Button',
    ownership: 'inherited', editable: false, inheritedOverrideEditable: true, baseIdentityToken: 'sha256:BASE',
    readOnlyReason: 'Structural edits remain read-only.',
    properties: [
      prop('Text', { value: 'Base', sourceExplicit: true, category: 'Appearance',
        inheritedOverrideEditable: true, inheritedOverrideResettable: true }),
      prop('Location', { type: 'System.Drawing.Point', value: '8, 8', sourceExplicit: true,
        readOnly: true, inheritedOverrideEditable: false, inheritedOverrideResettable: true, category: 'Layout' }),
      prop('Font', { type: 'System.Drawing.Font', value: 'Segoe UI, 9pt', readOnly: true,
        uiTypeEditor: 'System.Drawing.Design.FontEditor', category: 'Appearance' }),
      prop('Values', { type: 'System.Collections.IList', isCollection: true, genericCollection: true,
        collectionItemType: 'System.Int32', value: '(Collection)', readOnly: true, category: 'Data' }),
    ],
    events: [{ name: 'Click', type: 'System.EventHandler', handler: '', category: 'Action' }],
  });

  const text = findPropRow(h, 'Text');
  const input = text.querySelector('input');
  ok(!!input, 'the single inherited override row renders an editor');
  input.value = 'Derived';
  input.dispatchEvent(new h.window.Event('change', { bubbles: true }));
  eq(only(h.posted, 'edit').map((m) => [m.id, m.prop, m.value]),
    [['baseButton', 'Text', 'Derived']], 'the row uses the ordinary untrusted edit message; host metadata authorizes it');
  ok(!findPropRow(h, 'Font').querySelector('button.uiTypeEditorBtn'), 'modal editors remain suppressed');
  ok(!findPropRow(h, 'Values').querySelector('button.collectionBtn'), 'collection editors remain suppressed');
  h.mouse('contextmenu', { clientX: 5, clientY: 5 }, text.querySelector('td.name'));
  const resetText = h.el('tbMenu').querySelector('.mi');
  ok(resetText.className.indexOf('disabled') < 0, 'a source-explicit inherited override can be reset');
  h.click(resetText);
  eq(only(h.posted, 'resetProperty').map((m) => [m.id, m.prop]),
    [['baseButton', 'Text']], 'Reset routes the inherited row to host-side token validation');
  h.mouse('contextmenu', { clientX: 5, clientY: 5 }, findPropRow(h, 'Location').querySelector('td.name'));
  ok(h.el('tbMenu').querySelector('.mi').className.indexOf('disabled') < 0,
    'a layout-gated inherited geometry write can still remove its existing derived override');
  h.click(h.el('tabEvents'));
  ok(!h.el('events').querySelector('input'), 'event wiring remains suppressed');
  h.destroy();
});

test('panel DataBindings editor (1.2): lists canonical bindings and posts the edited binding model', () => {
  const h = loadPanel();
  setupComponent(h, {
    id: 'nameTextBox',
    name: 'nameTextBox',
    type: 'System.Windows.Forms.TextBox',
    properties: [
      prop('DataBindings', {
        type: 'System.Windows.Forms.ControlBindingsCollection',
        value: '(Bindings)',
        isCollection: true,
        collectionItemType: 'System.Windows.Forms.Binding',
        category: 'Data',
      }),
    ],
    events: [],
  });
  const btn = findPropRow(h, 'DataBindings').querySelector('button.collectionBtn');
  ok(!!btn, 'DataBindings renders the dedicated "…" editor');
  // Assert on the GLYPH, not just the element: selecting by CSS class alone let v1.2.0 ship a CP1251 round trip that
  // turned this button's ellipsis into three garbage characters. `npm run mojibake:scan` is the general gate; this
  // pins the one glyph the user sees first.
  eq(btn.textContent, '…', 'the bindings editor button carries a real ellipsis, not a double-encoded one');
  h.click(btn);
  eq(only(h.posted, 'listBindings').map((m) => m.id), ['nameTextBox'], 'the editor requests bindings for the selected control');

  h.resetPosted();
  h.send({
    type: 'bindingItems',
    id: 'nameTextBox',
    ok: true,
    reason: '',
    bindings: [{
      propertyName: 'Text',
      dataSourceId: 'customerBindingSource',
      dataMember: 'Name',
      formattingEnabled: true,
      updateMode: 'OnPropertyChanged',
      formatString: '',
    }],
    sources: [{ id: 'customerBindingSource', typeName: 'System.Windows.Forms.BindingSource' }],
  });
  const popup = h.document.querySelector('.bindingsPop');
  ok(!!popup, 'the host reply opens the dedicated bindings popup');
  const textInputs = popup.querySelectorAll('.bindingRow input[type="text"]');
  eq(textInputs.length, 3, 'target property, data member and format editors are rendered');
  textInputs[2].value = 'N2';
  textInputs[2].dispatchEvent(new h.window.Event('input', { bubbles: true }));
  h.click(popup.querySelector('.collectionOk'));
  const set = only(h.posted, 'setBindings');
  eq(set.length, 1, 'OK posts setBindings');
  eq(
    [set[0].id, set[0].bindings[0].propertyName, set[0].bindings[0].dataSourceId, set[0].bindings[0].formatString],
    ['nameTextBox', 'Text', 'customerBindingSource', 'N2'],
    'the complete edited binding model is preserved',
  );
  h.destroy();
});

test('panel DataSource editor (1.2): switches from component to object type and posts setDataSource', () => {
  const h = loadPanel();
  setupComponent(h, {
    id: 'customerBindingSource',
    name: 'customerBindingSource',
    type: 'System.Windows.Forms.BindingSource',
    properties: [
      prop('DataSource', {
        type: 'System.Object',
        value: 'otherBindingSource',
        isDataSource: true,
        sourceExplicit: true,
        isDefault: false,
        category: 'Data',
      }),
    ],
    events: [],
  });
  const btn = findPropRow(h, 'DataSource').querySelector('button.collectionBtn');
  ok(!!btn, 'DataSource renders the dedicated chooser');
  h.click(btn);
  eq(only(h.posted, 'getDataSource').map((m) => m.id), ['customerBindingSource'], 'the chooser requests the current source model');

  h.resetPosted();
  h.send({
    type: 'dataSourceInfo',
    id: 'customerBindingSource',
    ok: true,
    reason: '',
    kind: 'component',
    value: 'otherBindingSource',
    components: [{ id: 'otherBindingSource', typeName: 'System.Windows.Forms.BindingSource' }],
  });
  const popup = h.document.querySelector('.dataSourcePop');
  ok(!!popup, 'the host reply opens the DataSource popup');
  const selects = popup.querySelectorAll('.dataSourceBody select');
  const typeInput = popup.querySelector('.dataSourceBody input');
  selects[0].value = 'type';
  selects[0].dispatchEvent(new h.window.Event('change', { bubbles: true }));
  typeInput.value = 'Demo.Customer';
  h.click(popup.querySelector('.collectionOk'));
  const set = only(h.posted, 'setDataSource');
  eq(set.length, 1, 'OK posts setDataSource');
  eq([set[0].id, set[0].kind, set[0].value], ['customerBindingSource', 'type', 'Demo.Customer'], 'the object-type choice is carried exactly');
  h.destroy();
});

test('panel DataSource chooser (1.2): with no compatible component on the form, "Component" is not offered — it used to post an empty value the engine could only refuse', () => {
  const h = loadPanel();
  setupComponent(h, {
    id: 'customerBindingSource',
    name: 'customerBindingSource',
    type: 'System.Windows.Forms.BindingSource',
    properties: [
      prop('DataSource', {
        type: 'System.Object',
        value: '',
        isDataSource: true,
        sourceExplicit: true,
        isDefault: false,
        category: 'Data',
      }),
    ],
    events: [],
  });
  h.click(findPropRow(h, 'DataSource').querySelector('button.collectionBtn'));
  h.resetPosted();
  h.send({
    type: 'dataSourceInfo',
    id: 'customerBindingSource',
    ok: true,
    reason: '',
    kind: 'none',
    value: '',
    components: [],            // the only BindingSource on the form is the selected component itself
  });
  const popup = h.document.querySelector('.dataSourcePop');
  ok(!!popup, 'the chooser still opens');
  const kinds = Array.from(popup.querySelectorAll('.dataSourceBody select')[0].options).map((o) => (o as { value: string }).value);
  eq(kinds, ['none', 'type'], 'only the choices that can produce a valid edit are offered');
  h.destroy();
});

test('panel common extender editor (1.2): an extender pseudo-property posts setExtender with provider metadata', () => {
  const h = loadPanel();
  setupComponent(h, {
    id: 'nameTextBox',
    name: 'nameTextBox',
    type: 'System.Windows.Forms.TextBox',
    properties: [
      prop('ToolTip on toolTip1', {
        type: 'System.String',
        value: 'Customer name',
        extenderProvider: 'toolTip1',
        extenderProperty: 'ToolTip',
        sourceExplicit: true,
        isDefault: false,
        category: 'Extenders',
      }),
    ],
    events: [],
  });
  const input = findPropRow(h, 'ToolTip on toolTip1').querySelector('input');
  ok(!!input, 'the injected extender property is editable like a scalar');
  input.value = 'Account name';
  input.dispatchEvent(new h.window.Event('change', { bubbles: true }));
  const set = only(h.posted, 'setExtender');
  eq(set.length, 1, 'one setExtender message is posted');
  eq(
    [set[0].id, set[0].providerId, set[0].extenderProperty, set[0].propType, set[0].value],
    ['nameTextBox', 'toolTip1', 'ToolTip', 'System.String', 'Account name'],
    'the target, provider, property, type and value are all retained',
  );
  h.destroy();
});

test('panel cursor editor (Tier 4): a Cursor property renders an editable dropdown; picking a value posts an edit', () => {
  const h = loadPanel();
  setupComponent(h, {
    id: 'nb',
    name: 'notesBox',
    type: 'System.Windows.Forms.TextBox',
    properties: [
      prop('Cursor', {
        type: 'System.Windows.Forms.Cursor',
        value: 'Default',
        standardValues: ['Default', 'Hand', 'Cross'],
        standardValuesExclusive: false,
        sourceExplicit: false,
        isDefault: true,
        category: 'Appearance',
      }),
    ],
    events: [],
  });
  // Cursor is now in the COMPLEX set → editable() true → the CursorConverter standard values render as a datalist
  // input (non-exclusive), NOT read-only text. (Previously the type failed editable() and showed a plain label.)
  const inp = findPropRow(h, 'Cursor').querySelector('input');
  ok(!!inp, 'Cursor renders an editable input (dropdown), not read-only text');
  inp.value = 'Hand';
  inp.dispatchEvent(new h.window.Event('change', { bubbles: true }));
  const edits = only(h.posted, 'edit');
  eq(edits.length, 1, 'one edit posted');
  eq([edits[0].prop, edits[0].value, edits[0].propType], ['Cursor', 'Hand', 'System.Windows.Forms.Cursor'], 'edit carries the picked cursor NAME + Cursor type (engine converts to Cursors.Hand)');
  h.destroy();
});

test('panel non-exclusive values: the dropdown button lists every value, not only those matching the current text', () => {
  const h = loadPanel();
  setupComponent(h, {
    id: 'nb',
    name: 'notesBox',
    type: 'System.Windows.Forms.TextBox',
    properties: [
      prop('Cursor', {
        type: 'System.Windows.Forms.Cursor',
        value: 'Default',
        standardValues: ['AppStarting', 'Default', 'Hand', 'Cross'],
        standardValuesExclusive: false,
        sourceExplicit: false,
        isDefault: true,
        category: 'Appearance',
      }),
    ],
    events: [],
  });
  const button = findPropRow(h, 'Cursor').querySelector('.ddBtn') as any;
  ok(!!button, 'a non-exclusive standard-values row has a dropdown button');
  button.dispatchEvent(new h.window.MouseEvent('click', { bubbles: true }));
  const rows = Array.from(h.document.querySelectorAll('.valuesPop .valueRow')) as any[];
  eq(rows.map((r) => r.textContent), ['AppStarting', 'Default', 'Hand', 'Cross'], 'every standard value is listed');
  eq(rows.filter((r) => r.classList.contains('sel')).map((r) => r.textContent), ['Default'], 'the current value is marked');
  rows[1].dispatchEvent(new h.window.MouseEvent('click', { bubbles: true }));
  eq(only(h.posted, 'edit').length, 0, 'picking the current value posts nothing');
  ok(!h.document.querySelector('.valuesPop'), 'a pick closes the list');
  button.dispatchEvent(new h.window.MouseEvent('click', { bubbles: true }));
  (h.document.querySelectorAll('.valuesPop .valueRow')[2] as any).dispatchEvent(new h.window.MouseEvent('click', { bubbles: true }));
  const edits = only(h.posted, 'edit');
  eq([edits.length, edits[0].prop, edits[0].value], [1, 'Cursor', 'Hand'], 'a picked value posts one edit');
  // A value typed into the box is what the list marks, so picking the earlier value is a change that is sent.
  h.resetPosted();
  const input = findPropRow(h, 'Cursor').querySelector('input') as any;
  input.value = 'Cross';
  button.dispatchEvent(new h.window.MouseEvent('click', { bubbles: true }));
  eq(Array.from(h.document.querySelectorAll('.valuesPop .valueRow.sel')).map((row: any) => row.textContent), ['Cross'],
    'the list marks the value now in the box');
  ok(h.document.activeElement === h.document.querySelector('.valuesPop .valueRow.sel'), 'the marked value has keyboard focus');
  (h.document.querySelectorAll('.valuesPop .valueRow')[1] as any).dispatchEvent(new h.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  eq(only(h.posted, 'edit').map((edit: any) => edit.value), ['Default'], 'Enter on a row commits it');
  h.destroy();
});

test('panel component-reference dropdown (Tier 4): a referenceValues prop renders an exclusive <select> pre-selected on the field name; edits tag refEdit (pick + clear)', () => {
  const h = loadPanel();
  setupComponent(h, {
    id: 'this',
    name: 'Form1',
    type: 'System.Windows.Forms.Form',
    properties: [
      prop('AcceptButton', {
        type: 'System.Windows.Forms.IButtonControl', // NOT an editable literal type — the referenceValues flag is what makes it editable
        value: 'okButton',
        standardValues: ['(none)', 'cancelButton', 'okButton'],
        standardValuesExclusive: true,
        referenceValues: true,
        sourceExplicit: true,
        isDefault: false,
        category: 'Misc',
      }),
    ],
    events: [],
  });
  const sel = findPropRow(h, 'AcceptButton').querySelector('select');
  ok(!!sel, 'a component-reference property renders an exclusive <select> (referenceValues makes a non-literal type editable)');
  eq(sel.value, 'okButton', 'the dropdown pre-selects the current reference FIELD NAME (engine overrode the un-sited converter value)');
  // pick a different sibling → the edit carries the field name + refEdit so the host writes `this.cancelButton`
  sel.value = 'cancelButton';
  sel.dispatchEvent(new h.window.Event('change', { bubbles: true }));
  let edits = only(h.posted, 'edit');
  eq(edits.length, 1, 'one edit posted on the pick');
  eq([edits[0].prop, edits[0].value, edits[0].refEdit], ['AcceptButton', 'cancelButton', true], 'the pick posts the field name + refEdit (host writes this.cancelButton)');
  // clear to "(none)" → still tagged refEdit so the host writes null
  h.resetPosted();
  sel.value = '(none)';
  sel.dispatchEvent(new h.window.Event('change', { bubbles: true }));
  edits = only(h.posted, 'edit');
  eq([edits[0].value, edits[0].refEdit], ['(none)', true], 'clearing posts "(none)" + refEdit (host writes null)');
  h.destroy();
});

test('panel component-reference ROOT token (Tier 4): a [(none), (this)] dropdown pre-selects "(this)"; picking it posts value "(this)" + refEdit (host splices bare `this`)', () => {
  const h = loadPanel();
  setupComponent(h, {
    id: 'errorProvider1',
    name: 'errorProvider1',
    type: 'System.Windows.Forms.ErrorProvider',
    properties: [
      prop('ContainerControl', {
        type: 'System.Windows.Forms.ContainerControl', // non-literal — referenceValues makes it editable
        value: '(this)', // the engine pre-selects the synthetic root token (current value is the root form)
        standardValues: ['(none)', '(this)'],
        standardValuesExclusive: true,
        referenceValues: true,
        sourceExplicit: true,
        isDefault: false,
        category: 'Misc',
      }),
    ],
    events: [],
  });
  const sel = findPropRow(h, 'ContainerControl').querySelector('select');
  ok(!!sel, 'a ROOT-reference property renders an exclusive <select>');
  eq(sel.value, '(this)', 'the dropdown pre-selects the synthetic "(this)" root token');
  // clear to "(none)" → refEdit so the host writes null
  sel.value = '(none)';
  sel.dispatchEvent(new h.window.Event('change', { bubbles: true }));
  let edits = only(h.posted, 'edit');
  eq([edits[0].prop, edits[0].value, edits[0].refEdit], ['ContainerControl', '(none)', true], 'clearing the root ref posts "(none)" + refEdit');
  // re-pick "(this)" → refEdit so the host splices a bare `this`
  h.resetPosted();
  sel.value = '(this)';
  sel.dispatchEvent(new h.window.Event('change', { bubbles: true }));
  edits = only(h.posted, 'edit');
  eq([edits[0].value, edits[0].refEdit], ['(this)', true], 'picking the root token posts "(this)" + refEdit (host splices bare `this`)');
  h.destroy();
});

test('V2-FND-001-S069 panel ListView.Columns editor: empty collection + Add + OK posts one typed column transaction', () => {
  const h = loadPanel();
  setupComponent(h, {
    id: 'listView1',
    name: 'listView1',
    type: 'System.Windows.Forms.ListView',
    properties: [prop('Columns', {
      type: 'System.Windows.Forms.ListView+ColumnHeaderCollection',
      value: '(Collection)',
      isCollection: true,
      collectionItemType: 'System.Windows.Forms.ColumnHeader',
      category: 'Misc',
    })],
    events: [],
  });
  const btn = findPropRow(h, 'Columns').querySelector('button.collectionBtn');
  ok(!!btn, 'ListView.Columns renders the dedicated typed editor button');
  h.click(btn);
  eq(only(h.posted, 'listColumns'), [{ type: 'listColumns', id: 'listView1' }],
    'the button requests the current source-backed Columns collection');

  h.resetPosted();
  h.send({ type: 'columnItems', id: 'listView1', ok: true, reason: '', columns: [] });
  h.click(h.document.querySelector('.columnsAdd'));
  const text = h.document.querySelector('.columnsRow .colText');
  const width = h.document.querySelector('.columnsRow .colWidth');
  text.value = 'Name'; text.dispatchEvent(new h.window.Event('input', { bubbles: true }));
  width.value = '180'; width.dispatchEvent(new h.window.Event('input', { bubbles: true }));
  h.click(h.document.querySelector('.collectionOk'));
  eq(only(h.posted, 'setColumns'), [{
    type: 'setColumns', id: 'listView1',
    columns: [{ id: '', text: 'Name', width: 180, textAlign: 'Left' }],
  }], 'OK submits one complete typed collection payload; the engine will mint the field id');
  h.destroy();
});

test('panel DevExpress GridView.Columns editor: reorder, rename, hide, add + OK posts one column transaction', () => {
  const h = loadPanel();
  setupComponent(h, {
    id: 'gridView1', name: 'gridView1', type: 'DevExpress.XtraGrid.Views.Grid.GridView',
    properties: [prop('Columns', {
      type: 'DevExpress.XtraGrid.Columns.GridColumnCollection', value: '(Collection)', isCollection: true,
      collectionItemType: 'DevExpress.XtraGrid.Columns.GridColumn', category: 'Data',
    })],
    events: [],
  });
  const btn = findPropRow(h, 'Columns').querySelector('button.collectionBtn') as any;
  ok(!!btn, 'GridView.Columns renders the vendor column editor button');
  h.click(btn);
  eq(only(h.posted, 'listVendorGridColumns'), [{ type: 'listVendorGridColumns', id: 'gridView1' }], 'the button asks for the source-backed columns');
  h.resetPosted();
  h.send({ type: 'vendorGridColumnItems', id: 'gridView1', ok: true, reason: '', columns: [
    { id: 'colName', caption: 'Name', fieldName: 'Name', visible: true, width: 120 },
    { id: 'colAge', caption: 'Age', fieldName: 'Age', visible: true, width: 0 },
  ] });
  const rows = () => Array.from(h.document.querySelectorAll('.columnsPop .columnsRow')) as any[];
  eq(rows().length, 2, 'both columns are listed');
  h.click(rows()[1].querySelector('.colMini')); // Age up
  const caption = rows()[0].querySelectorAll('.colText')[0];
  caption.value = 'Years'; caption.dispatchEvent(new h.window.Event('input', { bubbles: true }));
  const visible = rows()[1].querySelector('.colChk');
  visible.checked = false; visible.dispatchEvent(new h.window.Event('change', { bubbles: true }));
  h.click(h.document.querySelector('.columnsAdd'));
  const field = rows()[2].querySelectorAll('.colText')[1];
  field.value = 'City'; field.dispatchEvent(new h.window.Event('input', { bubbles: true }));
  h.click(h.document.querySelector('.collectionOk'));
  eq(only(h.posted, 'setVendorGridColumns'), [{ type: 'setVendorGridColumns', id: 'gridView1', vendorGridColumns: [
    { id: 'colAge', caption: 'Years', fieldName: 'Age', visible: true, width: 0 },
    { id: 'colName', caption: 'Name', fieldName: 'Name', visible: false, width: 120 },
    { id: '', caption: '', fieldName: 'City', visible: true, width: 0 },
  ] }], 'OK submits the whole ordered column list; the engine mints the new field id');

  h.resetPosted();
  h.click(btn);
  h.send({ type: 'vendorGridColumnItems', id: 'gridView1', ok: false, reason: 'colName sets OptionsColumn.AllowEdit', columns: [] });
  ok((h.document.querySelector('.columnsPop .collectionNote')?.textContent || '').includes('panel.vendorColumns.readOnly'),
    'a column the editor does not model keeps the collection read-only with the localized reason note');
  ok(!h.document.querySelector('.columnsPop .collectionOk'), 'a read-only collection offers no OK');
  h.destroy();
});

test('V2-FND-001-S070 panel TabPages editor: move third first + OK posts one complete permutation', () => {
  const h = loadPanel();
  setupComponent(h, {
    id: 'tabs',
    name: 'tabs',
    type: 'System.Windows.Forms.TabControl',
    properties: [prop('TabPages', {
      type: 'System.Windows.Forms.TabControl+TabPageCollection',
      value: '(Collection)',
      isCollection: true,
      collectionItemType: 'System.Windows.Forms.TabPage',
      category: 'Behavior',
    })],
    events: [],
  });
  const btn = findPropRow(h, 'TabPages').querySelector('button.collectionBtn');
  ok(!!btn, 'TabPages renders a dedicated collection editor button');
  eq(btn.getAttribute('aria-label'), 'Edit TabPages order', 'the editor entry point has an accessible name');
  h.click(btn);
  eq(only(h.posted, 'listTabPages'), [{ type: 'listTabPages', id: 'tabs' }],
    'the editor first requests the canonical source order');

  h.resetPosted();
  h.send({ type: 'tabPageItems', id: 'tabs', ok: true, reason: '', pages: ['pageA', 'pageB', 'pageC'] });
  h.click(h.document.querySelector('.tabPageRow[data-page-id="pageC"] .tabPageUp'));
  h.click(h.document.querySelector('.tabPageRow[data-page-id="pageC"] .tabPageUp'));
  eq(Array.from(h.document.querySelectorAll('.tabPageRow')).map((row: any) => row.dataset.pageId),
    ['pageC', 'pageA', 'pageB'], 'the popup presents the requested C,A,B working order before commit');
  h.click(h.document.querySelector('.collectionOk'));
  eq(only(h.posted, 'setTabPages'), [{ type: 'setTabPages', id: 'tabs', pageIds: ['pageC', 'pageA', 'pageB'] }],
    'OK posts the complete permutation once, not two adjacent history operations');
  h.destroy();
});

test('panel string[] editor (Tier 4): the "…" posts listStringArray; editing + OK posts setStringArray', () => {
  const h = loadPanel();
  setupComponent(h, {
    id: 'nb',
    name: 'notesBox',
    type: 'System.Windows.Forms.TextBox',
    properties: [
      prop('Lines', {
        type: 'System.String[]',
        value: '(Collection)',
        isCollection: true,
        collectionItemType: 'System.String[]', // distinct sentinel → routes to the string-array RPCs, not the Items splicer
        category: 'Appearance',
      }),
    ],
    events: [],
  });
  const btn = findPropRow(h, 'Lines').querySelector('button.collectionBtn');
  ok(!!btn, 'the "…" button is rendered for a string[] property');
  h.click(btn);
  const lsa = only(h.posted, 'listStringArray');
  eq(lsa.length, 1, 'listStringArray posted (not listCollection)');
  eq([lsa[0].id, lsa[0].prop], ['nb', 'Lines'], 'targets the control + property');

  // host replies with the current lines → the same one-item-per-line popup opens
  h.resetPosted();
  h.send({ type: 'stringArrayItems', id: 'nb', prop: 'Lines', ok: true, reason: '', items: ['one', 'two'] });
  const ta = h.document.querySelector('textarea.collectionTa');
  ok(!!ta, 'the string-array popup textarea opened');
  eq(ta.value, 'one\ntwo', 'popup prefilled with the current lines');
  ta.value = 'one\ntwo\nthree';
  h.click(h.document.querySelector('.collectionOk'));
  const set = only(h.posted, 'setStringArray');
  eq(set.length, 1, 'OK posts setStringArray (not setCollection)');
  eq([set[0].id, set[0].prop, set[0].items.join('|')], ['nb', 'Lines', 'one|two|three'], 'setStringArray carries the edited items');
  h.destroy();
});

test('panel tree editor: "…" lists nodes, the popup renders the recursive forest, add-child + OK posts a nested setTreeNodes', () => {
  const h = loadPanel();
  setupComponent(h, {
    id: 'tv',
    name: 'treeView1',
    type: 'System.Windows.Forms.TreeView',
    properties: [
      prop('Nodes', {
        type: 'System.Windows.Forms.TreeNodeCollection',
        value: '(Collection)',
        isCollection: true,
        collectionItemType: 'System.Windows.Forms.TreeNode',
        category: 'Behavior',
      }),
    ],
    events: [],
  });
  const btn = findPropRow(h, 'Nodes').querySelector('button.collectionBtn');
  ok(!!btn, 'the "…" button is rendered for a TreeView.Nodes collection');
  h.click(btn);
  const lt = only(h.posted, 'listTreeNodes');
  eq(lt.length, 1, 'listTreeNodes posted');
  eq(lt[0].id, 'tv', 'targets the treeview');

  // host replies with a 2-level forest → the recursive popup mounts
  h.resetPosted();
  h.send({
    type: 'treeNodeItems',
    id: 'tv',
    ok: true,
    reason: '',
    nodes: [{ id: 'treeNode1', text: 'Fruits', name: 'nodeFruits', children: [{ id: 'treeNode2', text: 'Apple', name: '', children: [] }] }],
  });
  eq((Array.from(h.document.querySelectorAll('.treeNodeRow')) as any[]).length, 2, 'popup rendered the root + child rows');

  // add a child under the root, name it, OK → nested setTreeNodes with the ephemeral key stripped and empty new id
  h.click((Array.from(h.document.querySelectorAll('.treeNodeRow')) as any[])[0].querySelector('button[title="Add child"]'));
  const rows2 = Array.from(h.document.querySelectorAll('.treeNodeRow')) as any[];
  eq(rows2.length, 3, 'a new child row appeared');
  const newText = rows2[2].querySelector('input.colText');
  newText.value = 'Cherry';
  newText.dispatchEvent(new h.window.Event('input', { bubbles: true }));
  h.click(h.document.querySelector('.collectionOk'));
  const set = only(h.posted, 'setTreeNodes');
  eq(set.length, 1, 'setTreeNodes posted on OK');
  eq(set[0].nodes[0].text, 'Fruits', 'root preserved');
  eq(set[0].nodes[0].children.length, 2, 'root now has 2 children (Apple + the new one)');
  eq([set[0].nodes[0].children[1].text, set[0].nodes[0].children[1].id], ['Cherry', ''], 'new child carries text + an empty id (engine names it)');
  ok(!('_k' in set[0].nodes[0]), 'the ephemeral expand-key is stripped before sending');
  h.destroy();
});

test('panel toolstrip editor: "…" lists items, the popup renders the recursive menu, ↑ reorders a sibling group + OK posts setToolStripItems (F5-proxy)', () => {
  const h = loadPanel();
  setupComponent(h, {
    id: 'ms',
    name: 'menuStrip1',
    type: 'System.Windows.Forms.MenuStrip',
    properties: [
      prop('Items', {
        type: 'System.Windows.Forms.ToolStripItemCollection',
        value: '(Collection)',
        isCollection: true,
        collectionItemType: 'System.Windows.Forms.ToolStripItem',
        category: 'Behavior',
      }),
    ],
    events: [],
  });
  const btn = findPropRow(h, 'Items').querySelector('button.collectionBtn');
  ok(!!btn, 'the "…" button is rendered for a MenuStrip.Items collection');
  h.click(btn);
  const lt = only(h.posted, 'listToolStripItems');
  eq(lt.length, 1, 'listToolStripItems posted');
  eq(lt[0].id, 'ms', 'targets the menu strip');

  // host replies with File[Open,Save] + Edit → the recursive popup mounts (nodes with children auto-expand)
  h.resetPosted();
  h.send({
    type: 'toolStripItems',
    id: 'ms',
    ok: true,
    reason: '',
    items: [
      { id: 'fileToolStripMenuItem', text: 'File', name: 'fileToolStripMenuItem', itemType: 'ToolStripMenuItem', children: [
        { id: 'openToolStripMenuItem', text: 'Open', name: '', itemType: 'ToolStripMenuItem', children: [] },
        { id: 'saveToolStripMenuItem', text: 'Save', name: '', itemType: 'ToolStripMenuItem', children: [] },
      ] },
      { id: 'editToolStripMenuItem', text: 'Edit', name: 'editToolStripMenuItem', itemType: 'ToolStripMenuItem', children: [] },
    ],
  });
  const rows = (): any[] => Array.from(h.document.querySelectorAll('.treeNodeRow')) as any[];
  eq(rows().length, 4, 'popup rendered File + Open + Save + Edit (submenu auto-expanded)');

  // reorder the TOP-LEVEL sibling group: move Edit (root index 1, flat row 3) above File via its ↑ button, OK
  h.click(rows()[3].querySelector('button[title="Move up"]'));
  h.click(h.document.querySelector('.collectionOk'));
  const set = only(h.posted, 'setToolStripItems');
  eq(set.length, 1, 'setToolStripItems posted on OK');
  eq(set[0].toolStripItems.map((n: any) => n.text), ['Edit', 'File'], 'top-level order is now Edit, File');
  eq(set[0].toolStripItems[1].children.map((n: any) => n.text), ['Open', 'Save'], 'File submenu order preserved (only the reordered group changed)');
  ok(!('_k' in set[0].toolStripItems[0]), 'the ephemeral expand-key is stripped before sending');
  h.destroy();
});

test('panel toolstrip editor: "+ Add item" ("Type Here") appends an empty-id item, typing sets its Text, OK posts it', () => {
  const h = loadPanel();
  setupComponent(h, {
    id: 'ms',
    name: 'menuStrip1',
    type: 'System.Windows.Forms.MenuStrip',
    properties: [
      prop('Items', {
        type: 'System.Windows.Forms.ToolStripItemCollection',
        value: '(Collection)',
        isCollection: true,
        collectionItemType: 'System.Windows.Forms.ToolStripItem',
        category: 'Behavior',
      }),
    ],
    events: [],
  });
  h.click(findPropRow(h, 'Items').querySelector('button.collectionBtn'));
  h.resetPosted();
  h.send({
    type: 'toolStripItems',
    id: 'ms',
    ok: true,
    reason: '',
    items: [{ id: 'fileToolStripMenuItem', text: 'File', name: 'fileToolStripMenuItem', itemType: 'ToolStripMenuItem', children: [] }],
  });
  // "+ Add item" appends a NEW row whose Text is an editable input (the NEW item's carries the "Type Here" placeholder;
  // existing items are renameable and so ALSO expose an input — the new one is picked by its placeholder).
  const addBtn = (Array.from(h.document.querySelectorAll('button')) as any[]).find((b) => b.textContent === '+ Add item');
  ok(!!addBtn, 'the "+ Add item" button is present');
  h.click(addBtn);
  const inputs = Array.from(h.document.querySelectorAll('.treeNodeRow input')) as any[];
  eq(inputs.length, 2, 'File (existing, renameable) + the new item each expose a Text input');
  const newInput = inputs.find((i: any) => i.placeholder === 'Type Here');
  ok(!!newInput, 'the NEW item’s input carries the "Type Here" placeholder');
  newInput.value = 'Help';
  newInput.dispatchEvent(new h.window.Event('input', { bubbles: true }));
  h.click(h.document.querySelector('.collectionOk'));
  const set = only(h.posted, 'setToolStripItems');
  eq(set.length, 1, 'setToolStripItems posted on OK');
  eq(set[0].toolStripItems.length, 2, 'File + the new item');
  eq([set[0].toolStripItems[1].id, set[0].toolStripItems[1].text, set[0].toolStripItems[1].itemType], ['', 'Help', 'ToolStripMenuItem'], 'the new item carries an EMPTY id (engine mints it), the typed Text, and a concrete type');
  ok(!('_k' in set[0].toolStripItems[1]), 'the ephemeral key is stripped');
  h.destroy();
});

test('panel toolstrip editor: the ✕ button deletes an EXISTING item (and its subtree) — OK posts a forest that omits it', () => {
  const h = loadPanel();
  setupComponent(h, {
    id: 'ms',
    name: 'menuStrip1',
    type: 'System.Windows.Forms.MenuStrip',
    properties: [
      prop('Items', {
        type: 'System.Windows.Forms.ToolStripItemCollection',
        value: '(Collection)',
        isCollection: true,
        collectionItemType: 'System.Windows.Forms.ToolStripItem',
        category: 'Behavior',
      }),
    ],
    events: [],
  });
  h.click(findPropRow(h, 'Items').querySelector('button.collectionBtn'));
  h.resetPosted();
  h.send({
    type: 'toolStripItems',
    id: 'ms',
    ok: true,
    reason: '',
    items: [
      { id: 'fileToolStripMenuItem', text: 'File', name: 'fileToolStripMenuItem', itemType: 'ToolStripMenuItem', children: [
        { id: 'openToolStripMenuItem', text: 'Open', name: '', itemType: 'ToolStripMenuItem', children: [] },
        { id: 'saveToolStripMenuItem', text: 'Save', name: '', itemType: 'ToolStripMenuItem', children: [] },
      ] },
      { id: 'editToolStripMenuItem', text: 'Edit', name: 'editToolStripMenuItem', itemType: 'ToolStripMenuItem', children: [] },
    ],
  });
  const rows = (): any[] => Array.from(h.document.querySelectorAll('.treeNodeRow')) as any[];
  eq(rows().length, 4, 'popup rendered File + Open + Save + Edit');
  // every item (existing too) now offers a ✕ delete affordance; previously only NEW items did.
  const delBtn = rows()[3].querySelector('button[title="Delete item (and any sub-items)"]');
  ok(!!delBtn, 'an EXISTING item exposes the ✕ delete button');
  h.click(delBtn);
  eq(rows().length, 3, 'Edit row removed from the popup (File + Open + Save remain)');
  h.click(h.document.querySelector('.collectionOk'));
  const set = only(h.posted, 'setToolStripItems');
  eq(set.length, 1, 'setToolStripItems posted on OK');
  eq(set[0].toolStripItems.map((n: any) => n.text), ['File'], 'the committed forest OMITS the deleted Edit (engine removes it)');
  eq(set[0].toolStripItems[0].children.map((n: any) => n.text), ['Open', 'Save'], 'the surviving item keeps its submenu');
  h.destroy();
});

test('panel toolstrip editor: editing an EXISTING item’s Text input RENAMES it — OK posts the forest with the new caption on the same id', () => {
  const h = loadPanel();
  setupComponent(h, {
    id: 'ms',
    name: 'menuStrip1',
    type: 'System.Windows.Forms.MenuStrip',
    properties: [
      prop('Items', {
        type: 'System.Windows.Forms.ToolStripItemCollection',
        value: '(Collection)',
        isCollection: true,
        collectionItemType: 'System.Windows.Forms.ToolStripItem',
        category: 'Behavior',
      }),
    ],
    events: [],
  });
  h.click(findPropRow(h, 'Items').querySelector('button.collectionBtn'));
  h.resetPosted();
  h.send({
    type: 'toolStripItems',
    id: 'ms',
    ok: true,
    reason: '',
    items: [
      { id: 'fileToolStripMenuItem', text: 'File', name: 'fileToolStripMenuItem', itemType: 'ToolStripMenuItem', children: [] },
      { id: 'editToolStripMenuItem', text: 'Edit', name: 'editToolStripMenuItem', itemType: 'ToolStripMenuItem', children: [] },
      // a separator has NO editable Text — it must render a rule, never an input
      { id: 'toolStripSeparator1', text: '', name: 'toolStripSeparator1', itemType: 'ToolStripSeparator', children: [] },
    ],
  });
  const rows = (): any[] => Array.from(h.document.querySelectorAll('.treeNodeRow')) as any[];
  eq(rows().length, 3, 'popup rendered File + Edit + separator');
  // existing non-separator items are pre-filled, editable inputs; the separator is a read-only rule
  const inputs = Array.from(h.document.querySelectorAll('.treeNodeRow input')) as any[];
  eq(inputs.length, 2, 'File + Edit expose an editable Text input; the separator does not');
  eq(inputs.map((i: any) => i.value), ['File', 'Edit'], 'existing items’ inputs are pre-filled with their current Text');
  ok(rows()[2].textContent.includes('──────'), 'the separator row shows a rule, not an input');
  // rename File → "Datei" by editing its input; leave Edit untouched
  const fileInput = inputs.find((i: any) => i.value === 'File');
  fileInput.value = 'Datei';
  fileInput.dispatchEvent(new h.window.Event('input', { bubbles: true }));
  h.click(h.document.querySelector('.collectionOk'));
  const set = only(h.posted, 'setToolStripItems');
  eq(set.length, 1, 'setToolStripItems posted on OK');
  eq(set[0].toolStripItems.map((n: any) => [n.id, n.text]), [
    ['fileToolStripMenuItem', 'Datei'],
    ['editToolStripMenuItem', 'Edit'],
    ['toolStripSeparator1', ''],
  ], 'File is renamed to "Datei" on the SAME id; Edit and the separator are unchanged');
  h.destroy();
});

test('panel toolstrip editor: a NEW item exposes a context-aware TYPE picker — a MenuStrip offers menu types, choosing Separator drops the Text input, OK posts the chosen type', () => {
  const h = loadPanel();
  setupComponent(h, {
    id: 'ms',
    name: 'menuStrip1',
    type: 'System.Windows.Forms.MenuStrip',
    properties: [
      prop('Items', {
        type: 'System.Windows.Forms.ToolStripItemCollection',
        value: '(Collection)',
        isCollection: true,
        collectionItemType: 'System.Windows.Forms.ToolStripItem',
        category: 'Behavior',
      }),
    ],
    events: [],
  });
  h.click(findPropRow(h, 'Items').querySelector('button.collectionBtn'));
  h.resetPosted();
  h.send({
    type: 'toolStripItems',
    id: 'ms',
    ok: true,
    reason: '',
    items: [{ id: 'fileToolStripMenuItem', text: 'File', name: 'fileToolStripMenuItem', itemType: 'ToolStripMenuItem', children: [] }],
  });
  const addBtn = (Array.from(h.document.querySelectorAll('button')) as any[]).find((b) => b.textContent === '+ Add item');
  h.click(addBtn);
  const sel = h.document.querySelector('.treeNodeRow select.colTypeSel') as any;
  ok(!!sel, 'a NEW item row exposes a type <select> (existing items do not)');
  eq(Array.from(sel.options).map((o: any) => o.value), ['ToolStripMenuItem', 'ToolStripComboBox', 'ToolStripTextBox', 'ToolStripSeparator'], 'a MenuStrip offers the menu-context item types');
  eq(sel.value, 'ToolStripMenuItem', 'the default new-item type is Menu Item');
  // switch the new item to a Separator → its Text input disappears (a separator carries no Text) and shows a rule
  sel.value = 'ToolStripSeparator';
  sel.dispatchEvent(new h.window.Event('change', { bubbles: true }));
  const newRow = (Array.from(h.document.querySelectorAll('.treeNodeRow')) as any[])[1];
  ok(!newRow.querySelector('input'), 'the separator new-item row no longer has a Text input');
  ok(newRow.textContent.includes('──────'), 'the separator new-item row shows a rule');
  h.click(h.document.querySelector('.collectionOk'));
  const set = only(h.posted, 'setToolStripItems');
  eq(set.length, 1, 'setToolStripItems posted on OK');
  eq([set[0].toolStripItems[1].id, set[0].toolStripItems[1].itemType, set[0].toolStripItems[1].text], ['', 'ToolStripSeparator', ''], 'the new item carries an EMPTY id, the chosen Separator type, and no Text');
  h.destroy();
});

test('panel toolstrip editor: the TYPE picker is context-sensitive — a ToolStrip (toolbar) defaults a new item to Button, not Menu Item', () => {
  const h = loadPanel();
  setupComponent(h, {
    id: 'ts',
    name: 'toolStrip1',
    type: 'System.Windows.Forms.ToolStrip',
    properties: [
      prop('Items', {
        type: 'System.Windows.Forms.ToolStripItemCollection',
        value: '(Collection)',
        isCollection: true,
        collectionItemType: 'System.Windows.Forms.ToolStripItem',
        category: 'Behavior',
      }),
    ],
    events: [],
  });
  h.click(findPropRow(h, 'Items').querySelector('button.collectionBtn'));
  h.resetPosted();
  h.send({ type: 'toolStripItems', id: 'ts', ok: true, reason: '', items: [] });
  const addBtn = (Array.from(h.document.querySelectorAll('button')) as any[]).find((b) => b.textContent === '+ Add item');
  h.click(addBtn);
  const sel = h.document.querySelector('.treeNodeRow select.colTypeSel') as any;
  ok(!!sel, 'the new toolbar item exposes a type <select>');
  eq(sel.value, 'ToolStripButton', 'a ToolStrip defaults a new item to Button');
  ok(Array.from(sel.options).map((o: any) => o.value).indexOf('ToolStripMenuItem') < 0, 'a toolbar picker does not offer Menu Item');
  // commit with the default type + a caption
  const inp = h.document.querySelector('.treeNodeRow input') as any;
  inp.value = 'Run';
  inp.dispatchEvent(new h.window.Event('input', { bubbles: true }));
  h.click(h.document.querySelector('.collectionOk'));
  const set = only(h.posted, 'setToolStripItems');
  eq([set[0].toolStripItems[0].id, set[0].toolStripItems[0].itemType, set[0].toolStripItems[0].text], ['', 'ToolStripButton', 'Run'], 'the committed new item is a ToolStripButton with the typed caption');
  h.destroy();
});

test('panel toolstrip editor: Insert Standard Items appends the standard MenuStrip skeleton as empty-id nested nodes and OK posts one edit', () => {
  const h = loadPanel();
  setupComponent(h, {
    id: 'ms',
    name: 'menuStrip1',
    type: 'System.Windows.Forms.MenuStrip',
    properties: [
      prop('Items', {
        type: 'System.Windows.Forms.ToolStripItemCollection',
        value: '(Collection)',
        isCollection: true,
        collectionItemType: 'System.Windows.Forms.ToolStripItem',
        category: 'Behavior',
      }),
    ],
    events: [],
  });
  h.click(findPropRow(h, 'Items').querySelector('button.collectionBtn'));
  h.resetPosted();
  h.send({ type: 'toolStripItems', id: 'ms', ok: true, reason: '', items: [] });
  const stdBtn = (Array.from(h.document.querySelectorAll('button')) as any[]).find((b) => b.textContent === 'Insert Standard Items');
  ok(!!stdBtn, 'editable MenuStrip popup exposes Insert Standard Items');
  h.click(stdBtn);
  ok((Array.from(h.document.querySelectorAll('.treeNodeRow')) as any[]).length > 20, 'standard menu skeleton is rendered expanded with nested children');
  h.click(h.document.querySelector('.collectionOk'));
  const set = only(h.posted, 'setToolStripItems');
  eq(set.length, 1, 'OK posts exactly one setToolStripItems edit');
  eq(set[0].toolStripItems.map((n: any) => n.text), ['File', 'Edit', 'Tools', 'Help'], 'standard top-level menus are File/Edit/Tools/Help');
  eq(set[0].toolStripItems[0].children.map((n: any) => n.text), ['New', 'Open', 'Save', 'Save As', '', 'Print', 'Print Preview', '', 'Exit'], 'File menu carries the standard child skeleton including separators');
  eq(set[0].toolStripItems[1].children.map((n: any) => n.text), ['Undo', 'Redo', '', 'Cut', 'Copy', 'Paste', '', 'Select All'], 'Edit menu carries the standard child skeleton');
  ok(set[0].toolStripItems.every((n: any) => n.id === ''), 'all standard top-level items are new empty-id nodes');
  ok(set[0].toolStripItems[0].children.every((n: any) => n.id === ''), 'all standard child items are new empty-id nodes');
  ok(!('_k' in set[0].toolStripItems[0]) && !('_k' in set[0].toolStripItems[0].children[0]), 'ephemeral expand keys are stripped from nested payload');
  h.destroy();
});

test('panel toolstrip editor: Insert Standard Items can be cancelled and ToolStrip gets the toolbar skeleton', () => {
  const h = loadPanel();
  setupComponent(h, {
    id: 'ts',
    name: 'toolStrip1',
    type: 'System.Windows.Forms.ToolStrip',
    properties: [
      prop('Items', {
        type: 'System.Windows.Forms.ToolStripItemCollection',
        value: '(Collection)',
        isCollection: true,
        collectionItemType: 'System.Windows.Forms.ToolStripItem',
        category: 'Behavior',
      }),
    ],
    events: [],
  });
  h.click(findPropRow(h, 'Items').querySelector('button.collectionBtn'));
  h.resetPosted();
  h.send({ type: 'toolStripItems', id: 'ts', ok: true, reason: '', items: [] });
  const stdBtn = (Array.from(h.document.querySelectorAll('button')) as any[]).find((b) => b.textContent === 'Insert Standard Items');
  ok(!!stdBtn, 'editable ToolStrip popup exposes Insert Standard Items');
  h.click(stdBtn);
  h.click((Array.from(h.document.querySelectorAll('button')) as any[]).find((b) => b.textContent === 'Cancel'));
  eq(only(h.posted, 'setToolStripItems').length, 0, 'Cancel after inserting the skeleton posts no edit');

  h.click(findPropRow(h, 'Items').querySelector('button.collectionBtn'));
  h.resetPosted();
  h.send({ type: 'toolStripItems', id: 'ts', ok: true, reason: '', items: [] });
  h.click((Array.from(h.document.querySelectorAll('button')) as any[]).find((b) => b.textContent === 'Insert Standard Items'));
  h.click(h.document.querySelector('.collectionOk'));
  const set = only(h.posted, 'setToolStripItems');
  eq(set.length, 1, 'OK posts one toolbar skeleton edit');
  eq(set[0].toolStripItems.map((n: any) => [n.itemType, n.text]), [
    ['ToolStripButton', 'New'],
    ['ToolStripButton', 'Open'],
    ['ToolStripButton', 'Save'],
    ['ToolStripSeparator', ''],
    ['ToolStripButton', 'Print'],
    ['ToolStripSeparator', ''],
    ['ToolStripButton', 'Cut'],
    ['ToolStripButton', 'Copy'],
    ['ToolStripButton', 'Paste'],
    ['ToolStripSeparator', ''],
    ['ToolStripButton', 'Help'],
  ], 'ToolStrip standard skeleton is a flat toolbar with separators');
  h.destroy();
});

// ---- item → Properties: clicking a top-level ToolStrip item loads ITS properties into the panel via a
// dedicated selectItem→itemProps channel that never touches the control selection (currentId / manip / smart-tag). ----

test('item→Properties: a single click on a top-level item posts selectItem {hostId,itemId} (loads item props) and no control pick', () => {
  const h = loadDesigner();
  setupStripItems(h, 'System.Windows.Forms.MenuStrip', [
    { ownerId: 'strip1', itemId: 'fileMenu', itemType: 'System.Windows.Forms.ToolStripMenuItem', text: 'File', x: 14, y: 10, width: 37, height: 20, isTypeHere: false },
  ]);
  h.mouse('click', { offsetX: 20, offsetY: 15 }, h.el('surface')); // inside fileMenu
  const sel = only(h.posted, 'selectItem');
  eq(sel.length, 1, 'clicking an item posts exactly one selectItem');
  eq([sel[0].hostId, sel[0].itemId], ['strip1', 'fileMenu'], 'selectItem carries the owner + item id');
  eq(only(h.posted, 'pick').length, 0, 'it does NOT pick the container strip as a control');
  h.destroy();
});

test('item→Properties: right-clicking a top-level item also posts selectItem (its props follow the context selection)', () => {
  const h = loadDesigner();
  setupStripItems(h, 'System.Windows.Forms.MenuStrip', [
    { ownerId: 'strip1', itemId: 'fileMenu', itemType: 'System.Windows.Forms.ToolStripMenuItem', text: 'File', x: 14, y: 10, width: 37, height: 20, isTypeHere: false },
  ]);
  h.mouse('contextmenu', { clientX: 20, clientY: 15, button: 2 }, h.el('surfaceWrap'));
  const sel = only(h.posted, 'selectItem');
  eq(sel.length, 1, 'a right-click posts one selectItem');
  eq([sel[0].hostId, sel[0].itemId], ['strip1', 'fileMenu'], 'it carries the owner + item id');
  h.destroy();
});

test('item→Properties: an anonymous item (empty id) posts NO selectItem — the click falls through to the strip', () => {
  const h = loadDesigner();
  setupStripItems(h, 'System.Windows.Forms.StatusStrip', [
    { ownerId: 'strip1', itemId: '', itemType: 'System.Windows.Forms.ToolStripStatusLabel', text: 'Ready', x: 14, y: 10, width: 40, height: 20, isTypeHere: false },
  ]);
  h.mouse('click', { offsetX: 20, offsetY: 15 }, h.el('surface'));
  eq(only(h.posted, 'selectItem').length, 0, 'an unresolvable (anonymous) item posts no selectItem');
  eq(only(h.posted, 'pick')[0]?.id, 'strip1', 'the click selects the container strip instead');
  h.destroy();
});

/** Push item→Properties into the panel: a layout+select+props for the control (so the tree has it), then an itemProps. */
function itemComp(over: Record<string, any> = {}): any {
  return { id: 'fileMenu', name: 'fileToolStripMenuItem', type: 'System.Windows.Forms.ToolStripMenuItem', events: [], properties: [prop('Text', { value: 'File', sourceExplicit: true, isDefault: false, category: 'Appearance' })], ...over };
}

test('item→Properties: an itemProps message renders the item grid WITHOUT hijacking the control tree selection', () => {
  const h = loadPanel();
  h.send({ type: 'layout', controls: [mkCtrl({ id: 'button1' })] });
  h.send({ type: 'select', id: 'button1' });
  h.send({ type: 'props', id: 'button1', component: { id: 'button1', name: 'button1', type: 'System.Windows.Forms.Button', events: [], properties: [prop('Text', { value: 'hi', sourceExplicit: true, isDefault: false })] } });
  h.resetPosted();
  h.send({ type: 'itemProps', id: 'fileMenu', ownerId: 'strip1', editable: true, component: itemComp() });
  eq((findPropRow(h, 'Text').querySelector('input') as any).value, 'File', 'the grid now shows the item’s Text');
  eq(h.el('tree').value, 'button1', 'the control tree still shows the control — item props did not move currentId');
  h.destroy();
});

test('item→Properties: editing an item scalar prop posts an edit tagged with ownerId (routes to the item-edit path)', () => {
  const h = loadPanel();
  h.send({ type: 'itemProps', id: 'fileMenu', ownerId: 'strip1', editable: true, component: itemComp() });
  const input = h.el('props').querySelector('input') as any;
  ok(!!input, 'an editable text input rendered for the item’s Text');
  input.value = 'Edit';
  input.dispatchEvent(new h.window.Event('change', { bubbles: true }));
  const edits = only(h.posted, 'edit');
  eq(edits.length, 1, 'one edit posted');
  eq([edits[0].id, edits[0].prop, edits[0].value, edits[0].ownerId], ['fileMenu', 'Text', 'Edit', 'strip1'], 'the edit targets the item field and carries the strip owner id');
  h.destroy();
});

test('item→Properties: an item’s collection/image props render READ-ONLY (their "…" editors are not item-aware — e.g. DropDownItems is a forest)', () => {
  const h = loadPanel();
  h.send({ type: 'itemProps', id: 'fileMenu', ownerId: 'strip1', editable: true, component: itemComp({ properties: [
    prop('DropDownItems', { type: 'System.Windows.Forms.ToolStripItemCollection', isCollection: true, collectionItemType: 'System.Windows.Forms.ToolStripItem', value: '(Collection)', category: 'Data' }),
    prop('Image', { type: 'System.Drawing.Image', isImage: true, value: '', category: 'Appearance' }),
    prop('Text', { value: 'File', sourceExplicit: true, isDefault: false, category: 'Appearance' }),
  ] }) });
  const coll = findPropRow(h, 'DropDownItems');
  ok(!coll.querySelector('button.collectionBtn'), 'no "…" collection editor is offered for an item collection');
  ok(!!coll.querySelector('td.ro'), 'the item collection renders read-only');
  ok(!findPropRow(h, 'Image').querySelector('button'), 'no Import/(none) image editor for an item image');
  ok(!!(findPropRow(h, 'Text').querySelector('input')), 'a scalar prop (Text) is still editable on an item');
  h.destroy();
});

test('image property: Project… posts one bounded existing-resource picker intent before Import…', () => {
  const h = loadPanel();
  h.send({ type: 'layout', controls: [mkCtrl({ id: 'pictureBox1', type: 'System.Windows.Forms.PictureBox' })] });
  h.send({ type: 'select', id: 'pictureBox1' });
  h.send({ type: 'props', id: 'pictureBox1', component: {
    id: 'pictureBox1', name: 'pictureBox1', type: 'System.Windows.Forms.PictureBox', events: [], properties: [
      prop('Image', { type: 'System.Drawing.Image', isImage: true, value: '', category: 'Appearance' }),
    ],
  } });
  const buttons = Array.from(findPropRow(h, 'Image').querySelectorAll('button')) as any[];
  eq(buttons.map((button) => button.textContent), ['panel.image.project', 'panel.image.import'],
    'an unset editable image offers the project picker and file import, but not Clear');
  h.resetPosted();
  h.click(buttons[0]);
  eq(only(h.posted, 'pickProjectImageResource'), [{
    type: 'pickProjectImageResource', id: 'pictureBox1', prop: 'Image', propType: 'System.Drawing.Image',
  }], 'Project… posts one typed target/property intent and no resource expression or path from the webview');
  eq(only(h.posted, 'importImage').length, 0, 'the project picker does not accidentally invoke file import');
  h.destroy();
});

test('item→Properties: net48 (component null) shows the compiled-preview placeholder, and returning to a control restores the default empty text', () => {
  const h = loadPanel();
  h.send({ type: 'itemProps', id: 'fileMenu', ownerId: 'strip1', editable: false, component: null });
  eq(h.el('propsEmpty').textContent, 'panel.itemProps.unavailable', 'the placeholder names the compiled-preview limitation');
  ok(h.el('propsEmpty').style.display !== 'none', 'the empty pane is shown');
  eq(h.el('propsBody').style.display, 'none', 'the grid body is hidden for the placeholder');
  // returning to a control (which describes to nothing) restores the DEFAULT empty text (no stale item note)
  h.send({ type: 'select', id: 'button1' });
  h.send({ type: 'props', id: 'button1', component: null });
  eq(h.el('propsEmpty').textContent, 'panel.props.empty', 'the default empty text is restored');
  h.destroy();
});

test('item→Properties: selecting a control after an item clears item mode — a later edit posts WITHOUT ownerId', () => {
  const h = loadPanel();
  h.send({ type: 'itemProps', id: 'fileMenu', ownerId: 'strip1', editable: true, component: itemComp() });
  // a genuine control selection supersedes the item view
  h.send({ type: 'select', id: 'button1' });
  h.send({ type: 'props', id: 'button1', component: { id: 'button1', name: 'button1', type: 'System.Windows.Forms.Button', events: [], properties: [prop('Text', { value: 'hi', sourceExplicit: true, isDefault: false })] } });
  h.resetPosted();
  const input = h.el('props').querySelector('input') as any;
  input.value = 'world';
  input.dispatchEvent(new h.window.Event('change', { bubbles: true }));
  const edits = only(h.posted, 'edit');
  eq(edits.length, 1, 'the control edit posts');
  eq(edits[0].ownerId, undefined, 'after returning to a control the edit carries NO ownerId (item mode cleared)');
  h.destroy();
});

test('item→Properties: after an item is deleted, a bare props(control) for the retained selection exits item mode (the host restores the control)', () => {
  const h = loadPanel();
  // a control was the selection (panel currentId = button1); the user then clicked an item → item grid shown
  h.send({ type: 'select', id: 'button1' });
  h.send({ type: 'itemProps', id: 'fileMenu', ownerId: 'strip1', editable: true, component: itemComp() });
  eq((findPropRow(h, 'Text').querySelector('input') as any).value, 'File', 'the item grid is shown');
  // the host deletes the item and restores the selected control's props via loadProps(currentId) — a bare props message
  // (NO preceding select) whose id matches the panel's currentId. The props gate passes → item mode must exit.
  h.send({ type: 'props', id: 'button1', component: { id: 'button1', name: 'button1', type: 'System.Windows.Forms.Button', events: [], properties: [prop('Text', { value: 'hi', sourceExplicit: true, isDefault: false })] } });
  eq((findPropRow(h, 'Text').querySelector('input') as any).value, 'hi', 'the panel now shows the restored control, not the deleted item');
  h.resetPosted();
  const input = h.el('props').querySelector('input') as any;
  input.value = 'z';
  input.dispatchEvent(new h.window.Event('change', { bubbles: true }));
  eq(only(h.posted, 'edit')[0]?.ownerId, undefined, 'edits now target the control (no ownerId) — item mode fully exited');
  h.destroy();
});

test('item→Properties: Reset works for an EDITABLE item — posts resetProperty tagged with ownerId (routes to the item-reset path)', () => {
  const h = loadPanel();
  h.send({ type: 'itemProps', id: 'fileMenu', ownerId: 'strip1', editable: true, component: itemComp() });
  h.mouse('contextmenu', { clientX: 5, clientY: 5 }, findPropRow(h, 'Text').querySelector('td.name'));
  const reset = h.el('tbMenu').querySelector('.mi');
  ok(!!reset && reset.className.indexOf('disabled') < 0, 'Reset is enabled for a source-explicit prop on an editable item');
  h.click(reset);
  const rst = only(h.posted, 'resetProperty');
  eq(rst.length, 1, 'Reset posts one resetProperty');
  eq([rst[0].id, rst[0].prop, rst[0].ownerId], ['fileMenu', 'Text', 'strip1'], 'the reset targets the item field and carries the strip owner id (item-reset path)');
  h.destroy();
});

test('item→Properties: Reset stays disabled for a READ-ONLY item (net48 unresolved placeholder — currentItemEditable false)', () => {
  const h = loadPanel();
  h.send({ type: 'itemProps', id: 'fileMenu', ownerId: 'strip1', editable: false, component: itemComp() });
  h.mouse('contextmenu', { clientX: 5, clientY: 5 }, findPropRow(h, 'Text').querySelector('td.name'));
  const reset = h.el('tbMenu').querySelector('.mi');
  ok(!!reset && reset.className.indexOf('disabled') >= 0, 'Reset is greyed for a non-editable item');
  h.click(reset);
  eq(only(h.posted, 'resetProperty').length, 0, 'a disabled Reset posts nothing');
  h.destroy();
});

test('item→Properties Events tab: wiring an event on a shown item tags createHandler with ownerId (routes to the item-event path)', () => {
  const h = loadPanel();
  h.send({ type: 'itemProps', id: 'fileMenu', ownerId: 'strip1', editable: true, component: itemComp({ events: [{ name: 'Click', type: 'System.EventHandler', handler: '', category: 'Action' }] }) });
  h.click(h.el('tabEvents'));
  // listHandlers is a plain read (no ownerId tag needed — it replies via `candidates` keyed on the component id)
  eq(only(h.posted, 'listHandlers')[0]?.ownerId, undefined, 'listHandlers is not owner-tagged (a read that never refreshes props)');
  const inp = h.el('events').querySelector('input.evt') as any;
  ok(!!inp, 'the Events tab rendered an event input for the item');
  inp.value = 'fileMenu_Click';
  inp.dispatchEvent(new h.window.Event('change', { bubbles: true }));
  const ch = only(h.posted, 'createHandler');
  eq(ch.length, 1, 'typing a new handler name posts one createHandler');
  eq([ch[0].id, ch[0].event, ch[0].ownerId], ['fileMenu', 'Click', 'strip1'], 'the wiring targets the item field and carries the strip owner id (item-event path)');
  h.destroy();
});

test('item→Properties Events tab: double-clicking an unwired event creates a handler tagged with ownerId', () => {
  const h = loadPanel();
  h.send({ type: 'itemProps', id: 'fileMenu', ownerId: 'strip1', editable: true, component: itemComp({ events: [{ name: 'Click', type: 'System.EventHandler', handler: '', category: 'Action' }] }) });
  h.click(h.el('tabEvents'));
  h.resetPosted();
  const nameTd = Array.prototype.find.call(h.el('events').querySelectorAll('td.name'), (td: any) => td.textContent.indexOf('Click') >= 0) as any;
  ok(!!nameTd, 'the Click event row rendered');
  nameTd.dispatchEvent(new h.window.Event('dblclick', { bubbles: true }));
  const ch = only(h.posted, 'createHandler');
  eq(ch.length, 1, 'double-clicking an unwired event posts createHandler');
  eq(ch[0].ownerId, 'strip1', 'the createHandler carries the strip owner id');
  h.destroy();
});

test('item→Properties (defensive): a non-null but non-editable itemProps (future net48 describe parity) renders the grid READ-ONLY', () => {
  const h = loadPanel();
  h.send({ type: 'itemProps', id: 'fileMenu', ownerId: 'strip1', editable: false, component: itemComp() });
  const row = findPropRow(h, 'Text');
  ok(!!row.querySelector('td.ro'), 'a non-editable item grid renders the value read-only');
  ok(!row.querySelector('input'), 'no editable input for a read-only item prop');
  h.destroy();
});

test('V2-FND-001-S033 TableLayoutPanel child drag publishes the exact logical release point for cell hit testing', () => {
  const h = loadDesigner();
  h.setCanvasRect(100, 50);
  const root = mkCtrl({ id: 'this', name: 'Form1', type: 'System.Windows.Forms.Form', parentId: null, isRoot: true,
    x: 0, y: 0, width: 320, height: 240, depth: 0 });
  const table = mkCtrl({ id: 'table1', name: 'table1', type: 'System.Windows.Forms.TableLayoutPanel', parentId: 'this',
    x: 10, y: 10, width: 240, height: 120, depth: 1 });
  const child = mkCtrl({ id: 'button1', parentId: 'table1', x: 20, y: 20, width: 80, height: 24, depth: 2 });
  h.send({ type: 'layout', controls: [child, table, root] });
  h.send({ type: 'select', id: 'button1' });
  h.send({ type: 'manip', id: 'button1', move: true, resize: false });
  h.resetPosted();
  h.mouse('mousedown', { button: 0, offsetX: 30, offsetY: 30, clientX: 130, clientY: 80 }, h.el('surface'));
  h.mouse('mousemove', { clientX: 260, clientY: 160 });
  h.mouse('mouseup', { clientX: 260, clientY: 160 });
  const moves = only(h.posted, 'manipulate');
  eq(moves.length, 1, 'one table child drag posts one product move intent');
  eq([moves[0].id, moves[0].mode, moves[0].dropX, moves[0].dropY], ['button1', 'move', 160, 110],
    'table child move preserves the canvas-relative release point separately from preview bounds');
  h.destroy();
});

test('V2-FND-001-S034 FlowLayoutPanel child drag uses the same single release-point product intent', () => {
  const h = loadDesigner();
  const root = mkCtrl({ id: 'this', name: 'Form1', type: 'System.Windows.Forms.Form', parentId: null, isRoot: true,
    x: 0, y: 0, width: 320, height: 240, depth: 0 });
  const flow = mkCtrl({ id: 'flow1', name: 'flow1', type: 'System.Windows.Forms.FlowLayoutPanel', parentId: 'this',
    x: 10, y: 10, width: 280, height: 80, depth: 1 });
  const child = mkCtrl({ id: 'buttonC', parentId: 'flow1', x: 150, y: 20, width: 60, height: 24, depth: 2 });
  h.send({ type: 'layout', controls: [child, flow, root] });
  h.send({ type: 'select', id: 'buttonC' });
  h.send({ type: 'manip', id: 'buttonC', move: true, resize: false });
  h.resetPosted();
  h.mouse('mousedown', { button: 0, offsetX: 170, offsetY: 30, clientX: 170, clientY: 30 }, h.el('surface'));
  h.mouse('mousemove', { clientX: 20, clientY: 30 });
  h.mouse('mouseup', { clientX: 20, clientY: 30 });
  const moves = only(h.posted, 'manipulate');
  eq(moves.length, 1, 'one flow child drag posts one product move intent');
  eq([moves[0].id, moves[0].mode, moves[0].dropX, moves[0].dropY], ['buttonC', 'move', 20, 30],
    'flow reorder carries the exact release point used to choose an insertion slot');
  h.destroy();
});

// ================================================================================================================
// RUN
// ================================================================================================================

async function main(): Promise<void> {
  let failures = 0;
  for (const [name, fn] of tests) {
    scenarioEvidence.beginScenarioTest(name);
    try {
      await fn();
      scenarioEvidence.endScenarioTest(true);
      console.log(`  PASS  ${name}`);
    } catch (e) {
      failures++;
      scenarioEvidence.endScenarioTest(false, e);
      console.log(`  FAIL  ${name}\n        ${(e as Error).message}`);
    } finally {
      // Backstop: close any harness a throwing test left open, so a leaked jsdom window (and its live 250ms
      // nudge timer) can't bleed into later tests. The per-test destroy() is the happy path; this covers throws.
      drainHarnesses();
    }
  }
  console.log(`\n${checks} checks across ${tests.length} tests, ${failures} failed`);
  scenarioEvidence.complete(failures === 0);
  scenarioEvidence.writeFromEnvironment();
  if (failures) {
    console.log('WEBVIEW E2E RESULT: FAIL');
    process.exit(1);
  }
  console.log('WEBVIEW E2E RESULT: PASS');
}

main();
/* eslint-enable @typescript-eslint/no-explicit-any */
