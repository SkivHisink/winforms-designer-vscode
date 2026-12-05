// Produces a vendor certification passport: the exact assemblies of one vendor cohort (identity, file version,
// SHA-256, architecture, references, component/editor/designer/license-provider metadata) read by the .NET Framework
// engine without constructing a vendor type, together with the reference environment and the curated facts an
// acceptance run records (required services, editor kinds exercised, known exceptions). A passport is evidence; it
// grants no execution. No absolute path, user name or license content is written.
//
//   node scripts/collect-vendor-passport.mjs --input docs/release-2.4.0/devexpress-25.2.5.passport-input.json
//     --dir "C:\Program Files\DevExpress 25.2\Components\Bin\Framework" --out docs/release-2.4.0/devexpress-25.2.5.passport.json
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const arg = (name) => { const index = process.argv.indexOf(name); return index > 0 ? process.argv[index + 1] : undefined; };
const fail = (message) => { console.error(`vendor passport: ${message}`); process.exit(1); };

const inputPath = arg('--input');
const dir = arg('--dir');
const out = arg('--out');
if (!inputPath || !dir || !out) fail('usage: --input <passport-input.json> --dir <vendor assembly folder> --out <passport.json>');
const input = JSON.parse(fs.readFileSync(inputPath, 'utf8'));
for (const key of ['vendor', 'product', 'version', 'framework', 'assemblies', 'source']) {
  if (input[key] === undefined) fail(`input lacks "${key}"`);
}

const sha256 = (file) => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const run = (command, args) => {
  const result = spawnSync(command, args, { encoding: 'utf8', windowsHide: true });
  return result.status === 0 ? result.stdout.trim() : null;
};

const engine = path.join(repo, 'engine-net48', 'bin', 'Release', 'net48', 'WinFormsDesigner.Engine.Net48.exe');
if (!fs.existsSync(engine)) fail('build the .NET Framework engine first: dotnet build engine-net48 -c Release -p:PlatformTarget=x64');
const scanFile = path.join(os.tmpdir(), `wfd-vendor-passport-${process.pid}.json`);
const scan = spawnSync(engine, ['--vendor-passport', '--dir', dir, '--names', input.assemblies.join(','), '--out', scanFile],
  { encoding: 'utf8', windowsHide: true });
if (!fs.existsSync(scanFile)) fail(`the engine scan failed: ${scan.stderr || scan.stdout}`);
const facts = JSON.parse(fs.readFileSync(scanFile, 'utf8'));
fs.unlinkSync(scanFile);
if (facts.error) fail(`the engine scan failed: ${facts.error}`);
const missing = facts.assemblies.filter((row) => row.error);
if (missing.length) fail(`unreadable cohort assemblies: ${missing.map((row) => `${row.file} (${row.error})`).join(', ')}`);

const vswhere = path.join(process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)', 'Microsoft Visual Studio', 'Installer', 'vswhere.exe');
let visualStudio = [];
if (fs.existsSync(vswhere)) {
  try {
    visualStudio = JSON.parse(run(vswhere, ['-all', '-prerelease', '-format', 'json', '-utf8']) ?? '[]')
      .map((instance) => ({ displayName: instance.displayName, version: instance.installationVersion }))
      .sort((a, b) => String(a.version).localeCompare(String(b.version)));
  } catch { visualStudio = []; }
}

const manifest = JSON.parse(fs.readFileSync(path.join(repo, 'extension', 'package.json'), 'utf8'));
const passport = {
  schema: 'winforms-designer.vendor-passport',
  schemaVersion: 1,
  cohort: { vendor: input.vendor, product: input.product, version: input.version },
  runtime: { framework: input.framework, engine: 'net48', processArchitecture: 'x64' },
  source: input.source,
  assemblies: facts.assemblies.map((row) => ({
    name: row.name, version: row.version, fileVersion: row.fileVersion, publicKeyToken: row.publicKeyToken,
    processorArchitecture: row.processorArchitecture, sha256: row.sha256, references: row.references,
    componentTypes: row.componentTypes, licensedComponentTypes: row.licensedComponentTypes, unreadableTypes: row.unreadableTypes ?? 0,
  })),
  editors: facts.editors,
  designers: facts.designers,
  licenseProviders: facts.licenseProviders,
  requiredServices: input.requiredServices ?? [],
  editorKinds: input.editorKinds ?? [],
  knownExceptions: input.knownExceptions ?? [],
  referenceEnvironment: {
    os: `${os.type()} ${os.release()} ${os.arch()}`,
    node: process.versions.node,
    dotnetSdk: run('dotnet', ['--version']),
    visualStudio,
    product: { extension: manifest.version, net48EngineSha256: sha256(engine) },
  },
};
fs.mkdirSync(path.dirname(out), { recursive: true });
// The passport is published: a curated field that names this machine's home folder or user would leak it.
const published = JSON.stringify(passport);
const user = (() => { try { return os.userInfo().username; } catch { return ''; } })();
for (const local of [os.homedir(), user].filter((value) => value && value.length > 2)) {
  if (published.toLowerCase().includes(local.toLowerCase()) || published.toLowerCase().includes(JSON.stringify(local).slice(1, -1).toLowerCase())) {
    fail('the passport would contain this machine\'s home folder or user name; remove it from the input');
  }
}
fs.writeFileSync(out, JSON.stringify(passport, null, 2) + '\n');
console.log(`vendor passport: ${passport.cohort.vendor} ${passport.cohort.version}, ${passport.assemblies.length} assemblies, `
  + `${passport.editors.length} editors, ${passport.designers.length} designers -> ${path.relative(repo, path.resolve(out))}`);
