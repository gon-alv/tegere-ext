import { ext, sendTabMessage } from '../shared/browser-polyfill.js';
import { formatPasswordInputsMeta, pingTabFrames } from './tab-status.js';

const versionEl = document.getElementById('ext-version');
const statusBadgeEl = document.getElementById('status-badge');
const detailTextEl = document.getElementById('detail-text');
const metaTextEl = document.getElementById('meta-text');
const actionsBoxEl = document.getElementById('actions-box');
const grantBtnEl = document.getElementById('grant-btn');
const openClipboardBtnEl = document.getElementById('open-clipboard-btn');

const isFirefox = typeof globalThis.browser !== 'undefined';

let currentTab = null;
let actionMode = null;

function setStatus({ ok, badge, detail, meta = '', buttonLabel = null, mode = null }) {
  statusBadgeEl.textContent = badge;
  statusBadgeEl.classList.remove('badge-ok', 'badge-warn');
  statusBadgeEl.classList.add(ok ? 'badge-ok' : 'badge-warn');
  detailTextEl.textContent = detail;
  metaTextEl.textContent = meta;
  actionMode = mode;

  if (buttonLabel && mode) {
    grantBtnEl.textContent = buttonLabel;
    actionsBoxEl.hidden = false;
  } else {
    actionsBoxEl.hidden = true;
  }
}

function isRestrictedBrowserUrl(url) {
  return (
    url.startsWith('chrome://') ||
    url.startsWith('brave://') ||
    url.startsWith('edge://') ||
    url.startsWith('about:') ||
    url.startsWith('moz-extension://') ||
    url.startsWith('chrome-extension://') ||
    url.startsWith('view-source:')
  );
}

async function injectContentScript(tabId) {
  if (!ext?.scripting?.executeScript) return false;
  try {
    await ext.scripting.executeScript({
      target: { tabId, allFrames: true },
      files: ['content/content-script.js'],
    });
    return true;
  } catch {
    return false;
  }
}

async function checkFileSchemeAccess() {
  const fn = ext?.extension?.isAllowedFileSchemeAccess;
  if (typeof fn !== 'function') return null;
  try {
    if (isFirefox) {
      return Boolean(await fn.call(ext.extension));
    }
    return await new Promise((resolve) => {
      const maybePromise = fn.call(ext.extension, (allowed) => resolve(Boolean(allowed)));
      if (maybePromise && typeof maybePromise.then === 'function') {
        maybePromise.then((allowed) => resolve(Boolean(allowed)), () => resolve(false));
      }
    });
  } catch {
    return false;
  }
}

async function hasWebHostPermissions() {
  if (!ext?.permissions?.contains) return false;
  try {
    return Boolean(
      await ext.permissions.contains({ origins: ['http://*/*', 'https://*/*'] }),
    );
  } catch {
    return false;
  }
}

