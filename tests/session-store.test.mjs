import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { SessionStore } from '../extension/background/session-store.js';
import { createWasmDecryptor } from '../extension/background/wasm-crypto.js';
import { DECRYPT_CODE, SESSION_MODE } from '../extension/shared/protocol.js';
import { ROOT_DIR, readBuiltWasmBytes } from './helpers/load-wasm.mjs';

const SAMPLE_PNG_PATH = path.join(ROOT_DIR, 'demo', 'sample-credential.png');

const wasmDecryptFn = createWasmDecryptor(readBuiltWasmBytes);

function makeSyntheticValidPngBytes() {
  const buf = new Uint8Array(64);
  buf.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  const view = new DataView(buf.buffer);
  view.setUint32(8, 13, false);
  buf.set([0x49, 0x48, 0x44, 0x52], 12);
  view.setUint32(16, 100, false);
  view.setUint32(20, 100, false);
  return buf;
}

test('SessionStore descarta y pone a cero los bytes tras el 3er intento fallido (WASM real)', async () => {
  const rawPng = await fs.promises.readFile(SAMPLE_PNG_PATH);
  const imageBytes = new Uint8Array(rawPng);
  const store = new SessionStore({ decryptFn: wasmDecryptFn });

  const created = store.createSession({
    imageBytes,
    fileName: 'sample-credential.png',
    tabId: 10,
    frameId: 0,
  });
  assert.equal(created.ok, true);

  const bound = store.bindPrompt({
    sessionId: created.sessionId,
    promptToken: created.promptToken,
    senderTabId: 10,
  });
  assert.equal(bound.ok, true);

  const fail1 = await store.attemptDecrypt(created.sessionId, 'mala-1');
  assert.equal(fail1.ok, false);
  assert.equal(fail1.attempt, 1);
  assert.equal(fail1.maxAttempts, 3);
  assert.equal(fail1.exhausted, false);
  assert.equal(store.hasSession(created.sessionId), true);
  assert.equal(imageBytes.every((b) => b === 0), false);

  const fail2 = await store.attemptDecrypt(created.sessionId, 'mala-2');
  assert.equal(fail2.ok, false);
  assert.equal(fail2.attempt, 2);
  assert.equal(fail2.exhausted, false);
  assert.equal(store.hasSession(created.sessionId), true);

  const fail3 = await store.attemptDecrypt(created.sessionId, 'mala-3');
  assert.equal(fail3.ok, false);
  assert.equal(fail3.attempt, 3);
  assert.equal(fail3.maxAttempts, 3);
  assert.equal(fail3.exhausted, true);
  assert.equal(store.hasSession(created.sessionId), false);
  assert.equal(imageBytes.every((b) => b === 0), true);

  const after = await store.attemptDecrypt(created.sessionId, 'tegere-demo-2026');
  assert.equal(after.ok, false);
  assert.equal(after.code, DECRYPT_CODE.SESSION_NOT_FOUND);
});

test('SessionStore desencripta en el 2do intento y limpia la memoria inmediatamente (WASM real)', async () => {
  const rawPng = await fs.promises.readFile(SAMPLE_PNG_PATH);
  const imageBytes = new Uint8Array(rawPng);
  const store = new SessionStore({ decryptFn: wasmDecryptFn });

  const created = store.createSession({
    imageBytes,
    fileName: 'sample-credential.png',
    tabId: 42,
    frameId: 3,
  });
  assert.equal(created.ok, true);

  const fail1 = await store.attemptDecrypt(created.sessionId, 'incorrecta');
  assert.equal(fail1.ok, false);
  assert.equal(fail1.attempt, 1);

  const success = await store.attemptDecrypt(created.sessionId, 'tegere-demo-2026');
  assert.equal(success.ok, true);
  assert.equal(success.plaintext, 'S3cr3t#Tegere!2026');
  assert.equal(success.tabId, 42);
  assert.equal(success.frameId, 3);
  assert.equal(store.hasSession(created.sessionId), false);
  assert.equal(imageBytes.every((b) => b === 0), true);
});

