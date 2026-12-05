// Release 2.4.0 vendor acceptance on a real DevExpress WinForms installation (R25-03, R25-04, R25-05, R25-07).
//
//   npm run release25:vendor-host -- [--version=stable|1.84.0] [--visual-studio] [--dte=VisualStudio.DTE.18.0]
//
// The vendor suite is licensed software and is not on the CI runners, so this runner is environment-gated: without
// DevExpress 25.2 and 21.2 for .NET Framework it reports GATED and exits 0, unless WFD_REQUIRE_DEVEXPRESS=1.
// WFD_DEVEXPRESS_25_BIN / WFD_DEVEXPRESS_21_BIN override the default installation folders.
//
// Phase "vendor" opens a form built against 25.2 and drives open/select/property/action/collection/save/undo/reopen/
// build, then opens a second form built against 21.2 and upgrades it to 25.2. With --visual-studio the saved 25.2
// project goes through Visual Studio (designer load, Align Lefts, Save All, build) and phase "return" reopens what
// Visual Studio wrote, edits, saves and builds it. Every leg's files are archived with their SHA-256.
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { release21Environment } from './release21-environment.mjs';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const extensionDevelopmentPath = path.join(repo, 'extension');
const requireFromExtension = createRequire(path.join(extensionDevelopmentPath, 'package.json'));
const { runTests } = requireFromExtension('@vscode/test-electron');
const esbuild = requireFromExtension('esbuild');
const cachePath = path.join(extensionDevelopmentPath, '.vscode-test');
const testTemp = path.join(cachePath, 'tmp');
const argument = name => process.argv.find(value => value.startsWith(`--${name}=`))?.slice(name.length + 3);
const version = argument('version') ?? process.env.VSCODE_TEST_VERSION ?? 'stable';
const withVisualStudio = process.argv.includes('--visual-studio');
const dteProgId = argument('dte') ?? 'VisualStudio.DTE.18.0';
if (process.platform !== 'win32') throw new Error('Release 2.4 vendor acceptance requires Windows.');
if (!/^(?:stable|insiders|\d+\.\d+\.\d+)$/.test(version)) throw new Error(`Invalid VS Code version: ${version}`);
if (!/^VisualStudio\.DTE\.\d+\.0$/.test(dteProgId)) throw new Error(`Invalid DTE ProgID: ${dteProgId}`);

const suites = {
  '25.2': process.env.WFD_DEVEXPRESS_25_BIN ?? 'C:\\Program Files\\DevExpress 25.2\\Components\\Bin\\Framework',
  '21.2': process.env.WFD_DEVEXPRESS_21_BIN ?? 'C:\\Program Files (x86)\\DevExpress 21.2\\Components\\Bin\\Framework',
};
const references = dx => ['Data', 'Data.Desktop', ...(dx === '25.2' ? ['Drawing'] : []), 'Printing.Core', 'Utils', 'XtraEditors',
  'XtraGrid', 'XtraPrinting', 'XtraLayout'].map(name => name === 'Printing.Core' ? `DevExpress.Printing.v${dx}.Core` : `DevExpress.${name}.v${dx}`);
const missing = Object.entries(suites).flatMap(([dx, bin]) => references(dx)
  .filter(name => !fs.existsSync(path.join(bin, `${name}.dll`))).map(name => `${name} (${bin})`));
if (missing.length > 0) {
  const message = `Release 2.4 vendor acceptance GATED: DevExpress for .NET Framework is not installed: ${missing.join(', ')}`;
  if (process.env.WFD_REQUIRE_DEVEXPRESS === '1') throw new Error(message);
  console.log(message);
  process.exit(0);
}

