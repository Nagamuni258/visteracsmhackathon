// ============================================================================
// Trip recorder: logs real movement from GPS while a trip is running.
// Every accepted fix is stored as { t, lat, lng, speedKmh, heading, acc }.
// Live stats: duration, distance, current / average / max speed, heading,
// hazards passed and sensor detections. Trips are kept on the phone
// (localStorage) and uploaded to the backend when they end; uploads that
// fail are retried later.
// ============================================================================
import { api, getDeviceId } from '../api';
import { distanceMeters, bearingDegrees } from './sensorEngine';

const ACTIVE_KEY = 'roadbump_trip_active';
const TRIPS_KEY = 'roadbump_trips';
const POINTS_PREFIX = 'roadbump_trip_points_';
const MAX_SAVED_TRIPS = 20;
const MAX_ACCURACY_M = 50;      // ignore fixes worse than this
const MIN_STEP_M = 3;           // jitter filter when standing still
const HAZARD_PASS_RADIUS_M = 15;
const MAX_UPLOAD_POINTS = 5000;

const read = (k, fallback) => {
  try { return JSON.parse(localStorage.getItem(k) || 'null') ?? fallback; } catch { return fallback; }
};
const write = (k, v) => {
  try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* storage full */ }
};

function emptyTrip() {
  return {
    id: `trip-${Date.now().toString(36)}`,
    startedAt: new Date().toISOString(),
    endedAt: null,
    points: [],
    distanceM: 0,
    movingTimeS: 0,
    maxSpeedKmh: 0,
    currentSpeedKmh: 0,
    heading: null,
    accuracy: null,
    hazardsPassed: [],
    detections: 0
  };
}

class TripRecorder {
  constructor() {
    this.trip = null;
    this.watchId = null;
    this.listeners = new Set();
    this.wakeLock = null;
    this.timer = null;
    this.uploads = new Set(); // requests on their way to the server
    this.generation = 0;      // changes when logs are deleted
    this.onDetection = () => {
      if (!this.trip) return;
      this.trip.detections += 1;
      this.persist();
      this.notify();
    };
    // Resume a trip that was running when the app was closed or reloaded
    const active = read(ACTIVE_KEY, null);
    if (active && active.id && !active.endedAt) {
      this.trip = active;
      setTimeout(() => this.attach(), 0);
    }
  }

  get recording() {
    return !!this.trip;
  }

  subscribe(fn) {
    this.listeners.add(fn);
    fn(this.snapshot());
    return () => this.listeners.delete(fn);
  }

  notify() {
    const snap = this.snapshot();
    this.listeners.forEach(fn => fn(snap));
  }

  snapshot() {
    const t = this.trip;
    if (!t) return { recording: false, savedTrips: this.savedTrips() };
    const durationS = Math.max(0, Math.round((Date.now() - Date.parse(t.startedAt)) / 1000));
    const last = t.points[t.points.length - 1] || null;
    return {
      recording: true,
      id: t.id,
      startedAt: t.startedAt,
      durationS,
      distanceM: Math.round(t.distanceM),
      currentSpeedKmh: t.currentSpeedKmh,
      avgSpeedKmh: t.movingTimeS > 0 ? +((t.distanceM / t.movingTimeS) * 3.6).toFixed(1) : 0,
      maxSpeedKmh: t.maxSpeedKmh,
      heading: t.heading,
      accuracy: t.accuracy,
      pointCount: t.points.length,
      last,
      points: t.points,
      hazardsPassed: t.hazardsPassed.length,
      detections: t.detections,
      savedTrips: this.savedTrips()
    };
  }

  savedTrips() {
    return read(TRIPS_KEY, []);
  }

  // Radar mode: always tracking while the app is open
  ensureRunning() {
    if (!this.trip) this.start().catch(() => {});
  }

  // Start a fresh session, saving the current one first
  async reset() {
    if (this.trip) await this.stop();
    await this.start();
  }

