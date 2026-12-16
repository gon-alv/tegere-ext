use std::cell::RefCell;
use std::ptr::NonNull;
use std::slice;

use tegere::TegereError;
use zeroize::Zeroize;

pub const STATUS_OK: u32 = 0;
pub const STATUS_EMPTY_PASSPHRASE: u32 = 1;
pub const STATUS_DECRYPTION_FAILED: u32 = 2;
pub const STATUS_INVALID_IMAGE: u32 = 3;
pub const STATUS_UNSUPPORTED_VERSION: u32 = 4;
pub const STATUS_INTERNAL_ERROR: u32 = 5;

#[cfg(all(target_arch = "wasm32", target_os = "unknown"))]
mod wasm_rng {
    use core::num::NonZeroU32;
    use getrandom::{Error, register_custom_getrandom};

    #[link(wasm_import_module = "env")]
    unsafe extern "C" {
        fn tegere_host_getrandom(ptr: *mut u8, len: usize) -> u32;
    }

    fn host_getrandom(buf: &mut [u8]) -> Result<(), Error> {
        if buf.is_empty() {
            return Ok(());
        }
        let rc = unsafe { tegere_host_getrandom(buf.as_mut_ptr(), buf.len()) };
        if rc == 0 {
            Ok(())
        } else {
            let code = NonZeroU32::new(Error::CUSTOM_START | 1).expect("nonzero error code");
            Err(Error::from(code))
        }
    }

    register_custom_getrandom!(host_getrandom);
}

thread_local! {
    static LAST_OUTPUT: RefCell<Option<Box<[u8]>>> = const { RefCell::new(None) };
}

fn clear_output_buffer() {
    LAST_OUTPUT.with(|cell| {
        if let Some(mut buf) = cell.borrow_mut().take() {
            buf.zeroize();
        }
    });
}

fn set_output_bytes(bytes: Vec<u8>) {
    let boxed = bytes.into_boxed_slice();
    LAST_OUTPUT.with(|cell| {
        let mut slot = cell.borrow_mut();
        if let Some(mut prev) = slot.take() {
            prev.zeroize();
        }
        *slot = Some(boxed);
    });
}

fn set_output_message(msg: impl Into<String>) {
    set_output_bytes(msg.into().into_bytes());
}

fn map_error_status(err: &TegereError) -> u32 {
    match err {
        TegereError::EmptyPassphrase => STATUS_EMPTY_PASSPHRASE,
        TegereError::DecryptionFailed => STATUS_DECRYPTION_FAILED,
        TegereError::Image(_) | TegereError::ImageTooSmall { .. } => STATUS_INVALID_IMAGE,
        TegereError::UnsupportedVersion(_) => STATUS_UNSUPPORTED_VERSION,
        TegereError::InvalidUtf8(_)
        | TegereError::MessageTooLarge { .. }
        | TegereError::Io(_)
        | TegereError::Crypto(_) => STATUS_INTERNAL_ERROR,
    }
}

/// Reserva un bloque de `len` bytes en la memoria lineal WASM inicializado a cero.
#[unsafe(no_mangle)]
pub extern "C" fn tegere_alloc(len: usize) -> *mut u8 {
    if len == 0 {
        return NonNull::<u8>::dangling().as_ptr();
    }
    let boxed = vec![0u8; len].into_boxed_slice();
    Box::into_raw(boxed) as *mut u8
}

/// Sobrescribe con ceros y libera un bloque previamente asignado con `tegere_alloc`.
///
/// # Safety
/// `ptr` debe haber sido devuelto por `tegere_alloc(len)` y no haberse liberado antes.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn tegere_free(ptr: *mut u8, len: usize) {
    if len == 0 || ptr.is_null() {
        return;
    }
    let raw_slice = core::ptr::slice_from_raw_parts_mut(ptr, len);
    let mut boxed = unsafe { Box::from_raw(raw_slice) };
    boxed.zeroize();
}

/// Devuelve el puntero al último buffer de salida (texto desencriptado o mensaje de error).
#[unsafe(no_mangle)]
pub extern "C" fn tegere_output_ptr() -> *const u8 {
    LAST_OUTPUT.with(|cell| {
        cell.borrow()
            .as_ref()
            .map(|buf| buf.as_ptr())
            .unwrap_or(core::ptr::null())
    })
}

/// Devuelve la longitud en bytes del último buffer de salida.
#[unsafe(no_mangle)]
pub extern "C" fn tegere_output_len() -> usize {
    LAST_OUTPUT.with(|cell| cell.borrow().as_ref().map(|buf| buf.len()).unwrap_or(0))
}

/// Sobrescribe con ceros y libera el buffer de salida almacenado en el módulo.
#[unsafe(no_mangle)]
pub extern "C" fn tegere_clear_output() {
    clear_output_buffer();
}

