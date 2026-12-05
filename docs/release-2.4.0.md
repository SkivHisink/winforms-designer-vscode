# Release 2.4.0: vendor cohort and applied editors

Date: 2026-10-22  
Status: **IN PROGRESS — implemented; vendor certification GATED (R25-07 deferred); the final acceptance pending**

This record tracks R25-01 through R25-08 in the [2.x roadmap](roadmap-2.0.0-to-3.0.0.md).
This release follows the combined 2.3.0 working tree over `b7717b4`; its final local acceptance is still pending.
The combined [2.3.0 record](release-2.3.0.md), its implementation and unrelated working changes are preserved.
Final 2.4.0 product inputs cannot be frozen until that prerequisite release and the R25 changes have settled.

## Implementation plan

- [x] Read the roadmap, project map, current release boundary and initial dirty-tree state.
- [x] Inventory the actual vendor assemblies and reference environment. The reference machine has DevExpress
  WinForms 21.2.5 and 25.2.5 (.NET Framework and .NET assemblies, a registered license) and Visual Studio 2022 17.14
  and 18.7. The candidate cohort is **DevExpress 25.2.5 for .NET Framework**; 21.2.5 is the second version for R25-05.
- [x] Map the applied editor, action, graph-isolation and adapter lifecycle paths to R25 requirements. Every vendor
  path is so far proven only on `FakeVendor` and DevExpress-shaped source; vendor `UITypeEditor`s run in the modern
  engine without a native editor service.
- [x] R30-13 engine usage history (see the changelog).
- [x] R25-02, assembly facts: the .NET Framework engine's `--vendor-passport` scan (identity, file version, SHA-256,
  architecture, references and the editors, designers and license providers the component types name, read as
  metadata in an unloaded AppDomain) and `scripts/collect-vendor-passport.mjs`, which adds the reference environment
  and the curated facts. The [DevExpress 25.2.5 passport](release-2.4.0/devexpress-25.2.5.passport.json) covers 13
  runtime assemblies.
