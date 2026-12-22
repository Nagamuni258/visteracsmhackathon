const KEY = 'roadbump_onboarding';
const VERSION = 1;

export function needsOnboarding() {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) || 'null');
    return !v || v.version < VERSION || !v.consentAt;
  } catch {
    return true;
  }
}
export function finishOnboarding() {
  try { localStorage.setItem(KEY, JSON.stringify({ version: VERSION, consentAt: new Date().toISOString() })); } catch { /* storage unavailable */ }
}
export function resetOnboarding() {
  try { localStorage.removeItem(KEY); } catch { /* storage unavailable */ }
}
