/**
 * Cross-browser WebExtension API bridge (supports Zen Browser / Firefox Gecko MV3 and Chrome MV3).
 */

export const ext = typeof globalThis.browser !== 'undefined' ? globalThis.browser : globalThis.chrome;

export const isGecko = typeof globalThis.browser !== 'undefined' && !!globalThis.browser?.runtime?.getBrowserInfo;

export function sendMsg(payload) {
  if (typeof globalThis.browser !== 'undefined' && globalThis.browser.runtime?.sendMessage) {
    return globalThis.browser.runtime
      .sendMessage(payload)
      .then((resp) => resp || { ok: false })
      .catch((err) => ({ ok: false, error: err?.message || 'Message failed' }));
  }
  return new Promise((resolve) => {
    try {
      globalThis.chrome.runtime.sendMessage(payload, (resp) => {
        if (globalThis.chrome.runtime.lastError) {
          resolve({ ok: false, error: globalThis.chrome.runtime.lastError.message });
        } else {
          resolve(resp || { ok: false });
        }
      });
    } catch (err) {
      resolve({ ok: false, error: err?.message || 'Message failed' });
    }
  });
}

export async function hasYouTubeHostPermission() {
  if (!ext?.permissions?.contains) return true;
  try {
    return await ext.permissions.contains({ origins: ['https://www.youtube.com/*'] });
  } catch {
    return true;
  }
}

export async function requestYouTubeHostPermission() {
  if (!ext?.permissions?.request) return true;
  try {
    return await ext.permissions.request({ origins: ['https://www.youtube.com/*'] });
  } catch {
    return false;
  }
}

export async function requestAiHostPermissions(provider) {
  if (!ext?.permissions?.request) return true;
  let origins = [];
  if (provider === 'vertex') {
    origins = [
      'https://aiplatform.googleapis.com/*',
      'https://*-aiplatform.googleapis.com/*',
      'https://oauth2.googleapis.com/*'
    ];
  } else if (provider === 'gemini') {
    origins = ['https://generativelanguage.googleapis.com/*'];
  } else if (provider === 'openai') {
    origins = ['https://api.openai.com/*'];
  } else if (provider === 'ollama') {
    origins = ['http://localhost/*', 'http://127.0.0.1/*'];
  } else {
    return true;
  }
  try {
    const already = await ext.permissions.contains({ origins });
    if (already) return true;
    return await ext.permissions.request({ origins });
  } catch {
    return true;
  }
}
