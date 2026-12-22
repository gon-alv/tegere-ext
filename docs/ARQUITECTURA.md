# Arquitectura y Diseño de `tegere-ext`

## 1. Visión general

`tegere-ext` es una extensión de navegador **Manifest V3** con soporte dual (**Chromium/Brave/Chrome** y **Firefox**) que desencripta localmente imágenes `.png` generadas por `tegere` usando el mismo núcleo criptográfico en Rust compilado a **WebAssembly (`tegere-wasm`)**, sin depender de binarios nativos ni servidores externos.

---

## 2. Flujo extremo a extremo

```mermaid
sequenceDiagram
    actor U as Usuario
    participant P as Página Web (DOM host)
    participant CS as Content Script (IIFE)
    participant UI as Popup Aislado (iframe ext://)
    participant BG as Background Worker / SW
    participant W as Módulo WASM (tegere-wasm)

    U->>P: Arrastra archivo .png sobre input[type="password"]
    CS->>CS: Captura dragover/drop (capture: true), valida IHDR PNG
    CS->>BG: TEGERE_CREATE_SESSION (imageBase64)
    CS->>CS: bytes.fill(0) en el Content Script
    BG->>BG: Valida PNG, guarda imageBytes en RAM, genera sessionId + promptToken
    BG-->>CS: { sessionId, promptToken }
    CS->>P: Monta Shadow DOM cerrado + iframe ext://ui/prompt.html#sessionId.token
    UI->>UI: Borra location.hash (history.replaceState)
    UI->>BG: Port.connect("tegere-prompt") + TEGERE_PROMPT_BIND
    BG-->>UI: TEGERE_PROMPT_BOUND (nombre, dimensiones, intentos)

    U->>UI: Ingresa passphrase y envía
    UI->>UI: Limpia input del formulario al enviar
    UI->>BG: TEGERE_ATTEMPT_DECRYPT (passphrase)
    BG->>W: Instancia efímera + tegere_decrypt(img, pass)
    alt Passphrase correcta
        W-->>BG: STATUS_OK + plaintext UTF-8
        BG->>BG: zeroize WASM + imageBytes.fill(0) + destruye sesión
        BG->>CS: TEGERE_INJECT_SECRET (secret)
        CS->>CS: Desmonta Shadow DOM + iframe
        CS->>P: Setter nativo HTMLInputElement + _valueTracker + eventos input/change
    else Passphrase incorrecta (intento 1 o 2)
        W-->>BG: STATUS_DECRYPTION_FAILED
        BG-->>UI: Intento X de 3
    else 3er fallo consecutivo
        W-->>BG: STATUS_DECRYPTION_FAILED
        BG->>BG: imageBytes.fill(0) + destruye sesión
        BG-->>UI: Intento 3 de 3 (exhausted: true)
        BG->>CS: TEGERE_CLOSE_OVERLAY (tras 850 ms)
    end
```

---

## 3. Seguridad y aislamiento

### 3.1 Aislamiento anti-keylogger
- El campo `<input type="password">` donde el usuario escribe la passphrase **nunca** forma parte del DOM de la página web.
- El `content-script.js` monta un contenedor con `attachShadow({ mode: 'closed' })` y un `<iframe>` apuntando a `ui/prompt.html` bajo origen exclusivo `chrome-extension://` o `moz-extension://`.
- Gracias a la Same-Origin Policy (SOP) y al aislamiento de procesos (Site Isolation), los scripts de la página web no pueden leer eventos de teclado, DOM ni memoria del `<iframe>`.
- **Nota sobre `sandbox`**: el `<iframe>` no lleva el atributo `sandbox`, ya que en Chromium restringe el origen a `null` e impide abrir `runtime.connect()` hacia el Service Worker. El aislamiento se garantiza mediante el origen propio de la extensión y una CSP estricta (`script-src 'self' 'wasm-unsafe-eval'; object-src 'self';`).