fs.mkdirSync(testTemp, { recursive: true });
process.env.TEMP = testTemp;
process.env.TMP = testTemp;
delete process.env.ELECTRON_RUN_AS_NODE;
const fixtureRoot = fs.mkdtempSync(path.join(testTemp, 'release25-vendor-'));
const workspacePath = path.join(fixtureRoot, 'workspace');
const userDataPath = path.join(fixtureRoot, 'user-data');
const extensionsPath = path.join(fixtureRoot, 'extensions');
const callerEvidencePath = process.env.WFD_RELEASE25_EVIDENCE_DIR;
const evidencePath = path.resolve(callerEvidencePath ?? path.join(cachePath, `release25-vendor-${version}`));
fs.mkdirSync(workspacePath, { recursive: true });
fs.mkdirSync(path.join(userDataPath, 'User'), { recursive: true });
// Only the runner's own default folder is cleared; a folder named by the caller must be new or empty.
if (callerEvidencePath === undefined) fs.rmSync(evidencePath, { recursive: true, force: true });
else if (fs.existsSync(evidencePath) && fs.readdirSync(evidencePath).length > 0) {
  throw new Error(`WFD_RELEASE25_EVIDENCE_DIR must name a new or empty folder: ${evidencePath}`);
}
fs.mkdirSync(evidencePath, { recursive: true });
fs.writeFileSync(path.join(userDataPath, 'User', 'settings.json'), `${JSON.stringify({
  'workbench.startupEditor': 'none', 'window.restoreWindows': 'none', 'files.hotExit': 'off',
  'security.workspace.trust.enabled': false, 'winformsDesigner.autoOpenDesigner': false, 'task.saveBeforeRun': 'never',
  'winformsDesigner.toolbox.autoDiscoverProjectControls': false,
}, null, 2)}\n`);

const sha256 = file => createHash('sha256').update(fs.readFileSync(file)).digest('hex');

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { cwd: repo, env: process.env, stdio: 'inherit', windowsHide: true, ...options });
  if (result.error || result.status !== 0) throw result.error ?? new Error(`${command} ${args.join(' ')} failed (${result.status})`);
  return result;
}

function writeProject(name, dx, failingControl = false) {
  const directory = path.join(workspacePath, name);
  fs.mkdirSync(directory, { recursive: true });
  const reference = (version) => references(version).map(assembly =>
    `    <Reference Include="${assembly}"><HintPath>$(DxBin)${assembly}.dll</HintPath><Private>true</Private></Reference>`);
  fs.writeFileSync(path.join(directory, 'DxVendor.csproj'), [
    '<Project Sdk="Microsoft.NET.Sdk">',
    '  <PropertyGroup>',
    '    <OutputType>WinExe</OutputType>',
    '    <TargetFramework>net48</TargetFramework>',
    '    <UseWindowsForms>true</UseWindowsForms>',
    '    <PlatformTarget>x64</PlatformTarget>',
    '    <LangVersion>latest</LangVersion>',
    '    <AssemblyName>DxVendor</AssemblyName>',
    '    <RootNamespace>DxVendor</RootNamespace>',
    `    <DxVersion>${dx}</DxVersion>`,
    '  </PropertyGroup>',
    // What Visual Studio itself writes for a form in an SDK-style project; without SubType it opens the code editor.
    '  <ItemGroup>',
    '    <Compile Update="VendorForm.cs"><SubType>Form</SubType></Compile>',
    '    <Compile Update="VendorForm.Designer.cs"><DependentUpon>VendorForm.cs</DependentUpon></Compile>',
    '  </ItemGroup>',
    ...Object.entries(suites).flatMap(([version, bin]) => [
      `  <PropertyGroup Condition="'$(DxVersion)' == '${version}'"><DxBin>${bin}\\</DxBin></PropertyGroup>`,
      `  <ItemGroup Condition="'$(DxVersion)' == '${version}'">`, ...reference(version), '  </ItemGroup>']),
    '</Project>', '',
  ].join('\r\n'));
  fs.writeFileSync(path.join(directory, 'VendorForm.cs'), [
    'namespace DxVendor', '{',
    '    public partial class VendorForm : DevExpress.XtraEditors.XtraForm', '    {',
    '        public VendorForm()', '        {', '            InitializeComponent();', '        }', '',
    '        [System.STAThread]', '        private static void Main()', '        {',
    '            System.Windows.Forms.Application.Run(new VendorForm());', '        }', '    }', '}', '',
  ].join('\r\n'));
  let designer = designerSource().join('\r\n');
  if (failingControl) {
    // A DevExpress subclass whose constructor throws: the shape of a third-party control that fails at design time.
    fs.writeFileSync(path.join(directory, 'FailingEdit.cs'), ['namespace DxVendor', '{',
      '    public class FailingEdit : DevExpress.XtraEditors.TextEdit', '    {',
      '        public FailingEdit()', '        {', '            throw new System.InvalidOperationException("R25 vendor control failure");',
      '        }', '    }', '}', ''].join('\r\n'));
    designer = designer.replace('this.textName = new DevExpress.XtraEditors.TextEdit();', 'this.textName = new DxVendor.FailingEdit();')
      .replace('private DevExpress.XtraEditors.TextEdit textName;', 'private DxVendor.FailingEdit textName;');
  }
  fs.writeFileSync(path.join(directory, 'VendorForm.Designer.cs'), designer);
  fs.writeFileSync(path.join(directory, 'VendorForm.resx'), [
    '<?xml version="1.0" encoding="utf-8"?>', '<root>',
    '  <resheader name="resmimetype"><value>text/microsoft-resx</value></resheader>',
    '  <resheader name="version"><value>2.0</value></resheader>',
    '  <resheader name="reader"><value>System.Resources.ResXResourceReader, System.Windows.Forms, Version=4.0.0.0, Culture=neutral, PublicKeyToken=b77a5c561934e089</value></resheader>',
    '  <resheader name="writer"><value>System.Resources.ResXResourceWriter, System.Windows.Forms, Version=4.0.0.0, Culture=neutral, PublicKeyToken=b77a5c561934e089</value></resheader>',
    '</root>', '',
  ].join('\r\n'));
  return path.join(directory, 'DxVendor.csproj');
}