/// Desencripta los bytes de una imagen PNG en memoria usando la passphrase UTF-8 dada.
///
/// # Safety
/// `img_ptr` y `pass_ptr` deben ser válidos para lectura durante `img_len` y `pass_len` bytes
/// respectivamente cuando sus longitudes sean mayores que 0.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn tegere_decrypt(
    img_ptr: *const u8,
    img_len: usize,
    pass_ptr: *const u8,
    pass_len: usize,
) -> u32 {
    clear_output_buffer();

    if (img_len > 0 && img_ptr.is_null()) || (pass_len > 0 && pass_ptr.is_null()) {
        set_output_message("Puntero nulo recibido en tegere_decrypt.");
        return STATUS_INTERNAL_ERROR;
    }

    let img_slice = if img_len == 0 {
        &[]
    } else {
        unsafe { slice::from_raw_parts(img_ptr, img_len) }
    };

    let pass_slice = if pass_len == 0 {
        &[]
    } else {
        unsafe { slice::from_raw_parts(pass_ptr, pass_len) }
    };

    let Ok(pass_str) = core::str::from_utf8(pass_slice) else {
        set_output_message("La passphrase no es UTF-8 válido.");
        return STATUS_INTERNAL_ERROR;
    };

    if pass_str.is_empty() {
        set_output_message(TegereError::EmptyPassphrase.to_string());
        return STATUS_EMPTY_PASSPHRASE;
    }

    match tegere::decrypt_bytes(img_slice, pass_str) {
        Ok(secret) => {
            set_output_bytes(secret.into_bytes());
            STATUS_OK
        }
        Err(err) => {
            let status = map_error_status(&err);
            set_output_message(err.to_string());
            status
        }
    }
}

#[cfg(test)]
mod tests {
    use std::io::Cursor;

    use image::{DynamicImage, ImageBuffer, ImageFormat, Rgb};
    use tegere::encrypt_image;

    use super::*;

    fn build_encrypted_png(secret: &str, passphrase: &str) -> Vec<u8> {
        let img = DynamicImage::ImageRgb8(ImageBuffer::from_fn(48, 48, |x, y| {
            Rgb([
                ((x * 5 + y * 3) % 256) as u8,
                ((x * 11 + y * 7) % 256) as u8,
                ((x * 13 + y * 17) % 256) as u8,
            ])
        }));
        let stego = encrypt_image(&img, secret, passphrase).expect("encrypt_image");
        let mut png_bytes = Vec::new();
        stego
            .write_to(&mut Cursor::new(&mut png_bytes), ImageFormat::Png)
            .expect("encode png");
        png_bytes
    }

    fn run_ffi_decrypt(image_bytes: &[u8], passphrase: &[u8]) -> (u32, String) {
        let img_ptr = tegere_alloc(image_bytes.len());
        let pass_ptr = tegere_alloc(passphrase.len());

        unsafe {
            if !image_bytes.is_empty() {
                core::ptr::copy_nonoverlapping(image_bytes.as_ptr(), img_ptr, image_bytes.len());
            }
            if !passphrase.is_empty() {
                core::ptr::copy_nonoverlapping(passphrase.as_ptr(), pass_ptr, passphrase.len());
            }
        }

        let status = unsafe {
            tegere_decrypt(img_ptr, image_bytes.len(), pass_ptr, passphrase.len())
        };

        let out_len = tegere_output_len();
        let out_ptr = tegere_output_ptr();
        let output_text = if out_len == 0 || out_ptr.is_null() {
            String::new()
        } else {
            let bytes = unsafe { slice::from_raw_parts(out_ptr, out_len) };
            String::from_utf8(bytes.to_vec()).expect("utf8 output")
        };

        tegere_clear_output();
        assert_eq!(tegere_output_len(), 0);
        assert!(tegere_output_ptr().is_null());

        unsafe {
            tegere_free(pass_ptr, passphrase.len());
            tegere_free(img_ptr, image_bytes.len());
        }

        (status, output_text)
    }

    #[test]
    fn ffi_decrypt_roundtrip_and_error_codes() {
        let secret = "ClaveSecreta!ñ🔐";
        let pass = "passphrase-ffi-2026";
        let png = build_encrypted_png(secret, pass);

        let (status, recovered) = run_ffi_decrypt(&png, pass.as_bytes());
        assert_eq!(status, STATUS_OK);
        assert_eq!(recovered, secret);

        let (status_wrong, err_msg) = run_ffi_decrypt(&png, b"passphrase-erronea");
        assert_eq!(status_wrong, STATUS_DECRYPTION_FAILED);
        assert!(!err_msg.is_empty());

        let (status_empty, _) = run_ffi_decrypt(&png, b"");
        assert_eq!(status_empty, STATUS_EMPTY_PASSPHRASE);

        let (status_invalid, _) = run_ffi_decrypt(b"not-a-png", pass.as_bytes());
        assert_eq!(status_invalid, STATUS_INVALID_IMAGE);
    }
}
