import assert from 'node:assert/strict';
import test from 'node:test';

import { MSG } from '../extension/shared/protocol.js';
import { formatPasswordInputsMeta, pingTabFrames } from '../extension/ui/tab-status.js';

test('pingTabFrames suma campos de contraseña en frame principal e iframes activos e ignora frames sin cargar', async () => {
  let receivedTarget = null;
  const ext = {
    scripting: {
      async executeScript({ target }) {
        receivedTarget = target;
        return [
          { frameId: 0, result: { loaded: true, passwordInputs: 1 } },
          { frameId: 12, result: { loaded: true, passwordInputs: 2 } },
          { frameId: 19, result: { loaded: false, passwordInputs: 5 } },
          { frameId: 23, result: null },
        ];
      },
    },
  };

  let fallbackCalled = false;
  const res = await pingTabFrames({
    ext,
    tabId: 42,
    sendTabMessage: async () => {
      fallbackCalled = true;
      return null;
    },
  });

  assert.deepEqual(receivedTarget, { tabId: 42, allFrames: true });
  assert.equal(fallbackCalled, false);
  assert.deepEqual(res, {
    ok: true,
    active: true,
    passwordInputs: 3,
    activeFrames: 2,
  });
});

test('pingTabFrames devuelve null si ningún frame tiene Tegere cargado y falla el fallback', async () => {
  const ext = {
    scripting: {
      async executeScript() {
        return [
          { frameId: 0, result: { loaded: false, passwordInputs: 2 } },
          { frameId: 7, result: { loaded: false, passwordInputs: 1 } },
        ];
      },
    },
  };

  const res = await pingTabFrames({
    ext,
    tabId: 9,
    sendTabMessage: async () => {
      throw new Error('Could not establish connection.');
    },
  });

  assert.equal(res, null);
});

test('pingTabFrames usa sendTabMessage(frameId: 0) como fallback cuando scripting.executeScript falla', async () => {
  const calls = [];
  const ext = {
    scripting: {
      async executeScript() {
        throw new Error('Missing host permission');
      },
    },
  };

  const res = await pingTabFrames({
    ext,
    tabId: 77,
    sendTabMessage: async (tabId, message, frameId) => {
      calls.push({ tabId, message, frameId });
      return { ok: true, active: true, passwordInputs: 1 };
    },
  });

  assert.deepEqual(calls, [{ tabId: 77, message: { type: MSG.PING }, frameId: 0 }]);
  assert.deepEqual(res, {
    ok: true,
    active: true,
    passwordInputs: 1,
    activeFrames: 1,
  });
});

test('formatPasswordInputsMeta formatea singular, plural y valores límite correctamente', () => {
  assert.equal(formatPasswordInputsMeta(0), '0 campos de contraseña detectados.');
  assert.equal(formatPasswordInputsMeta(1), '1 campo de contraseña detectado.');
  assert.equal(formatPasswordInputsMeta(4), '4 campos de contraseña detectados.');
});