/** The shape DevExpress's Visual Studio designer writes for an XtraForm with a tab control and a grid. */
function designerSource() {
  return [
    'namespace DxVendor', '{', '    partial class VendorForm', '    {',
    '        private System.ComponentModel.IContainer components = null;', '',
    '        protected override void Dispose(bool disposing)', '        {',
    '            if (disposing && (components != null))', '            {', '                components.Dispose();', '            }',
    '            base.Dispose(disposing);', '        }', '',
    '        #region Windows Form Designer generated code', '',
    '        private void InitializeComponent()', '        {',
    '            this.labelTitle = new DevExpress.XtraEditors.LabelControl();',
    '            this.xtraTabControl1 = new DevExpress.XtraTab.XtraTabControl();',
    '            this.tabGeneral = new DevExpress.XtraTab.XtraTabPage();',
    '            this.textName = new DevExpress.XtraEditors.TextEdit();',
    '            this.tabGrid = new DevExpress.XtraTab.XtraTabPage();',
    '            this.gridControl1 = new DevExpress.XtraGrid.GridControl();',
    '            this.gridView1 = new DevExpress.XtraGrid.Views.Grid.GridView();',
    '            this.colName = new DevExpress.XtraGrid.Columns.GridColumn();',
    '            this.colCity = new DevExpress.XtraGrid.Columns.GridColumn();',
    '            this.simpleButtonOk = new DevExpress.XtraEditors.SimpleButton();',
    '            ((System.ComponentModel.ISupportInitialize)(this.xtraTabControl1)).BeginInit();',
    '            this.xtraTabControl1.SuspendLayout();',
    '            this.tabGeneral.SuspendLayout();',
    '            ((System.ComponentModel.ISupportInitialize)(this.textName.Properties)).BeginInit();',
    '            this.tabGrid.SuspendLayout();',
    '            ((System.ComponentModel.ISupportInitialize)(this.gridControl1)).BeginInit();',
    '            ((System.ComponentModel.ISupportInitialize)(this.gridView1)).BeginInit();',
    '            this.SuspendLayout();',
    '            // ', '            // labelTitle', '            // ',
    '            this.labelTitle.Location = new System.Drawing.Point(16, 12);',
    '            this.labelTitle.Name = "labelTitle";',
    '            this.labelTitle.Size = new System.Drawing.Size(52, 13);',
    '            this.labelTitle.TabIndex = 0;',
    '            this.labelTitle.Text = "Customers";',
    '            // ', '            // xtraTabControl1', '            // ',
    '            this.xtraTabControl1.Location = new System.Drawing.Point(12, 36);',
    '            this.xtraTabControl1.Name = "xtraTabControl1";',
    '            this.xtraTabControl1.SelectedTabPage = this.tabGeneral;',
    '            this.xtraTabControl1.Size = new System.Drawing.Size(496, 268);',
    '            this.xtraTabControl1.TabIndex = 1;',
    '            this.xtraTabControl1.TabPages.AddRange(new DevExpress.XtraTab.XtraTabPage[] {',
    '            this.tabGeneral,',
    '            this.tabGrid});',
    '            // ', '            // tabGeneral', '            // ',
    '            this.tabGeneral.Controls.Add(this.textName);',
    '            this.tabGeneral.Name = "tabGeneral";',
    '            this.tabGeneral.Size = new System.Drawing.Size(494, 243);',
    '            this.tabGeneral.Text = "General";',
    '            // ', '            // textName', '            // ',
    '            this.textName.Location = new System.Drawing.Point(16, 16);',
    '            this.textName.Name = "textName";',
    '            this.textName.Size = new System.Drawing.Size(220, 20);',
    '            this.textName.TabIndex = 0;',
    '            // ', '            // tabGrid', '            // ',
    '            this.tabGrid.Controls.Add(this.gridControl1);',
    '            this.tabGrid.Name = "tabGrid";',
    '            this.tabGrid.Size = new System.Drawing.Size(494, 243);',
    '            this.tabGrid.Text = "Grid";',
    '            // ', '            // gridControl1', '            // ',
    '            this.gridControl1.Dock = System.Windows.Forms.DockStyle.Fill;',
    '            this.gridControl1.Location = new System.Drawing.Point(0, 0);',
    '            this.gridControl1.MainView = this.gridView1;',
    '            this.gridControl1.Name = "gridControl1";',
    '            this.gridControl1.Size = new System.Drawing.Size(494, 243);',
    '            this.gridControl1.TabIndex = 0;',
    '            this.gridControl1.ViewCollection.AddRange(new DevExpress.XtraGrid.Views.Base.BaseView[] {',
    '            this.gridView1});',
    '            // ', '            // gridView1', '            // ',
    '            this.gridView1.Columns.AddRange(new DevExpress.XtraGrid.Columns.GridColumn[] {',
    '            this.colName,',
    '            this.colCity});',
    '            this.gridView1.GridControl = this.gridControl1;',
    '            this.gridView1.Name = "gridView1";',
    '            // ', '            // colName', '            // ',
    '            this.colName.Caption = "Name";',
    '            this.colName.FieldName = "Name";',
    '            this.colName.Name = "colName";',
    '            this.colName.Visible = true;',
    '            this.colName.VisibleIndex = 0;',
    '            this.colName.Width = 160;',
    '            // ', '            // colCity', '            // ',
    '            this.colCity.Caption = "City";',
    '            this.colCity.FieldName = "City";',
    '            this.colCity.Name = "colCity";',
    '            this.colCity.Visible = true;',
    '            this.colCity.VisibleIndex = 1;',
    '            this.colCity.Width = 140;',
    '            // ', '            // simpleButtonOk', '            // ',
    '            this.simpleButtonOk.Location = new System.Drawing.Point(408, 316);',
    '            this.simpleButtonOk.Name = "simpleButtonOk";',
    '            this.simpleButtonOk.Size = new System.Drawing.Size(100, 28);',
    '            this.simpleButtonOk.TabIndex = 2;',
    '            this.simpleButtonOk.Text = "OK";',
    '            // ', '            // VendorForm', '            // ',
    '            this.AutoScaleDimensions = new System.Drawing.SizeF(6F, 13F);',
    '            this.AutoScaleMode = System.Windows.Forms.AutoScaleMode.Font;',
    '            this.ClientSize = new System.Drawing.Size(520, 356);',
    '            this.Controls.Add(this.simpleButtonOk);',
    '            this.Controls.Add(this.xtraTabControl1);',
    '            this.Controls.Add(this.labelTitle);',
    '            this.Name = "VendorForm";',
    '            this.Text = "Vendor form";',
    '            ((System.ComponentModel.ISupportInitialize)(this.xtraTabControl1)).EndInit();',
    '            this.xtraTabControl1.ResumeLayout(false);',
    '            this.tabGeneral.ResumeLayout(false);',
    '            ((System.ComponentModel.ISupportInitialize)(this.textName.Properties)).EndInit();',
    '            this.tabGrid.ResumeLayout(false);',
    '            ((System.ComponentModel.ISupportInitialize)(this.gridControl1)).EndInit();',
    '            ((System.ComponentModel.ISupportInitialize)(this.gridView1)).EndInit();',
    '            this.ResumeLayout(false);',
    '            this.PerformLayout();', '', '        }', '',
    '        #endregion', '',
    '        private DevExpress.XtraEditors.LabelControl labelTitle;',
    '        private DevExpress.XtraTab.XtraTabControl xtraTabControl1;',
    '        private DevExpress.XtraTab.XtraTabPage tabGeneral;',
    '        private DevExpress.XtraEditors.TextEdit textName;',
    '        private DevExpress.XtraTab.XtraTabPage tabGrid;',
    '        private DevExpress.XtraGrid.GridControl gridControl1;',
    '        private DevExpress.XtraGrid.Views.Grid.GridView gridView1;',
    '        private DevExpress.XtraGrid.Columns.GridColumn colName;',
    '        private DevExpress.XtraGrid.Columns.GridColumn colCity;',
    '        private DevExpress.XtraEditors.SimpleButton simpleButtonOk;',
    '    }', '}', '',
  ];
}

