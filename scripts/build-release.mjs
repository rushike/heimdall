#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const stageDir = path.join(rootDir, 'release-stage');

const args = new Set(process.argv.slice(2));
const doPack = args.has('--pack') || !args.has('--stage-branch');
const doStage = args.has('--stage-branch');
const skipBuild = args.has('--skip-build');

function copyIfExists(relPath) {
  const src = path.join(rootDir, relPath);
  const dst = path.join(stageDir, relPath);
  if (!fs.existsSync(src)) return;
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.cpSync(src, dst, { recursive: true });
}

if (!skipBuild) {
  const pkgMgr = fs.existsSync(path.join(rootDir, 'pnpm-lock.yaml')) ? 'pnpm' : 'npm';
  console.log(`Building dist/ via ${pkgMgr} run build...`);
  execFileSync(pkgMgr, ['run', 'build'], { cwd: rootDir, stdio: 'inherit' });
}

// Recreate clean staging directory containing only runtime release files
fs.rmSync(stageDir, { recursive: true, force: true });
fs.mkdirSync(stageDir, { recursive: true });

for (const rel of [
  'dist',
  'config.default.json',
  'scripts/init-config.mjs',
  'scripts/kerberos-token.mjs',
  'README.md',
  'LICENSE',
]) {
  copyIfExists(rel);
}

// Ensure bin script and helper scripts stay executable
for (const execRel of ['dist/cli.js', 'scripts/init-config.mjs', 'scripts/kerberos-token.mjs']) {
  const full = path.join(stageDir, execRel);
  if (fs.existsSync(full)) {
    fs.chmodSync(full, 0o755);
  }
}

// Write trimmed package.json (zero devDependencies, no prepare script)
const pkg = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8'));
const releasePkg = {
  name: pkg.name,
  version: pkg.version,
  description: pkg.description,
  type: pkg.type,
  license: pkg.license,
  repository: pkg.repository,
  homepage: pkg.homepage,
  bugs: pkg.bugs,
  files: pkg.files,
  main: pkg.main,
  bin: pkg.bin,
  engines: pkg.engines,
  scripts: {
    postinstall: 'node scripts/init-config.mjs',
    start: 'node dist/cli.js start',
  },
  dependencies: pkg.dependencies,
  optionalDependencies: pkg.optionalDependencies,
};

fs.writeFileSync(path.join(stageDir, 'package.json'), JSON.stringify(releasePkg, null, 2) + '\n');
console.log(`Staged clean release files at ${stageDir}`);

if (doPack) {
  const outDir = path.join(rootDir, 'dist-release');
  fs.mkdirSync(outDir, { recursive: true });
  execFileSync('npm', ['pack', '--pack-destination', outDir], { cwd: stageDir, stdio: 'inherit' });
  console.log(`Tarball written to ${outDir}`);
}

if (doStage) {
  console.log('\nNext steps to publish the release branch on the public heimdall repo:');
  console.log(`  1. Copy contents of ${stageDir} onto the orphan/release branch of rushike/heimdall`);
  console.log('  2. git add -A && git commit -m "release: v' + pkg.version + '" && git push origin release');
  console.log('  3. Users can then run: npm install git+https://github.com/rushike/heimdall.git#release');
}
