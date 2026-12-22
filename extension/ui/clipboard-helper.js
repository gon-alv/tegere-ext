/**
 * Copia `text` al portapapeles mediante `execCommand('copy')` e interceptación del evento
 * `copy`. Usa un carácter dummy cuando `text === ''` para evitar que una selección vacía
 * convierta `execCommand('copy')` en no-op.
 */
export function copyViaExecCommand(text, doc = globalThis.document) {
  const value = typeof text === 'string' ? text : '';
  if (!doc?.body || typeof doc.createElement !== 'function' || typeof doc.execCommand !== 'function') {
    return false;
  }

  const textarea = doc.createElement('textarea');
  textarea.setAttribute('readonly', '');
  textarea.setAttribute('aria-hidden', 'true');
  textarea.style.cssText =
    'position:fixed;left:-9999px;top:0;width:1px;height:1px;opacity:0;pointer-events:none;';
  textarea.value = value.length > 0 ? value : ' ';

  let intercepted = false;
  const onCopy = (event) => {
    if (event?.clipboardData && typeof event.clipboardData.setData === 'function') {
      event.clipboardData.setData('text/plain', value);
      event.preventDefault?.();
      intercepted = true;
    }
  };

  doc.addEventListener('copy', onCopy, { capture: true });
  doc.body.appendChild(textarea);

  try {
    try {
      textarea.focus?.({ preventScroll: true });
    } catch {
      textarea.focus?.();
    }
    textarea.select?.();
    if (typeof textarea.setSelectionRange === 'function') {
      textarea.setSelectionRange(0, textarea.value.length);
    }

    const ok = Boolean(doc.execCommand('copy'));
    return value.length === 0 ? intercepted : Boolean(ok || intercepted);
  } catch {
    return false;
  } finally {
    doc.removeEventListener('copy', onCopy, { capture: true });
    textarea.value = '';
    textarea.remove?.();
  }
}

/**
 * Escribe texto en el portapapeles usando la API Clipboard asíncrona y recurriendo
 * a `copyViaExecCommand` si la página perdió el foco o la API no está disponible.
 */
export async function writeClipboardText(
  text,
  { nav = globalThis.navigator, doc = globalThis.document } = {},
) {
  const value = typeof text === 'string' ? text : '';

  if (typeof nav?.clipboard?.writeText === 'function') {
    try {
      await nav.clipboard.writeText(value);
      return true;
    } catch {
      // Fallback a execCommand cuando la ventana perdió el foco.
    }
  }

  return copyViaExecCommand(value, doc);
}

/**
 * Crea un temporizador regresivo para limpiar el portapapeles tras `durationMs`.
 */
export function createEphemeralClipboardTimer({
  durationMs,
  tickIntervalMs = 250,
  now = () => Date.now(),
  setIntervalFn = globalThis.setInterval.bind(globalThis),
  clearIntervalFn = globalThis.clearInterval.bind(globalThis),
  onTick,
  onExpire,
}) {
  const safeDuration = Number.isFinite(durationMs) && durationMs > 0 ? durationMs : 0;
  const expiresAt = now() + safeDuration;
  let timerId = null;
  let stopped = false;

  const stop = () => {
    if (stopped) return;
    stopped = true;
    if (timerId !== null) {
      clearIntervalFn(timerId);
      timerId = null;
    }
  };

  const emitTick = () => {
    const remainingMs = Math.max(0, expiresAt - now());
    const remainingSeconds = Math.ceil(remainingMs / 1000);
    const progress = safeDuration > 0 ? remainingMs / safeDuration : 0;
    onTick?.({ remainingMs, remainingSeconds, progress });

    if (remainingMs <= 0 && !stopped) {
      stop();
      onExpire?.();
    }
  };

  emitTick();
  if (!stopped) {
    timerId = setIntervalFn(emitTick, tickIntervalMs);
  }

  return { stop };
}
