import { base64ToBytes } from '../shared/base64.js';
import { addAsyncMessageListener, ext, sendTabMessage } from '../shared/browser-polyfill.js';
import {
  CLIPBOARD_PORT_NAME,
  DECRYPT_CODE,
  EXHAUSTED_CLOSE_DELAY_MS,
  MSG,
  PORT_NAME,
  SESSION_MODE,
} from '../shared/protocol.js';
import { SessionStore } from './session-store.js';
import { compileWasmModule, createWasmDecryptor } from './wasm-crypto.js';

function closeOverlaySafe(tabId, frameId, sessionId) {
  if (typeof tabId !== 'number') return;
  sendTabMessage(tabId, { type: MSG.CLOSE_OVERLAY, sessionId }, frameId).catch(() => {});
}

function disconnectPortSafe(port) {
  try {
    port?.disconnect?.();
  } catch {
    // El puerto ya podía estar desconectado.
  }
}

function postPortSafe(port, payload) {
  try {
    port.postMessage(payload);
    return true;
  } catch {
    return false;
  }
}

const store = new SessionStore({
  decryptFn: createWasmDecryptor(),
  onExpire(expired) {
    disconnectPortSafe(expired.port);
    if (expired.mode !== SESSION_MODE.CLIPBOARD) {
      closeOverlaySafe(expired.tabId, expired.frameId, expired.sessionId);
    }
  },
  onEvict(evicted) {
    disconnectPortSafe(evicted.port);
    if (evicted.mode !== SESSION_MODE.CLIPBOARD) {
      closeOverlaySafe(evicted.tabId, evicted.frameId, evicted.sessionId);
    }
  },
});

// Precompila el módulo WASM al arrancar el worker para acelerar el primer desbloqueo.
compileWasmModule().catch(() => {});

addAsyncMessageListener(async (message, sender) => {
  if (!message || typeof message.type !== 'string') {
    return { ok: false, message: 'Mensaje inválido.' };
  }

  switch (message.type) {
    case MSG.CREATE_SESSION: {
      const tabId = sender?.tab?.id;
      if (typeof tabId !== 'number') {
        return { ok: false, message: 'Solo las pestañas web pueden crear sesiones.' };
      }
      if (typeof message.imageBase64 !== 'string' || message.imageBase64.length === 0) {
        return { ok: false, message: 'Falta el contenido de la imagen.' };
      }

      const imageBytes = base64ToBytes(message.imageBase64);
      message.imageBase64 = '';
      return store.createSession({
        imageBytes,
        fileName: message.fileName,
        tabId,
        frameId: typeof sender.frameId === 'number' ? sender.frameId : 0,
        mode: SESSION_MODE.INJECT,
      });
    }

    case MSG.CREATE_CLIPBOARD_SESSION: {
      const expectedPrefix = ext.runtime.getURL('ui/clipboard.html');
      const senderUrl = sender?.url ?? '';
      if (!senderUrl.startsWith(expectedPrefix)) {
        return {
          ok: false,
          message: 'Contexto no autorizado para desbloqueo a portapapeles.',
        };
      }
      if (typeof message.imageBase64 !== 'string' || message.imageBase64.length === 0) {
        return { ok: false, message: 'Falta el contenido de la imagen.' };
      }

      const imageBytes = base64ToBytes(message.imageBase64);
      message.imageBase64 = '';
      return store.createSession({
        imageBytes,
        fileName: message.fileName,
        tabId: typeof sender?.tab?.id === 'number' ? sender.tab.id : null,
        frameId: 0,
        mode: SESSION_MODE.CLIPBOARD,
      });
    }

    case MSG.CANCEL_SESSION: {
      const destroyed = store.cancelSessionForTab(message.sessionId, sender?.tab?.id);
      if (destroyed?.port) {
        disconnectPortSafe(destroyed.port);
      }
      return { ok: true };
    }

    default:
      return { ok: false, message: `Tipo de mensaje no soportado: ${message.type}` };
  }
});

