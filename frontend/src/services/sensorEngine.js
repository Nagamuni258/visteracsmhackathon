// Motion sensor -> bump detection -> automatic report, plus the app's sounds, speech and
// vibration.
import { api } from '../api';
import { loadHazardModel, classifyWindow, exampleBump } from '../ml/hazardClassifier';
import { MotionFilter, BumpDetector, ShakeDetector, SENSITIVITY, severityFromPeak } from '../utils/motion';
import { nativeSpeak } from '../utils/nativeBridge';
import { t, speechLang } from '../i18n';
import { location } from './location';

const WARM_UP_MS = 2500;      // the first readings after start are unreliable
const NOTIFY_MS = 100;        // screens need 10 updates a second, not 100
const PATTERNS = { 1: [80], 2: [120, 80, 120], 3: [200, 100, 200, 100, 200], 4: [400, 100, 400, 100, 400, 100, 400] };

class SensorEngine {
  constructor() {
    this.listeners = new Set();
    this.config = { thresholdG: SENSITIVITY.normal, speedGateKmH: 10, voiceAlerts: true, quietStart: 22, quietEnd: 5 };
    this.state = { hardwareAvailable: false, jolt: 0, peak: 0, level: SENSITIVITY.normal, noise: 0, lastClassification: null };
    this.filter = new MotionFilter();
    this.detector = new BumpDetector();
    this.shake = new ShakeDetector();
    this.captures = [];
    this.lastNotify = 0;
    this.onMotion = this.onMotion.bind(this);
  }

  // Safe to call from every screen: the sensor is attached once
  init() {
    if (this.started || typeof window === 'undefined') return;
    this.started = true;
    loadHazardModel();
    location.start();
    if (!('DeviceMotionEvent' in window)) return;
    // Some browsers ask first. Listen either way: without permission simply nothing arrives.
    if (typeof DeviceMotionEvent.requestPermission === 'function') DeviceMotionEvent.requestPermission().catch(() => {});
    this.readyAt = performance.now() + WARM_UP_MS;
    window.addEventListener('devicemotion', this.onMotion, { passive: true });
  }

  onMotion(e) {
    const a = e.accelerationIncludingGravity;
    if (!a || a.x === null || a.y === null || a.z === null) return;
    if (Math.hypot(a.x, a.y, a.z) < 1) return; // empty reading during start-up
    this.state.hardwareAvailable = true;
    if (this.test) return;
    const now = performance.now();
    const samples = this.filter.push(a.x, a.y, a.z, now);
    if (now < this.readyAt) return;
    if (this.shake.push(a.x, a.y, a.z, this.filter.up, now)) this.emitEvent('quickReport', { reason: 'shake' });
    for (const g of samples) this.addSample(g);
  }

  get waveform() { return (this.test || this.detector).window; }

  addSample(g) {
    const detector = this.test || this.detector, s = this.state;
    const bump = detector.push(g, this.test ? [0, 0, 1] : this.filter.up, this.config.thresholdG, classifyWindow);
    if (bump) this.finish(bump, detector.window);
    const now = Date.now();
    if (now - this.lastNotify < NOTIFY_MS) return;
    this.lastNotify = now;
    s.jolt = Math.max(...detector.window.slice(-50).map(Math.abs)); // strongest in the last half second
    s.peak = Math.max(s.jolt, s.peak * 0.99);
    s.level = detector.level(this.config.thresholdG);
    s.noise = detector.noise;
    this.listeners.forEach(fn => fn(s));
  }

  // The bump is over: keep it for training, then report it if it was one and we are driving
  finish(bump, window) {
    const l = location.state, severity = severityFromPeak(bump.peak), gate = this.config.speedGateKmH;
    const why = bump.handled ? 'handled' : bump.type === 'flat-road' ? 'flat' : !bump.accepted ? 'unsure'
      : this.test ? 'test' : !l.fix ? 'noGps' : l.speedKmh < gate ? 'slow' : null;
    if (bump.type) {
      this.state.lastClassification = {
        type: bump.type, confidence: +bump.confidence.toFixed(2), probabilities: bump.probabilities, why,
        severity: severity.label, severityLevel: severity.level, peakG: +bump.peak.toFixed(2), timestamp: new Date().toISOString()
      };
    }
    if (this.test) {
      if (bump.accepted) this.playAlertTone(bump.type, severity.level);
      return;
    }
    if (!bump.handled) {
      const now = Date.now();
      this.captures = [{
        id: `${now}`, t: now, window: window.map(v => +v.toFixed(4)),
        predicted: bump.type || null, speedKmh: l.fix ? +l.speedKmh.toFixed(1) : null
      }, ...this.captures].slice(0, 50);
      this.emitEvent('captured', { count: this.captures.length });
    }
    if (bump.accepted && this.passesSpeedGate()) {
      this.playAlertTone(bump.type, severity.level);
      this.report(bump.type, severity, bump.peak);
    }
  }

  // Bumps while standing or walking must not file reports
  passesSpeedGate() {
    const l = location.state, gate = this.config.speedGateKmH;
    if (l.fix && l.speedKmh >= gate) return true;
    if (Date.now() - (this.lastGateNotice || 0) > 30000) {
      this.lastGateNotice = Date.now();
      this.emitEvent('detectionIgnored', { gate, gpsFix: l.fix });
    }
    return false;
  }

