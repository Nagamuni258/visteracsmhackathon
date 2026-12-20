// Crash / error reporting to our own backend (no third-party SDK, no user ID).
// Sends: message, stack, kind, current screen, app version, platform, language.
// Users can turn it off in Settings (roadbump_settings.crashReports = false).
import { api } from '../api';
import { getLanguage } from '../i18n';

const MAX_PER_SESSION = 10;
const sent = new Set();
let count = 0;
let currentScreen = null;

export const setErrorScreen = (name) => { currentScreen = name; };

function enabled() {
  try {
    const s = JSON.parse(localStorage.getItem('roadbump_settings') || '{}');
    return s.crashReports !== false;
  } catch {
    return true;
  }
}

export function reportError(error, { kind = 'error', component } = {}) {
  try {
    if (!enabled() || count >= MAX_PER_SESSION) return;
    const message = String((error && error.message) || error || 'Unknown error').slice(0, 500);
    const stack = error && error.stack ? String(error.stack).slice(0, 4000) : undefined;
    const key = `${message}|${(stack || '').split('\n')[1] || ''}`;
    if (sent.has(key)) return; // once per session per bug
    sent.add(key);
    count += 1;
    const body = {
      message, stack, kind,
      component: component ? String(component).slice(0, 1000) : undefined,
      screen: currentScreen,
      appVersion: import.meta.env.VITE_APP_VERSION || '1.1.0',
      platform: (typeof window !== 'undefined' && window.Capacitor && window.Capacitor.getPlatform && window.Capacitor.getPlatform()) || 'web',
      lang: getLanguage()
    };
    fetch(`${api.getBaseUrl()}/client-errors`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      keepalive: true
    }).catch(() => { /* offline: drop, never crash the crash reporter */ });
  } catch { /* ignore */ }
}

export function installGlobalErrorHandlers() {
  if (typeof window === 'undefined') return;
  window.addEventListener('error', (e) => {
    // Ignore resource load failures (tiles, images) - they are not app bugs
    if (!e.error && e.target && e.target !== window) return;
    reportError(e.error || e.message, { kind: 'error' });
  });
  window.addEventListener('unhandledrejection', (e) => reportError(e.reason, { kind: 'unhandledrejection' }));
}
