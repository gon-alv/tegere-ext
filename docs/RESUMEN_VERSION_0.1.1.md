# Tegere Passphrase Unlock — Resumen de trabajo y versión 0.1.1

**Fecha:** 22 de diciembre de 2026  
**Versión de la extensión:** `0.1.1`  
**Formato de imagen:** Tegere `v1`  
**Núcleo criptográfico:** `tegere` `v0.2.0` compilado a WebAssembly  
**Repositorio:** `tegere-ext`

---

## 1. Resumen ejecutivo

`tegere-ext` es una extensión de navegador **Manifest V3** compatible con **Chromium/Brave/Chrome** y **Firefox**. Permite desencriptar contraseñas o mensajes ocultos en imágenes PNG generadas por `tegere` y escribirlos directamente en campos `<input type="password">` mediante arrastrar y soltar.

La versión **0.1.1** es la primera versión preparada para distribución. Incluye la corrección del fallo de compatibilidad con Firefox, la adecuación del manifiesto a los requisitos actuales de AMO y los artefactos de release para Chromium y Firefox.

Estado de la release:

- Versión `0.1.1` **aprobada por el equipo de revisión de AMO**.
- Validación de Firefox: **0 errores, 0 avisos**.
- Pruebas Node.js: **9/9 correctas**.
- Prueba Rust del puente WASM: **1/1 correcta**.
- Artefactos generados en `release/`.

---

## 2. Características de la versión 0.1.1

### 2.1 Desbloqueo mediante Drag & Drop

- Arrastrar un archivo `.png` de Tegere sobre cualquier campo `<input type="password">` habilitado y editable.
- Captura de eventos `dragover`, `dragleave`, `dragend` y `drop` en `window` con `capture: true`.
- Solo se procesan eventos de confianza (`event.isTrusted`).
- Soporte para páginas con iframes: el content script se ejecuta en todos los frames.
- Resaltado visual del campo durante el arrastre sin modificar el DOM ni los estilos de la página.

### 2.2 Popup aislado anti-keylogger

- La passphrase se solicita en un `<iframe>` con origen propio de la extensión (`chrome-extension://` o `moz-extension://`).
- El iframe se monta dentro de un Shadow DOM cerrado.
- La página web no puede leer el campo de passphrase ni los eventos de teclado.
- Cada sesión usa `sessionId` y `promptToken` aleatorios de 128 bits.
- El token se valida contra la pestaña de origen y se elimina de la URL con `history.replaceState`.

### 2.3 Límite de intentos y limpieza de memoria

- Máximo de **3 intentos** de desencriptación.
- Al tercer fallo, al cancelar, al completar el desbloqueo o al expirar la sesión:
  - Se destruye la sesión.
  - Se sobrescriben con ceros los bytes de la imagen.
  - Se limpian los buffers de la passphrase y la salida WASM.
- TTL de sesión: **5 minutos**.
- Solo puede existir una sesión activa por pestaña/frame; un nuevo `drop` reemplaza la anterior.

### 2.4 Inyección compatible con SPAs

- Uso del setter nativo de `HTMLInputElement.prototype.value`.
- Actualización de `_valueTracker` para React.
- Emisión de eventos `input` y `change` con `bubbles: true` y `composed: true`.
- Compatible con frameworks como React, Vue y Angular.

### 2.5 Criptografía y esteganografía

- **KDF:** Argon2id v0x13.
  - `m_cost = 19 456 KiB`
  - `t_cost = 2`
  - `p_cost = 1`
- **Cifrado:** AES-256-GCM.
- **Esteganografía:** LSB disperso sobre canales RGB, preservando el canal alfa.
- **Formato:** Tegere `v1`.
- **Prefijo embebido:** 54 bytes.
- **Tamaño máximo de imagen:** 25 MiB.
- **Mínimo de píxeles requeridos:** 187.
- Todo el procesamiento ocurre localmente en WebAssembly; no hay servidores ni telemetría.

### 2.6 Soporte dual Chromium y Firefox

- **Chromium/Brave/Chrome:** Manifest V3 con `service_worker`.
- **Firefox:** Manifest V3 con `background.scripts` y `type: module`.
- Heartbeat cada 20 segundos para mantener activo el Service Worker de Chromium mientras el usuario escribe la passphrase.
- Permisos:
  - `activeTab`
  - `scripting`
  - `host_permissions` para `http://*/*`, `https://*/*` y `file:///*`
- En Firefox MV3, el usuario debe autorizar el acceso al sitio desde el popup de la extensión.
- La extensión declara `data_collection_permissions: { "required": ["none"] }`.

