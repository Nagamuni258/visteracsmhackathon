// Motion sensor -> bump detection -> automatic report, plus the app's sounds, speech and
// vibration.
import { api } from '../api';
import { loadHazardModel, classifyWindow } from '../ml/hazardClassifier';
import { MotionFilter, Consensus, ShakeDetector, severityFromPeak } from '../utils/motion';
import { nativeSpeak } from '../utils/nativeBridge';
import { t, speechLang } from '../i18n';
import { location } from './location';

const WINDOW = 50;            // half a second
const COOLDOWN_MS = 1500;
const WARM_UP_MS = 2500;      // the first readings after start are unreliable
const NOTIFY_MS = 100;        // screens need 10 updates a second, not 100
const PATTERNS = { 1: [80], 2: [120, 80, 120], 3: [200, 100, 200, 100, 200], 4: [400, 100, 400, 100, 400, 100, 400] };

class SensorEngine {
  constructor() {
    this.listeners = new Set();
    this.config = { thresholdG: 0.35, minConfidence: 0.6, speedGateKmH: 10, voiceAlerts: true, quietStart: 22, quietEnd: 5 };
    this.state = { hardwareAvailable: false, currentRms: 0, peakRms: 0, lastClassification: null };
    this.waveformBuffer = new Array(WINDOW).fill(0);
    this.filter = new MotionFilter();
    this.consensus = new Consensus();
    this.shake = new ShakeDetector();
    this.captures = [];
    this.lastTrigger = 0;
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
    if (this.simulating) return;
    const now = performance.now();
    const samples = this.filter.push(a.x, a.y, a.z, now);
    if (now < this.readyAt) return;
    if (this.shake.push(a.x, a.y, a.z, this.filter.up, now)) this.emitEvent('quickReport', { reason: 'shake' });
    for (const g of samples) this.addSample(g);
  }

  addSample(g) {
    const buf = this.waveformBuffer;
    buf.shift();
    buf.push(g);
    let sum = 0;
    for (const v of buf) sum += v * v;
    const rms = Math.sqrt(sum / WINDOW);
    this.state.currentRms = rms;
    this.state.peakRms = Math.max(rms, this.state.peakRms * 0.999);

    if (this.consensus.active) {
      this.peak = Math.max(this.peak, Math.abs(g));
      const vote = this.consensus.step(() => classifyWindow(buf), this.config.minConfidence);
      if (vote !== undefined) this.finish(vote);
    } else if (rms >= this.config.thresholdG && Date.now() - this.lastTrigger > COOLDOWN_MS) {
      this.lastTrigger = Date.now();
      this.peak = Math.max(...buf.map(Math.abs));
      this.consensus.begin();
    }
    this.notify();
  }

  // The bump is over: keep it for training, then report it if it was one and we are driving
  finish(vote) {
    const speedKmh = location.state.fix ? location.state.speedKmh : null;
    const severity = severityFromPeak(this.peak);
    const shown = vote || classifyWindow(this.waveformBuffer);
    if (shown) {
      this.state.lastClassification = {
        type: shown.type, confidence: +shown.confidence.toFixed(2), probabilities: shown.probabilities, ignored: !vote,
        severity: severity.label, severityLevel: severity.level, peakG: +this.peak.toFixed(2), timestamp: new Date().toISOString()
      };
    }
    if (this.simulating) {
      if (vote) this.playAlertTone(vote.type, severity.level);
      return;
    }
    const now = Date.now();
    this.captures = [{
      id: `${now}`, t: now, window: this.waveformBuffer.map(v => +v.toFixed(4)),
      predicted: shown ? shown.type : null, speedKmh: speedKmh === null ? null : +speedKmh.toFixed(1)
    }, ...this.captures].slice(0, 50);
    this.emitEvent('captured', { count: this.captures.length });
    if (vote && this.passesSpeedGate()) {
      this.playAlertTone(vote.type, severity.level);
      this.report(vote.type, severity, this.peak);
    }
  }

  // Handling the phone at a desk or on foot must not file reports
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
    const l = location.state;
    const payload = {
      type, severity: severity.label, severityLevel: severity.level,
      latitude: +l.latitude.toFixed(6), longitude: +l.longitude.toFixed(6),
      speed: +l.speedKmh.toFixed(1), heading: l.heading === null ? null : Math.round(l.heading),
      source: 'vehicle_sensor', description: `Detected by phone sensors (${peakG.toFixed(1)} g)`
    };
    try {
      const res = await api.createPin(payload);
      if (res.success) this.emitEvent('autoHazardDetected', { ...payload, pin: res.data, queued: !!res.queued });
    } catch (e) {
      console.warn('Automatic report failed:', e.message);
    }
  }

  // Sensor check: feed a made-up bump through the real detector. Never reported.
  simulatePattern(type) {
    if (this.simulating) return;
    this.simulating = true;
    this.lastTrigger = 0;
    this.waveformBuffer.fill(0);
    const before = this.state.lastClassification;
    const shape = {
      pothole: i => (i < 10 ? -1.1 * Math.sin((Math.PI * i) / 10) : 2.4 * Math.exp(-(i - 10) * 0.24) * Math.cos(2 * Math.PI * 0.11 * (i - 10))),
      'speed-breaker': i => (i < 34 ? 1.1 * Math.sin((2 * Math.PI * i) / 34) * Math.sqrt(Math.sin((Math.PI * i) / 34)) : 0),
      'metal-plate': i => (i < 26 ? 1.7 * Math.exp(-i * 0.07) * Math.sin(2 * Math.PI * 0.28 * i) : 0)
    }[type] || (() => 0);
    let i = 0;
    const timer = setInterval(() => {
      for (let k = 0; k < 4 && i < 100; k++, i++) this.addSample(shape(i) + (Math.random() - 0.5) * 0.08);
      if (i < 100) return;
      clearInterval(timer);
      if (this.state.lastClassification === before) this.finish(null); // too weak to start the detector
      this.simulating = false;
      this.waveformBuffer.fill(0);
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

  // "Pothole ahead, 50 meters". Returns false when nothing will be spoken.
  speakAlert(type = 'pothole', distanceM = null) {
    if (this.isQuietHours() || this.config.voiceAlerts === false) return false;
    const key = ['pothole', 'speed-breaker', 'metal-plate'].includes(type) ? type : 'hazard';
    const name = t(`type.${key}`);
    const text = distanceM != null ? t('voice.ahead', { type: name, m: Math.max(10, Math.round(distanceM / 10) * 10) }) : t('voice.aheadShort', { type: name });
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

  notify() {
    const now = Date.now();
    if (now - this.lastNotify < NOTIFY_MS) return;
    this.lastNotify = now;
    this.listeners.forEach(fn => fn(this.state));
  }

  emitEvent(name, detail) {
    window.dispatchEvent(new CustomEvent(`roadbump:${name}`, { detail }));
  }
}

export const sensorEngine = new SensorEngine();