  async report(type, severity, peakG) {
    // The detector decides after the bump is over: the hazard is where the bump began
    const l = location.before((this.detector.size - this.detector.before) * 10);
    const payload = {
      type, severity: severity.label, severityLevel: severity.level,
      latitude: +l.latitude.toFixed(6), longitude: +l.longitude.toFixed(6),
      speed: +l.speedKmh.toFixed(1), heading: l.course === null ? null : Math.round(l.course),
      source: 'vehicle_sensor', description: `Detected by phone sensors (${peakG.toFixed(1)} g)`
    };
    try {
      const res = await api.createPin(payload);
      if (res.success) this.emitEvent('autoHazardDetected', { ...payload, pin: res.data, queued: !!res.queued });
    } catch (e) {
      console.warn('Automatic report failed:', e.message);
    }
  }

  // Sensor check: plays a simulated bump through a second copy of the real detector.
  // Never reported.
  simulatePattern(type) {
    if (this.test) return;
    const quiet = n => Array.from({ length: n }, () => (Math.random() - 0.5) * 0.06);
    const samples = [...quiet(120), ...(exampleBump(type) || quiet(80).map(v => v * 4)), ...quiet(80)];
    this.test = new BumpDetector();
    const before = this.state.lastClassification;
    let i = 0;
    const timer = setInterval(() => {
      for (let k = 0; k < 8 && i < samples.length; k++, i++) this.addSample(samples[i]);
      if (i < samples.length) return;
      clearInterval(timer);
      if (this.state.lastClassification === before) this.finish({ ...classifyWindow(this.test.window), peak: 0.1, accepted: false }, this.test.window);
      this.test = null;
      this.lastNotify = 0;
    }, 40);
  }

  // ---- Sound, speech, vibration ----
  // quietStart/quietEnd are hours (0-23); quietStart === null turns quiet hours off
  isQuietHours(date = new Date()) {
    const { quietStart: s, quietEnd: e } = this.config;
    if (s === null || s === undefined) return false;
    const h = date.getHours();
    return s > e ? h >= s || h < e : h >= s && h < e;
  }

  vibrateForSeverity(level = 3) {
    try { navigator.vibrate?.(PATTERNS[Math.max(1, Math.min(4, Math.round(level) || 3))]); } catch { /* unsupported */ }
  }

  // "Pothole ahead, 50 meters", or "Possible pothole ahead, 50 meters". Returns false when nothing will be spoken.
  speakAlert(type = 'pothole', distanceM = null, unconfirmed = false, ahead = true) {
    if (this.isQuietHours() || this.config.voiceAlerts === false) return false;
    const key = ['pothole', 'speed-breaker', 'metal-plate'].includes(type) ? type : 'hazard';
    const plain = t(`type.${key}`), name = unconfirmed ? t('type.maybe', { type: plain.toLowerCase() }) : plain;
    const text = distanceM != null ? t(ahead ? 'voice.ahead' : 'voice.near', { type: name, m: Math.max(10, Math.round(distanceM / 10) * 10) }) : t('voice.aheadShort', { type: name });
    if (nativeSpeak(text, speechLang(), () => this.playAlertTone(type))) return true; // Android's WebView has no speech of its own
    if (!window.speechSynthesis) return false;
    const u = new SpeechSynthesisUtterance(text);
    u.lang = speechLang();
    window.speechSynthesis.cancel();
    window.speechSynthesis.speak(u);
    return true;
  }

  // steps: [wave, startHz, endHz, startS, lengthS, volume]
  play(steps, level) {
    this.vibrateForSeverity(level);
    if (this.isQuietHours()) return this.emitEvent('flash', { reason: 'quiet-hours' });
    try {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (!Ctx) return undefined;
      this.audio = this.audio || new Ctx();
      const ctx = this.audio;
      const run = () => steps.forEach(([wave, from, to, start, len, volume]) => {
        const at = ctx.currentTime + start, osc = ctx.createOscillator(), gain = ctx.createGain();
        osc.type = wave;
        osc.frequency.setValueAtTime(from, at);
        osc.frequency.exponentialRampToValueAtTime(to, at + len);
        gain.gain.setValueAtTime(volume, at);
        gain.gain.linearRampToValueAtTime(0.01, at + len);
        osc.connect(gain).connect(ctx.destination);
        osc.start(at);
        osc.stop(at + len);
      });
      if (ctx.state === 'suspended') ctx.resume().then(run, () => {}); else run();
    } catch { /* no audio */ }
    return undefined;
  }

  playAlertTone(type, level = 3) {
    const tones = {
      pothole: [['triangle', 880, 360, 0, 0.3, 0.85]],
      'speed-breaker': [['sine', 520, 520, 0, 0.18, 0.75], ['sine', 660, 660, 0.16, 0.24, 0.75]]
    };
    this.play(tones[type] || [['sawtooth', 420, 420, 0, 0.25, 0.7]], level);
  }

  playSiren(level) {
    this.play([['sawtooth', 950, 620, 0, 0.18, 0.85], ['sawtooth', 620, 1020, 0.18, 0.22, 0.85]], level);
  }

  subscribe(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  emitEvent(name, detail) {
    window.dispatchEvent(new CustomEvent(`roadbump:${name}`, { detail }));
  }
}

export const sensorEngine = new SensorEngine();
