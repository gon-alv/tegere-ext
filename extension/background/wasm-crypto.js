import { ext } from '../shared/browser-polyfill.js';
import { DECRYPT_CODE } from '../shared/protocol.js';

const STATUS_OK = 0;
const STATUS_EMPTY_PASSPHRASE = 1;
const STATUS_DECRYPTION_FAILED = 2;
const STATUS_INVALID_IMAGE = 3;
const STATUS_UNSUPPORTED_VERSION = 4;

const MAX_ENTROPY_CHUNK = 65536;
const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder('utf-8', { fatal: false });

let defaultModulePromise = null;
const loaderModuleCache = new WeakMap();

function mapStatusCode(status) {
  switch (status) {
    case STATUS_OK:
      return DECRYPT_CODE.OK;
    case STATUS_EMPTY_PASSPHRASE:
      return DECRYPT_CODE.EMPTY_PASSPHRASE;
    case STATUS_DECRYPTION_FAILED:
      return DECRYPT_CODE.DECRYPTION_FAILED;
    case STATUS_INVALID_IMAGE:
      return DECRYPT_CODE.INVALID_IMAGE;
    case STATUS_UNSUPPORTED_VERSION:
      return DECRYPT_CODE.UNSUPPORTED_VERSION;
    default:
      return DECRYPT_CODE.INTERNAL_ERROR;
  }
}

async function defaultWasmLoader() {
  if (!ext?.runtime?.getURL) {
    throw new Error('runtime.getURL no está disponible y no se proveyó un wasmLoader.');
  }
  const url = ext.runtime.getURL('wasm/tegere_wasm.wasm');
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`No se pudo cargar tegere_wasm.wasm (HTTP ${response.status}).`);
  }
  return response;
}

async function loadAndCompileModule(wasmLoader) {
  const source = await wasmLoader();
  if (typeof Response !== 'undefined' && source instanceof Response) {
    if (typeof WebAssembly.compileStreaming === 'function') {
      try {
        return await WebAssembly.compileStreaming(source.clone());
      } catch {
        // Fallback si el entorno no sirve MIME application/wasm
      }
    }
    return WebAssembly.compile(await source.arrayBuffer());
  }
  return WebAssembly.compile(source);
}

/**
 * Compila y cachea únicamente el `WebAssembly.Module` (sin retener memoria lineal entre usos).
 */
export function compileWasmModule(wasmLoader) {
  if (typeof wasmLoader === 'function') {
    let cached = loaderModuleCache.get(wasmLoader);
    if (!cached) {
      cached = loadAndCompileModule(wasmLoader).catch((err) => {
        loaderModuleCache.delete(wasmLoader);
        throw err;
      });
      loaderModuleCache.set(wasmLoader, cached);
    }
    return cached;
  }

  if (!defaultModulePromise) {
    defaultModulePromise = loadAndCompileModule(defaultWasmLoader).catch((err) => {
      defaultModulePromise = null;
      throw err;
    });
  }
  return defaultModulePromise;
}

/**
 * Desencripta `imageBytes` usando `passphrase` en una instancia WASM efímera.
 * Limpia el buffer de passphrase, la salida WASM y las asignaciones antes de retornar.
 */
export async function decryptWithWasm(imageBytes, passphrase, options = {}) {
  if (
    !ArrayBuffer.isView(imageBytes) ||
    Object.prototype.toString.call(imageBytes) !== '[object Uint8Array]'
  ) {
    return {
      ok: false,
      code: DECRYPT_CODE.INVALID_IMAGE,
      message: 'Se esperaba un Uint8Array con los bytes de la imagen PNG.',
    };
  }

  if (typeof passphrase !== 'string' || passphrase.length === 0) {
    return {
      ok: false,
      code: DECRYPT_CODE.EMPTY_PASSPHRASE,
      message: 'La passphrase no puede estar vacía.',
    };
  }

  const module = options.wasmModule ?? (await compileWasmModule(options.wasmLoader));

  let wasmMemory = null;
  const instance = await WebAssembly.instantiate(module, {
    env: {
      tegere_host_getrandom(ptr, len) {
        const total = len >>> 0;
        if (total === 0) return 0;
        if (!wasmMemory || !globalThis.crypto?.getRandomValues) {
          return 1;
        }
        const offsetBase = ptr >>> 0;
        const view = new Uint8Array(wasmMemory.buffer, offsetBase, total);
        for (let offset = 0; offset < total; offset += MAX_ENTROPY_CHUNK) {
          const end = Math.min(offset + MAX_ENTROPY_CHUNK, total);
          globalThis.crypto.getRandomValues(view.subarray(offset, end));
        }
        return 0;
      },
    },
  });

  const exports = instance.exports;
  wasmMemory = exports.memory;

  const passBytes = utf8Encoder.encode(passphrase);
  const imgLen = imageBytes.length;
  const passLen = passBytes.length;
  let imgPtr = 0;
  let passPtr = 0;

  try {
    imgPtr = exports.tegere_alloc(imgLen) >>> 0;
    passPtr = exports.tegere_alloc(passLen) >>> 0;

    // Reconstruir vista tras posibles memory.grow en tegere_alloc
    const mem = new Uint8Array(wasmMemory.buffer);
    if (imgLen > 0) {
      mem.set(imageBytes, imgPtr);
    }
    if (passLen > 0) {
      mem.set(passBytes, passPtr);
    }

    const status = exports.tegere_decrypt(imgPtr, imgLen, passPtr, passLen) >>> 0;
    const outPtr = exports.tegere_output_ptr() >>> 0;
    const outLen = exports.tegere_output_len() >>> 0;

    let outputText = '';
    if (outLen > 0 && outPtr !== 0) {
      const outBytes = new Uint8Array(wasmMemory.buffer, outPtr, outLen);
      outputText = utf8Decoder.decode(outBytes);
    }

    if (status === STATUS_OK) {
      return {
        ok: true,
        code: DECRYPT_CODE.OK,
        plaintext: outputText,
      };
    }

    return {
      ok: false,
      code: mapStatusCode(status),
      message: outputText || 'No se pudo desencriptar la imagen.',
    };
  } finally {
    passBytes.fill(0);
    try {
      if (typeof exports.tegere_clear_output === 'function') {
        exports.tegere_clear_output();
      }
    } finally {
      if (passLen > 0 && passPtr !== 0) {
        exports.tegere_free(passPtr, passLen);
      }
      if (imgLen > 0 && imgPtr !== 0) {
        exports.tegere_free(imgPtr, imgLen);
      }
    }
  }
}

/**
 * Crea una función desencriptadora lista para inyectar en `SessionStore`.
 */
export function createWasmDecryptor(wasmLoader) {
  return (imageBytes, passphrase) => decryptWithWasm(imageBytes, passphrase, { wasmLoader });
}
