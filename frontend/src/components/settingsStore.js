import { sensorEngine } from '../services/sensorEngine';
import { setLanguage, detectLanguage } from '../i18n';

const KEY = 'roadbump_settings';
const DEFAULTS = { voiceAlerts: true, nightFlash: false, speedGateKmH: 10, thresholdG: 0.35, quiet: '22-5', crashReports: true };

export function loadSettings() {
  let saved = {};
  try { saved = JSON.parse(localStorage.getItem(KEY) || '{}') || {}; } catch { /* damaged or unavailable */ }
  return { ...DEFAULTS, lang: detectLanguage(), ...saved };
}

export function saveSettings(s) {
  try { localStorage.setItem(KEY, JSON.stringify(s)); } catch { /* storage full */ }
  applySettings(s);
}

export const quietRange = s => (s.quiet && s.quiet !== 'off' ? s.quiet.split('-').map(Number) : [null, null]);

export function applySettings(s) {
  const [quietStart, quietEnd] = quietRange(s);
  Object.assign(sensorEngine.config, { voiceAlerts: s.voiceAlerts, speedGateKmH: s.speedGateKmH, thresholdG: s.thresholdG, quietStart, quietEnd });
  setLanguage(s.lang);
}
