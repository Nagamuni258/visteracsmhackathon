// Movement log: route, speed and distance while the HUD is in use. It is kept on the
// phone and sent to the server in small pieces: only the points added since last time.
import { api, getDeviceId } from '../api';
import { distanceMeters, bearingDegrees } from '../utils/geo';
import { location } from './location';

const ACTIVE_KEY = 'roadbump_trip_active';
const TRIPS_KEY = 'roadbump_trips';
const POINTS_PREFIX = 'roadbump_trip_points_';
const MAX_SAVED_TRIPS = 20;
const MAX_ACCURACY_M = 50;      // ignore positions worse than this
const MIN_STEP_M = 3;           // jitter filter when standing still
const HAZARD_PASS_RADIUS_M = 15;
const MAX_POINTS = 5000;
const SYNC_MS = 60000;
const SAVE_MS = 20000;
const IDLE_MS = 30 * 60000;     // standing this long ends the log
const SCREEN_ON_MS = 2 * 60000; // keep the screen on this long after the last movement

const read = (k, fallback) => {
  try { return JSON.parse(localStorage.getItem(k) || 'null') ?? fallback; } catch { return fallback; }
};
const write = (k, v) => {
  try { localStorage.setItem(k, JSON.stringify(v)); return true; } catch { return false; /* storage full */ }
};

const emptyTrip = () => ({
  id: `trip-${Date.now().toString(36)}`, startedAt: new Date().toISOString(), points: [], sent: 0,
  distanceM: 0, movingTimeS: 0, maxSpeedKmh: 0, currentSpeedKmh: 0, heading: null, accuracy: null,
  hazardsPassed: [], detections: 0
});

class TripRecorder {
  constructor() {
    this.trip = null;
    this.listeners = new Set();
    this.uploads = new Set(); // requests on their way to the server
    this.generation = 0;      // changes when logs are deleted
    this.saved = read(TRIPS_KEY, []);
    this.onDetection = () => { if (this.trip) this.trip.detections += 1; };
    this.onHide = () => { if (document.visibilityState === 'hidden') this.persist(true); };
    // Continue a log that was running when the app was closed
    const active = read(ACTIVE_KEY, null);
    if (active && active.id && Array.isArray(active.points)) {
      this.trip = { ...emptyTrip(), ...active, sent: Math.min(active.sent || 0, active.points.length) };
      setTimeout(() => this.attach(), 0);
    }
  }

  subscribe(fn) {
    this.listeners.add(fn);
    fn(this.snapshot());
    return () => this.listeners.delete(fn);
  }

  notify() {
    if (!this.listeners.size) return;
    const snap = this.snapshot();
    this.listeners.forEach(fn => fn(snap));
  }

  snapshot() {
    const t = this.trip, last = t && t.points[t.points.length - 1];
    if (!t) return { recording: false, points: [], pointCount: 0 };
    const end = t.endedAt ? Date.parse(t.endedAt) : Date.now();
    return {
      recording: true,
      startedAt: t.startedAt,
      durationS: t.points.length < 2 ? 0 : Math.max(0, Math.round((end - Date.parse(t.startedAt)) / 1000)),
      distanceM: Math.round(t.distanceM),
      currentSpeedKmh: t.currentSpeedKmh,
      avgSpeedKmh: t.movingTimeS > 0 ? +((t.distanceM / t.movingTimeS) * 3.6).toFixed(1) : 0,
      maxSpeedKmh: t.maxSpeedKmh,
      heading: t.heading,
      accuracy: t.accuracy,
      points: t.points,
      pointCount: t.points.length,
      last: last || null,
      hazardsPassed: t.hazardsPassed.length,
      detections: t.detections
    };
  }

  ensureRunning() {
    if (this.trip) return;
    this.trip = emptyTrip();
    this.attach();
    this.notify();
  }

  attach() {
    if (this.unsubscribe) return;
    this.unsubscribe = location.subscribe((_, pos) => pos && this.addFix(pos));
    window.addEventListener('roadbump:autoHazardDetected', this.onDetection);
    document.addEventListener('visibilitychange', this.onHide);
    this.clock = setInterval(() => { this.endIfIdle(Date.now()); this.notify(); }, 1000);
    this.syncTimer = setInterval(() => this.sync(), SYNC_MS);
  }