async function refreshStatus() {
  if (ext?.runtime?.getManifest) {
    const manifest = ext.runtime.getManifest();
    versionEl.textContent = `v${manifest.version}`;
  }

  const tabs = await ext.tabs.query({ active: true, currentWindow: true });
  currentTab = tabs?.[0] ?? null;

  if (!currentTab || typeof currentTab.id !== 'number') {
    setStatus({
      ok: false,
      badge: 'Sin pestaña activa',
      detail: 'No se pudo identificar la pestaña actual.',
    });
    return;
  }

  const ping = await pingTabFrames({ ext, sendTabMessage, tabId: currentTab.id });
  if (ping) {
    setStatus({
      ok: true,
      badge: 'Activo en este sitio',
      detail: 'Tegere está escuchando el arrastre de imágenes .png sobre campos de contraseña.',
      meta: formatPasswordInputsMeta(ping.passwordInputs ?? 0),
    });
    return;
  }

  const url = currentTab.url ?? '';

  if (url && isRestrictedBrowserUrl(url)) {
    setStatus({
      ok: false,
      badge: 'Página interna del navegador',
      detail:
        'Por seguridad, el navegador no permite ejecutar extensiones en páginas internas (about:, chrome://, etc.).',
    });
    return;
  }

  if (url.startsWith('file://')) {
    const allowedFile = await checkFileSchemeAccess();
    if (allowedFile) {
      const injected = await injectContentScript(currentTab.id);
      if (injected) {
        const retryPing = await pingTabFrames({ ext, sendTabMessage, tabId: currentTab.id });
        if (retryPing) {
          setStatus({
            ok: true,
            badge: 'Activo en este sitio',
            detail: 'Tegere activado correctamente sobre el archivo local.',
            meta: formatPasswordInputsMeta(retryPing.passwordInputs ?? 0),
          });
          return;
        }
      }
    }

    if (isFirefox) {
      setStatus({
        ok: false,
        badge: 'Sin acceso en archivos locales',
        detail:
          'Firefox bloquea las extensiones en rutas file:// por defecto. Activa "Acceder a archivos locales" en about:addons → Tegere → Permisos, o sirve la demo por HTTP con "node scripts/serve-demo.mjs".',
        meta: 'URL recomendada: http://127.0.0.1:8787/login-test.html',
      });
    } else {
      setStatus({
        ok: false,
        badge: 'Sin acceso en archivos locales',
        detail:
          'Chromium bloquea URLs file:// por defecto. Activa "Permitir acceso a las URL de archivo" en los detalles de la extensión o usa "node scripts/serve-demo.mjs".',
        meta: 'Luego recarga la pestaña.',
        buttonLabel: 'Abrir ajustes de la extensión',
        mode: 'open-chromium-settings',
      });
    }
    return;
  }

  const hasWebPerms = await hasWebHostPermissions();
  if (hasWebPerms) {
    const injected = await injectContentScript(currentTab.id);
    if (injected) {
      const retryPing = await pingTabFrames({ ext, sendTabMessage, tabId: currentTab.id });
      if (retryPing) {
        setStatus({
          ok: true,
          badge: 'Activo en este sitio',
          detail: 'Tegere inyectado y listo en esta pestaña.',
          meta: formatPasswordInputsMeta(retryPing.passwordInputs ?? 0),
        });
        return;
      }
    }
    setStatus({
      ok: false,
      badge: 'Requiere recargar la página',
      detail: 'Recarga la pestaña (F5) para activar el detector de arrastre de Tegere.',
    });
    return;
  }

  setStatus({
    ok: false,
    badge: 'Sin acceso en esta pestaña',
    detail:
      'En Manifest V3 debes autorizar el acceso a sitios web para que Tegere pueda capturar el arrastre sobre campos de contraseña.',
    buttonLabel: 'Permitir acceso en sitios web',
    mode: 'request-web',
  });
}

grantBtnEl.addEventListener('click', async () => {
  if (actionMode === 'request-web') {
    // Debe invocarse de forma síncrona al inicio del click para conservar el user gesture en Firefox.
    const requestPromise = ext.permissions.request({
      origins: ['http://*/*', 'https://*/*'],
    });
    const granted = await requestPromise;
    if (!granted) {
      setStatus({
        ok: false,
        badge: 'Permiso no concedido',
        detail: 'No se concedió permiso para acceder a sitios web.',
        buttonLabel: 'Permitir acceso en sitios web',
        mode: 'request-web',
      });
      return;
    }

    if (currentTab && typeof currentTab.id === 'number') {
      await injectContentScript(currentTab.id);
    }
    await refreshStatus();
    return;
  }

  if (actionMode === 'open-chromium-settings') {
    await ext.tabs.create({
      url: `chrome://extensions/?id=${ext.runtime.id}`,
    });
  }
});

openClipboardBtnEl?.addEventListener('click', async () => {
  const url = ext.runtime.getURL('ui/clipboard.html');
  let opened = false;
  if (typeof ext?.windows?.create === 'function') {
    try {
      await ext.windows.create({
        url,
        type: 'popup',
        width: 420,
        height: 500,
        focused: true,
      });
      opened = true;
    } catch {
      opened = false;
    }
  }
  if (!opened && typeof ext?.tabs?.create === 'function') {
    await ext.tabs.create({ url, active: true });
  }
  window.close();
});

refreshStatus();
