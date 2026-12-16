import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

import { createWasmDecryptor } from '../extension/background/wasm-crypto.js';
import { DECRYPT_CODE } from '../extension/shared/protocol.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

const WASM_PATH = path.join(ROOT_DIR, 'dist', 'chromium', 'wasm', 'tegere_wasm.wasm');
const SAMPLE_PNG_PATH = path.join(ROOT_DIR, 'demo', 'sample-credential.png');

const decryptWithSampleWasm = createWasmDecryptor(() => fs.promises.readFile(WASM_PATH));

function makePlainPng(width, height) {
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    crcTable[n] = c >>> 0;
  }
  const crc32 = (buf) => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) {
      c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    }
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const typeBuf = Buffer.from(type, 'ascii');
    const lenBuf = Buffer.alloc(4);
    lenBuf.writeUInt32BE(data.length, 0);
    const crcBuf = Buffer.alloc(4);
    crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
    return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
  };

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2; // RGB

  const raw = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (width * 3 + 1)] = 0;
  }

  return new Uint8Array(
    Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      chunk('IHDR', ihdr),
      chunk('IDAT', zlib.deflateSync(raw)),
      chunk('IEND', Buffer.alloc(0)),
    ]),
  );
}

test('WASM desencripta una imagen PNG real generada por el binario tegere', async (t) => {
  const pngBytes = new Uint8Array(await fs.promises.readFile(SAMPLE_PNG_PATH));
  const started = performance.now();
  const res = await decryptWithSampleWasm(pngBytes, 'tegere-demo-2026');
  const elapsedMs = performance.now() - started;

  t.diagnostic(`Argon2id + decrypt en WASM tardó ${elapsedMs.toFixed(1)} ms`);
  assert.equal(res.ok, true);
  assert.equal(res.code, DECRYPT_CODE.OK);
  assert.equal(res.plaintext, 'S3cr3t#Tegere!2026');
  assert.ok(elapsedMs < 5000, `Latencia inesperada en WASM: ${elapsedMs} ms`);
});

test('WASM devuelve DECRYPTION_FAILED con passphrase errónea y EMPTY_PASSPHRASE si está vacía', async () => {
  const pngBytes = new Uint8Array(await fs.promises.readFile(SAMPLE_PNG_PATH));

  const wrong = await decryptWithSampleWasm(pngBytes, 'clave-incorrecta');
  assert.equal(wrong.ok, false);
  assert.equal(wrong.code, DECRYPT_CODE.DECRYPTION_FAILED);

  const empty = await decryptWithSampleWasm(pngBytes, '');
  assert.equal(empty.ok, false);
  assert.equal(empty.code, DECRYPT_CODE.EMPTY_PASSPHRASE);
});

test('WASM rechaza PNG sin payload oculto y bytes corruptos', async () => {
  const plainPng = makePlainPng(64, 64);
  const noPayload = await decryptWithSampleWasm(plainPng, 'cualquier-clave');
  assert.equal(noPayload.ok, false);
  assert.equal(noPayload.code, DECRYPT_CODE.DECRYPTION_FAILED);

  const corrupt = new Uint8Array([0x00, 0x01, 0x02, 0x03, 0x04]);
  const invalid = await decryptWithSampleWasm(corrupt, 'cualquier-clave');
  assert.equal(invalid.ok, false);
  assert.equal(invalid.code, DECRYPT_CODE.INVALID_IMAGE);
});