function writeBuildTask(projects) {
  fs.writeFileSync(path.join(workspacePath, 'Release25Build.proj'), [
    '<Project>', '  <Target Name="Build">',
    `    <MSBuild Projects="${projects.map(name => `${name}\\DxVendor.csproj`).join(';')}" Targets="Restore;Build"`,
    '      Properties="Configuration=Release;PlatformTarget=x64" />', '  </Target>', '</Project>', '',
  ].join('\r\n'));
  fs.mkdirSync(path.join(workspacePath, '.vscode'), { recursive: true });
  fs.writeFileSync(path.join(workspacePath, '.vscode', 'tasks.json'), `${JSON.stringify({
    version: '2.0.0', tasks: [{ label: 'Release25 Build', type: 'process', command: 'dotnet.exe',
      args: ['msbuild', '${workspaceFolder}/Release25Build.proj', '-t:Build', '-nologo', '-v:q'],
      group: { kind: 'build', isDefault: true }, problemMatcher: '$msCompile',
      presentation: { reveal: 'never', panel: 'dedicated' } }],
  }, null, 2)}\n`);
}

/** The cohort the build actually copied next to each fixture, read as metadata by the product's own scanner. */
function scanOutput(project) {
  const engine = path.join(repo, 'engine-net48', 'bin', 'Release', 'net48', 'WinFormsDesigner.Engine.Net48.exe');
  const out = path.join(fixtureRoot, `${project}-scan.json`);
  spawnSync(engine, ['--vendor-passport', '--dir', path.join(workspacePath, project, 'bin', 'Release', 'net48'),
    '--prefix', 'DevExpress.', '--out', out], { windowsHide: true });
  if (!fs.existsSync(out)) throw new Error(`The vendor scan of ${project} produced no result.`);
  const facts = JSON.parse(fs.readFileSync(out, 'utf8'));
  if (facts.error) throw new Error(`The vendor scan of ${project} failed: ${facts.error}`);
  return facts.assemblies.map(row => ({ file: row.file, name: row.name, version: row.version, fileVersion: row.fileVersion,
    processorArchitecture: row.processorArchitecture, sha256: row.sha256 }));
}

