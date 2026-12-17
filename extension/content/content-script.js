(() => {
  'use strict';

  if (globalThis.__tegereContentScriptLoaded) {
    return;
  }

  const ext = globalThis.browser ?? globalThis.chrome;
  if (!ext?.runtime) {
    return;
  }
  globalThis.__tegereContentScriptLoaded = true;

  const MAX_IMAGE_BYTES = 25 * 1024 * 1024;
  const MIN_REQUIRED_PIXELS = 187;
  const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  const IHDR_TAG = [0x49, 0x48, 0x44, 0x52];
  const CHUNK_SIZE = 0x8000;

  const MSG = {
    PING: 'TEGERE_PING',
    CREATE_SESSION: 'TEGERE_CREATE_SESSION',
    CANCEL_SESSION: 'TEGERE_CANCEL_SESSION',
    INJECT_SECRET: 'TEGERE_INJECT_SECRET',
    CLOSE_OVERLAY: 'TEGERE_CLOSE_OVERLAY',
  };

  let activeHighlight = null;
  let activeOverlay = null;
  let activeToast = null;

  function isUint8ArrayLike(value) {
    return (
      ArrayBuffer.isView(value) &&
      Object.prototype.toString.call(value) === '[object Uint8Array]'
    );
  }

  // En content scripts de Firefox, los typed arrays creados a partir de un
  // ArrayBuffer del DOM pertenecen a otro realm/Xray: hay que copiarlos a un
  // Uint8Array local para que `instanceof`, `slice`/spread y `fill` funcionen.
  function copyToLocalUint8Array(source) {
    const length = source.length >>> 0;
    const copy = new Uint8Array(length);
    for (let i = 0; i < length; i++) {
      copy[i] = source[i];
    }
    return copy;
  }

  function bytesToBase64(bytes) {
    if (typeof bytes.toBase64 === 'function') {
      return bytes.toBase64();
    }
    let binary = '';
    for (let i = 0; i < bytes.length; i += CHUNK_SIZE) {
      const slice = bytes.subarray(i, i + CHUNK_SIZE);
      binary += String.fromCharCode(...slice);
    }
    return btoa(binary);
  }

  function inspectPngHeader(bytes) {
    if (!isUint8ArrayLike(bytes)) {
      return { valid: false, message: 'Formato inválido: se esperaba una imagen PNG.' };
    }
    if (bytes.length > MAX_IMAGE_BYTES) {
      return { valid: false, message: 'La imagen supera el máximo permitido de 25 MiB.' };
    }
    if (bytes.length < 33) {
      return { valid: false, message: 'El archivo es demasiado pequeño para ser un PNG válido.' };
    }
    for (let i = 0; i < PNG_SIGNATURE.length; i++) {
      if (bytes[i] !== PNG_SIGNATURE[i]) {
        return {
          valid: false,
          message: 'Solo se admiten imágenes .png generadas por Tegere.',
        };
      }
    }
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (view.getUint32(8, false) !== 13) {
      return { valid: false, message: 'Cabecera PNG (IHDR) inválida.' };
    }
    for (let i = 0; i < IHDR_TAG.length; i++) {
      if (bytes[12 + i] !== IHDR_TAG[i]) {
        return { valid: false, message: 'Cabecera PNG sin bloque IHDR inicial.' };
      }
    }
    const width = view.getUint32(16, false);
    const height = view.getUint32(20, false);
    if (width === 0 || height === 0 || BigInt(width) * BigInt(height) < BigInt(MIN_REQUIRED_PIXELS)) {
      return {
        valid: false,
        message: 'La imagen PNG es demasiado pequeña para contener datos de Tegere.',
      };
    }
    return { valid: true, width, height };
  }

  function getPasswordInputTarget(event) {
    const path = typeof event.composedPath === 'function' ? event.composedPath() : [];
    const target = path[0] ?? event.target;
    if (!(target instanceof HTMLInputElement)) {
      return null;
    }
    if (target.type !== 'password' || target.disabled || target.readOnly) {
      return null;
    }
    return target;
  }

  function hasDraggedFiles(event) {
    const dt = event.dataTransfer;
    if (!dt) return false;
    if (dt.files && dt.files.length > 0) return true;
    if (dt.items && dt.items.length > 0) {
      for (const item of Array.from(dt.items)) {
        if (item.kind === 'file') return true;
      }
    }
    const types = dt.types ? Array.from(dt.types) : [];
    return types.includes('Files') || types.includes('application/x-moz-file');
  }

  function hideHighlight() {
    if (!activeHighlight) return;
    activeHighlight.host.remove();
    activeHighlight = null;
  }

  function showHighlight(input) {
    const rect = input.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;

    if (activeHighlight && activeHighlight.input === input) {
      const box = activeHighlight.box;
      box.style.left = `${rect.left - 3}px`;
      box.style.top = `${rect.top - 3}px`;
      box.style.width = `${rect.width + 6}px`;
      box.style.height = `${rect.height + 6}px`;
      return;
    }

    hideHighlight();

    const host = document.createElement('span');
    host.setAttribute('data-tegere-ui', 'ring');
    host.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483645;';
    const shadow = host.attachShadow({ mode: 'closed' });

    const style = document.createElement('style');
    style.textContent = `
      .ring {
        position: fixed;
        box-sizing: border-box;
        border: 2px dashed #0ea5e9;
        border-radius: 8px;
        background: rgba(14, 165, 233, 0.08);
        box-shadow: 0 0 0 3px rgba(14, 165, 233, 0.18);
        pointer-events: none;
      }
      .badge {
        position: absolute;
        right: 0;
        top: -24px;
        background: #0f172a;
        color: #f8fafc;
        border: 1px solid #38bdf8;
        border-radius: 6px;
        padding: 2px 8px;
        font: 600 11px/1.4 system-ui, -apple-system, sans-serif;
        white-space: nowrap;
        box-shadow: 0 4px 12px rgba(0, 0, 0, 0.25);
      }
    `;

    const box = document.createElement('div');
    box.className = 'ring';
    box.style.left = `${rect.left - 3}px`;
    box.style.top = `${rect.top - 3}px`;
    box.style.width = `${rect.width + 6}px`;
    box.style.height = `${rect.height + 6}px`;

    const badge = document.createElement('div');
    badge.className = 'badge';
    badge.textContent = 'Soltar imagen Tegere (.png)';
    if (rect.top < 32) {
      badge.style.top = `${rect.height + 8}px`;
    }

    box.appendChild(badge);
    shadow.appendChild(style);
    shadow.appendChild(box);
    (document.documentElement || document.body).appendChild(host);

    activeHighlight = { input, host, box };
  }

  function clearToast() {
    if (!activeToast) return;
    clearTimeout(activeToast.timer);
    activeToast.host.remove();
    activeToast = null;
  }

  function showToast(message) {
    clearToast();

    const host = document.createElement('span');
    host.setAttribute('data-tegere-ui', 'toast');
    host.style.cssText = 'position:fixed;right:16px;bottom:16px;pointer-events:none;z-index:2147483647;';
    const shadow = host.attachShadow({ mode: 'closed' });

    const style = document.createElement('style');
    style.textContent = `
      .toast {
        max-width: 340px;
        background: #1e1b24;
        color: #fecaca;
        border: 1px solid #ef4444;
        border-radius: 10px;
        padding: 10px 14px;
        font: 500 13px/1.4 system-ui, -apple-system, sans-serif;
        box-shadow: 0 12px 28px rgba(0, 0, 0, 0.35);
      }
      .title {
        display: block;
        color: #f8fafc;
        font-weight: 700;
        font-size: 12px;
        margin-bottom: 2px;
      }
    `;

    const card = document.createElement('div');
    card.className = 'toast';
    const title = document.createElement('span');
    title.className = 'title';
    title.textContent = 'Tegere';
    const body = document.createElement('span');
    body.textContent = message;

    card.appendChild(title);
    card.appendChild(body);
    shadow.appendChild(style);
    shadow.appendChild(card);
    (document.documentElement || document.body).appendChild(host);

    const timer = setTimeout(clearToast, 3600);
    activeToast = { host, timer };
  }

  function unmountOverlay() {
    if (!activeOverlay) return;
    activeOverlay.host.remove();
    activeOverlay = null;
  }

  function cancelActiveSession() {
    if (!activeOverlay) return;
    const { sessionId } = activeOverlay;
    unmountOverlay();
    ext.runtime.sendMessage({ type: MSG.CANCEL_SESSION, sessionId }).catch(() => {});
  }

  function computePopupPosition(input) {
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const width = Math.min(380, Math.max(280, vw - 24));
    const height = 296;
    const margin = 12;

    const rect = input.getBoundingClientRect();
    const isVisible = rect.width > 0 && rect.height > 0 && rect.bottom >= 0 && rect.top <= vh;

    let left = Math.round((vw - width) / 2);
    let top = Math.round((vh - height) / 2);

    if (isVisible) {
      left = Math.round(rect.left);
      if (rect.bottom + 10 + height <= vh - margin) {
        top = Math.round(rect.bottom + 10);
      } else if (rect.top - 10 - height >= margin) {
        top = Math.round(rect.top - 10 - height);
      }
      left = Math.max(margin, Math.min(left, vw - width - margin));
      top = Math.max(margin, Math.min(top, vh - height - margin));
    }

    return { left, top, width, height };
  }

  function mountPromptOverlay({ sessionId, promptToken, input }) {
    unmountOverlay();

    const host = document.createElement('div');
    host.setAttribute('data-tegere-ui', 'prompt');
    host.style.cssText = 'position:fixed;inset:0;z-index:2147483647;';
    const shadow = host.attachShadow({ mode: 'closed' });

    const style = document.createElement('style');
    style.textContent = `
      .backdrop {
        position: fixed;
        inset: 0;
        background: rgba(15, 23, 42, 0.42);
        backdrop-filter: blur(2px);
      }
      iframe {
        position: fixed;
        border: 0;
        border-radius: 14px;
        box-shadow: 0 24px 56px rgba(2, 6, 23, 0.55), 0 0 0 1px rgba(148, 163, 184, 0.25);
        background: #0f172a;
        color-scheme: dark;
      }
    `;

    const backdrop = document.createElement('div');
    backdrop.className = 'backdrop';
    backdrop.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      cancelActiveSession();
    });

    const pos = computePopupPosition(input);
    const iframe = document.createElement('iframe');
    iframe.style.left = `${pos.left}px`;
    iframe.style.top = `${pos.top}px`;
    iframe.style.width = `${pos.width}px`;
    iframe.style.height = `${pos.height}px`;
    iframe.allow = '';
    iframe.src = `${ext.runtime.getURL('ui/prompt.html')}#${sessionId}.${promptToken}`;

    shadow.appendChild(style);
    shadow.appendChild(backdrop);
    shadow.appendChild(iframe);
    (document.documentElement || document.body).appendChild(host);

    activeOverlay = { sessionId, input, host };
  }

  function injectSecretIntoInput(input, secret) {
    if (!input || !input.isConnected || input.disabled || input.readOnly) {
      return { ok: false, message: 'El campo de contraseña destino ya no está disponible.' };
    }

    const proto = window.HTMLInputElement?.prototype ?? HTMLInputElement.prototype;
    const descriptor = Object.getOwnPropertyDescriptor(proto, 'value');
    if (!descriptor || typeof descriptor.set !== 'function') {
      return { ok: false, message: 'No se pudo acceder al setter nativo de HTMLInputElement.' };
    }

    const previousValue = input.value;
    descriptor.set.call(input, secret);

    // Soporte para inputs controlados de React (16-19)
    if (input._valueTracker && typeof input._valueTracker.setValue === 'function') {
      input._valueTracker.setValue(previousValue);
    }

    let inputEvent;
    try {
      inputEvent = new InputEvent('input', {
        bubbles: true,
        cancelable: false,
        composed: true,
        inputType: 'insertFromDrop',
        data: null,
      });
    } catch {
      inputEvent = new Event('input', {
        bubbles: true,
        cancelable: false,
        composed: true,
      });
    }

    input.dispatchEvent(inputEvent);
    input.dispatchEvent(
      new Event('change', {
        bubbles: true,
        cancelable: false,
        composed: true,
      }),
    );

    try {
      input.focus({ preventScroll: true });
    } catch {
      input.focus?.();
    }

    return { ok: true };
  }

  function handleDragEnterOrOver(event) {
    if (!event.isTrusted || !hasDraggedFiles(event)) {
      hideHighlight();
      return;
    }
    const input = getPasswordInputTarget(event);
    if (!input) {
      hideHighlight();
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    if (event.dataTransfer) {
      event.dataTransfer.dropEffect = 'copy';
    }
    showHighlight(input);
  }

  window.addEventListener('dragenter', handleDragEnterOrOver, { capture: true });
  window.addEventListener('dragover', handleDragEnterOrOver, { capture: true });

  window.addEventListener(
    'dragleave',
    (event) => {
      if (activeHighlight && event.target === activeHighlight.input) {
        hideHighlight();
      }
    },
    { capture: true },
  );

  window.addEventListener('dragend', hideHighlight, { capture: true });

  window.addEventListener(
    'drop',
    async (event) => {
      if (!event.isTrusted) return;
      const input = getPasswordInputTarget(event);
      if (!input) return;

      const files = event.dataTransfer?.files;
      if (!files || files.length === 0) {
        return;
      }

      event.preventDefault();
      event.stopPropagation();
      hideHighlight();

      const file = files[0];
      let bytes;
      try {
        const buffer = await file.arrayBuffer();
        bytes = copyToLocalUint8Array(new Uint8Array(buffer));
      } catch {
        showToast('No se pudo leer el archivo arrastrado.');
        return;
      }

      const check = inspectPngHeader(bytes);
      if (!check.valid) {
        bytes.fill(0);
        showToast(check.message);
        return;
      }

      const imageBase64 = bytesToBase64(bytes);
      bytes.fill(0);

      cancelActiveSession();

      try {
        const response = await ext.runtime.sendMessage({
          type: MSG.CREATE_SESSION,
          fileName: file.name || 'imagen.png',
          imageBase64,
        });

        if (!response?.ok || !response.sessionId || !response.promptToken) {
          showToast(response?.message || 'No se pudo iniciar la sesión de desbloqueo.');
          return;
        }

        mountPromptOverlay({
          sessionId: response.sessionId,
          promptToken: response.promptToken,
          input,
        });
      } catch (err) {
        showToast(
          `Error de comunicación con la extensión: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    },
    { capture: true },
  );

  ext.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (!message || typeof message.type !== 'string') {
      return false;
    }

    if (message.type === MSG.PING) {
      const passwordInputs = document.querySelectorAll(
        'input[type="password"]:not(:disabled):not([readonly])',
      ).length;
      sendResponse({ ok: true, active: true, passwordInputs });
      return false;
    }

    if (message.type === MSG.INJECT_SECRET) {
      if (!activeOverlay || message.sessionId !== activeOverlay.sessionId) {
        sendResponse({ ok: false, message: 'No hay una sesión activa para este cuadro.' });
        return false;
      }
      const targetInput = activeOverlay.input;
      const secret = typeof message.secret === 'string' ? message.secret : '';
      unmountOverlay();
      const result = injectSecretIntoInput(targetInput, secret);
      sendResponse(result);
      return false;
    }

    if (message.type === MSG.CLOSE_OVERLAY) {
      if (activeOverlay && (!message.sessionId || message.sessionId === activeOverlay.sessionId)) {
        unmountOverlay();
      }
      sendResponse({ ok: true });
      return false;
    }

    return false;
  });

  window.addEventListener('pagehide', cancelActiveSession);
})();
