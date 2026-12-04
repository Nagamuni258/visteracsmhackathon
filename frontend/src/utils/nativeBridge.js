// Bridges to the native Android plugins in android/app/src/main/java/com/roadbump/app.
// In a plain browser these fall back gracefully.
import { Capacitor, registerPlugin } from '@capacitor/core';
import { api, getDeviceId, getAuth } from '../api';

const AmbientLight = registerPlugin('AmbientLight');
const HazardService = registerPlugin('HazardService');

export const isNative = () => Capacitor.isNativePlatform();

// { lowLight, brightness (0..1 or -1), lux (-1 if unknown), source }
export async function getLightLevel() {
  if (isNative()) {
    try {
      return { ...(await AmbientLight.getLightLevel()), source: 'native' };
    } catch {
      /* plugin missing in an old APK */
    }
  }
  // Web fallback: no brightness API, so treat night hours as dark
  const h = new Date().getHours();
  return { lowLight: h >= 19 || h < 6, brightness: -1, lux: -1, source: 'clock' };
}

export async function startBackgroundDetection() {
  if (!isNative()) throw new Error('Background detection needs the Android app');
  const auth = getAuth();
  return HazardService.start({
    apiBase: api.getBaseUrl(),
    deviceId: getDeviceId(),
    token: (auth && auth.token) || ''
  });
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
