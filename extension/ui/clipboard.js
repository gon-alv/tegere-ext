import { bytesToBase64 } from '../shared/base64.js';
import { ext } from '../shared/browser-polyfill.js';
import { inspectPngHeader } from '../shared/png-check.js';
import {
  CLIPBOARD_CLEAR_DELAY_MS,
  CLIPBOARD_PORT_NAME,
  HEARTBEAT_INTERVAL_MS,
  MAX_ATTEMPTS,
  MSG,
} from '../shared/protocol.js';
import {
  copyViaExecCommand,
  createEphemeralClipboardTimer,
  writeClipboardText,
} from './clipboard-helper.js';

const dropViewEl = document.getElementById('drop-view');
const dropzoneEl = document.getElementById('dropzone');
const fileInputEl = document.getElementById('file-input');
const dropErrorEl = document.getElementById('drop-error');

const unlockViewEl = document.getElementById('unlock-view');
const fileMetaEl = document.getElementById('file-meta');
const changeImageBtnEl = document.getElementById('change-image-btn');
const unlockFormEl = document.getElementById('unlock-form');
const passphraseInput = document.getElementById('passphrase');
const toggleVisibilityBtn = document.getElementById('toggle-visibility');
const attemptsRowEl = document.getElementById('attempts-row');
const unlockStatusEl = document.getElementById('unlock-status');
const dotEls = Array.from(document.querySelectorAll('#attempt-dots .dot'));
const cancelUnlockBtn = document.getElementById('cancel-unlock-btn');
const retryImageBtn = document.getElementById('retry-image-btn');
const submitBtn = document.getElementById('submit-btn');

const copiedViewEl = document.getElementById('copied-view');
const countdownSecondsEl = document.getElementById('countdown-seconds');
const countdownBarEl = document.getElementById('countdown-bar');
const copiedWarningEl = document.getElementById('copied-warning');
const clearCloseBtn = document.getElementById('clear-close-btn');
const clearAnotherBtn = document.getElementById('clear-another-btn');

let port = null;
let heartbeatTimer = null;
let isBusy = false;
let isFinished = false;
let clipboardTimer = null;
let clipboardArmed = false;
let isClearingClipboard = false;

function showView(activeView) {
  dropViewEl.hidden = activeView !== dropViewEl;
  unlockViewEl.hidden = activeView !== unlockViewEl;
  copiedViewEl.hidden = activeView !== copiedViewEl;
}

function showDropError(message) {
  if (!message) {
    dropErrorEl.textContent = '';
    dropErrorEl.hidden = true;
    return;
  }
  dropErrorEl.textContent = message;
  dropErrorEl.hidden = false;
}

function setUnlockStatus(text, tone = 'neutral') {
  unlockStatusEl.textContent = text;
  attemptsRowEl.classList.remove('is-error', 'is-success');
  if (tone === 'error') {
    attemptsRowEl.classList.add('is-error');
  } else if (tone === 'success') {
    attemptsRowEl.classList.add('is-success');
  }
}

function updateDots(failedCount, maxAttempts = MAX_ATTEMPTS, succeeded = false) {
  dotEls.forEach((dot, idx) => {
    dot.classList.remove('failed', 'ok');
    if (succeeded) {
      dot.classList.add('ok');
    } else if (idx < failedCount && idx < maxAttempts) {
      dot.classList.add('failed');
    }
  });
}

function setUnlockControlsEnabled(enabled) {
  passphraseInput.disabled = !enabled;
  toggleVisibilityBtn.disabled = !enabled;
  submitBtn.disabled = !enabled;
}

function resetPasswordVisibility() {
  passphraseInput.type = 'password';
  toggleVisibilityBtn.textContent = 'Ver';
  toggleVisibilityBtn.setAttribute('aria-pressed', 'false');
  toggleVisibilityBtn.setAttribute('aria-label', 'Mostrar passphrase');
}

function stopHeartbeat() {
  if (heartbeatTimer !== null) {
    clearInterval(heartbeatTimer);
    heartbeatTimer = null;
  }
}

function stopClipboardTimer() {
  if (clipboardTimer) {
    clipboardTimer.stop();
    clipboardTimer = null;
  }
}

