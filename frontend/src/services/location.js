// The app's only GPS watch. Everything that needs a position subscribes here, so the
// phone runs one GPS request instead of one per screen. It stops while the app is hidden.
import { bearingDegrees, distanceMeters, SpeedEstimator } from '../utils/geo';

class LocationService {
  constructor() {
    this.state = { fix: false, latitude: null, longitude: null, accuracy: null, speedKmh: 0, heading: null, time: 0, denied: false };
    this.listeners = new Set();
    this.watchId = null;
    this.started = false;
    this.anchor = null;
    this.estimator = new SpeedEstimator();
  }

  start() {
    if (this.started || typeof navigator === 'undefined' || !navigator.geolocation) return;
    this.started = true;
    document.addEventListener('visibilitychange', () => (document.visibilityState === 'visible' ? this.watch() : this.unwatch()));
    if (document.visibilityState === 'visible') this.watch();
  }

  // Also used after the permission was granted
  watch() {
    this.unwatch();
    this.watchId = navigator.geolocation.watchPosition(
      pos => this.onPosition(pos),
      err => {
        if (err.code === 1 && !this.state.denied) { this.state = { ...this.state, denied: true, fix: false }; this.emit(null); }
      },
      { enableHighAccuracy: true, maximumAge: 1000, timeout: 20000 }
    );
  }

  unwatch() {
    if (this.watchId !== null) navigator.geolocation.clearWatch(this.watchId);
    this.watchId = null;
  }

  onPosition(pos) {
    const c = pos.coords;
    const estimate = this.estimator.push(c.latitude, c.longitude, c.accuracy, pos.timestamp || Date.now());
    const speedKmh = Number.isFinite(c.speed) ? Math.max(0, c.speed * 3.6) : estimate;
    this.state = {
      fix: true, denied: false,
      latitude: c.latitude, longitude: c.longitude, accuracy: Math.round(c.accuracy),
      speedKmh, heading: this.direction(c, speedKmh), time: Date.now()
    };
    this.emit(pos);
  }

  // GPS heading while moving, otherwise the direction between points at least 8 m apart
  direction(c, speedKmh) {
    const here = { lat: c.latitude, lng: c.longitude };
    if (speedKmh > 3.6 && Number.isFinite(c.heading)) {
      this.anchor = here;
      return c.heading;
    }
    if (!this.anchor) { this.anchor = here; return this.state.heading; }
    const step = Math.max(8, c.accuracy || 0);
    if (distanceMeters(this.anchor.lat, this.anchor.lng, here.lat, here.lng) < step) return this.state.heading;
    const heading = bearingDegrees(this.anchor.lat, this.anchor.lng, here.lat, here.lng);
    this.anchor = here;
    return heading;
  }

  emit(pos) {
    this.listeners.forEach(fn => fn(this.state, pos));
  }

  subscribe(fn) {
    this.start();
    this.listeners.add(fn);
    fn(this.state, null);
    return () => this.listeners.delete(fn);
  }
}

export const location = new LocationService();