  detach() {
    if (this.unsubscribe) this.unsubscribe();
    this.unsubscribe = null;
    window.removeEventListener('roadbump:autoHazardDetected', this.onDetection);
    document.removeEventListener('visibilitychange', this.onHide);
    clearInterval(this.clock);
    clearInterval(this.syncTimer);
    this.releaseScreen();
  }

  // The screen stays on while driving, not while the phone lies on a table
  async keepScreenOn() {
    clearTimeout(this.screenTimer);
    this.screenTimer = setTimeout(() => this.releaseScreen(), SCREEN_ON_MS);
    if (this.wakeLock || this.askingWakeLock || !('wakeLock' in navigator)) return;
    this.askingWakeLock = true;
    try {
      this.wakeLock = await navigator.wakeLock.request('screen');
      this.wakeLock.addEventListener('release', () => { this.wakeLock = null; });
    } catch { /* not allowed right now */ }
    this.askingWakeLock = false;
  }

  releaseScreen() {
    clearTimeout(this.screenTimer);
    if (this.wakeLock) this.wakeLock.release().catch(() => {});
    this.wakeLock = null;
  }

  // After half an hour without movement the log is finished, ending where the movement did
  endIfIdle(now) {
    const t = this.trip, last = t && t.points[t.points.length - 1];
    if (!last || t.points.length < 2 || now - last.t < IDLE_MS) return;
    t.endedAt = new Date(last.t).toISOString();
    this.reset();
  }

  addFix(pos) {
    this.endIfIdle(pos.timestamp || Date.now());
    const t = this.trip;
    if (!t) return;
    const c = pos.coords;
    t.accuracy = Math.round(c.accuracy);
    if (c.accuracy > MAX_ACCURACY_M) return;

    const now = pos.timestamp || Date.now();
    const gpsSpeed = Number.isFinite(c.speed) ? c.speed * 3.6 : null;
    const point = {
      t: now, lat: +c.latitude.toFixed(6), lng: +c.longitude.toFixed(6),
      speedKmh: +(gpsSpeed || 0).toFixed(1),
      heading: Number.isFinite(c.heading) ? Math.round(c.heading) : null,
      acc: Math.round(c.accuracy)
    };
    const prev = t.points[t.points.length - 1];
    if (prev) {
      const d = distanceMeters(prev.lat, prev.lng, point.lat, point.lng);
      const dt = (now - prev.t) / 1000;
      if (dt <= 0) return;
      const derived = (d / dt) * 3.6;
      // A parked phone's position wanders a few metres. Trust the receiver's own speed when
      // it gives one; otherwise count only steps larger than the error radius.
      const moving = gpsSpeed !== null
        ? gpsSpeed > 1.5 && d >= MIN_STEP_M
        : d >= Math.max(MIN_STEP_M, c.accuracy, prev.acc || 0) && derived > 1.5;
      if (!moving) { t.currentSpeedKmh = 0; return; }
      if (gpsSpeed === null) point.speedKmh = +derived.toFixed(1);
      if (point.heading === null && d >= 5) point.heading = Math.round(bearingDegrees(prev.lat, prev.lng, point.lat, point.lng));
      if (t.points.length === 1) {
        // The log starts with the first movement, not with the wait before it
        t.startedAt = new Date(dt < 120 ? prev.t : now).toISOString();
        if (dt >= 120) prev.t = now - 1000;
      }
      t.distanceM += d;
      if (dt < 120) t.movingTimeS += dt; // a longer gap means the app was closed or standing
      if (point.speedKmh < 250) t.maxSpeedKmh = Math.max(t.maxSpeedKmh, point.speedKmh);
      this.keepScreenOn();
    }
    t.currentSpeedKmh = point.speedKmh;
    if (point.heading !== null) t.heading = point.heading;
    t.points.push(point);
    this.persist();
  }

  checkHazards(pins) {
    const last = this.trip && this.trip.points[this.trip.points.length - 1];
    if (!last) return;
    for (const p of pins) {
      if (Math.abs(p.latitude - last.lat) > 0.0003) continue;
      const id = String(p.id);
      if (!this.trip.hazardsPassed.includes(id) && distanceMeters(last.lat, last.lng, p.latitude, p.longitude) <= HAZARD_PASS_RADIUS_M) {
        this.trip.hazardsPassed.push(id);
      }
    }
  }

