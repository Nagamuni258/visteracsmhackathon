// Warns about hazards ahead on every screen of the app (the background service does the
// same while the app is hidden).
import { hazardAhead, alertRange, isUnconfirmed } from '../utils/geo';
import { location } from './location';
import { pinStore, pinId } from './pinStore';
import { sensorEngine } from './sensorEngine';

export const RADAR_RANGE_M = 500;
const PASSING_M = 10;
const MOVING_KMH = 3;
const MAX_FIX_AGE_MS = 20000;

class AlertService {
  constructor() {
    this.state = { target: null, distance: null, etaS: null };
    this.listeners = new Set();
    this.announced = new Set();
    this.passed = new Set();
    this.started = false;
  }

  start() {
    if (this.started) return;
    this.started = true;
    pinStore.start();
    location.subscribe(() => this.update());
    pinStore.subscribe(() => this.update());
  }

  update() {
    const l = location.state;
    const found = l.fix && Date.now() - l.time < MAX_FIX_AGE_MS ? hazardAhead(pinStore.state.pins, l, RADAR_RANGE_M) : null;
    const distance = found ? Math.round(found.distance) : null;
    this.state = {
      target: found ? found.pin : null,
      distance,
      ahead: l.course !== null, // without a driving direction it is only "near"
      etaS: found && l.speedKmh >= MOVING_KMH ? Math.max(1, Math.round(found.distance / (l.speedKmh / 3.6))) : null
    };
    if (found) this.warn(found.pin, distance, l.speedKmh);
    else { this.announced.clear(); this.passed.clear(); }
    this.listeners.forEach(fn => fn(this.state));
  }

  warn(pin, distance, speedKmh) {
    const id = pinId(pin), level = pin.severityLevel || 3, range = alertRange(speedKmh);
    if (distance > range + 100) { this.announced.delete(id); this.passed.delete(id); }
    if (distance <= range && !this.announced.has(id)) {
      this.announced.add(id);
      if (!sensorEngine.speakAlert(pin.type, distance, isUnconfirmed(pin), location.state.course !== null)) sensorEngine.playAlertTone(pin.type, level);
      else sensorEngine.vibrateForSeverity(level);
      sensorEngine.emitEvent('flash', { reason: 'proximity' });
    }
    // One siren when passing it, never while parked next to it or for something unconfirmed
    if (!isUnconfirmed(pin) && distance <= PASSING_M && speedKmh >= MOVING_KMH && !this.passed.has(id)) {
      this.passed.add(id);
      sensorEngine.playSiren(level);
    }
  }

  subscribe(fn) {
    this.start();
    this.listeners.add(fn);
    fn(this.state);
    return () => this.listeners.delete(fn);
  }
}

export const alerts = new AlertService();
