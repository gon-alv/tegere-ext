import { inspectPngHeader } from '../shared/png-check.js';
import { DECRYPT_CODE, MAX_ATTEMPTS, SESSION_MODE, SESSION_TTL_MS } from '../shared/protocol.js';

function randomHex128() {
  const buf = new Uint8Array(16);
  globalThis.crypto.getRandomValues(buf);
  let hex = '';
  for (let i = 0; i < buf.length; i++) {
    hex += buf[i].toString(16).padStart(2, '0');
  }
  return hex;
}

function constantTimeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) {
    return false;
  }
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

/**
 * Almacén en RAM para sesiones de desbloqueo activas con límite de 3 intentos y limpieza de buffers.
 */
export class SessionStore {
  constructor({
    decryptFn,
    ttlMs = SESSION_TTL_MS,
    maxAttempts = MAX_ATTEMPTS,
    setTimer = globalThis.setTimeout.bind(globalThis),
    clearTimer = globalThis.clearTimeout.bind(globalThis),
    onExpire = null,
    onEvict = null,
  }) {
    if (typeof decryptFn !== 'function') {
      throw new TypeError('SessionStore requiere una función decryptFn.');
    }
    this.decryptFn = decryptFn;
    this.ttlMs = ttlMs;
    this.maxAttempts = maxAttempts;
    this.setTimer = setTimer;
    this.clearTimer = clearTimer;
    this.onExpire = onExpire;
    this.onEvict = onEvict;
    this.sessions = new Map();
  }

  get size() {
    return this.sessions.size;
  }

  hasSession(sessionId) {
    return this.sessions.has(sessionId);
  }

  createSession({
    imageBytes,
    fileName = 'imagen.png',
    tabId = null,
    frameId = 0,
    mode = SESSION_MODE.INJECT,
  }) {
    if (mode !== SESSION_MODE.INJECT && mode !== SESSION_MODE.CLIPBOARD) {
      if (
        ArrayBuffer.isView(imageBytes) &&
        Object.prototype.toString.call(imageBytes) === '[object Uint8Array]'
      ) {
        imageBytes.fill(0);
      }
      return {
        ok: false,
        code: DECRYPT_CODE.INTERNAL_ERROR,
        message: 'Modo de sesión no soportado.',
      };
    }

    if (
      !ArrayBuffer.isView(imageBytes) ||
      Object.prototype.toString.call(imageBytes) !== '[object Uint8Array]'
    ) {
      return {
        ok: false,
        code: DECRYPT_CODE.INVALID_IMAGE,
        message: 'Se esperaba una imagen binaria válida.',
      };
    }

    const headerCheck = inspectPngHeader(imageBytes);
    if (!headerCheck.valid) {
      imageBytes.fill(0);
      return {
        ok: false,
        code: DECRYPT_CODE.INVALID_IMAGE,
        message: headerCheck.message,
      };
    }

    const ownerKey =
      mode === SESSION_MODE.CLIPBOARD
        ? typeof tabId === 'number'
          ? `clipboard:${tabId}`
          : 'clipboard:window'
        : `inject:${tabId}:${frameId}`;

    // Reemplaza cualquier sesión previa en el mismo contexto limpiando sus bytes inmediatamente.
    for (const [existingId, existing] of this.sessions.entries()) {
      if (existing.ownerKey === ownerKey) {
        const evicted = this.destroySession(existingId);
        if (evicted && this.onEvict) {
          this.onEvict(evicted);
        }
      }
    }

    const sessionId = randomHex128();
    const promptToken = randomHex128();

    const ttlTimer = this.setTimer(() => {
      const expired = this.destroySession(sessionId);
      if (expired && this.onExpire) {
        this.onExpire(expired);
      }
    }, this.ttlMs);
    ttlTimer?.unref?.();

    const session = {
      sessionId,
      promptToken,
      mode,
      ownerKey,
      tabId,
      frameId,
      fileName: typeof fileName === 'string' && fileName ? fileName : 'imagen.png',
      width: headerCheck.width,
      height: headerCheck.height,
      imageBytes,
      attemptsUsed: 0,
      maxAttempts: this.maxAttempts,
      busy: false,
      portBound: false,
      port: null,
      ttlTimer,
    };

    this.sessions.set(sessionId, session);

    return {
      ok: true,
      sessionId,
      promptToken,
      width: session.width,
      height: session.height,
    };
  }

