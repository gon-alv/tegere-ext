# tegere-ext

Extensión de navegador **Manifest V3** (compatible con **Chromium/Brave/Chrome** y **Firefox**) para desencriptar contraseñas ocultas en imágenes `.png` generadas por [`tegere`](https://github.com/gon-alv/tegere) directamente en el navegador mediante **WebAssembly**.

## Características principales

- **Drag & Drop directo**: arrastra una imagen `.png` de Tegere sobre cualquier campo `<input type="password">`.
- **Desbloqueo efímero al portapapeles**: abre una mini-ventana dedicada desde el popup de la extensión para arrastrar o elegir una imagen `.png`, copiar el secreto al portapapeles durante **15 segundos** (útil para paneles laterales o popups de otras extensiones como **Bitwarden**) y limpiarlo automáticamente al terminar.
- **Popup aislado anti-keylogger**: solicita la passphrase en un `<iframe>` de origen propio (`chrome-extension://` o `moz-extension://`) montado dentro de un Shadow DOM cerrado.
- **Límite de 3 intentos y limpieza en RAM**: permite hasta 3 intentos fallidos; al 3er fallo, al cancelar o al completar el desbloqueo, limpia los buffers en JavaScript y en el heap lineal de WebAssembly (`zeroize`).
- **Compatible con SPAs**: inyecta mediante el setter nativo de `HTMLInputElement.prototype`, actualiza `_valueTracker` (React) y emite eventos `input` y `change`.
- **100 % autónoma**: compila el núcleo Rust de `tegere` (`v0.2.0`, `default-features = false`) a WebAssembly (`~271 KiB`) sin dependencias npm externas.

## Requisitos

- **Rust y Cargo** (`1.100.1+`, `edition = "2024"`) con el target `wasm32-unknown-unknown` instalado (`rustup target add wasm32-unknown-unknown`, o en Arch/CachyOS: `sudo pacman -S rust rust-wasm`).
- **Node.js** (`v22+` / `v26` probado) para el script de empaquetado y las pruebas automatizadas.
- El núcleo criptográfico `tegere` (`v0.2.0`) se obtiene automáticamente desde GitHub mediante un commit fijado en `wasm/Cargo.toml` para garantizar builds reproducibles sin depender de repositorios locales.

## Estructura del proyecto

- `wasm/`: crate `tegere-wasm` (puente C-ABI / `cdylib` hacia `tegere::decrypt_bytes`).
- `extension/`: código fuente compartido de la extensión (`shared/`, `background/`, `content/`, `ui/`, `icons/`, `manifest.base.json`).
- `scripts/build.mjs`: compila el `.wasm` en release y genera `dist/chromium/` y `dist/firefox/`.
- `demo/`: página de prueba (`login-test.html`) e imagen real (`sample-credential.png`) creada con `tegere`.
- `tests/`: pruebas automatizadas con `node --test`.
- `docs/ARQUITECTURA.md`: documentación técnica detallada del diseño, seguridad y ABI WASM.
- `docs/RESUMEN_VERSION_0.1.1.md`: resumen del trabajo, verificación y estado de la versión `0.1.1`.

## Compilación y pruebas

```bash
# 1. Compilar el módulo WASM y generar dist/chromium y dist/firefox
node scripts/build.mjs

# 2. Ejecutar tests unitarios FFI del crate Rust tegere-wasm
cargo test --manifest-path wasm/Cargo.toml

# 3. Ejecutar suite de pruebas Node.js (WASM real + SessionStore + PNG/Base64 + popup)
npm test

# 4. Validar el manifiesto de Firefox con web-ext lint
npm run lint:firefox

# 5. Generar artefactos .zip / .xpi y SHA256SUMS.txt en release/
npm run package
```

## Cargar la extensión y probarla localmente

### 1. Servir la página de pruebas por HTTP (recomendado)
Tanto Firefox como Chromium restringen por defecto las URLs `file:///`. Para evitar bloqueos locales:

```bash
node scripts/serve-demo.mjs
# o bien: npm run demo
```

Luego abre `http://127.0.0.1:8787/login-test.html` en tu navegador.

### 2. En Chromium / Brave / Chrome
1. Abre `chrome://extensions` y activa **Modo de desarrollador**.
2. Pulsa **Cargar descomprimida** y selecciona la carpeta `dist/chromium/`.
3. *(Opcional si prefieres abrir `demo/login-test.html` como `file:///`)*: entra en **Detalles** de la extensión, activa **Permitir acceso a las URL de archivo** y recarga la pestaña.

### 3. En Firefox
1. Abre `about:debugging#/runtime/this-firefox`.
2. Pulsa **Cargar complemento temporal…** y selecciona `dist/firefox/manifest.json`.
3. En la barra de herramientas, haz clic en el botón de extensiones (pieza de puzle) → **Tegere Passphrase Unlock**. En Manifest V3, Firefox requiere que autorices el acceso al sitio desde ese panel (o usando el botón **Permitir acceso en sitios web** del popup de Tegere).
4. *(Opcional para `file:///`) *: en `about:addons` → **Tegere Passphrase Unlock** → **Permisos y datos**, activa **Acceder a los archivos locales de tu ordenador** y recarga la pestaña.

### 4. Probar el desbloqueo Drag & Drop
1. Abre `http://127.0.0.1:8787/login-test.html` y verifica en el icono de Tegere que muestre **Activo en este sitio**.
2. Arrastra el archivo `demo/sample-credential.png` desde tu gestor de archivos sobre cualquiera de los campos de contraseña.
3. Introduce la passphrase de prueba: `tegere-demo-2026`.
4. Se inyectará el secreto `S3cr3t#Tegere!2026` y podrás comprobar los eventos `input`/`change` y el contador de hasta 3 intentos en caso de error.

### 5. Probar el desbloqueo a portapapeles (Bitwarden / paneles de otras extensiones)
1. Haz clic en el icono de Tegere en la barra del navegador y pulsa **Desbloquear a portapapeles**.
2. Arrastra `demo/sample-credential.png` sobre la mini-ventana flotante (o haz clic para seleccionarla) e introduce la passphrase.
3. Al desencriptar, el secreto se copia al portapapeles durante **15 segundos** para pegarlo con `Ctrl+V` en el panel lateral o popup de otra extensión, tras lo cual el portapapeles se limpia automáticamente.