function disconnectUnlockPort({ sendCancel = false } = {}) {
  stopHeartbeat();
  const activePort = port;
  port = null;
  if (!activePort) return;
  if (sendCancel) {
    try {
      activePort.postMessage({ type: MSG.PROMPT_CANCEL });
    } catch {
      // El puerto pudo haberse cerrado antes.
    }
  }
  try {
    activePort.disconnect();
  } catch {
    // El puerto ya podía estar desconectado.
  }
}

function resetToDropView(errorMessage = '') {
  isBusy = false;
  isFinished = false;
  passphraseInput.value = '';
  resetPasswordVisibility();
  submitBtn.textContent = 'Desencriptar';
  retryImageBtn.hidden = true;
  cancelUnlockBtn.hidden = false;
  cancelUnlockBtn.disabled = false;
  setUnlockControlsEnabled(false);
  updateDots(0);
  copiedWarningEl.textContent = '';
  copiedWarningEl.hidden = true;
  showDropError(errorMessage);
  showView(dropViewEl);
}

async function focusPopupWindowSafe() {
  try {
    if (ext?.windows?.getCurrent && ext?.windows?.update) {
      const win = await ext.windows.getCurrent();
      if (typeof win?.id === 'number') {
        await ext.windows.update(win.id, { focused: true });
      }
    }
  } catch {
    // Ignorar si no es posible enfocar la ventana desde la plataforma actual.
  }
  try {
    window.focus();
  } catch {
    // Ignorar si el foco de ventana falla.
  }
}

async function clearClipboardAndFinish(nextAction) {
  if (isClearingClipboard) return false;
  isClearingClipboard = true;
  stopClipboardTimer();
  clearCloseBtn.disabled = true;
  clearAnotherBtn.disabled = true;

  if (nextAction === 'close') {
    await focusPopupWindowSafe();
  }

  const cleared = await writeClipboardText('');
  isClearingClipboard = false;
  clearCloseBtn.disabled = false;
  clearAnotherBtn.disabled = false;

  if (!cleared) {
    copiedWarningEl.textContent =
      'No se pudo limpiar el portapapeles automáticamente. Pulsa "Limpiar portapapeles y cerrar" para vaciarlo ahora.';
    copiedWarningEl.hidden = false;
    return false;
  }

  clipboardArmed = false;
  copiedWarningEl.textContent = '';
  copiedWarningEl.hidden = true;

  if (nextAction === 'close') {
    window.close();
    return true;
  }

  resetToDropView();
  return true;
}

function enterCopiedView() {
  stopClipboardTimer();
  clipboardArmed = true;
  copiedWarningEl.textContent = '';
  copiedWarningEl.hidden = true;
  clearCloseBtn.disabled = false;
  clearAnotherBtn.disabled = false;
  showView(copiedViewEl);

  clipboardTimer = createEphemeralClipboardTimer({
    durationMs: CLIPBOARD_CLEAR_DELAY_MS,
    onTick({ remainingSeconds, progress }) {
      countdownSecondsEl.textContent = `${remainingSeconds} s`;
      countdownBarEl.style.width = `${Math.max(0, Math.min(100, progress * 100))}%`;
    },
    onExpire() {
      void clearClipboardAndFinish('close');
    },
  });
}