  bindPrompt({
    sessionId,
    promptToken,
    senderTabId,
    port = null,
    expectedMode = SESSION_MODE.INJECT,
  }) {
    const session = this.sessions.get(sessionId);
    if (!session) {
      return {
        ok: false,
        code: DECRYPT_CODE.SESSION_NOT_FOUND,
        message: 'La sesión de desbloqueo ha expirado o no existe.',
      };
    }

    if (session.mode !== expectedMode) {
      return {
        ok: false,
        code: 'UNAUTHORIZED',
        message: 'Contexto de sesión no autorizado.',
      };
    }

    if (session.portBound) {
      return {
        ok: false,
        code: 'ALREADY_BOUND',
        message: 'El diálogo ya fue vinculado a esta sesión.',
      };
    }

    const requiresTabMatch =
      session.mode === SESSION_MODE.INJECT || typeof session.tabId === 'number';
    if (
      (requiresTabMatch && session.tabId !== senderTabId) ||
      !constantTimeEqual(session.promptToken, promptToken)
    ) {
      return {
        ok: false,
        code: 'UNAUTHORIZED',
        message: 'Token de sesión inválido o pestaña no autorizada.',
      };
    }

    session.portBound = true;
    session.port = port;

    return {
      ok: true,
      fileName: session.fileName,
      width: session.width,
      height: session.height,
      attemptsUsed: session.attemptsUsed,
      maxAttempts: session.maxAttempts,
    };
  }

  async attemptDecrypt(sessionId, passphrase) {
    const session = this.sessions.get(sessionId);
    if (!session) {
      return {
        ok: false,
        code: DECRYPT_CODE.SESSION_NOT_FOUND,
        message: 'La sesión ha expirado o fue descartada.',
        exhausted: true,
      };
    }

    if (session.busy) {
      return {
        ok: false,
        code: DECRYPT_CODE.BUSY,
        message: 'Ya hay una desencriptación en curso.',
        attempt: session.attemptsUsed,
        maxAttempts: session.maxAttempts,
        exhausted: false,
      };
    }

    if (typeof passphrase !== 'string' || passphrase.length === 0) {
      return {
        ok: false,
        code: DECRYPT_CODE.EMPTY_PASSPHRASE,
        message: 'Ingresa la passphrase para desencriptar.',
        attempt: session.attemptsUsed,
        maxAttempts: session.maxAttempts,
        exhausted: false,
      };
    }

    session.busy = true;
    let result;
    try {
      result = await this.decryptFn(session.imageBytes, passphrase);
    } catch (err) {
      result = {
        ok: false,
        code: DECRYPT_CODE.INTERNAL_ERROR,
        message: err instanceof Error ? err.message : String(err),
      };
    } finally {
      if (this.sessions.has(sessionId)) {
        session.busy = false;
      }
    }

    if (!this.sessions.has(sessionId)) {
      return {
        ok: false,
        code: DECRYPT_CODE.SESSION_NOT_FOUND,
        message: 'La sesión fue cancelada durante la operación.',
        exhausted: true,
      };
    }

    if (result?.ok) {
      const { tabId, frameId, mode } = session;
      this.destroySession(sessionId);
      return {
        ok: true,
        code: DECRYPT_CODE.OK,
        plaintext: result.plaintext,
        tabId,
        frameId,
        mode,
      };
    }

    const code = result?.code ?? DECRYPT_CODE.INTERNAL_ERROR;

    if (code === DECRYPT_CODE.DECRYPTION_FAILED) {
      session.attemptsUsed += 1;
      const attempt = session.attemptsUsed;
      const maxAttempts = session.maxAttempts;

      if (attempt >= maxAttempts) {
        const { tabId, frameId, mode } = session;
        this.destroySession(sessionId);
        return {
          ok: false,
          code,
          message: `Passphrase incorrecta (Intento ${attempt} de ${maxAttempts}). Imagen descartada.`,
          attempt,
          maxAttempts,
          exhausted: true,
          tabId,
          frameId,
          mode,
        };
      }

      return {
        ok: false,
        code,
        message: `Passphrase incorrecta (Intento ${attempt} de ${maxAttempts}).`,
        attempt,
        maxAttempts,
        exhausted: false,
      };
    }

    if (code === DECRYPT_CODE.INVALID_IMAGE || code === DECRYPT_CODE.UNSUPPORTED_VERSION) {
      const { tabId, frameId, mode, attemptsUsed, maxAttempts } = session;
      this.destroySession(sessionId);
      return {
        ok: false,
        code,
        message: result?.message ?? 'La imagen no contiene un formato Tegere válido.',
        attempt: attemptsUsed,
        maxAttempts,
        exhausted: true,
        tabId,
        frameId,
        mode,
      };
    }

    return {
      ok: false,
      code,
      message: result?.message ?? 'Error al desencriptar la imagen.',
      attempt: session.attemptsUsed,
      maxAttempts: session.maxAttempts,
      exhausted: false,
    };
  }

  cancelSessionForTab(sessionId, senderTabId) {
    const session = this.sessions.get(sessionId);
    if (!session) {
      return null;
    }
    if (senderTabId != null && session.tabId !== senderTabId) {
      return null;
    }
    return this.destroySession(sessionId);
  }

  destroySession(sessionId) {
    const session = this.sessions.get(sessionId);
    if (!session) {
      return null;
    }
    session.imageBytes.fill(0);
    this.clearTimer(session.ttlTimer);
    this.sessions.delete(sessionId);
    return {
      sessionId: session.sessionId,
      mode: session.mode,
      tabId: session.tabId,
      frameId: session.frameId,
      port: session.port,
    };
  }
}
