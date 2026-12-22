import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');
const EXT_DIR = path.join(ROOT_DIR, 'extension');
const WASM_DIR = path.join(ROOT_DIR, 'wasm');
const WASM_OUT = path.join(
  WASM_DIR,
  'target',
  'wasm32-unknown-unknown',
  'release',
  'tegere_wasm.wasm',
);
const DIST_DIR = path.join(ROOT_DIR, 'dist');

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBytes = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcInput = Buffer.concat([typeBytes, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([lenBuf, typeBytes, data, crcBuf]);
}

function encodeRgbaPng(width, height, rgba) {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    const rowStart = y * (stride + 1);
    raw[rowStart] = 0; // filter None
    rgba.copy(raw, rowStart + 1, y * stride, (y + 1) * stride);
  }

  const idat = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([
    signature,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function renderBrandIcon(size) {
  const rgba = Buffer.alloc(size * size * 4);
  const cx = (size - 1) / 2;
  const cy = (size - 1) / 2;
  const radius = size * 0.44;
  const corner = size * 0.22;

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const idx = (y * size + x) * 4;
      const dx = Math.abs(x - cx);
      const dy = Math.abs(y - cy);
      const inBox = dx <= radius && dy <= radius;
      const cornerDist = Math.hypot(
        Math.max(0, dx - (radius - corner)),
        Math.max(0, dy - (radius - corner)),
      );
      const insideRounded = inBox && cornerDist <= corner;

      if (!insideRounded) {
        rgba[idx] = 0;
        rgba[idx + 1] = 0;
        rgba[idx + 2] = 0;
        rgba[idx + 3] = 0;
        continue;
      }

      // Fondo azul pizarra oscuro (#0f172a) con borde cian sutil
      let r = 15;
      let g = 23;
      let b = 42;

      const borderEdge =
        dx > radius - Math.max(1.2, size * 0.06) ||
        dy > radius - Math.max(1.2, size * 0.06) ||
        cornerDist > corner - Math.max(1.2, size * 0.06);
      if (borderEdge) {
        r = 56;
        g = 189;
        b = 248;
      }

      // Silueta estilizada de escudo / candado central
      const nx = (x - cx) / radius;
      const ny = (y - cy) / radius;
      const inLockBody = Math.abs(nx) <= 0.42 && ny >= -0.05 && ny <= 0.5;
      const shackleDist = Math.hypot(nx, (ny + 0.12) * 1.15);
      const inShackle = ny < -0.02 && shackleDist >= 0.2 && shackleDist <= 0.36;
      const inKeyhole = Math.hypot(nx, (ny - 0.22) * 0.9) <= 0.11;

      if ((inLockBody || inShackle) && !inKeyhole) {
        r = 56;
        g = 189;
        b = 248;
      }

      rgba[idx] = r;
      rgba[idx + 1] = g;
      rgba[idx + 2] = b;
      rgba[idx + 3] = 255;
    }
  }

  return encodeRgbaPng(size, size, rgba);
}

function ensureIcons() {
  const iconsDir = path.join(EXT_DIR, 'icons');
  fs.mkdirSync(iconsDir, { recursive: true });
  for (const size of [16, 48, 128]) {
    const iconPath = path.join(iconsDir, `icon-${size}.png`);
    if (!fs.existsSync(iconPath)) {
      fs.writeFileSync(iconPath, renderBrandIcon(size));
    }
  }
}

function compileWasm() {
  const cargoToml = path.join(WASM_DIR, 'Cargo.toml');
  const res = spawnSync(
    'cargo',
    [
      'build',
      '--manifest-path',
      cargoToml,
      '--target',
      'wasm32-unknown-unknown',
      '--release',
    ],
    { stdio: 'inherit', cwd: ROOT_DIR },
  );
  if (res.status !== 0) {
    throw new Error(
      `cargo build falló con código ${res.status ?? 'desconocido'}. ` +
        'Verifica que el target wasm32-unknown-unknown esté instalado, p. ej. con "rustup target add wasm32-unknown-unknown".',
    );
  }
  if (!fs.existsSync(WASM_OUT)) {
    throw new Error(`No se encontró el binario compilado en ${WASM_OUT}`);
  }
}

function copyExtensionAssets(targetDir) {
  for (const sub of ['shared', 'background', 'content', 'ui', 'icons']) {
    fs.cpSync(path.join(EXT_DIR, sub), path.join(targetDir, sub), {
      recursive: true,
    });
  }
  const wasmDestDir = path.join(targetDir, 'wasm');
  fs.mkdirSync(wasmDestDir, { recursive: true });
  fs.copyFileSync(WASM_OUT, path.join(wasmDestDir, 'tegere_wasm.wasm'));
}

function buildManifest(baseManifest, target) {
  const manifest = structuredClone(baseManifest);
  if (target === 'chromium') {
    manifest.background = {
      service_worker: 'background/service-worker.js',
      type: 'module',
    };
  } else if (target === 'firefox') {
    manifest.background = {
      scripts: ['background/service-worker.js'],
      type: 'module',
    };
    manifest.browser_specific_settings = {
      gecko: {
        id: 'tegere-ext@tegere.local',
        strict_min_version: '140.0',
        data_collection_permissions: {
          required: ['none'],
        },
      },
      gecko_android: {
        strict_min_version: '142.0',
      },
    };
  } else {
    throw new Error(`Destino no soportado: ${target}`);
  }
  return manifest;
}

function main() {
  const skipCargo = process.argv.includes('--skip-cargo');
  if (!skipCargo) {
    compileWasm();
  }

  ensureIcons();

  const baseManifest = JSON.parse(
    fs.readFileSync(path.join(EXT_DIR, 'manifest.base.json'), 'utf8'),
  );

  for (const target of ['chromium', 'firefox']) {
    const targetDir = path.join(DIST_DIR, target);
    fs.rmSync(targetDir, { recursive: true, force: true });
    fs.mkdirSync(targetDir, { recursive: true });

    copyExtensionAssets(targetDir);

    const manifest = buildManifest(baseManifest, target);
    fs.writeFileSync(
      path.join(targetDir, 'manifest.json'),
      `${JSON.stringify(manifest, null, 2)}\n`,
    );
  }

  const wasmSizeKiB = (fs.statSync(WASM_OUT).size / 1024).toFixed(1);
  console.log(`Build completado (${wasmSizeKiB} KiB WASM):`);
  console.log(`  - ${path.relative(ROOT_DIR, path.join(DIST_DIR, 'chromium'))}`);
  console.log(`  - ${path.relative(ROOT_DIR, path.join(DIST_DIR, 'firefox'))}`);
}

main();
