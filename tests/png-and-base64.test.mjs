import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

import { base64ToBytes, bytesToBase64 } from '../extension/shared/base64.js';
import { inspectPngHeader } from '../extension/shared/png-check.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

function makeHeaderOnlyPng(width, height) {
  const buf = new Uint8Array(33);
  buf.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  const view = new DataView(buf.buffer);
  view.setUint32(8, 13, false);
  buf.set([0x49, 0x48, 0x44, 0x52], 12);
  view.setUint32(16, width, false);
  view.setUint32(20, height, false);
  return buf;
}

test('inspectPngHeader valida PNG reales, dimensiones mínimas y formatos inválidos', async () => {
  const realPng = new Uint8Array(
    await fs.promises.readFile(path.join(ROOT_DIR, 'demo', 'sample-credential.png')),
  );
  assert.deepEqual(inspectPngHeader(realPng), {
    valid: true,
    width: 200,
    height: 200,
  });

  // 17 * 11 = 187 píxeles (umbral mínimo exacto)
  assert.deepEqual(inspectPngHeader(makeHeaderOnlyPng(17, 11)), {
    valid: true,
    width: 17,
    height: 11,
  });

  // 10 * 10 = 100 píxeles (< 187)
  const small = inspectPngHeader(makeHeaderOnlyPng(10, 10));
  assert.equal(small.valid, false);
  assert.equal(small.reason, 'IMAGE_TOO_SMALL');

  // JPEG magic
  const jpeg = new Uint8Array(64);
  jpeg.set([0xff, 0xd8, 0xff, 0xe0], 0);
  const nonPng = inspectPngHeader(jpeg);
  assert.equal(nonPng.valid, false);
  assert.equal(nonPng.reason, 'NOT_PNG');

  // Límite de tamaño
  const oversized = inspectPngHeader(makeHeaderOnlyPng(50, 50), 16);
  assert.equal(oversized.valid, false);
  assert.equal(oversized.reason, 'TOO_LARGE');
});

test('inspectPngHeader acepta Uint8Array de otro realm (content scripts de Firefox)', () => {
  const crossRealmBytes = vm.runInNewContext(`(() => {
    const buf = new Uint8Array(33);
    buf.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
    const view = new DataView(buf.buffer);
    view.setUint32(8, 13, false);
    buf.set([0x49, 0x48, 0x44, 0x52], 12);
    view.setUint32(16, 200, false);
    view.setUint32(20, 200, false);
    return buf;
  })()`);

  assert.equal(crossRealmBytes instanceof Uint8Array, false);
  assert.deepEqual(inspectPngHeader(crossRealmBytes), {
    valid: true,
    width: 200,
    height: 200,
  });
  assert.deepEqual(
    Array.from(base64ToBytes(bytesToBase64(crossRealmBytes))),
    Array.from(crossRealmBytes),
  );
});

test('bytesToBase64 y base64ToBytes preservan buffers binarios grandes sin desbordamiento', () => {
  const empty = new Uint8Array(0);
  assert.equal(bytesToBase64(empty), '');
  assert.deepEqual(base64ToBytes(''), empty);

  const large = new Uint8Array(256 * 1024 + 3);
  for (let i = 0; i < large.length; i++) {
    large[i] = (i * 73 + 19) & 0xff;
  }
  const encoded = bytesToBase64(large);
  const decoded = base64ToBytes(encoded);
  assert.deepEqual(decoded, large);
});
