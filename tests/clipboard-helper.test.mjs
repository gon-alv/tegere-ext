import assert from 'node:assert/strict';
import test from 'node:test';

import {
  copyViaExecCommand,
  createEphemeralClipboardTimer,
  writeClipboardText,
} from '../extension/ui/clipboard-helper.js';

function createMockDocument({ execCommandResult = true, withClipboardData = true } = {}) {
  const listeners = new Map();
  const elements = [];
  const copiedPayloads = [];
  let removed = false;
  let lastSelectionLength = 0;

  const doc = {
    body: {
      appendChild(el) {
        elements.push(el);
      },
    },
    createElement(tag) {
      assert.equal(tag, 'textarea');
      const el = {
        value: '',
        attributes: {},
        style: {},
        setAttribute(k, v) {
          this.attributes[k] = v;
        },
        focus() {},
        select() {
          lastSelectionLength = this.value.length;
        },
        setSelectionRange(start, end) {
          lastSelectionLength = Math.max(0, end - start);
        },
        remove() {
          removed = true;
        },
      };
      return el;
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const list = listeners.get(type);
      if (!list) return;
      const idx = list.indexOf(fn);
      if (idx >= 0) list.splice(idx, 1);
    },
    execCommand(cmd) {
      assert.equal(cmd, 'copy');
      // Simula que el navegador ignora execCommand('copy') cuando la selección está vacía.
      if (lastSelectionLength === 0) {
        return false;
      }

      let defaultPrevented = false;
      const event = {
        clipboardData: withClipboardData
          ? {
              setData(mime, data) {
                copiedPayloads.push({ mime, data });
              },
            }
          : null,
        preventDefault() {
          defaultPrevented = true;
        },
      };

      for (const fn of listeners.get('copy') ?? []) {
        fn(event);
      }

      if (!defaultPrevented && elements[0]) {
        copiedPayloads.push({ mime: 'text/plain', data: elements[0].value });
      }
      return execCommandResult;
    },
  };

  return {
    doc,
    copiedPayloads,
    getCreatedTextarea: () => elements[0] ?? null,
    wasRemoved: () => removed,
    hasCopyListeners: () => (listeners.get('copy')?.length ?? 0) > 0,
  };
}

test('writeClipboardText usa navigator.clipboard.writeText cuando está disponible', async () => {
  const written = [];
  const ok = await writeClipboardText('Secreto#123', {
    nav: {
      clipboard: {
        async writeText(val) {
          written.push(val);
        },
      },
    },
    doc: null,
  });

  assert.equal(ok, true);
  assert.deepEqual(written, ['Secreto#123']);
});

test('writeClipboardText recurre a copyViaExecCommand cuando writeText falla por falta de foco', async () => {
  const mock = createMockDocument();

  const ok = await writeClipboardText('MiClaveSegura', {
    nav: {
      clipboard: {
        async writeText() {
          throw new Error('NotAllowedError: Document is not focused.');
        },
      },
    },
    doc: mock.doc,
  });

  assert.equal(ok, true);
  assert.deepEqual(mock.copiedPayloads, [{ mime: 'text/plain', data: 'MiClaveSegura' }]);
  assert.equal(mock.getCreatedTextarea().value, '');
  assert.equal(mock.wasRemoved(), true);
  assert.equal(mock.hasCopyListeners(), false);
});

test('copyViaExecCommand vacía el portapapeles con cadena vacía usando selección no vacía', () => {
  const mock = createMockDocument();

  const ok = copyViaExecCommand('', mock.doc);

  assert.equal(ok, true);
  assert.deepEqual(mock.copiedPayloads, [{ mime: 'text/plain', data: '' }]);
  assert.equal(mock.getCreatedTextarea().value, '');
  assert.equal(mock.wasRemoved(), true);
  assert.equal(mock.hasCopyListeners(), false);
});

test('copyViaExecCommand devuelve false si el documento no soporta execCommand', () => {
  assert.equal(copyViaExecCommand('abc', null), false);
  assert.equal(copyViaExecCommand('abc', { body: {} }), false);
});

test('createEphemeralClipboardTimer emite ticks y ejecuta onExpire una sola vez; stop() cancela a tiempo', () => {
  let currentNow = 1000;
  let intervalCb = null;
  let clearedId = null;
  const ticks = [];
  let expireCount = 0;

  const timer = createEphemeralClipboardTimer({
    durationMs: 15_000,
    now: () => currentNow,
    setIntervalFn(cb) {
      intervalCb = cb;
      return 99;
    },
    clearIntervalFn(id) {
      clearedId = id;
    },
    onTick(info) {
      ticks.push(info.remainingSeconds);
    },
    onExpire() {
      expireCount += 1;
    },
  });

  assert.deepEqual(ticks, [15]);
  currentNow = 10_200;
  intervalCb();
  assert.deepEqual(ticks, [15, 6]);

  currentNow = 16_500;
  intervalCb();
  assert.deepEqual(ticks, [15, 6, 0]);
  assert.equal(expireCount, 1);
  assert.equal(clearedId, 99);

  // Stop antes de expirar no debe invocar onExpire
  let expireAfterStop = 0;
  let stoppedId = null;
  currentNow = 500;
  const earlyTimer = createEphemeralClipboardTimer({
    durationMs: 10_000,
    now: () => currentNow,
    setIntervalFn() {
      return 123;
    },
    clearIntervalFn(id) {
      stoppedId = id;
    },
    onExpire() {
      expireAfterStop += 1;
    },
  });
  earlyTimer.stop();
  assert.equal(stoppedId, 123);
  assert.equal(expireAfterStop, 0);
  assert.doesNotThrow(() => timer.stop());
});
