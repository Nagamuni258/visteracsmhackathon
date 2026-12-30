import { sensorEngine } from '../services/sensorEngine';
import { SENSITIVITY } from '../utils/motion';
import { setLanguage, detectLanguage } from '../i18n';
import { applyTheme } from '../utils/theme';

const KEY = 'roadbump_settings';
const DEFAULTS = { theme: 'auto', voiceAlerts: true, notify: true, nightLight: true, speedGateKmH: 10, sensitivity: 'normal', background: false, quiet: '22-5', crashReports: true };

export function loadSettings() {
  let saved = {};
  try { saved = JSON.parse(localStorage.getItem(KEY) || '{}') || {}; } catch { /* damaged or unavailable */ }
  // Before 1.3 the sensitivity was stored as a number
  if (saved.thresholdG && !saved.sensitivity) saved.sensitivity = saved.thresholdG >= 0.6 ? 'low' : saved.thresholdG <= 0.25 ? 'high' : 'normal';
  delete saved.thresholdG;
  return { ...DEFAULTS, lang: detectLanguage(), ...saved };
}

export function saveSettings(s) {
  try { localStorage.setItem(KEY, JSON.stringify(s)); } catch { /* storage full */ }
  applySettings(s);
}

export const thresholdOf = s => SENSITIVITY[s.sensitivity] || SENSITIVITY.normal;
export const quietRange = s => (s.quiet && s.quiet !== 'off' ? s.quiet.split('-').map(Number) : [null, null]);

export function applySettings(s) {
  const [quietStart, quietEnd] = quietRange(s);
  Object.assign(sensorEngine.config, { voiceAlerts: s.voiceAlerts, speedGateKmH: s.speedGateKmH, thresholdG: thresholdOf(s), quietStart, quietEnd });
  setLanguage(s.lang);
  applyTheme(s.theme);
}
