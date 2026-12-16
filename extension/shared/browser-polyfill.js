export const ext = globalThis.browser ?? globalThis.chrome ?? null;

/**
 * Registra un listener de mensajes asíncrono compatible con Firefox y Chromium MV3.
 * Siempre invoca `sendResponse` y retorna `true` para mantener abierto el canal.
 */
export function addAsyncMessageListener(handler) {
  if (!ext?.runtime?.onMessage) {
    throw new Error('La API runtime.onMessage no está disponible en este contexto.');
  }

  const listener = (message, sender, sendResponse) => {
    Promise.resolve()
      .then(() => handler(message, sender))
      .then(
        (response) => sendResponse(response),
        (err) =>
          sendResponse({
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          }),
      );
    return true;
  };

  ext.runtime.onMessage.addListener(listener);
  return () => ext.runtime.onMessage.removeListener(listener);
}

/**
 * Envía un mensaje a un tab/frame concreto usando Promises en Firefox y Chromium MV3.
 */
export async function sendTabMessage(tabId, message, frameId = 0) {
  if (!ext?.tabs?.sendMessage) {
    throw new Error('La API tabs.sendMessage no está disponible en este contexto.');
  }
  const options = typeof frameId === 'number' ? { frameId } : undefined;
  return ext.tabs.sendMessage(tabId, message, options);
}