function connectUnlockSession(sessionId, promptToken) {
  disconnectUnlockPort({ sendCancel: true });
  isBusy = false;
  isFinished = false;
  passphraseInput.value = '';
  resetPasswordVisibility();
  submitBtn.textContent = 'Desencriptar';
  retryImageBtn.hidden = true;
  cancelUnlockBtn.hidden = false;
  cancelUnlockBtn.disabled = false;
  setUnlockControlsEnabled(false);
  updateDots(0);
  fileMetaEl.textContent = 'Cargando sesión en RAM…';
  setUnlockStatus('Conectando sesión aislada…');
  showView(unlockViewEl);

  const activePort = ext.runtime.connect({ name: CLIPBOARD_PORT_NAME });
  port = activePort;

  heartbeatTimer = setInterval(() => {
    try {
      activePort.postMessage({ type: MSG.HEARTBEAT });
    } catch {
      stopHeartbeat();
    }
  }, HEARTBEAT_INTERVAL_MS);

  activePort.onMessage.addListener(async (msg) => {
    if (port !== activePort || !msg || typeof msg.type !== 'string') return;

    if (msg.type === MSG.PROMPT_BOUND) {
      if (!msg.ok) {
        isFinished = true;
        disconnectUnlockPort();
        fileMetaEl.textContent = 'Sesión rechazada';
        setUnlockStatus(msg.message || 'No se pudo autenticar la sesión.', 'error');
        setUnlockControlsEnabled(false);
        cancelUnlockBtn.hidden = true;
        retryImageBtn.hidden = false;
        return;
      }

      fileMetaEl.textContent = `${msg.fileName} (${msg.width}×${msg.height} px)`;
      updateDots(msg.attemptsUsed ?? 0, msg.maxAttempts ?? MAX_ATTEMPTS);
      setUnlockStatus('Escribe tu passphrase para copiar el secreto');
      setUnlockControlsEnabled(true);
      passphraseInput.focus();
      return;
    }

    if (msg.type === MSG.DECRYPT_RESULT) {
      isBusy = false;
      submitBtn.textContent = 'Desencriptar';

      if (msg.ok) {
        const secret = typeof msg.secret === 'string' ? msg.secret : '';
        msg.secret = '';
        isFinished = true;
        disconnectUnlockPort();

        const copied = await writeClipboardText(secret);
        if (!copied) {
          updateDots(0, MAX_ATTEMPTS);
          setUnlockStatus(
            'Desencriptado correcto, pero no se pudo escribir en el portapapeles.',
            'error',
          );
          setUnlockControlsEnabled(false);
          cancelUnlockBtn.hidden = true;
          retryImageBtn.hidden = false;
          return;
        }

        updateDots(0, MAX_ATTEMPTS, true);
        enterCopiedView();
        return;
      }

      if (typeof msg.attempt === 'number') {
        updateDots(msg.attempt, msg.maxAttempts ?? MAX_ATTEMPTS);
      }

      if (msg.exhausted) {
        isFinished = true;
        disconnectUnlockPort();
        setUnlockStatus(msg.message || 'Intentos agotados. Imagen descartada.', 'error');
        setUnlockControlsEnabled(false);
        cancelUnlockBtn.hidden = true;
        retryImageBtn.hidden = false;
        return;
      }

      setUnlockStatus(msg.message || 'No se pudo desencriptar la imagen.', 'error');
      setUnlockControlsEnabled(true);
      passphraseInput.focus();
    }
  });

  activePort.onDisconnect.addListener(() => {
    if (port !== activePort) return;
    port = null;
    stopHeartbeat();
    if (!isFinished) {
      isFinished = true;
      setUnlockControlsEnabled(false);
      cancelUnlockBtn.hidden = true;
      retryImageBtn.hidden = false;
      setUnlockStatus('Conexión cerrada con el servicio de fondo.', 'error');
    }
  });

  activePort.postMessage({
    type: MSG.PROMPT_BIND,
    sessionId,
    promptToken,
  });
}

