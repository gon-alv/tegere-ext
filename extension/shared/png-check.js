import { MAX_IMAGE_BYTES, MIN_REQUIRED_PIXELS } from './protocol.js';

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const IHDR_TAG = [0x49, 0x48, 0x44, 0x52];

// `instanceof Uint8Array` falla con buffers de otro realm (p. ej. content
// scripts de Firefox); `ArrayBuffer.isView` sí funciona entre realms.
function isUint8ArrayLike(value) {
  return (
    ArrayBuffer.isView(value) &&
    Object.prototype.toString.call(value) === '[object Uint8Array]'
  );
}

/**
 * Valida la firma PNG, dimensiones IHDR y capacidad mínima de píxeles requerida por Tegere v1.
 */
export function inspectPngHeader(bytes, maxBytes = MAX_IMAGE_BYTES) {
  if (!isUint8ArrayLike(bytes)) {
    return {
      valid: false,
      reason: 'NOT_PNG',
      message: 'Formato inválido: se esperaba un buffer binario PNG.',
    };
  }

  if (bytes.length > maxBytes) {
    return {
      valid: false,
      reason: 'TOO_LARGE',
      message: 'La imagen supera el tamaño máximo permitido (25 MiB).',
    };
  }

  if (bytes.length < 33) {
    return {
      valid: false,
      reason: 'NOT_PNG',
      message: 'El archivo es demasiado pequeño para ser una imagen PNG válida.',
    };
  }

  for (let i = 0; i < PNG_SIGNATURE.length; i++) {
    if (bytes[i] !== PNG_SIGNATURE[i]) {
      return {
        valid: false,
        reason: 'NOT_PNG',
        message: 'Solo se admiten imágenes en formato PNG sin pérdida generadas por Tegere.',
      };
    }
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const ihdrLen = view.getUint32(8, false);
  if (ihdrLen !== 13) {
    return {
      valid: false,
      reason: 'NOT_PNG',
      message: 'Cabecera PNG (IHDR) dañada o inválida.',
    };
  }

  for (let i = 0; i < IHDR_TAG.length; i++) {
    if (bytes[12 + i] !== IHDR_TAG[i]) {
      return {
        valid: false,
        reason: 'NOT_PNG',
        message: 'Cabecera PNG sin bloque IHDR inicial.',
      };
    }
  }

  const width = view.getUint32(16, false);
  const height = view.getUint32(20, false);
  if (width === 0 || height === 0) {
    return {
      valid: false,
      reason: 'NOT_PNG',
      message: 'Dimensiones PNG inválidas.',
    };
  }

  const totalPixels = BigInt(width) * BigInt(height);
  if (totalPixels < BigInt(MIN_REQUIRED_PIXELS)) {
    return {
      valid: false,
      reason: 'IMAGE_TOO_SMALL',
      message: `La imagen (${width}x${height}) es demasiado pequeña para contener un secreto Tegere (mínimo ${MIN_REQUIRED_PIXELS} píxeles).`,
    };
  }

  return { valid: true, width, height };
}