test('SessionStore valida tokens, bloquea concurrencia, limpia por cancelación, reemplazo y TTL', async () => {
  let resolveSlow;
  const store = new SessionStore({
    ttlMs: 30,
    decryptFn: async (_bytes, pass) => {
      if (pass === 'slow') {
        await new Promise((r) => {
          resolveSlow = r;
        });
        return { ok: true, code: DECRYPT_CODE.OK, plaintext: 'ok-slow' };
      }
      return { ok: false, code: DECRYPT_CODE.DECRYPTION_FAILED, message: 'fail' };
    },
  });

  // 1. Rechaza imagen inválida y limpia buffer
  const badBuf = new Uint8Array([1, 2, 3, 4]);
  const badRes = store.createSession({ imageBytes: badBuf, tabId: 1 });
  assert.equal(badRes.ok, false);
  assert.equal(badBuf.every((b) => b === 0), true);

  // 2. Valida token, tabId y único bindPrompt
  const buf1 = makeSyntheticValidPngBytes();
  const s1 = store.createSession({ imageBytes: buf1, tabId: 7, frameId: 0 });
  assert.equal(s1.ok, true);

  assert.equal(
    store.bindPrompt({ sessionId: s1.sessionId, promptToken: 'wrong', senderTabId: 7 }).ok,
    false,
  );
  assert.equal(
    store.bindPrompt({ sessionId: s1.sessionId, promptToken: s1.promptToken, senderTabId: 99 }).ok,
    false,
  );
  assert.equal(
    store.bindPrompt({ sessionId: s1.sessionId, promptToken: s1.promptToken, senderTabId: 7 }).ok,
    true,
  );
  assert.equal(
    store.bindPrompt({ sessionId: s1.sessionId, promptToken: s1.promptToken, senderTabId: 7 }).ok,
    false,
  );

  // 3. Passphrase vacía no consume intento
  const emptyAttempt = await store.attemptDecrypt(s1.sessionId, '');
  assert.equal(emptyAttempt.code, DECRYPT_CODE.EMPTY_PASSPHRASE);
  assert.equal(emptyAttempt.attempt, 0);

  // 4. Concurrencia bloqueada mientras decryptFn está en curso
  const slowPromise = store.attemptDecrypt(s1.sessionId, 'slow');
  const busyRes = await store.attemptDecrypt(s1.sessionId, 'otra');
  assert.equal(busyRes.code, DECRYPT_CODE.BUSY);
  resolveSlow();
  const slowDone = await slowPromise;
  assert.equal(slowDone.ok, true);
  assert.equal(buf1.every((b) => b === 0), true);

  // 5. Reemplazo en el mismo tab/frame limpia la sesión anterior
  const evictedIds = [];
  const storeEvict = new SessionStore({
    ttlMs: 30,
    decryptFn: async () => ({ ok: true, code: DECRYPT_CODE.OK, plaintext: 'x' }),
    onEvict: (info) => evictedIds.push(info.sessionId),
  });
  const buf2 = makeSyntheticValidPngBytes();
  const buf3 = makeSyntheticValidPngBytes();
  const s2 = storeEvict.createSession({ imageBytes: buf2, tabId: 5, frameId: 0 });
  const s3 = storeEvict.createSession({ imageBytes: buf3, tabId: 5, frameId: 0 });
  assert.deepEqual(evictedIds, [s2.sessionId]);
  assert.equal(buf2.every((b) => b === 0), true);
  assert.equal(storeEvict.hasSession(s3.sessionId), true);

  // 6. Cancelación solo por el tab dueño
  assert.equal(storeEvict.cancelSessionForTab(s3.sessionId, 999), null);
  assert.equal(storeEvict.hasSession(s3.sessionId), true);
  assert.notEqual(storeEvict.cancelSessionForTab(s3.sessionId, 5), null);
  assert.equal(buf3.every((b) => b === 0), true);

  // 7. Expiración por TTL
  const expiredIds = [];
  const storeTtl = new SessionStore({
    ttlMs: 25,
    decryptFn: async () => ({ ok: true, code: DECRYPT_CODE.OK, plaintext: 'x' }),
    onExpire: (info) => expiredIds.push(info.sessionId),
  });
  const buf4 = makeSyntheticValidPngBytes();
  const s4 = storeTtl.createSession({ imageBytes: buf4, tabId: 8, frameId: 0 });
  await new Promise((r) => setTimeout(r, 60));
  assert.deepEqual(expiredIds, [s4.sessionId]);
  assert.equal(storeTtl.hasSession(s4.sessionId), false);
  assert.equal(buf4.every((b) => b === 0), true);
});

test('SessionStore soporta modo CLIPBOARD sin tabId, aísla el binding y limpia al finalizar o agotar intentos', async () => {
  const rawPng = await fs.promises.readFile(SAMPLE_PNG_PATH);
  const bytesOk = new Uint8Array(rawPng);
  const store = new SessionStore({ decryptFn: wasmDecryptFn });

  const created = store.createSession({
    imageBytes: bytesOk,
    fileName: 'sample-credential.png',
    tabId: null,
    mode: SESSION_MODE.CLIPBOARD,
  });
  assert.equal(created.ok, true);

  // Un diálogo web (INJECT) no puede vincular una sesión CLIPBOARD
  const crossBind = store.bindPrompt({
    sessionId: created.sessionId,
    promptToken: created.promptToken,
    senderTabId: null,
    expectedMode: SESSION_MODE.INJECT,
  });
  assert.equal(crossBind.ok, false);
  assert.equal(crossBind.code, 'UNAUTHORIZED');

  const bound = store.bindPrompt({
    sessionId: created.sessionId,
    promptToken: created.promptToken,
    senderTabId: null,
    expectedMode: SESSION_MODE.CLIPBOARD,
  });
  assert.equal(bound.ok, true);

  const decrypted = await store.attemptDecrypt(created.sessionId, 'tegere-demo-2026');
  assert.equal(decrypted.ok, true);
  assert.equal(decrypted.mode, SESSION_MODE.CLIPBOARD);
  assert.equal(decrypted.plaintext, 'S3cr3t#Tegere!2026');
  assert.equal(bytesOk.every((b) => b === 0), true);
  assert.equal(store.hasSession(created.sessionId), false);

  // Agotamiento tras 3 fallos en modo CLIPBOARD
  const bytesFail = new Uint8Array(rawPng);
  const sFail = store.createSession({
    imageBytes: bytesFail,
    fileName: 'sample-credential.png',
    tabId: null,
    mode: SESSION_MODE.CLIPBOARD,
  });
  store.bindPrompt({
    sessionId: sFail.sessionId,
    promptToken: sFail.promptToken,
    senderTabId: null,
    expectedMode: SESSION_MODE.CLIPBOARD,
  });

  await store.attemptDecrypt(sFail.sessionId, 'mal-1');
  await store.attemptDecrypt(sFail.sessionId, 'mal-2');
  const thirdFail = await store.attemptDecrypt(sFail.sessionId, 'mal-3');
  assert.equal(thirdFail.ok, false);
  assert.equal(thirdFail.exhausted, true);
  assert.equal(thirdFail.mode, SESSION_MODE.CLIPBOARD);
  assert.equal(bytesFail.every((b) => b === 0), true);
  assert.equal(store.hasSession(sFail.sessionId), false);
});
