// Bridges to the native Android plugins in android/app/src/main/java/com/roadbump/app.
// In a plain browser these fall back gracefully.
import { Capacitor, registerPlugin } from '@capacitor/core';
import { api, getDeviceId, getAuth } from '../api';
import { collectNativeKeys, watchedIds } from './myReports';
import { SENSITIVITY } from './motion';
import { t, speechLang } from '../i18n';

const AmbientLight = registerPlugin('AmbientLight');
const HazardService = registerPlugin('HazardService');
const Torch = registerPlugin('Torch');
const Permissions = registerPlugin('RoadBumpPermissions');
const GoogleSignIn = registerPlugin('GoogleSignIn');

// ---- Runtime permissions ----
// Returns { location, camera, notifications } with 'granted' | 'denied' | 'prompt' | 'prompt-with-rationale'
export async function checkPermissions() {
  if (isNative()) {
    try { return await Permissions.check(); } catch { /* old APK */ }
  }
  const out = { location: 'prompt', camera: 'prompt', notifications: 'granted' };
  try {
    if (navigator.permissions) {
      out.location = (await navigator.permissions.query({ name: 'geolocation' })).state;
      out.camera = (await navigator.permissions.query({ name: 'camera' })).state;
    }
  } catch { /* unsupported */ }
  return out;
}

export async function requestPermissions(list) {
  if (isNative()) {
    try { return await Permissions.request({ permissions: list }); } catch { /* fall through */ }
  }
  // Web: trigger the browser prompts directly
  if (list.includes('location') && navigator.geolocation) {
    await new Promise(r => navigator.geolocation.getCurrentPosition(r, r, { timeout: 10000 }));
  }
  return checkPermissions();
}

export async function openAppSettings() {
  if (isNative()) {
    try { await Permissions.openAppSettings(); return true; } catch { /* ignore */ }
  }
  return false;
}

export const isNative = () => Capacitor.isNativePlatform();

// { lowLight, brightness (0..1 or -1), lux (-1 if unknown), source }
export async function getLightLevel() {
  if (isNative()) {
    try {
      const l = await AmbientLight.getLightLevel();
      // The light sensor decides; a dimmed screen by day does not make it night
      if (l.lux >= 0) return { ...l, lowLight: l.lux < 20, source: 'native' };
    } catch {
      /* plugin missing in an old APK */
    }
  }
  // Web fallback: no brightness API, so treat night hours as dark
  const h = new Date().getHours();
  return { lowLight: h >= 19 || h < 6, brightness: -1, lux: -1, source: 'clock' };
}

// Opens Android's account picker. Resolves to the token for our server; rejects with the
// code 'cancelled', 'no_account' or 'failed'.
export const pickGoogleAccount = async clientId => (await GoogleSignIn.signIn({ clientId })).idToken;
export function forgetGoogleAccount() {
  if (isNative()) GoogleSignIn.signOut().catch(() => { /* old APK */ });
}

// Night flash: three blinks of the phone's light
export function blinkLight() {
  if (isNative()) Torch.blink().catch(() => { /* no light */ });
}

// What Android needs to warn and notify in the user's language with the app closed
function serviceConfig(settings) {
  const texts = { textTitle: t('bg.title'), textWatching: t('bg.watching'), textCount: t('bg.count') };
  for (const key of ['noticeWarnings', 'noticeNews', 'noticeTap', 'noticeTest', 'noticeTestBody', 'news_comment', 'news_verified', 'news_repaired']) texts[key] = t(`notice.${key}`);
  for (const type of ['pothole', 'speed-breaker', 'metal-plate', 'hazard']) {
    texts[`name_${type}`] = t(`type.${type}`);
    texts[`phrase_${type}`] = t('voice.ahead', { type: t(`type.${type}`), m: '{m}' });
    texts[`maybe_${type}`] = t('voice.ahead', { type: t('type.maybe', { type: t(`type.${type}`).toLowerCase() }), m: '{m}' });
  }
  const [quietStart, quietEnd] = settings.quiet && settings.quiet !== 'off' ? settings.quiet.split('-').map(Number) : [-1, -1];
  return {
    apiBase: api.getBaseUrl(), deviceId: getDeviceId(), token: getAuth()?.token || '',
    voice: settings.voiceAlerts !== false, quietStart, quietEnd, speechLang: speechLang(), texts,
    speedGateKmh: settings.speedGateKmH, thresholdG: SENSITIVITY[settings.sensitivity] || SENSITIVITY.normal,
    nightFlash: settings.nightLight !== false, notify: settings.notify !== false, watch: watchedIds()
  };
}

export async function startBackgroundDetection(settings) {
  if (!isNative()) throw new Error(t('settings.androidOnly'));
  return HazardService.start(serviceConfig(settings));
}

// Also needed while background detection is off: notifications and unsent reports use it
export function updateNativeSettings(settings) {
  if (isNative()) HazardService.configure(serviceConfig(settings)).catch(() => { /* old APK */ });
}

// Resolves to true when Android showed it
export async function testNotification() {
  try { return (await HazardService.testNotification()).shown; } catch { return false; }
}

// The user tapped a notification about a hazard
export function onNotificationTap(cb) {
  if (!isNative()) return () => {};
  const handle = HazardService.addListener('openPin', e => cb(e.id));
  return () => { Promise.resolve(handle).then(h => h && h.remove()); };
}

// Speaks through Android. Returns false in a browser; calls onSilent when the phone has no
// voice for the language.
export function nativeSpeak(text, lang, onSilent) {
  if (!isNative()) return false;
  HazardService.speak({ text, lang }).then(r => { if (!r.spoken) onSilent(); }, onSilent);
  return true;
}

// Opens the share menu; copies the text where there is none. Resolves to 'shared' | 'copied' | 'cancelled'.
export async function shareText(title, text) {
  if (isNative()) {
    try { await HazardService.share({ title, text }); return 'shared'; } catch { /* old APK */ }
  }
  if (navigator.share) {
    try { await navigator.share({ title, text }); return 'shared'; } catch { return 'cancelled'; }
  }
  await navigator.clipboard.writeText(text);
  return 'copied';
}

export async function stopBackgroundDetection() {
  if (!isNative()) return { running: false };
  return HazardService.stop();
}

export async function isBackgroundDetectionRunning() {
  if (!isNative()) return false;
  try {
    return (await HazardService.isRunning()).running;
  } catch {
    return false;
  }
}

export function onBackgroundHazard(cb) {
  if (!isNative()) return () => {};
  const handle = HazardService.addListener('hazard', cb);
  return () => { Promise.resolve(handle).then(h => h && h.remove()); };
}

// Makes background reports deletable from the Map: collects their delete keys now,
// whenever the app comes back to the front, and as each report is accepted.
export function syncBackgroundReportKeys() {
  if (!isNative()) return () => {};
  const collect = () => collectNativeKeys(HazardService).catch(() => { /* old APK; retried next time */ });
  const onVisible = () => document.visibilityState === 'visible' && collect();
  collect();
  document.addEventListener('visibilitychange', onVisible);
  const handle = HazardService.addListener('reportSaved', collect);
  return () => {
    document.removeEventListener('visibilitychange', onVisible);
    Promise.resolve(handle).then(h => h && h.remove());
  };
}
