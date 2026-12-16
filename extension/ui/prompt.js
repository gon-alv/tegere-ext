import { ext } from '../shared/browser-polyfill.js';
import { HEARTBEAT_INTERVAL_MS, MAX_ATTEMPTS, MSG, PORT_NAME } from '../shared/protocol.js';

const fileMetaEl = document.getElementById('file-meta');
const formEl = document.getElementById('unlock-form');
const passphraseInput = document.getElementById('passphrase');
const toggleBtn = document.getElementById('toggle-visibility');
const submitBtn = document.getElementById('submit-btn');
const cancelBtn = document.getElementById('cancel-btn');
const closeBtn = document.getElementById('close-btn');
const statusRowEl = document.querySelector('.attempts-row');
const statusTextEl = document.getElementById('status-text');
const dotEls = Array.from(document.querySelectorAll('#attempt-dots .dot'));

let port = null;
let heartbeatTimer = null;
let isBusy = false;
let isFinished = false;

function setStatus(text, tone = 'neutral') {
  statusTextEl.textContent = text;
  statusRowEl.classList.remove('is-error', 'is-success');
  if (tone === 'error') {
    statusRowEl.classList.add('is-error');
  } else if (tone === 'success') {
    statusRowEl.classList.add('is-success');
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

function setControlsEnabled(enabled) {
  passphraseInput.disabled = !enabled;
  toggleBtn.disabled = !enabled;
  submitBtn.disabled = !enabled;
}

function stopHeartbeat() {
  if (heartbeatTimer) {
    clearInterval(heartbeatTimer);
    heartbeatTimer = null;
  }
}

function cancelSession() {
  passphraseInput.value = '';
  isFinished = true;
  stopHeartbeat();
  setControlsEnabled(false);
  try {
    port?.postMessage({ type: MSG.PROMPT_CANCEL });
  } catch {
    // El puerto pudo haberse cerrado antes.
  }
}

function parseSessionHash() {
  const raw = window.location.hash.startsWith('#') ? window.location.hash.slice(1) : '';
  try {
    window.history.replaceState(null, '', window.location.pathname + window.location.search);
  } catch {
    // Ignorar si no está permitido en el entorno.
  }

  const dotIdx = raw.indexOf('.');
  if (dotIdx <= 0 || dotIdx === raw.length - 1) {
    return null;
  }

  return {
    sessionId: raw.slice(0, dotIdx),
    promptToken: raw.slice(dotIdx + 1),
  };
}

function init() {
  const parsed = parseSessionHash();
  if (!parsed || !ext?.runtime?.connect) {
    fileMetaEl.textContent = 'Acceso bloqueado';
    setStatus('Sesión inválida o contexto no autorizado.', 'error');
    setControlsEnabled(false);
    return;
  }

  port = ext.runtime.connect({ name: PORT_NAME });

  heartbeatTimer = setInterval(() => {
    try {
      port?.postMessage({ type: MSG.HEARTBEAT });
    } catch {
      stopHeartbeat();
    }
  }, HEARTBEAT_INTERVAL_MS);

  port.onMessage.addListener((msg) => {
    if (!msg || typeof msg.type !== 'string') return;

    if (msg.type === MSG.PROMPT_BOUND) {
      if (!msg.ok) {
        isFinished = true;
        stopHeartbeat();
        fileMetaEl.textContent = 'Sesión rechazada';
        setStatus(msg.message || 'No se pudo autenticar la sesión.', 'error');
        setControlsEnabled(false);
        return;
      }

      fileMetaEl.textContent = `${msg.fileName} (${msg.width}×${msg.height} px)`;
      updateDots(msg.attemptsUsed ?? 0, msg.maxAttempts ?? MAX_ATTEMPTS);
      setStatus('Escribe tu passphrase para desencriptar');
      setControlsEnabled(true);
      passphraseInput.focus();
      return;
    }

    if (msg.type === MSG.DECRYPT_RESULT) {
      isBusy = false;
      submitBtn.textContent = 'Desencriptar';

      if (msg.ok) {
        isFinished = true;
        stopHeartbeat();
        updateDots(0, MAX_ATTEMPTS, true);
        setStatus('Contraseña desbloqueada e inyectada.', 'success');
        setControlsEnabled(false);
        return;
      }

      if (typeof msg.attempt === 'number') {
        updateDots(msg.attempt, msg.maxAttempts ?? MAX_ATTEMPTS);
      }

      if (msg.exhausted) {
        isFinished = true;
        stopHeartbeat();
        setStatus(msg.message || 'Intentos agotados. Imagen descartada.', 'error');
        setControlsEnabled(false);
        cancelBtn.disabled = true;
        return;
      }

      setStatus(msg.message || 'No se pudo desencriptar la imagen.', 'error');
      setControlsEnabled(true);
      passphraseInput.focus();
    }
  });

  port.onDisconnect.addListener(() => {
    stopHeartbeat();
    if (!isFinished) {
      isFinished = true;
      setControlsEnabled(false);
      setStatus('Conexión cerrada con el servicio de fondo.', 'error');
    }
  });

  port.postMessage({
    type: MSG.PROMPT_BIND,
    sessionId: parsed.sessionId,
    promptToken: parsed.promptToken,
  });
}

toggleBtn.addEventListener('click', () => {
  const show = passphraseInput.type === 'password';
  passphraseInput.type = show ? 'text' : 'password';
  toggleBtn.textContent = show ? 'Ocultar' : 'Ver';
  toggleBtn.setAttribute('aria-pressed', show ? 'true' : 'false');
  toggleBtn.setAttribute('aria-label', show ? 'Ocultar passphrase' : 'Mostrar passphrase');
  passphraseInput.focus();
});

formEl.addEventListener('submit', (event) => {
  event.preventDefault();
  if (isBusy || isFinished || !port) return;

  const passphrase = passphraseInput.value;
  if (!passphrase) {
    setStatus('Ingresa la passphrase para continuar.', 'error');
    passphraseInput.focus();
    return;
  }

  passphraseInput.value = '';
  isBusy = true;
  setControlsEnabled(false);
  submitBtn.textContent = 'Desencriptando…';
  setStatus('Derivando clave Argon2id y verificando imagen…');

  try {
    port.postMessage({
      type: MSG.ATTEMPT_DECRYPT,
      passphrase,
    });
  } catch {
    isBusy = false;
    isFinished = true;
    stopHeartbeat();
    submitBtn.textContent = 'Desencriptar';
    setStatus('Error enviando intento al servicio de fondo.', 'error');
  }
});

cancelBtn.addEventListener('click', cancelSession);
closeBtn.addEventListener('click', cancelSession);

window.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') {
    event.preventDefault();
    cancelSession();
  }
});

init();