### 3.2 Autenticación del popup (`promptToken`)
- Para evitar que una web maliciosa incruste `ui/prompt.html` por su cuenta para intentar usar sesiones abiertas, cada sesión genera un `sessionId` y un `promptToken` aleatorios de 128 bits (`crypto.getRandomValues`).
- El `prompt.js` extrae ambos del fragmento `#sessionId.promptToken`, elimina el hash de la URL inmediatamente con `history.replaceState`, y el Background valida en `TEGERE_PROMPT_BIND`:
  1. Que `port.sender.url` pertenezca a `runtime.getURL('ui/prompt.html')`.
  2. Que `port.sender.tab.id` coincida con el `tabId` donde ocurrió el evento `drop`.
  3. Que el `promptToken` coincida en tiempo constante y no haya sido vinculado previamente (`portBound === false`).

### 3.3 Captura de arrastre e inyección compatible con SPAs
- Los listeners `dragover`, `dragleave`, `dragend` y `drop` se registran en `window` con `{ capture: true }` y solo actúan si `event.isTrusted === true`, hay archivos en `dataTransfer` y el destino (`composedPath()[0] ?? target`) es un `HTMLInputElement` de tipo `password` habilitado y editable.
- El anillo visual de arrastre se dibuja en un Shadow DOM cerrado con `pointer-events: none` para no mutar atributos ni estilos del `<input>` manejado por frameworks reactivos.
- La inyección del secreto usa `Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set`, reinicia `input._valueTracker?.setValue(previousValue)` (React 16–19) y despacha `InputEvent('input', { bubbles: true, composed: true, inputType: 'insertFromDrop', data: null })` junto con `Event('change', { bubbles: true, composed: true })`. Usar `data: null` evita filtrar la contraseña en listeners que inspeccionan `event.data`.

---

## 4. Ciclo de vida de memoria y `zeroize`

1. **Content Script**: inmediatamente después de serializar a Base64 para enviarlo al Background, ejecuta `bytes.fill(0)`.
2. **Background (`SessionStore`)**:
   - Los bytes de la imagen residen únicamente en RAM dentro de un `Map` (jamás en `chrome.storage` o IndexedDB).
   - Se destruye la sesión y se ejecuta `imageBytes.fill(0)` ante cualquiera de estos eventos:
     - Desencriptación exitosa.
     - 3er intento fallido (`attemptsUsed >= 3`).
     - Imagen inválida o versión de formato no soportada.
     - Cancelación explícita (`Esc`, botón Cancelar, clic en backdrop).
     - Desconexión del puerto (cierre o recarga de la pestaña).
     - Reemplazo por un nuevo `drop` en el mismo `(tabId, frameId)`.
     - Expiración del TTL de 5 minutos.
3. **WebAssembly (`wasm-crypto.js` + `tegere-wasm`)**:
   - Se compila y cachea únicamente el objeto inmutable `WebAssembly.Module`.
   - Cada intento crea una `WebAssembly.Instance` efímera que se libera al terminar, devolviendo al recolector de basura incluso los ~19 MiB internos usados por Argon2id.
   - En el bloque `finally`, JS limpia `passBytes.fill(0)` e invoca `tegere_clear_output()` y `tegere_free(...)`, los cuales ejecutan `zeroize::Zeroize` en Rust sobre el heap lineal de WASM.

---

## 5. Contrato ABI de `tegere-wasm`

Compilado como `cdylib` sobre `wasm32-unknown-unknown` con `+simd128`, `opt-level = 3` y `lto = true`, consumiendo `tegere` (`default-features = false`, únicamente decodificador PNG):

| Símbolo | Dirección | Descripción |
|---|---|---|
| `env.tegere_host_getrandom(ptr, len) -> u32` | Import JS | Rellena `len` bytes con `crypto.getRandomValues` (en bloques de 64 KiB). |
| `tegere_alloc(len) -> *mut u8` | Export Rust | Reserva `len` bytes inicializados a cero en memoria lineal WASM. |
| `tegere_free(ptr, len)` | Export Rust | Ejecuta `zeroize()` sobre los `len` bytes y libera el bloque. |
| `tegere_decrypt(img_ptr, img_len, pass_ptr, pass_len) -> u32` | Export Rust | Invoca `tegere::decrypt_bytes` y guarda resultado o error en `LAST_OUTPUT`. |
| `tegere_output_ptr() -> *const u8` | Export Rust | Puntero UTF-8 del texto desencriptado o mensaje de error. |
| `tegere_output_len() -> usize` | Export Rust | Longitud en bytes de `LAST_OUTPUT`. |
| `tegere_clear_output()` | Export Rust | Sobrescribe con ceros y libera `LAST_OUTPUT`. |