### 2.7 Popup de estado y permisos

El popup de la extensión muestra:

- Si Tegere está activo en la pestaña actual.
- Número de campos de contraseña detectados.
- Botón para solicitar acceso a sitios web en Firefox.
- Instrucciones y acceso directo a los ajustes cuando falta permiso para `file:///`.
- Estado de páginas internas del navegador (`about:`, `chrome://`, etc.), donde las extensiones no pueden ejecutarse.

### 2.8 Demo y pruebas

- `demo/login-test.html`: página de prueba con campos de contraseña y eventos de formulario.
- `demo/sample-credential.png`: imagen PNG real generada por `tegere`.
  - Passphrase de prueba: `tegere-demo-2026`
  - Secreto esperado: `S3cr3t#Tegere!2026`
- `scripts/serve-demo.mjs`: servidor local para probar por HTTP.
- Pruebas automatizadas:
  - Validación de cabecera PNG y detección de typed arrays entre realms.
  - Round-trip Base64 para buffers grandes.
  - `SessionStore`: intentos, TTL, cancelación, reemplazo y zeroización.
  - WASM real: desencriptado correcto, passphrase incorrecta, imagen inválida y PNG sin payload.

---

## 3. Trabajo realizado

### 3.1 Corrección del fallo de Drag & Drop en Firefox

**Problema:** en content scripts de Firefox, un `Uint8Array` creado a partir de un `ArrayBuffer` del DOM pertenece a otro realm/Xray. Por eso `bytes instanceof Uint8Array` devolvía `false` y la extensión mostraba un error de formato aunque el PNG fuera válido.

**Solución:**

- Se sustituyeron las comprobaciones `instanceof Uint8Array` por detección compatible entre realms:
  - `ArrayBuffer.isView(value)`
  - `Object.prototype.toString.call(value) === '[object Uint8Array]'`
- En el content script, los bytes leídos del `File` se copian a un `Uint8Array` local antes de validarlos y codificarlos.
- La corrección se aplicó en:
  - `extension/content/content-script.js`
  - `extension/shared/png-check.js`
  - `extension/shared/base64.js`
  - `extension/background/wasm-crypto.js`
  - `extension/background/session-store.js`
- Se añadió una prueba con un `Uint8Array` creado en otro realm mediante `node:vm`.

**Resultado:** el arrastre de `demo/sample-credential.png` funciona correctamente en Firefox y el PNG llega íntegro al background.

### 3.2 Adecuación del manifiesto de Firefox

**Problema:** `web-ext lint` advertía que faltaba `data_collection_permissions`, obligatorio para extensiones nuevas en AMO.

**Solución:**

- Se añadió:
  ```json
  "data_collection_permissions": {
    "required": ["none"]
  }
  ```
- Se actualizó la versión mínima:
  - Firefox escritorio: `140.0`
  - Firefox Android: `142.0`
- Se actualizó `docs/ARQUITECTURA.md`.

**Resultado:** `web-ext lint` finaliza con **0 errores y 0 avisos**.

### 3.3 Preparación del build reproducible

- El repositorio remoto `gon-alv/tegere` no tenía publicado el tag `v0.2.0`.
- Para evitar builds dependientes de una ruta local, `wasm/Cargo.toml` se fijó al commit:
  ```text
  1c4a0a6df7fa67a7d73a9d62ef1e77d0f5835c1e
  ```
- Se actualizó `wasm/Cargo.lock` con la fuente Git.
- El build sigue generando `dist/chromium/` y `dist/firefox/` con el WASM de aproximadamente **271 KiB**.

### 3.4 Mejoras de UI y experiencia de instalación

- Se añadió el popup de estado `extension/ui/action.html`, `action.css` y `action.js`.
- Se implementó la solicitud de permisos de sitio para Firefox.
- Se añadieron instrucciones para habilitar el acceso a archivos locales.
- Se añadió el script `scripts/serve-demo.mjs` para servir la demo en `http://127.0.0.1:8787/login-test.html`.
- Se amplió la demo para comprobar eventos `input`/`change` y el estado del formulario.

### 3.5 Release 0.1.1

Artefactos generados:

```text
release/
├── tegere-ext-chromium-0.1.1.zip
├── tegere-ext-firefox-0.1.1.xpi
└── SHA256SUMS.txt
```

Hashes:

```text
3602f29b9a524246e9f17f46457d9b0daeab257bb88ef579128497d9c50f170d  release/tegere-ext-chromium-0.1.1.zip
a21394cdad1f8e782173e2c3f4c5f04004ef67af893fab5afee7fe01b483814f  release/tegere-ext-firefox-0.1.1.xpi
```