  // Writing a long route takes time, so not on every point
  persist(force = false) {
    if (!this.trip || (!force && Date.now() - (this.savedAt || 0) < SAVE_MS)) return;
    this.savedAt = Date.now();
    write(ACTIVE_KEY, this.trip);
  }

  summary(t, endedAt = null) {
    const s = this.trip === t ? this.snapshot() : null;
    return {
      id: t.id, deviceId: getDeviceId(), startedAt: t.startedAt, endedAt,
      durationS: s.durationS, distanceM: s.distanceM, avgSpeedKmh: s.avgSpeedKmh, maxSpeedKmh: t.maxSpeedKmh,
      hazardsPassed: t.hazardsPassed, detections: t.detections
    };
  }

  send(trip) {
    const p = api.saveTrip(trip);
    this.uploads.add(p);
    const done = () => this.uploads.delete(p);
    p.then(done, done);
    return p;
  }

  // Sends what the server does not have yet. Returns true when it has everything.
  async push(summary, points, sent) {
    const all = { ...summary, pointCount: points.length, points: points.slice(-MAX_POINTS) };
    let res = await this.send(sent ? { ...summary, fromIndex: sent, points: points.slice(sent) } : all);
    if (res.code === 'resend') res = await this.send(all);
    return !!res.success;
  }

  async sync() {
    const t = this.trip;
    if (!t || this.syncing || t.points.length < 2 || t.points.length === t.sent) return;
    this.syncing = true;
    const count = t.points.length;
    try {
      if (await this.push(this.summary(t), t.points.slice(0, count), t.sent)) t.sent = count;
    } catch { /* offline: the next sync sends it */ }
    this.syncing = false;
  }

  // Finish this log and start a new one. Returns the finished log's summary.
  async reset() {
    const t = this.trip;
    if (!t) return null;
    const summary = { ...this.summary(t, t.endedAt || new Date().toISOString()), uploaded: false };
    this.trip = emptyTrip();
    this.persist(true);
    this.notify();
    if (t.points.length < 2) return summary;
    this.saved = [summary, ...this.saved].slice(0, MAX_SAVED_TRIPS);
    write(TRIPS_KEY, this.saved);
    write(POINTS_PREFIX + t.id, t.points);
    this.upload(summary, t.points, t.sent);
    return summary;
  }

  async upload(summary, points, sent = 0) {
    try {
      if (!await this.push(summary, points, sent)) return;
      this.saved = this.saved.map(s => (s.id === summary.id ? { ...s, uploaded: true } : s));
      write(TRIPS_KEY, this.saved);
      localStorage.removeItem(POINTS_PREFIX + summary.id);
    } catch { /* offline: retryUploads() tries again */ }
  }

  async retryUploads() {
    const generation = this.generation;
    for (const s of this.saved.filter(x => !x.uploaded)) {
      if (generation !== this.generation) return; // deleted meanwhile
      const points = read(POINTS_PREFIX + s.id, null);
      if (points) await this.upload(s, points);
    }
  }

  // Delete every movement log, on the phone and on the server. Waits for uploads that
  // are already on their way, so none of them can arrive after the deletion.
  async deleteAll() {
    const wasRecording = !!this.trip;
    this.generation += 1;
    this.detach();
    this.trip = null;
    this.saved = [];
    try {
      Object.keys(localStorage)
        .filter(k => k === ACTIVE_KEY || k === TRIPS_KEY || k.startsWith(POINTS_PREFIX))
        .forEach(k => localStorage.removeItem(k));
    } catch { /* storage unavailable */ }
    this.notify();
    try {
      await Promise.allSettled([...this.uploads]);
      const res = await api.deleteTrips();
      if (!res.success) throw new Error(res.message || 'Could not delete the movement logs');
      return res.deleted;
    } finally {
      if (wasRecording) this.ensureRunning(); // a new, empty log
    }
  }
}

export const tripRecorder = new TripRecorder();
if (typeof window !== 'undefined') {
  window.addEventListener('online', () => tripRecorder.retryUploads());
  setTimeout(() => tripRecorder.retryUploads(), 5000);
}