- [x] R25-02, measured facts from the R25-03 run: the editor kinds exercised, no vendor designer service required
  (the suite's designers, actions and UITypeEditors are not run), and the measured exceptions: the suite resolves from
  the global assembly cache, a failing derived control becomes a placeholder, and with the expired trial the suite's
  About notice blocks the first render after a pause, while Visual Studio showed the suite's expired-trial banner.
  The passport was regenerated for 2.4.0.
- [x] R25-06, native dependency: a control whose native library is missing, lacks the entry point or is of another
  architecture is classified (`nativeDependency`; the .NET engine names the library error, not reflection's wrapper).
  Hang, converter and editor exceptions, invalid editor results and license gates were already isolated and tested.
- [x] R25-06, evidence: in the Extension Host a form whose DevExpress `TextEdit` subclass throws in its constructor
  renders as a partial preview with that control left out, while the healthy 25.2.5 form stays complete, is edited and
  undone. Deleting a suite assembly from the output is no failure on a machine with the suite installed: the engine
  resolves it from the global assembly cache.
- [x] R25-08, product: grant history per package path, `winformsDesigner.restoreAdapterVersion` and
  `winformsDesigner.listAdapters`, with unit tests of the full enable/upgrade/disable/restore cycle leaving the document
  untouched.
- [x] R25-08, evidence: the same cycle in the release 2.3 adapter acceptance (`npm run release24:extension-host`), on
  the .NET and the .NET Framework forms, through public commands only, with an unsaved edit open: enable 0.1.0, an
  in-place upgrade to 0.2.0 reported as changed since enabled and refused until enabled again, disable, a never-enabled
  0.3.0 refused by restore, the 0.1.0 bytes restored without a prompt and listed first. Each adapter edit is undone
  back to the unsaved buffer, and the disk is never written.
- [x] R25-04, grid columns: a source-first `GridView.Columns` editor (`DesignerVendorGridColumnEditor`). Identity is
  the column field; `Name` equals the field; a new column gets a fresh `gridColumnN` field; the list order is the
  `Columns.AddRange` order and the `VisibleIndex` of visible columns; a column referenced elsewhere (sort, format
  rules, summaries) can be edited but not removed; any property outside caption, field name, visibility and width
  makes the collection read-only with the column and property named, so unknown properties are never dropped. Both
  engines describe `GridView.Columns` as this editor's collection. On DevExpress 25.2.5 the sample grid rendered from
  source on the .NET Framework engine, was edited through the engine (reorder, rename, width, add), rendered again
  from the edited source with the new columns, and built.
- [x] R25-04, tab pages: the existing page editor serves `XtraTabControl` and `TabControl` alike. Identity is the page
  field; the collection is the pages attached through `TabPages.Add(this.page)` or a fresh-array
  `TabPages.AddRange(new XtraTabPage[] { … })`. A new page gets the next free `xtraTabPageN` (the base name of the
  page type), with `Name` and `Text` set to it, and is appended with `TabPages.Add`. The order is the order of the page
  expressions in those statements; a reorder rewrites only those expressions, never moves a page's block or touches
  `TabIndex`, and refuses a duplicate attachment, a comment on a page expression or a page that is not a field.
  Removing a page removes its whole subtree; the host's own `SelectedTabPage` assignment goes with it, and any other
  reference from outside the subtree refuses with the referencing control named. On DevExpress 25.2.5 in the
  Extension Host, Add Tab Page appended `xtraTabPage1`, the reorder changed only the two page expressions, the
  `SelectedTabPage` reference stayed, and both survived save, reopen and build.
- [x] R25-03 and R25-05: `npm run release25:vendor-host` (environment-gated: without DevExpress 25.2 and 21.2 for
  .NET Framework it reports GATED). It builds the fixtures against the installed suites and drives the shipped paths in
  a real Extension Host. On VS Code 1.149.0 all 11 scenarios passed: the 25.2.5 form renders from source; a Properties
  edit, Add Tab Page, the TabPages and GridView.Columns editors each change only their own lines; Save, Undo/Redo,
  reopen and the coordinated build keep the saved text. A 21.2.5 form opened beside it runs in its own worker with
  its own graph identity, and each document's live root reports its own suite (21.2's `XtraForm` still has
  `EnableAcrylicAccent`). Upgrading that project to 25.2 and building changes only its graph identity; the other
  document keeps its identity, its unsaved edit and its history. Before building, the coordinated build releases every
  .NET Framework worker's loaded outputs so the build can overwrite them, restarting a worker that does not release in
  time; in these runs both workers were restarted. The scoping is of the graph, not of the process.
  Three runs failed at the very first open after a pause, and one of them waited 90 seconds without an answer. The
  reference machine's 25.2 trial has expired, and the suite then shows its About notice every 30 minutes, on the first
  use in a process (`HKCU\Software\DevExpress\Components\LastAboutShownTime` moved from 02:02:55 to 02:32:55 with the
  failures). Inside the engine
  that notice ("About DevExpress") opens on the engine's hidden desktop and blocks the render until it times out; the
  next open renders in 3–4 seconds. The .NET Framework engine now names such a window when a call has waited on it for
  12 seconds; the designer reports it, restarts the engine, and the suite opens the form again as the message asks.
  Checked by moving `LastAboutShownTime` back so the notice was due.
- [ ] R25-07: `--visual-studio` adds the Visual Studio leg. Visual Studio 18.7 built the project the extension saved
  and loaded the form in its designer with the extension's edits (page order, caption, new page). Its designer
  commands, needed for a Visual Studio-authored change and the return leg, are offered only while Visual Studio has
  keyboard focus, so that part needs an attended run; unattended, the leg reports GATED. Decision of 5 December 2026:
  deferred past 2.4.0 (see the release boundaries below).
- [ ] Run the required final-tree checks, freeze packages, retain evidence and record each R25 verdict.

## Acceptance ledger

| Task | Required evidence | Status |
|---|---|---|
| R25-01 | An actual available vendor product and exact version; repository fixtures are distinguished | DONE — DevExpress WinForms 25.2.5 for .NET Framework, with 21.2.5 as the second version; the vendor runner generates its own fixtures, separate from the FakeVendor test fixtures |
| R25-02 | Passport with assembly hashes, runtime/architecture, service/editor requirements, exceptions and reference identity | DONE — passport regenerated for 2.4.0 with the measured editor kinds and exceptions |
| R25-03 | Real open/select/property/action/collection/save/undo/reopen/build workflow | PASS on VS Code 1.149.0 (local, environment-gated runner) |
| R25-04 | Applied collection identity, naming, references, ordering and unknown-property preservation | PASS — GridView.Columns and TabPages in the running extension on 25.2.5 |
| R25-05 | Two actual suite versions remain isolated; upgrade invalidation is scoped to the changed graph | PASS on VS Code 1.149.0 |
| R25-06 | Hang, editor/converter exception, invalid result, licensing and native dependency failures stay isolated | PASS — a failing derived vendor control in the Extension Host beside a healthy form; the other classes by unit and host tests |
| R25-07 | Archived VS Code → Visual Studio → VS Code source/resource/build round trip | GATED — deferred past 2.4.0; VS Code → Visual Studio (build and designer load) verified; the Visual Studio edit and the return leg need an attended run |
| R25-08 | Enable/disable/upgrade/downgrade preserves the document and reports exact compatibility | PASS on VS Code 1.149.0, both engines |

## Evidence and release boundaries

The first candidate is DevExpress because the repository has a net48 sample. An installed assembly, a successful
runtime render or a repository test fixture alone is not a complete Tier C certification. The exact cohort must
meet the roadmap's threshold and every mandatory workflow. An executable adapter grant and a certification passport
are separate authorities; a passport does not enable code execution.

If licensed artifacts or independent reference evidence are unavailable, the general editor improvements may be
released under their exact scope while vendor certification remains **GATED**. No repository fixture substitutes
for the real vendor cohort. Publication, physical ARM64 and native UI qualification retain their own evidence gates.

**Decision for 2.4.0 (5 December 2026): the Tier C certification of DevExpress 25.2.5 is GATED.** 2.4.0 ships the
editors, the fixes and the vendor checks recorded above under their exact scope, and claims no certified vendor
version: DevExpress keeps working as a generic vendor suite. The certification needs R25-07's attended Visual Studio
round trip (`npm run release25:vendor-host -- --visual-studio`), preferably on a licensed installation, since the
reference machine's 25.2 trial has expired. It remains required before 3.0.0 (R30-03).

The SDK Preview packages target the combined 2.3.x product cohort. Their existing product ranges remain authoritative:
supporting 2.4.0 requires an explicit compatibility decision and package update, with the old package retained as a refusal
witness. Previous acceptance results do not automatically cover modified source, package or dependency bytes.