La versión `0.1.1` fue aprobada por el equipo de revisión de AMO. Para instalar de forma permanente en Firefox normal se debe usar el XPI firmado descargado desde AMO, no el ZIP local sin firmar.

---

## 4. Estructura relevante del proyecto

```text
extension/
├── background/
│   ├── service-worker.js      # Mensajes, sesiones y coordinación
│   ├── session-store.js       # Sesiones, intentos, TTL y limpieza
│   └── wasm-crypto.js         # Puente JS ↔ WASM
├── content/
│   └── content-script.js      # Drag & Drop e inyección en inputs
├── shared/
│   ├── base64.js
│   ├── browser-polyfill.js
│   ├── png-check.js
│   └── protocol.js
├── ui/
│   ├── action.*               # Popup de estado y permisos
│   └── prompt.*               # Diálogo aislado de passphrase
└── manifest.base.json

wasm/
├── src/lib.rs                 # ABI C del núcleo Tegere
└── Cargo.toml

scripts/
├── build.mjs                  # Build WASM + dist/chromium + dist/firefox
└── serve-demo.mjs             # Servidor de demo local

tests/
├── png-and-base64.test.mjs
├── session-store.test.mjs
└── wasm-bridge.test.mjs
```

---

## 5. Cómo usar la versión 0.1.1

### Chromium / Brave / Chrome

1. Abrir `chrome://extensions`.
2. Activar **Modo de desarrollador**.
3. Pulsar **Cargar descomprimida**.
4. Seleccionar `dist/chromium/`.

Para distribución pública se debe usar el ZIP de `release/` en Chrome Web Store.

### Firefox

Para pruebas:

1. Abrir `about:debugging#/runtime/this-firefox`.
2. Pulsar **Cargar complemento temporal…**.
3. Seleccionar `dist/firefox/manifest.json`.

Para instalación permanente:

1. Descargar el XPI firmado desde AMO.
2. Abrir `about:addons`.
3. Usar **Instalar complemento desde archivo…**.

### Probar el desbloqueo

```bash
node scripts/serve-demo.mjs
```

Abrir `http://127.0.0.1:8787/login-test.html`, arrastrar `demo/sample-credential.png` sobre un campo de contraseña e introducir:

```text
tegere-demo-2026
```

El secreto inyectado será:

```text
S3cr3t#Tegere!2026
```

---

## 6. Verificación realizada

| Comprobación | Resultado |
|---|---|
| `node scripts/build.mjs` | Build correcto de Chromium y Firefox |
| `cargo test --manifest-path wasm/Cargo.toml` | 1/1 prueba correcta |
| `node --test tests/*.test.mjs` | 9/9 pruebas correctas |
| `npx web-ext lint --source-dir dist/firefox` | 0 errores, 0 avisos |
| Prueba manual en Firefox | Drag & Drop correcto tras la corrección de realms |
| Prueba manual en Chromium | Funcionamiento correcto |
| AMO | Versión 0.1.1 aprobada |

---

## 7. Limitaciones conocidas y pendientes

- `package.json` y `wasm/Cargo.toml` quedaron sincronizados con la versión del manifiesto (`0.1.1`).
- Los artefactos de `release/` no están versionados: `.gitignore` ignora `release/` completo (junto con `*.zip` y `*.xpi`).
- Las mejoras post-`0.1.1` en `main` resolvieron:
  - Las pruebas Node invocan automáticamente `scripts/build.mjs` mediante `tests/helpers/load-wasm.mjs` si falta `dist/chromium/wasm/tegere_wasm.wasm`.
  - Se añadió `scripts/package-release.mjs` (`npm run lint:firefox` y `npm run package`) para validar versiones, ejecutar `web-ext lint`, empaquetar `.zip`/`.xpi` y generar `SHA256SUMS.txt`.
  - El popup (`extension/ui/tab-status.js` + `action.js`) inspecciona todos los frames de la pestaña activa para contabilizar campos de contraseña también dentro de `<iframe>`.
- Pendientes para futuras versiones:
  - El repositorio remoto de `tegere` aún no tiene el tag `v0.2.0`; el build usa el commit fijado en `wasm/Cargo.toml`.
  - La instalación permanente en Firefox normal requiere un XPI firmado por AMO.
  - La función de **encriptar mensajes dentro de imágenes** fue evaluada técnicamente, pero **no está incluida en la versión 0.1.1**. Queda propuesta para una versión futura.