function archive(project, leg) {
  const directory = path.join(workspacePath, project);
  const destination = path.join(evidencePath, leg);
  fs.mkdirSync(destination, { recursive: true });
  const files = {};
  for (const name of ['DxVendor.csproj', 'VendorForm.cs', 'VendorForm.Designer.cs', 'VendorForm.resx']) {
    if (!fs.existsSync(path.join(directory, name))) continue;
    fs.copyFileSync(path.join(directory, name), path.join(destination, name));
    files[name] = sha256(path.join(directory, name));
  }
  return files;
}

async function launch(phase, testedBuild) {
  const cachedExecutable = path.join(cachePath, `vscode-win32-${process.arch}-archive-${version}`, 'Code.exe');
  await runTests({ version, cachePath,
    ...(fs.existsSync(cachedExecutable) ? { vscodeExecutablePath: cachedExecutable } : {}),
    extensionDevelopmentPath, extensionTestsPath: path.join(extensionDevelopmentPath, 'dist', 'release25-vendor-extension-host-suite.cjs'),
    extensionTestsEnv: { WFD_EXTENSION_HOST_E2E: '1', VSCODE_TEST_VERSION: version, WFD_RELEASE25_PHASE: phase },
    launchArgs: [workspacePath, '--new-window', `--user-data-dir=${userDataPath}`, `--extensions-dir=${extensionsPath}`,
      '--disable-extensions', '--skip-welcome', '--skip-release-notes'],
  });
  const report = JSON.parse(fs.readFileSync(path.join(workspacePath, `.release25-vendor-${phase}-results.json`), 'utf8'));
  if (report.failed !== 0 || report.scenarios.length !== report.expectedScenarioCount
    || report.scenarios.some(row => row.passed !== true)) throw new Error(`Release 2.4 vendor ${phase} ledger is incomplete.`);
  for (const [file, expected] of Object.entries(testedBuild.sha256)) {
    if (sha256(path.join(repo, file)) !== expected) throw new Error(`Tested binary changed while acceptance ran: ${file}`);
  }
  return report;
}

