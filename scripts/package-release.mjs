import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');
const DIST_DIR = path.join(ROOT_DIR, 'dist');
const DEFAULT_OUT_DIR = path.join(ROOT_DIR, 'release');

function parseArgs(argv) {
  const opts = {
    skipCargo: false,
    skipBuild: false,
    skipLint: false,
    lintOnly: false,
    force: false,
    outDir: DEFAULT_OUT_DIR,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--skip-cargo') {
      opts.skipCargo = true;
    } else if (arg === '--skip-build') {
      opts.skipBuild = true;
    } else if (arg === '--skip-lint') {
      opts.skipLint = true;
    } else if (arg === '--lint-only') {
      opts.lintOnly = true;
    } else if (arg === '--force') {
      opts.force = true;
    } else if (arg === '--out-dir') {
      const next = argv[i + 1];
      if (!next || next.startsWith('--')) {
        throw new Error('Falta el valor de --out-dir.');
      }
      opts.outDir = path.resolve(next);
      i++;
    } else if (arg.startsWith('--out-dir=')) {
      const value = arg.slice('--out-dir='.length);
      if (!value) {
        throw new Error('Falta el valor de --out-dir.');
      }
      opts.outDir = path.resolve(value);
    } else if (arg === '--help' || arg === '-h') {
      console.log(
        'Uso: node scripts/package-release.mjs [--skip-cargo] [--skip-build] [--skip-lint] [--lint-only] [--out-dir <ruta>] [--force]',
      );
      process.exit(0);
    } else {
      throw new Error(`Opción desconocida: ${arg}`);
    }
  }

  return opts;
}

function readCargoPackageVersion(cargoTomlPath) {
  const content = fs.readFileSync(cargoTomlPath, 'utf8');
  const pkgSectionMatch = content.match(/\[package\]([\s\S]*?)(?:\n\[|$)/);
  if (!pkgSectionMatch) {
    throw new Error(`No se encontró la sección [package] en ${cargoTomlPath}.`);
  }
  const versionMatch = pkgSectionMatch[1].match(/^\s*version\s*=\s*"([^"]+)"/m);
  if (!versionMatch) {
    throw new Error(`No se encontró el campo version en [package] de ${cargoTomlPath}.`);
  }
  return versionMatch[1];
}

function assertSyncedVersions() {
  const manifestPath = path.join(ROOT_DIR, 'extension', 'manifest.base.json');
  const pkgPath = path.join(ROOT_DIR, 'package.json');
  const cargoPath = path.join(ROOT_DIR, 'wasm', 'Cargo.toml');

  const manifestVersion = JSON.parse(fs.readFileSync(manifestPath, 'utf8')).version;
  const packageVersion = JSON.parse(fs.readFileSync(pkgPath, 'utf8')).version;
  const cargoVersion = readCargoPackageVersion(cargoPath);

  if (manifestVersion !== packageVersion || manifestVersion !== cargoVersion) {
    throw new Error(
      `Las versiones no están sincronizadas: manifest.base.json=${manifestVersion}, ` +
        `package.json=${packageVersion}, wasm/Cargo.toml=${cargoVersion}.`,
    );
  }

  return manifestVersion;
}

function runCommand(cmd, args, options = {}) {
  const res = spawnSync(cmd, args, {
    stdio: 'inherit',
    cwd: ROOT_DIR,
    ...options,
  });
  if (res.error) {
    throw new Error(`No se pudo ejecutar ${cmd}: ${res.error.message}`);
  }
  if (res.status !== 0) {
    throw new Error(`${cmd} ${args.join(' ')} falló con código ${res.status ?? 'desconocido'}.`);
  }
}

function isExecutableFile(filePath) {
  try {
    fs.accessSync(filePath, fs.constants.X_OK);
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function findInPath(binName) {
  const pathEnv = process.env.PATH || '';
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, binName);
    if (isExecutableFile(candidate)) {
      return candidate;
    }
  }
  return null;
}

