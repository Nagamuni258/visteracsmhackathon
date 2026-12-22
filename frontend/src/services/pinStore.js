// The app's only copy of the hazard list. It loads the area around the user, applies
// live changes one by one, and keeps the last list on the phone so warnings still work
// without internet. A failed request never empties the list.
import { api } from '../api';
import { distanceMeters } from '../utils/geo';
import { location } from './location';

const CACHE_KEY = 'roadbump_pins_cache';
const RADIUS_KM = 30;
const RELOAD_AFTER_KM = 10;
const POLL_LIVE_MS = 5 * 60 * 1000; // safety net while the live feed is connected
const POLL_OFFLINE_MS = 30 * 1000;
export const pinId = p => String(p?.id || p?._id || '');

class PinStore {
  constructor() {
    this.map = new Map();
    this.state = { pins: [], loaded: false, online: true, updatedAt: null };
    this.listeners = new Set();
    this.eventListeners = new Set();
    this.center = null;
    this.live = false;
    this.retryMs = 5000;
    this.started = false;
  }

  start() {
    if (this.started) return;
    this.started = true;
    try {
      const c = JSON.parse(localStorage.getItem(CACHE_KEY) || 'null');
      if (c && Array.isArray(c.pins)) {
        c.pins.forEach(p => this.map.set(pinId(p), p));
        this.center = c.center || null;
        this.publish({ updatedAt: c.updatedAt });
      }
    } catch { /* no saved list */ }
    this.refresh();
    this.connect();
    location.subscribe(l => {
      if (!l.fix || this.refreshing) return;
      if (!this.center || distanceMeters(this.center.lat, this.center.lng, l.latitude, l.longitude) > RELOAD_AFTER_KM * 1000) {
        this.refresh({ lat: l.latitude, lng: l.longitude });
      }
    });
    window.addEventListener('online', () => this.wake());
    document.addEventListener('visibilitychange', () => (document.visibilityState === 'visible' ? this.wake() : this.sleep()));
  }

  sleep() {
    if (this.close) this.close();
    this.close = null;
    this.live = false;
    clearTimeout(this.reconnectTimer);
    clearTimeout(this.pollTimer);
  }

  wake() {
    this.sleep();
    this.hadConnection = false; // refresh() below already loads the latest list
    this.retryMs = 5000;
    this.refresh();
    this.connect();
  }

  async refresh(center = this.center) {
    clearTimeout(this.pollTimer);
    this.refreshing = true;
    try {
      const pins = await api.getPins(center ? { lat: center.lat.toFixed(3), lng: center.lng.toFixed(3), radius: RADIUS_KM } : {});
      // Drop what the server no longer has here; keep areas loaded while browsing the map
      for (const [id, p] of this.map) {
        if (!center || distanceMeters(center.lat, center.lng, p.latitude, p.longitude) < RADIUS_KM * 1000) this.map.delete(id);
      }
      pins.forEach(p => this.map.set(pinId(p), p));
      this.center = center;
      this.publish({ loaded: true, online: true, updatedAt: Date.now() });
    } catch {
      this.publish({ online: false });
    } finally {
      this.refreshing = false;
      if (document.visibilityState === 'visible') {
        this.pollTimer = setTimeout(() => this.refresh(), this.live && this.state.online ? POLL_LIVE_MS : POLL_OFFLINE_MS);
      }
    }
  }

  // Map moved far from the user: load that area as well
  async loadArea(lat, lng) {
    const known = [this.center, this.browsed].filter(Boolean);
    if (known.some(c => distanceMeters(c.lat, c.lng, lat, lng) < (RADIUS_KM - 10) * 1000)) return;
    this.browsed = { lat, lng };
    try {
      (await api.getPins({ lat: lat.toFixed(3), lng: lng.toFixed(3), radius: RADIUS_KM })).forEach(p => this.map.set(pinId(p), p));
      this.publish({});
    } catch { this.browsed = null; }
  }

  connect() {
    if (document.visibilityState !== 'visible') return;
    this.close = api.openEvents({
      onOpen: () => {
        // Changes made while disconnected are not replayed, so load the list again
        if (this.hadConnection && !this.refreshing) this.refresh();
        this.hadConnection = true;
        this.live = true;
        this.retryMs = 5000;
      },
      onEvent: e => {
        if (e.type === 'hazard_deleted') this.remove(e.id);
        else if (e.pin) this.upsert(e.pin);
        this.eventListeners.forEach(fn => fn(e));
      },
      onError: () => {
        if (this.close) this.close();
        this.close = null;
        this.live = false;
        clearTimeout(this.reconnectTimer);
        this.reconnectTimer = setTimeout(() => this.connect(), this.retryMs * (0.75 + Math.random() / 2));
        this.retryMs = Math.min(this.retryMs * 2, 60000);
      }
    });
  }

  upsert(pin) {
    const id = pinId(pin);
    if (!id) return;
    const near = !this.center || distanceMeters(this.center.lat, this.center.lng, pin.latitude, pin.longitude) < RADIUS_KM * 1000;
    if (!near && !this.map.has(id)) return;
    this.map.set(id, { ...this.map.get(id), ...pin });
    this.publish({});
  }

  remove(id) {
    if (this.map.delete(String(id))) this.publish({});
  }

  publish(patch) {
    this.state = { ...this.state, ...patch, pins: [...this.map.values()] };
    this.listeners.forEach(fn => fn(this.state));
    clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => {
      try {
        localStorage.setItem(CACHE_KEY, JSON.stringify({ center: this.center, updatedAt: this.state.updatedAt, pins: this.state.pins.slice(0, 1000) }));
      } catch { /* storage full: reports waiting to be sent matter more */ }
    }, 3000);
  }

  subscribe(fn) {
    this.listeners.add(fn);
    fn(this.state);
    return () => this.listeners.delete(fn);
  }

  // Raw live events, for messages such as "verified by the community"
  onEvent(fn) {
    this.eventListeners.add(fn);
    return () => this.eventListeners.delete(fn);
  }
}

export const pinStore = new PinStore();