let succeeded = false;
let visualStudioGated = false;
const evidence = { schema: 'winforms-designer.release25-vendor-acceptance', requestedVSCodeVersion: version,
  startedAt: new Date().toISOString(), environment: release21Environment(repo), cohorts: {}, legs: {} };
try {
  run('dotnet.exe', ['build', path.join(repo, 'engine', 'Engine.csproj'), '-c', 'Release', '-p:PlatformTarget=x64', '--nologo', '-v:q']);
  run('dotnet.exe', ['build', path.join(repo, 'engine-net48', 'Engine.Net48.csproj'), '-c', 'Release', '-p:PlatformTarget=x64', '--nologo', '-v:q']);
  for (const [project, dx] of [['Dx252', '25.2'], ['Dx212', '21.2'], ['Dx252Broken', '25.2']]) {
    run('dotnet.exe', ['build', writeProject(project, dx, project === 'Dx252Broken'), '-c', 'Release', '-p:PlatformTarget=x64', '--nologo', '-v:q']);
    evidence.cohorts[project] = { requested: dx, assemblies: scanOutput(project) };
  }
  // The installer registers the strong-named suite in the GAC, which the .NET Framework loader prefers to the output.
  const gac = path.join(process.env.windir ?? 'C:\\Windows', 'Microsoft.NET', 'assembly', 'GAC_MSIL');
  evidence.globalAssemblyCache = Object.fromEntries(Object.keys(suites).flatMap(dx => references(dx))
    .map(name => [name, fs.existsSync(path.join(gac, name)) ? fs.readdirSync(path.join(gac, name)) : []]));
  writeBuildTask(['Dx252', 'Dx212']);
  for (const [entryPoint, outfile] of [['src/extension.ts', 'dist/extension.js'],
    ['src/release25-vendor-extension-host-suite.ts', 'dist/release25-vendor-extension-host-suite.cjs']]) {
    await esbuild.build({ absWorkingDir: extensionDevelopmentPath, entryPoints: [entryPoint], outfile,
      bundle: true, platform: 'node', target: 'node18', format: 'cjs', external: ['vscode'], sourcemap: true });
  }
  evidence.testedBuild = { sha256: Object.fromEntries([
    'extension/dist/extension.js', 'extension/dist/release25-vendor-extension-host-suite.cjs', 'extension/package.json',
    'extension/media/designer.js', 'extension/media/panel.js', 'scripts/run-release25-vendor-host-tests.mjs',
    'engine/bin/Release/net10.0-windows/WinFormsDesigner.Engine.dll',
    'engine-net48/bin/Release/net48/WinFormsDesigner.Engine.Net48.exe',
  ].map(file => [file, sha256(path.join(repo, file))])) };
  evidence.legs.fixture = archive('Dx252', 'fixture');
  evidence.vendor = await launch('vendor', evidence.testedBuild);
  evidence.legs.vscode = archive('Dx252', 'vscode-leg');
  evidence.cohorts.Dx212Upgraded = { requested: '25.2', assemblies: scanOutput('Dx212') };
  console.log(`Release 2.4 vendor phase: ${evidence.vendor.scenarios.length} scenarios passed (VS Code ${evidence.vendor.vscodeVersion}).`);

  if (withVisualStudio) {
    const copy = path.join(workspacePath, 'Dx252Vs');
    fs.mkdirSync(copy, { recursive: true });
    for (const name of ['DxVendor.csproj', 'VendorForm.cs', 'VendorForm.Designer.cs', 'VendorForm.resx']) {
      fs.copyFileSync(path.join(workspacePath, 'Dx252', name), path.join(copy, name));
    }
    const manifest = path.join(evidencePath, 'visual-studio-leg', 'manifest.json');
    spawnSync('pwsh.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(repo, 'scripts', 'run-release25-visual-studio-roundtrip.ps1'),
      '-ProjectDirectory', copy, '-EvidenceDirectory', path.dirname(manifest), '-DteProgId', dteProgId],
    { cwd: repo, env: process.env, stdio: 'inherit', windowsHide: true });
    if (!fs.existsSync(manifest)) throw new Error('The Visual Studio leg wrote no manifest.');
    evidence.visualStudio = JSON.parse(fs.readFileSync(manifest, 'utf8'));
    evidence.legs.visualStudio = archive('Dx252Vs', 'visual-studio-leg');
    if (evidence.visualStudio.status === 'GATED') {
      // The requested round trip did not happen: the run is GATED, never PASS, and exits non-zero.
      visualStudioGated = true;
      console.log(`Release 2.4 Visual Studio round trip GATED: ${evidence.visualStudio.gatedReason}`);
    } else {
      if (evidence.visualStudio.status !== 'PASS') throw new Error(`The Visual Studio leg did not pass: ${evidence.visualStudio.error ?? ''}`);
      writeBuildTask(['Dx252Vs']);
      evidence.return = await launch('return', evidence.testedBuild);
      evidence.legs.return = archive('Dx252Vs', 'return-leg');
      console.log(`Release 2.4 Visual Studio round trip: ${evidence.return.scenarios.length} return scenarios passed.`);
    }
  }
  succeeded = true;
} finally {
  evidence.completedAt = new Date().toISOString();
  evidence.status = !succeeded ? 'FAIL' : visualStudioGated ? 'GATED' : 'PASS';
  if (succeeded && visualStudioGated) process.exitCode = 3;
  fs.writeFileSync(path.join(evidencePath, 'evidence.json'), `${JSON.stringify(evidence, null, 2)}\n`);
  console.log(`Release 2.4 vendor evidence: ${evidencePath}`);
  if (succeeded) {
    const relative = path.relative(testTemp, fixtureRoot);
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative)
      || !path.basename(fixtureRoot).startsWith('release25-vendor-')) throw new Error('Refusing cleanup outside the generated workspace.');
    fs.rmSync(fixtureRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  } else console.error(`Failed Release 2.4 vendor workspace retained: ${fixtureRoot}`);
}