function findCachedNpxWebExt() {
  const npxRoot = path.join(os.homedir(), '.npm', '_npx');
  if (!fs.existsSync(npxRoot)) return null;

  const candidates = [];
  for (const entry of fs.readdirSync(npxRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const binPath = path.join(npxRoot, entry.name, 'node_modules', '.bin', 'web-ext');
    if (isExecutableFile(binPath)) {
      const stat = fs.statSync(binPath);
      candidates.push({ binPath, mtimeMs: stat.mtimeMs });
    }
  }

  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return candidates[0]?.binPath ?? null;
}

function resolveWebExtCommand() {
  const localBin = path.join(ROOT_DIR, 'node_modules', '.bin', 'web-ext');
  if (isExecutableFile(localBin)) {
    return { cmd: localBin, prefixArgs: [] };
  }

  const pathBin = findInPath('web-ext');
  if (pathBin) {
    return { cmd: pathBin, prefixArgs: [] };
  }

  const cachedBin = findCachedNpxWebExt();
  if (cachedBin) {
    return { cmd: cachedBin, prefixArgs: [] };
  }

  return { cmd: 'npx', prefixArgs: ['--yes', 'web-ext'] };
}

function runFirefoxLint() {
  const firefoxDist = path.join(DIST_DIR, 'firefox');
  const { cmd, prefixArgs } = resolveWebExtCommand();
  runCommand(cmd, [...prefixArgs, 'lint', '--source-dir', firefoxDist], {
    env: { ...process.env, NO_UPDATE_NOTIFIER: '1' },
  });
}

function ensureBuild({ skipCargo, skipBuild, lintOnly }) {
  const chromiumManifest = path.join(DIST_DIR, 'chromium', 'manifest.json');
  const firefoxManifest = path.join(DIST_DIR, 'firefox', 'manifest.json');

  if (lintOnly) {
    if (fs.existsSync(firefoxManifest)) {
      return;
    }
    if (skipBuild) {
      throw new Error('Falta dist/firefox/manifest.json. Ejecuta "npm run build" primero.');
    }
    const args = [path.join(ROOT_DIR, 'scripts', 'build.mjs')];
    if (skipCargo) args.push('--skip-cargo');
    runCommand(process.execPath, args);
    return;
  }

  if (skipBuild) {
    if (!fs.existsSync(chromiumManifest) || !fs.existsSync(firefoxManifest)) {
      throw new Error('Faltan artefactos en dist/. Ejecuta "npm run build" antes de empaquetar.');
    }
    return;
  }

  const args = [path.join(ROOT_DIR, 'scripts', 'build.mjs')];
  if (skipCargo) args.push('--skip-cargo');
  runCommand(process.execPath, args);
}

function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(filePath));
  return hash.digest('hex');
}

function isInsideRoot(targetPath) {
  const rel = path.relative(ROOT_DIR, targetPath);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function formatChecksumLabel(archivePath, outDirInsideRoot) {
  if (outDirInsideRoot) {
    return path.relative(ROOT_DIR, archivePath).split(path.sep).join('/');
  }
  return path.basename(archivePath);
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const version = assertSyncedVersions();

  const chromiumArchive = path.join(opts.outDir, `tegere-ext-chromium-${version}.zip`);
  const firefoxArchive = path.join(opts.outDir, `tegere-ext-firefox-${version}.xpi`);

  if (!opts.lintOnly && !opts.force) {
    const existing = [chromiumArchive, firefoxArchive].filter((p) => fs.existsSync(p));
    if (existing.length > 0) {
      throw new Error(
        `Ya existen artefactos para la versión ${version} (${existing.map((p) => path.basename(p)).join(', ')}). ` +
          'Incrementa la versión antes de empaquetar o pasa --force para sobrescribirlos.',
      );
    }
  }

  ensureBuild(opts);

  if (!opts.skipLint) {
    runFirefoxLint();
  }

  if (opts.lintOnly) {
    console.log(`Lint de Firefox completado correctamente (v${version}).`);
    return;
  }

  fs.mkdirSync(opts.outDir, { recursive: true });
  if (opts.force) {
    fs.rmSync(chromiumArchive, { force: true });
    fs.rmSync(firefoxArchive, { force: true });
  }

  runCommand('zip', ['-r', '-9', '-q', chromiumArchive, '.'], {
    cwd: path.join(DIST_DIR, 'chromium'),
  });
  runCommand('zip', ['-r', '-9', '-q', firefoxArchive, '.'], {
    cwd: path.join(DIST_DIR, 'firefox'),
  });

  const outDirInsideRoot = isInsideRoot(opts.outDir);
  const archives = fs
    .readdirSync(opts.outDir)
    .filter((name) => /^tegere-ext-.*\.(zip|xpi)$/.test(name))
    .sort()
    .map((name) => path.join(opts.outDir, name));

  const checksumLines = archives.map((archivePath) => {
    const sum = sha256File(archivePath);
    const label = formatChecksumLabel(archivePath, outDirInsideRoot);
    return `${sum}  ${label}`;
  });

  const checksumsPath = path.join(opts.outDir, 'SHA256SUMS.txt');
  fs.writeFileSync(checksumsPath, `${checksumLines.join('\n')}\n`, 'utf8');

  console.log(`Empaquetado release v${version} completado:`);
  for (const line of checksumLines) {
    console.log(`  ${line}`);
  }
}

try {
  main();
} catch (err) {
  console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}
