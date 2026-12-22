// The app's only GPS watch. Everything that needs a position subscribes here, so the
// phone runs one GPS request instead of one per screen. It stops while the app is hidden.
// GPS answers once a second; in between, the position moves on with the last speed and
// direction, so distances count down smoothly instead of lagging behind.
import { bearingDegrees, distanceMeters, moveAlong, SpeedEstimator, Course } from '../utils/geo';

const TICK_MS = 250;
const PREDICT_MS = 2000;   // without a new position, stop guessing after this
const PREDICT_KMH = 5;     // slower than this the direction is not reliable enough

class LocationService {
  constructor() {
    this.state = { fix: false, latitude: null, longitude: null, accuracy: null, speedKmh: 0, heading: null, course: null, time: 0, denied: false };
    this.listeners = new Set();
    this.watchId = null;
    this.started = false;
    this.anchor = null;
    this.estimator = new SpeedEstimator();
    this.course = new Course();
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
    clearInterval(this.ticker);
  }

  onPosition(pos) {
    const c = pos.coords;
    const estimate = this.estimator.push(c.latitude, c.longitude, c.accuracy, pos.timestamp || Date.now());
    // Many chips report 0 at walking pace although the position moves
    const reported = Number.isFinite(c.speed) ? Math.max(0, c.speed * 3.6) : 0;
    const speedKmh = reported > 1.5 ? reported : estimate;
    this.state = {
      fix: true, denied: false,
      latitude: c.latitude, longitude: c.longitude, accuracy: Math.round(c.accuracy),
      speedKmh, heading: this.direction(c, speedKmh), time: Date.now()
    };
    this.state.course = this.course.update(this.state);
    this.real = this.state;
    this.emit(pos);
    clearInterval(this.ticker);
    if (speedKmh >= PREDICT_KMH && this.state.heading !== null) this.ticker = setInterval(() => this.predict(), TICK_MS);
  }

  predict() {
    const age = Date.now() - this.real.time;
    if (age > PREDICT_MS) { clearInterval(this.ticker); return; }
    this.state = { ...this.real, ...moveAlong(this.real.latitude, this.real.longitude, this.real.heading, (this.real.speedKmh / 3.6) * (age / 1000)) };
    this.emit(null);
  }

  // Where the phone was a moment ago
  before(ms) {
    const l = this.state;
    if (l.heading === null || l.speedKmh < PREDICT_KMH) return l;
    return { ...l, ...moveAlong(l.latitude, l.longitude, l.heading, -(l.speedKmh / 3.6) * (ms / 1000)) };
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
