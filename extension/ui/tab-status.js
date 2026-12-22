import { MSG } from '../shared/protocol.js';

/**
 * Formatea el contador de campos de contraseña detectados en el popup.
 */
export function formatPasswordInputsMeta(count) {
  const normalized = Number.isFinite(count) ? Math.max(0, Math.trunc(count)) : 0;
  return normalized === 1
    ? '1 campo de contraseña detectado.'
    : `${normalized} campos de contraseña detectados.`;
}

/**
 * Consulta todos los frames de la pestaña activa para verificar si el content script
 * de Tegere está cargado y sumar los campos de contraseña editables en cada frame.
 */
export async function pingTabFrames({ ext, sendTabMessage, tabId }) {
  if (ext?.scripting?.executeScript) {
    try {
      const results = await ext.scripting.executeScript({
        target: { tabId, allFrames: true },
        func: () => ({
          loaded: Boolean(globalThis.__tegereContentScriptLoaded),
          passwordInputs: document.querySelectorAll(
            'input[type="password"]:not(:disabled):not([readonly])',
          ).length,
        }),
      });

      if (Array.isArray(results)) {
        const activeEntries = results.filter((entry) => entry?.result?.loaded === true);
        if (activeEntries.length > 0) {
          let passwordInputs = 0;
          for (const entry of activeEntries) {
            passwordInputs += Number(entry.result.passwordInputs) || 0;
          }
          return {
            ok: true,
            active: true,
            passwordInputs,
            activeFrames: activeEntries.length,
          };
        }
      }
    } catch {
      // Fallback al mensaje directo en el frame principal si executeScript no tiene permiso o falla.
    }
  }

  try {
    const res = await sendTabMessage(tabId, { type: MSG.PING }, 0);
    if (res?.ok) {
      return {
        ok: true,
        active: true,
        passwordInputs: res.passwordInputs ?? 0,
        activeFrames: 1,
      };
    }
    return null;
  } catch {
    return null;
  }
}
