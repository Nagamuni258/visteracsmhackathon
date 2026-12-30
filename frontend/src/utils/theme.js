// Light or dark look: chosen by the user, or 'auto' to follow the phone.
// index.html sets the same attribute before the first paint, so nothing flashes.
import { Capacitor, SystemBars } from '@capacitor/core';

const system = window.matchMedia('(prefers-color-scheme: dark)');
const listeners = new Set();
let choice = 'auto';

export const theme = {
  state: { dark: document.documentElement.dataset.theme === 'dark' },
  subscribe(fn) { listeners.add(fn); fn(theme.state); return () => listeners.delete(fn); }
};

function show() {
  const dark = choice === 'auto' ? system.matches : choice === 'dark';
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', dark ? '#121212' : '#F4F4F2');
  // Clock and battery icons: "DARK" means light icons for a dark page
  if (Capacitor.isNativePlatform()) SystemBars.setStyle({ style: dark ? 'DARK' : 'LIGHT' }).catch(() => { /* old APK */ });
  if (dark === theme.state.dark) return;
  theme.state = { dark };
  listeners.forEach(fn => fn(theme.state));
}

export function applyTheme(next) {
  choice = ['light', 'dark'].includes(next) ? next : 'auto';
  show();
}

system.addEventListener('change', show);