  send(trip) {
    const p = api.saveTrip(trip);
    this.uploads.add(p);
    const done = () => this.uploads.delete(p);
    p.then(done, done);
    return p;
  }

  // Delete every movement log, on the phone and on the server. Waits for uploads that
  // are already on their way, so none of them can arrive after the deletion.
  async deleteAll() {
    const wasRecording = !!this.trip;
    this.generation += 1;
    this.detach();
    this.trip = null;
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

  // Push the in-progress session to the server (upserted by trip id)
  async syncLive() {
    const t = this.trip;
    if (!t || t.points.length < 2) return;
    const snap = this.snapshot();
    try {
      await this.send({
        id: t.id, startedAt: t.startedAt, endedAt: null,
        durationS: snap.durationS, distanceM: snap.distanceM, avgSpeedKmh: snap.avgSpeedKmh,
        maxSpeedKmh: t.maxSpeedKmh, hazardsPassed: t.hazardsPassed, detections: t.detections,
        deviceId: getDeviceId(), points: t.points.slice(-MAX_UPLOAD_POINTS)
      });
    } catch { /* offline: next sync or stop() will retry */ }
  }

  async start() {
    if (this.trip) return;
    if (!navigator.geolocation) throw new Error('GPS not available on this device');
    this.trip = emptyTrip();
    this.persist();
    this.attach();
    this.notify();
  }

  attach() {
    this.watchId = navigator.geolocation.watchPosition(
      pos => this.addFix(pos),
      err => console.warn('Trip GPS:', err.message),
      { enableHighAccuracy: true, maximumAge: 0, timeout: 15000 }
    );
    window.addEventListener('roadbump:autoHazardDetected', this.onDetection);
    this.timer = setInterval(() => this.notify(), 1000); // tick the clock
    this.syncTimer = setInterval(() => this.syncLive(), 60000);
    this.keepScreenOn();
  }

  detach() {
    if (this.watchId != null) navigator.geolocation.clearWatch(this.watchId);
    this.watchId = null;
    window.removeEventListener('roadbump:autoHazardDetected', this.onDetection);
    clearInterval(this.timer);
    clearInterval(this.syncTimer);
    this.timer = null;
    this.syncTimer = null;
    if (this.wakeLock) { this.wakeLock.release().catch(() => {}); this.wakeLock = null; }
  }

  // Browsers stop GPS when the screen sleeps; keep it on while recording
  async keepScreenOn() {
    try {
      if ('wakeLock' in navigator) {
        this.wakeLock = await navigator.wakeLock.request('screen');
        document.addEventListener('visibilitychange', async () => {
          if (this.trip && document.visibilityState === 'visible' && !this.wakeLock) {
            try { this.wakeLock = await navigator.wakeLock.request('screen'); } catch { /* denied */ }
          }
        }, { once: true });
        this.wakeLock.addEventListener('release', () => { this.wakeLock = null; });
      }
    } catch { /* not supported */ }
  }

  addFix(pos) {
    const t = this.trip;
    if (!t) return;
    const c = pos.coords;
    t.accuracy = Math.round(c.accuracy);
    if (c.accuracy > MAX_ACCURACY_M) { this.notify(); return; }

    const now = pos.timestamp || Date.now();
    const point = {
      t: now,
      lat: +c.latitude.toFixed(6),
      lng: +c.longitude.toFixed(6),
      speedKmh: null,
      heading: Number.isFinite(c.heading) ? Math.round(c.heading) : null,
      acc: Math.round(c.accuracy)
    };
    const prev = t.points[t.points.length - 1];

    if (prev) {
      const d = distanceMeters(prev.lat, prev.lng, point.lat, point.lng);
      const dt = (now - prev.t) / 1000;
      if (dt <= 0) return;
      const gpsSpeed = c.speed != null && !isNaN(c.speed) ? c.speed * 3.6 : null;
      const derived = (d / dt) * 3.6;
      // Standing still: GPS wanders a few metres. Don't count it as movement.
      // GPS drift while parked is a few metres in random directions. Trust the
      // receiver's own Doppler speed when it gives one; otherwise only count a
      // step that is larger than the fix's error radius.
      const moving = gpsSpeed != null
        ? gpsSpeed > 1.5 && d >= MIN_STEP_M
        : d >= Math.max(MIN_STEP_M, c.accuracy, prev.acc || 0) && derived > 1.5;
      if (!moving) {
        t.currentSpeedKmh = 0;
        this.notify();
        return;
      }
      point.speedKmh = +(gpsSpeed != null ? gpsSpeed : derived).toFixed(1);
      if (point.heading == null && d >= 5) point.heading = Math.round(bearingDegrees(prev.lat, prev.lng, point.lat, point.lng));
      t.distanceM += d;
      t.movingTimeS += dt;
      // ignore physically impossible spikes (bad fix) for the max
      if (point.speedKmh < 250) t.maxSpeedKmh = Math.max(t.maxSpeedKmh, point.speedKmh);
    } else {
      point.speedKmh = c.speed != null && !isNaN(c.speed) ? +(c.speed * 3.6).toFixed(1) : 0;
    }

    t.currentSpeedKmh = point.speedKmh || 0;
    if (point.heading != null) t.heading = point.heading;
    t.points.push(point);
    if (t.points.length % 5 === 0) this.persist();
    this.notify();
  }

  // Called by the HUD with the current hazard list
  checkHazards(pins) {
    const t = this.trip;
    const last = t && t.points[t.points.length - 1];
    if (!last || !Array.isArray(pins)) return;
    for (const p of pins) {
      const id = String(p.id || p._id);
      if (t.hazardsPassed.includes(id)) continue;
      if (distanceMeters(last.lat, last.lng, p.latitude, p.longitude) <= HAZARD_PASS_RADIUS_M) {
        t.hazardsPassed.push(id);
        this.persist();
        this.notify();
      }
    }
  }

  persist() {
    if (this.trip) write(ACTIVE_KEY, this.trip);
  }

  async stop() {
    const t = this.trip;
    if (!t) return null;
    this.detach();
    t.endedAt = new Date().toISOString();
    const snap = this.snapshot();
    const summary = {
      id: t.id,
      startedAt: t.startedAt,
      endedAt: t.endedAt,
      durationS: snap.durationS,
      distanceM: snap.distanceM,
      avgSpeedKmh: snap.avgSpeedKmh,
      maxSpeedKmh: t.maxSpeedKmh,
      pointCount: t.points.length,
      hazardsPassed: t.hazardsPassed,
      detections: t.detections,
      deviceId: getDeviceId(),
      uploaded: false
    };
    this.trip = null;
    localStorage.removeItem(ACTIVE_KEY);

    const trips = [summary, ...this.savedTrips()].slice(0, MAX_SAVED_TRIPS);
    write(TRIPS_KEY, trips);
    write(POINTS_PREFIX + t.id, t.points);
    this.notify();
    await this.upload(summary, t.points);
    return summary;
  }

  async upload(summary, points) {
    try {
      const step = Math.max(1, Math.ceil(points.length / MAX_UPLOAD_POINTS));
      const res = await this.send({ ...summary, points: points.filter((_, i) => i % step === 0) });
      if (res && res.success) {
        write(TRIPS_KEY, this.savedTrips().map(tr => (tr.id === summary.id ? { ...tr, uploaded: true } : tr)));
        localStorage.removeItem(POINTS_PREFIX + summary.id);
        this.notify();
      }
    } catch { /* offline: retried by retryUploads() */ }
  }

  async retryUploads() {
    const generation = this.generation;
    for (const tr of this.savedTrips().filter(x => !x.uploaded)) {
      if (generation !== this.generation) return; // deleted meanwhile
      await this.upload(tr, read(POINTS_PREFIX + tr.id, []));
    }
  }
}

export const tripRecorder = new TripRecorder();
if (typeof window !== 'undefined') {
  window.addEventListener('online', () => tripRecorder.retryUploads());
  setTimeout(() => tripRecorder.retryUploads(), 5000);
}