async function handleSelectedFile(file) {
  if (!file) return;
  showDropError('');

  let bytes;
  try {
    const buffer = await file.arrayBuffer();
    bytes = new Uint8Array(buffer);
  } catch {
    showDropError('No se pudo leer el archivo seleccionado.');
    return;
  }

  const check = inspectPngHeader(bytes);
  if (!check.valid) {
    bytes.fill(0);
    showDropError(check.message);
    return;
  }

  const imageBase64 = bytesToBase64(bytes);
  bytes.fill(0);

  try {
    const response = await ext.runtime.sendMessage({
      type: MSG.CREATE_CLIPBOARD_SESSION,
      fileName: file.name || 'imagen.png',
      imageBase64,
    });

    if (!response?.ok || !response.sessionId || !response.promptToken) {
      showDropError(response?.message || 'No se pudo iniciar la sesión de desbloqueo.');
      return;
    }

    connectUnlockSession(response.sessionId, response.promptToken);
  } catch (err) {
    showDropError(
      `Error de comunicación con la extensión: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

window.addEventListener('dragover', (event) => {
  event.preventDefault();
});

window.addEventListener('drop', (event) => {
  event.preventDefault();
});

dropzoneEl.addEventListener('dragenter', (event) => {
  event.preventDefault();
  dropzoneEl.classList.add('is-dragover');
});

dropzoneEl.addEventListener('dragover', (event) => {
  event.preventDefault();
  if (event.dataTransfer) {
    event.dataTransfer.dropEffect = 'copy';
  }
  dropzoneEl.classList.add('is-dragover');
});

dropzoneEl.addEventListener('dragleave', (event) => {
  if (event.target === dropzoneEl) {
    dropzoneEl.classList.remove('is-dragover');
  }
});

dropzoneEl.addEventListener('drop', (event) => {
  event.preventDefault();
  event.stopPropagation();
  dropzoneEl.classList.remove('is-dragover');
  const file = event.dataTransfer?.files?.[0];
  if (file) {
    void handleSelectedFile(file);
  }
});

dropzoneEl.addEventListener('click', () => {
  fileInputEl.click();
});

dropzoneEl.addEventListener('keydown', (event) => {
  if (event.key === 'Enter' || event.key === ' ') {
    event.preventDefault();
    fileInputEl.click();
  }
});

fileInputEl.addEventListener('change', () => {
  const file = fileInputEl.files?.[0];
  fileInputEl.value = '';
  if (file) {
    void handleSelectedFile(file);
  }
});

toggleVisibilityBtn.addEventListener('click', () => {
  const show = passphraseInput.type === 'password';
  passphraseInput.type = show ? 'text' : 'password';
  toggleVisibilityBtn.textContent = show ? 'Ocultar' : 'Ver';
  toggleVisibilityBtn.setAttribute('aria-pressed', show ? 'true' : 'false');
  toggleVisibilityBtn.setAttribute('aria-label', show ? 'Ocultar passphrase' : 'Mostrar passphrase');
  passphraseInput.focus();
});

unlockFormEl.addEventListener('submit', (event) => {
  event.preventDefault();
  if (isBusy || isFinished || !port) return;

  const passphrase = passphraseInput.value;
  if (!passphrase) {
    setUnlockStatus('Ingresa la passphrase para continuar.', 'error');
    passphraseInput.focus();
    return;
  }

  passphraseInput.value = '';
  isBusy = true;
  setUnlockControlsEnabled(false);
  submitBtn.textContent = 'Desencriptando…';
  setUnlockStatus('Derivando clave Argon2id y verificando imagen…');

  try {
    port.postMessage({
      type: MSG.ATTEMPT_DECRYPT,
      passphrase,
    });
  } catch {
    isBusy = false;
    isFinished = true;
    disconnectUnlockPort();
    submitBtn.textContent = 'Desencriptar';
    cancelUnlockBtn.hidden = true;
    retryImageBtn.hidden = false;
    setUnlockStatus('Error enviando intento al servicio de fondo.', 'error');
  }
});

changeImageBtnEl.addEventListener('click', () => {
  isFinished = true;
  disconnectUnlockPort({ sendCancel: true });
  resetToDropView();
});

retryImageBtn.addEventListener('click', () => {
  isFinished = true;
  disconnectUnlockPort({ sendCancel: true });
  resetToDropView();
});

cancelUnlockBtn.addEventListener('click', () => {
  isFinished = true;
  disconnectUnlockPort({ sendCancel: true });
  window.close();
});

clearCloseBtn.addEventListener('click', () => {
  void clearClipboardAndFinish('close');
});

clearAnotherBtn.addEventListener('click', () => {
  void clearClipboardAndFinish('reset');
});

window.addEventListener('pagehide', () => {
  stopClipboardTimer();
  if (clipboardArmed) {
    copyViaExecCommand('');
    clipboardArmed = false;
  }
  if (port && !isFinished) {
    isFinished = true;
    disconnectUnlockPort({ sendCancel: true });
  } else {
    disconnectUnlockPort();
  }
});
