import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const ROOT_DIR = path.resolve(__dirname, '..', '..');
const DIST_WASM_PATH = path.join(ROOT_DIR, 'dist', 'chromium', 'wasm', 'tegere_wasm.wasm');
const TARGET_WASM_PATH = path.join(
  ROOT_DIR,
  'wasm',
  'target',
  'wasm32-unknown-unknown',
  'release',
  'tegere_wasm.wasm',
);
const BUILD_SCRIPT_PATH = path.join(ROOT_DIR, 'scripts', 'build.mjs');

const LOCK_HASH = crypto.createHash('sha1').update(ROOT_DIR).digest('hex').slice(0, 12);
const BUILD_LOCK_DIR = path.join(os.tmpdir(), `tegere-ext-test-build-${LOCK_HASH}.lock`);
const LOCK_WAIT_MS = 50;
const LOCK_TIMEOUT_MS = 180_000;

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function withBuildLock(fn) {
  const deadline = Date.now() + LOCK_TIMEOUT_MS;

  while (true) {
    try {
      fs.mkdirSync(BUILD_LOCK_DIR);
      break;
    } catch (err) {
      if (err?.code !== 'EEXIST') {
        throw err;
      }
      if (Date.now() >= deadline) {
        fs.rmSync(BUILD_LOCK_DIR, { recursive: true, force: true });
        continue;
      }
      sleepSync(LOCK_WAIT_MS);
    }
  }

  try {
    return fn();
  } finally {
    fs.rmSync(BUILD_LOCK_DIR, { recursive: true, force: true });
  }
}

/**
 * Garantiza que exista el módulo WASM compilado en dist/chromium antes de ejecutar los tests.
 */
export function ensureBuiltWasm() {
  if (fs.existsSync(DIST_WASM_PATH)) {
    return DIST_WASM_PATH;
  }

  return withBuildLock(() => {
    if (fs.existsSync(DIST_WASM_PATH)) {
      return DIST_WASM_PATH;
    }

    const args = [BUILD_SCRIPT_PATH];
    if (fs.existsSync(TARGET_WASM_PATH)) {
      args.push('--skip-cargo');
    }

    const res = spawnSync(process.execPath, args, {
      cwd: ROOT_DIR,
      stdio: 'inherit',
    });

    if (res.status !== 0 || !fs.existsSync(DIST_WASM_PATH)) {
      throw new Error(
        'No se encontró el módulo WASM compilado en dist/chromium/wasm/tegere_wasm.wasm y falló el build automático. ' +
          'Ejecuta "npm run build" e instala el target wasm32-unknown-unknown (por ejemplo, "rustup target add wasm32-unknown-unknown").',
      );
    }

    return DIST_WASM_PATH;
  });
}

/**
 * Lee los bytes del módulo WASM listo en dist/, ejecutando el build automático si falta.
 */
export async function readBuiltWasmBytes() {
  const wasmPath = ensureBuiltWasm();
  return fs.promises.readFile(wasmPath);
}
