// Asks people who just drove past an old, confirmed hazard whether it is still there. The
// question waits until they stand still, comes once per hazard, and only near enough to vote.
import { distanceMeters, isStale } from '../utils/geo';
import { location } from './location';
import { pinStore, pinId } from './pinStore';

const KEY = 'roadbump_asked';
const PASSED_M = 30;
const VOTE_M = 450;              // the server accepts votes within 500 m
const REMEMBER_MS = 10 * 60000;
const ASK_AGAIN_MS = 30 * 24 * 3600 * 1000;

const read = () => { try { return JSON.parse(localStorage.getItem(KEY) || '{}') || {}; } catch { return {}; } };

export class StillThere {
  constructor() {
    this.state = { pin: null };
    this.listeners = new Set();
    this.passed = new Map(); // id -> time
  }

  start() {
    if (this.started) return;
    this.started = true;
    location.subscribe(l => l.fix && this.update(l, pinStore.state.pins, Date.now()));
  }

  update(l, pins, now) {
    const asked = read();
    for (const p of pins) {
      if (Math.abs(p.latitude - l.latitude) > 0.0005 || !isStale(p, now) || now - (asked[pinId(p)] || 0) < ASK_AGAIN_MS) continue;
      if (l.speedKmh > 5 && distanceMeters(l.latitude, l.longitude, p.latitude, p.longitude) <= PASSED_M) this.passed.set(pinId(p), now);
    }
    if (this.state.pin || l.speedKmh > 5) return;
    for (const [id, time] of this.passed) {
      const pin = pins.find(p => pinId(p) === id);
      if (!pin || !isStale(pin, now) || now - time > REMEMBER_MS) { this.passed.delete(id); continue; }
      if (distanceMeters(l.latitude, l.longitude, pin.latitude, pin.longitude) > VOTE_M) continue;
      this.passed.delete(id);
      const recent = Object.entries({ ...asked, [id]: now }).filter(([, t]) => now - t < ASK_AGAIN_MS);
      try { localStorage.setItem(KEY, JSON.stringify(Object.fromEntries(recent))); } catch { /* storage full */ }
      this.publish(pin);
      return;
    }
  }

  publish(pin) {
    this.state = { pin };
    this.listeners.forEach(fn => fn(this.state));
  }

  close() { this.publish(null); }

  subscribe(fn) {
    this.listeners.add(fn);
    fn(this.state);
    return () => this.listeners.delete(fn);
  }
}

export const stillThere = new StillThere();