ext.runtime.onConnect.addListener((port) => {
  const senderUrl = port.sender?.url ?? '';
  let expectedMode = null;

  if (port.name === PORT_NAME && senderUrl.startsWith(ext.runtime.getURL('ui/prompt.html'))) {
    expectedMode = SESSION_MODE.INJECT;
  } else if (
    port.name === CLIPBOARD_PORT_NAME &&
    senderUrl.startsWith(ext.runtime.getURL('ui/clipboard.html'))
  ) {
    expectedMode = SESSION_MODE.CLIPBOARD;
  }

  if (!expectedMode) {
    disconnectPortSafe(port);
    return;
  }

  let boundSessionId = null;
  let scheduledCloseTimer = null;

  port.onMessage.addListener(async (msg) => {
    if (!msg || typeof msg.type !== 'string') return;

    switch (msg.type) {
      case MSG.PROMPT_BIND: {
        const senderTabId = typeof port.sender?.tab?.id === 'number' ? port.sender.tab.id : null;
        const res = store.bindPrompt({
          sessionId: msg.sessionId,
          promptToken: msg.promptToken,
          senderTabId,
          port,
          expectedMode,
        });
        if (res.ok) {
          boundSessionId = msg.sessionId;
        }
        postPortSafe(port, { type: MSG.PROMPT_BOUND, ...res });
        if (!res.ok) {
          disconnectPortSafe(port);
        }
        break;
      }

      case MSG.HEARTBEAT: {
        postPortSafe(port, { type: MSG.HEARTBEAT_ACK });
        break;
      }

      case MSG.PROMPT_CANCEL: {
        if (scheduledCloseTimer) {
          clearTimeout(scheduledCloseTimer);
          scheduledCloseTimer = null;
        }
        if (boundSessionId) {
          const destroyed = store.destroySession(boundSessionId);
          boundSessionId = null;
          if (destroyed && destroyed.mode !== SESSION_MODE.CLIPBOARD) {
            closeOverlaySafe(destroyed.tabId, destroyed.frameId, destroyed.sessionId);
          }
        }
        break;
      }

      case MSG.ATTEMPT_DECRYPT: {
        const sessionId = boundSessionId;
        if (!sessionId) {
          postPortSafe(port, {
            type: MSG.DECRYPT_RESULT,
            ok: false,
            code: DECRYPT_CODE.SESSION_NOT_FOUND,
            exhausted: true,
            message: 'La sesión ya no está activa.',
          });
          return;
        }

        const res = await store.attemptDecrypt(sessionId, msg.passphrase);
        msg.passphrase = '';

        if (res.ok) {
          boundSessionId = null;
          const secret = res.plaintext;
          res.plaintext = '';

          if (res.mode === SESSION_MODE.CLIPBOARD) {
            postPortSafe(port, {
              type: MSG.DECRYPT_RESULT,
              ok: true,
              code: DECRYPT_CODE.OK,
              secret,
            });
            return;
          }

          try {
            const ack = await sendTabMessage(
              res.tabId,
              { type: MSG.INJECT_SECRET, sessionId, secret },
              res.frameId,
            );
            if (ack?.ok) {
              postPortSafe(port, { type: MSG.DECRYPT_RESULT, ok: true, code: DECRYPT_CODE.OK });
            } else {
              postPortSafe(port, {
                type: MSG.DECRYPT_RESULT,
                ok: false,
                code: DECRYPT_CODE.INTERNAL_ERROR,
                exhausted: true,
                message: ack?.message ?? 'No se encontró el campo de contraseña destino.',
              });
              closeOverlaySafe(res.tabId, res.frameId, sessionId);
            }
          } catch {
            postPortSafe(port, {
              type: MSG.DECRYPT_RESULT,
              ok: false,
              code: DECRYPT_CODE.INTERNAL_ERROR,
              exhausted: true,
              message: 'La página de destino se cerró o navegó antes de inyectar.',
            });
          }
          return;
        }

        if (res.exhausted) {
          boundSessionId = null;
          postPortSafe(port, { type: MSG.DECRYPT_RESULT, ...res });
          if (res.mode !== SESSION_MODE.CLIPBOARD && typeof res.tabId === 'number') {
            scheduledCloseTimer = setTimeout(() => {
              scheduledCloseTimer = null;
              closeOverlaySafe(res.tabId, res.frameId, sessionId);
            }, EXHAUSTED_CLOSE_DELAY_MS);
          }
          return;
        }

        postPortSafe(port, { type: MSG.DECRYPT_RESULT, ...res });
        break;
      }
    }
  });

  port.onDisconnect.addListener(() => {
    if (boundSessionId) {
      const destroyed = store.destroySession(boundSessionId);
      boundSessionId = null;
      if (destroyed && destroyed.mode !== SESSION_MODE.CLIPBOARD) {
        closeOverlaySafe(destroyed.tabId, destroyed.frameId, destroyed.sessionId);
      }
    }
  });
});