Códigos de retorno de `tegere_decrypt`:
- `0`: `STATUS_OK`
- `1`: `STATUS_EMPTY_PASSPHRASE`
- `2`: `STATUS_DECRYPTION_FAILED`
- `3`: `STATUS_INVALID_IMAGE`
- `4`: `STATUS_UNSUPPORTED_VERSION`
- `5`: `STATUS_INTERNAL_ERROR`

---

## 6. Soporte dual Manifest V3 (Chromium y Firefox)

El script `scripts/build.mjs` genera dos paquetes independientes a partir de `extension/`:

- **`dist/chromium/`**:
  - `background: { "service_worker": "background/service-worker.js", "type": "module" }`.
  - El popup envía `TEGERE_HEARTBEAT` cada 20 s por el `Port` para evitar que Chromium suspenda el Service Worker tras 30 s de inactividad mientras el usuario escribe su passphrase.
  - Los bytes de la imagen se envían como Base64 desde el Content Script porque `chrome.runtime.sendMessage` serializa con JSON (donde `Uint8Array` / `ArrayBuffer` perderían su contenido).
- **`dist/firefox/`**:
  - `background: { "scripts": ["background/service-worker.js"], "type": "module" }`.
  - `browser_specific_settings.gecko`: `{ "id": "tegere-ext@tegere.local", "strict_min_version": "140.0", "data_collection_permissions": { "required": ["none"] } }`.
  - `browser_specific_settings.gecko_android`: `{ "strict_min_version": "142.0" }`.
- **Content Script clásico**: `extension/content/content-script.js` se escribe como IIFE sin `import`/`export`, porque MV3 no soporta módulos ES en `content_scripts`.

---

## 7. Modo de portapapeles efímero (`ui/clipboard.html`)

Los navegadores impiden inyectar `content_scripts` o leer el DOM de orígenes de otras extensiones (`moz-extension://` / `chrome-extension://`, como el panel lateral o popup de Bitwarden). Para cubrir ese escenario sin debilitar el aislamiento:

- **Contexto privilegiado no expuesto**: `ui/clipboard.html` se abre en una mini-ventana (`windows.create({ type: 'popup' })`) desde el popup de acción y **no** figura en `web_accessible_resources`, de modo que ninguna web externa puede incrustarla ni invocarla.
- **Canal y modo separados**: `service-worker.js` valida que `sender.url` pertenezca a `ui/clipboard.html` tanto en `TEGERE_CREATE_CLIPBOARD_SESSION` como en el puerto dedicado `tegere-clipboard`, y vincula la sesión exclusivamente en `SESSION_MODE.CLIPBOARD`. Las sesiones `SESSION_MODE.INJECT` nunca devuelven el secreto por el puerto del `<iframe>`.
- **Limpieza garantizada del portapapeles (`15 s`)**: tras copiar el secreto con `clipboardWrite`, la mini-ventana inicia una cuenta atrás de 15 segundos. Al expirar (o en `pagehide` si se cierra antes), enfoca brevemente la ventana y vacía el portapapeles mediante `navigator.clipboard.writeText('')` con fallback `document.execCommand('copy')` interceptando el evento `copy` para forzar `text/plain = ""` incluso sin foco activo.

---

## 8. Estrategia de versionado entre repositorios

1. **`FORMAT_VERSION = 1`** (en `tegere/src/crypto.rs`): identifica el formato binario embebido en los `.png`.
2. **Tags SemVer de `tegere`** (`v0.2.0` añade `decrypt_bytes` y features opcionales `cli` y `extra-formats`): `wasm/Cargo.toml` apunta al repositorio hermano `../../Steg-App` durante desarrollo local y puede fijarse a `tag = "v0.2.0"` en publicación remota.
3. **SemVer de `tegere-ext`**: evoluciona de forma independiente en `extension/manifest.base.json` y `package.json`.
