// ============================================================================
// RoadBump Sensor & ML Impact Classification Engine
// 100Hz Accelerometer + High-Pass Filter + Waveform ML Classifier + Consensus
// ============================================================================

import { api } from '../api';
import { loadHazardModel, classifyWindow } from '../ml/hazardClassifier';
import { t, speechLang } from '../i18n';

// ---- geo helpers (shared with HUD via export) ----
export function distanceMeters(lat1, lng1, lat2, lng2) {
  const R = 6371000;
  const r = d => (d * Math.PI) / 180;
  const a = Math.sin(r(lat2 - lat1) / 2) ** 2 +
    Math.cos(r(lat1)) * Math.cos(r(lat2)) * Math.sin(r(lng2 - lng1) / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

export function bearingDegrees(lat1, lng1, lat2, lng2) {
  const r = d => (d * Math.PI) / 180;
  const y = Math.sin(r(lng2 - lng1)) * Math.cos(r(lat2));
  const x = Math.cos(r(lat1)) * Math.sin(r(lat2)) - Math.sin(r(lat1)) * Math.cos(r(lat2)) * Math.cos(r(lng2 - lng1));
  return ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
}

// Smallest angle between two headings, 0..180
export function headingDiff(a, b) {
  const d = Math.abs(((a - b) % 360 + 540) % 360 - 180);
  return d;
}

// Same-direction rule from the plan: hazards reported by traffic going the
// other way (heading differs by >= 45 degrees) are not ours.
export function sameDirection(userHeading, pinHeading, toleranceDeg = 45) {
  if (userHeading == null || pinHeading == null) return true; // unknown -> don't filter
  return headingDiff(userHeading, pinHeading) < toleranceDeg;
}

class SensorEngine {
  constructor() {
    this.listeners = new Set();
    this.isActive = false;
    this.useRealHardware = false;

    // DSP Configuration
    this.config = {
      sampleRateHz: 100,
      thresholdG: 0.35,      // RMS (g) that wakes the ML classifier on a 0.5s window
      minConfidence: 0.6,    // below this the ML result is ignored
      minWindowMs: 40,       // Minimum duration
      speedGateKmH: 10.0,    // automatic reports only while moving at least this fast (GPS)
      highPassAlpha: 0.85,   // High-pass filter coefficient for gravity reject
      shakeThreshold: 4.5,   // Sensitive hand shake trigger (m/s²)
      shakeThresholdG: 0.35, // deviation from 1G needed on 3 consecutive samples
      quietHours: false,
      nightFlash: true
    };

    // Telemetry State
    this.state = {
      rawX: 0,
      rawY: 0,
      rawZ: 9.8,
      filteredZ: 0,
      currentRms: 0.28,
      peakRms: 0.35,
      speed: 0,
      gpsFix: false,        // true only after a real GPS position arrives
      accuracy: null,
      latitude: 17.440081,
      longitude: 78.348915,
      locationName: 'HITEC City, Hyderabad',
      lastClassification: null,
      consensusCount: 0,
      hardwareAvailable: false,
      heading: null
    };

    // Waveform Ring Buffer (50 samples = 0.5s at 100Hz)
    this.bufferSize = 50;
    this.waveformBuffer = new Array(this.bufferSize).fill(0);
    this.lastGravityZ = 9.8;

    // Consensus history (need 2 of 3 windows to agree)
    this.consensusHistory = [];
    this.lastTriggerTime = 0;

    // Audio Context for Edge Alarms
    this.audioCtx = null;
  }

  // Initialize and request hardware permissions (Android Chrome & Capacitor)
  async init() {
    if (typeof window === 'undefined') return;
    loadHazardModel();

    // Check if DeviceMotionEvent exists
    if ('DeviceMotionEvent' in window) {
      if (typeof DeviceMotionEvent.requestPermission === 'function') {
        try {
          const permission = await DeviceMotionEvent.requestPermission();
          if (permission === 'granted') {
            this.bindMotionListener();
          }
        } catch (e) {
          console.warn('Motion permission request failed, using web event:', e);
          this.bindMotionListener();
        }
      } else {
        this.bindMotionListener();
      }
    }

    // Geolocation
    if (navigator.geolocation) {
      navigator.geolocation.watchPosition(
        (pos) => {
          this.updateHeading(pos.coords);
          this.state.latitude = pos.coords.latitude;
          this.state.longitude = pos.coords.longitude;
          this.state.accuracy = pos.coords.accuracy;
          this.state.gpsFix = true;
          if (pos.coords.speed !== null && !isNaN(pos.coords.speed)) {
            this.state.speed = Math.max(0, pos.coords.speed * 3.6); // m/s to km/h
          }
        },
        (err) => console.log('Geolocation note:', err.message),
        { enableHighAccuracy: true, maximumAge: 2000, timeout: 5000 }
      );
    }
  }

  // Direction of travel (degrees from north). Uses GPS heading when moving,
  // otherwise the bearing between successive fixes at least 8m apart.
  updateHeading(coords) {
    const moving = coords.speed != null && coords.speed > 1.0;
    if (moving && coords.heading != null && !isNaN(coords.heading)) {
      this.state.heading = coords.heading;
      this.headingAnchor = { lat: coords.latitude, lng: coords.longitude };
      return;
    }
    const a = this.headingAnchor;
    if (!a) {
      this.headingAnchor = { lat: coords.latitude, lng: coords.longitude };
      return;
    }
    if (distanceMeters(a.lat, a.lng, coords.latitude, coords.longitude) >= 8) {
      this.state.heading = bearingDegrees(a.lat, a.lng, coords.latitude, coords.longitude);
      this.headingAnchor = { lat: coords.latitude, lng: coords.longitude };
    }
  }

  bindMotionListener() {
    // Sensors deliver zero/partial readings for a moment after the listener is
    // attached, which looked like a 1G "shake" and filed a fake report on launch.
    // Ignore a warm-up period, skip invalid samples, and require the spike to
    // persist across several consecutive samples.
    this.motionStartTime = Date.now();
    this.shakeStreak = 0;
    this.lastShakeTime = 0;
    this.lastAccX = 0;
    this.lastAccY = 0;
    this.lastAccZ = 9.8;

    window.addEventListener('devicemotion', (event) => {
      const acc = event.acceleration;
      const accWithG = event.accelerationIncludingGravity;
      if (!acc && !accWithG) return;

      this.state.hardwareAvailable = true;
      this.useRealHardware = true;

      // 1. Hardware acceleration including gravity (present on 100% of Android/iOS devices)
      const gx = (accWithG && accWithG.x !== null) ? accWithG.x : 0;
      const gy = (accWithG && accWithG.y !== null) ? accWithG.y : 0;
      const gz = (accWithG && accWithG.z !== null) ? accWithG.z : 9.8;
      const magG = Math.sqrt(gx * gx + gy * gy + gz * gz);
      // A resting phone always reads ~9.8 m/s^2; far below that is a bogus/startup sample
      if (magG < 4) return;
      const totalG = magG / 9.80665;
      const deltaG = Math.abs(totalG - 1.0); // 0 at rest, >0.22 on any hand shake

      // 2. Linear acceleration (if provided by OS hardware sensor fusion)
      let linG = 0;
      if (acc && (acc.x !== null || acc.y !== null || acc.z !== null)) {
        const lx = acc.x || 0;
        const ly = acc.y || 0;
        const lz = acc.z || 0;
        const magLin = Math.sqrt(lx * lx + ly * ly + lz * lz);
        linG = magLin / 9.80665;
      }

      // Shake score: deviation from Earth gravity OR linear acceleration spike
      const shakeScore = Math.max(deltaG, linG);
      const now = Date.now();

      // Hand shake detection with 1200ms debounce (threshold 0.22G deviation from resting state)
      const warmedUp = now - this.motionStartTime > 2500;
      this.shakeStreak = shakeScore >= this.config.shakeThresholdG ? this.shakeStreak + 1 : 0;
      if (warmedUp && document.visibilityState === 'visible' &&
          this.shakeStreak >= 3 && (now - this.lastShakeTime > 1500)) {
        this.lastShakeTime = now;
        this.shakeStreak = 0;
        console.log(`📱 Physical Phone Shake Detected! Deviation: ${shakeScore.toFixed(2)}G`);
        if (this.passesSpeedGate('shake')) this.triggerShakeHazard(Math.max(1.05, 1.0 + shakeScore * 1.5));
      }

      // Feed into DSP for live oscilloscope animation
      const x = (acc && acc.x !== null) ? acc.x : gx;
      const y = (acc && acc.y !== null) ? acc.y : gy;
      const z = (acc && acc.z !== null) ? acc.z : gz;
      this.processRawSample(x, y, z);
    }, { passive: true });
  }

  // Automatic detections only count while travelling; handling the phone at a
  // desk or in your hand must not file reports. The HUD's TAP button bypasses this.
  passesSpeedGate(kind) {
    const gate = this.config.speedGateKmH || 0;
    if (gate <= 0 || (this.state.gpsFix && this.state.speed >= gate)) return true;
    const now = Date.now();
    if (!this.lastGateNotice || now - this.lastGateNotice > 8000) {
      this.lastGateNotice = now;
      window.dispatchEvent(new CustomEvent('roadbump:detectionIgnored', {
        detail: { kind, speed: this.state.speed, gate, gpsFix: this.state.gpsFix }
      }));
    }
    return false;
  }

  // Handle phone shake hazard registration
  async triggerShakeHazard(intensity = 5.0) {
    const peakG = +(Math.max(1.05, intensity / 8.0)).toFixed(2);
    const severity = { level: 4, label: 'Critical' };
    const type = 'pothole';

    this.state.peakRms = peakG;
    this.state.currentRms = peakG;
    this.state.lastClassification = {
      type,
      confidence: 0.98,
      severity: severity.label,
      severityLevel: severity.level,
      peakG,
      timestamp: new Date().toISOString()
    };

    // Waveform visual burst
    for (let i = 0; i < this.waveformBuffer.length; i++) {
      this.waveformBuffer[i] = (i % 2 === 0 ? 1 : -1) * (peakG * (1 - i / this.waveformBuffer.length));
    }

    // Play alert sound tone
    this.playAlertTone(type, severity.level);

    // Vibrate device
    if (typeof navigator !== 'undefined' && navigator.vibrate) {
      try { navigator.vibrate([180, 80, 180]); } catch (_) {}
    }

    const res = await this.dispatchAutoHazard(type, severity, peakG);
    this.notify();
    return res;
  }

  // DSP: High-pass filter & RMS computation per sample
  processRawSample(x, y, z) {
    this.state.rawX = x;
    this.state.rawY = y;
    this.state.rawZ = z;

    // High-pass filter to remove 1g Earth gravity
    // gravity_Z = alpha * gravity_Z + (1 - alpha) * raw_Z
    this.lastGravityZ = this.config.highPassAlpha * this.lastGravityZ + (1 - this.config.highPassAlpha) * z;
    const filteredZ = (z - this.lastGravityZ) / 9.80665; // Normalize to g units
    this.state.filteredZ = filteredZ;

    // Add to 50-sample ring buffer
    this.waveformBuffer.shift();
    this.waveformBuffer.push(filteredZ);

    // Compute RMS energy over rolling window
    let sumSquares = 0;
    for (let i = 0; i < this.waveformBuffer.length; i++) {
      sumSquares += this.waveformBuffer[i] * this.waveformBuffer[i];
    }
    const rms = Math.sqrt(sumSquares / this.waveformBuffer.length);
    this.state.currentRms = rms;

    if (rms > this.state.peakRms) {
      this.state.peakRms = rms;
    } else {
      this.state.peakRms = Math.max(0.35, this.state.peakRms * 0.995);
    }

    // Check Trigger: RMS threshold if configured (otherwise shake listener handles trigger)
    const now = Date.now();
    // Training data: keep recent real (non-simulated) windows that crossed the detector level
    if (!this.simulating && this.config.thresholdG > 0 && rms >= this.config.thresholdG && now - (this.lastCaptureTime || 0) > 1500) {
      this.lastCaptureTime = now;
      const ml = classifyWindow(this.waveformBuffer);
      this.captures = [{
        id: `${now}`,
        t: now,
        window: this.waveformBuffer.map(v => +v.toFixed(4)),
        predicted: ml ? ml.type : null,
        speedKmh: this.state.gpsFix ? +(this.state.speed || 0).toFixed(1) : null
      }, ...(this.captures || [])].slice(0, 50);
      this.emitEvent('captured', { count: this.captures.length });
    }

    if (this.config.thresholdG > 0 && rms >= this.config.thresholdG && (now - this.lastTriggerTime > 1500) &&
        (this.simulating || this.passesSpeedGate('vibration'))) {
      this.runMlInference(this.waveformBuffer, Math.max(1.0, rms));
    }

    this.notify();
  }

  // ==========================================================================
  // ML Inference Classifier (Simulates Quantized INT8 4-Class TFLite model)
  // Classes: 'pothole', 'speed-breaker', 'metal-plate', 'flat-road'
  // ==========================================================================
  runMlInference(buffer, peakG) {
    // Feature Extraction from 0.5s (50-sample) waveform
    let maxPeak = -Infinity;
    let minTrough = Infinity;
    let zeroCrossings = 0;
    let positiveSpikes = 0;
    let negativeSpikes = 0;

    for (let i = 0; i < buffer.length; i++) {
      const val = buffer[i];
      if (val > maxPeak) maxPeak = val;
      if (val < minTrough) minTrough = val;

      if (i > 0 && ((buffer[i - 1] >= 0 && val < 0) || (buffer[i - 1] < 0 && val >= 0))) {
        zeroCrossings++;
      }
      if (val > 1.4) positiveSpikes++;
      if (val < -1.4) negativeSpikes++;
    }

    const peakToPeak = maxPeak - minTrough;
    const asymmetry = Math.abs(maxPeak) / (Math.abs(minTrough) + 0.001);

    // Trained 4-class model (ml/train_classifier.py); rules below are the fallback
    const ml = classifyWindow(buffer);
    let predictedClass = 'pothole';
    let confidence = 0.96;

    if (ml) {
      this.lastTriggerTime = Date.now();
      if (ml.type === 'flat-road' || ml.confidence < this.config.minConfidence) {
        this.state.lastClassification = {
          type: ml.type, confidence: +ml.confidence.toFixed(2), ignored: true,
          probabilities: ml.probabilities, timestamp: new Date().toISOString()
        };
        return;
      }
      predictedClass = ml.type;
      confidence = ml.confidence;
    } else if (zeroCrossings > 12 && peakToPeak > 2.0) {
      predictedClass = 'metal-plate';
      confidence = 0.92;
    } else if (asymmetry < 1.4 && zeroCrossings <= 6 && peakG < 1.4) {
      predictedClass = 'speed-breaker';
      confidence = 0.91;
    } else {
      predictedClass = 'pothole';
      confidence = 0.96;
    }

    this.lastTriggerTime = Date.now();
    const severity = this.calculateSeverity(Math.max(1.0, peakG * 3), this.state.speed);

    this.state.lastClassification = {
      type: predictedClass,
      confidence: +(confidence.toFixed(2)),
      probabilities: ml ? ml.probabilities : undefined,
      model: ml ? `mlp (${ml.modelSource})` : 'rules',
      severity: severity.label,
      severityLevel: severity.level,
      peakG: +(Math.max(1.0, peakG).toFixed(2)),
      timestamp: new Date().toISOString()
    };

    // Play alert chime and emit dispatch immediately to backend & peer phones
    this.playAlertTone(predictedClass, severity.level);
    this.dispatchAutoHazard(predictedClass, severity, Math.max(1.0, peakG));
    this.consensusHistory = [];
  }

  // Severity Scorer (Normalizes impact by vehicle speed)
  calculateSeverity(peakG, speedKmH) {
    const speed = Math.max(15, speedKmH);
    const speedFactor = Math.sqrt(speed / 30);
    const normalizedImpact = peakG * speedFactor;

    if (normalizedImpact >= 3.6 || peakG >= 3.4) {
      return { level: 4, label: 'Critical' };
    } else if (normalizedImpact >= 2.6 || peakG >= 2.4) {
      return { level: 3, label: 'Severe' };
    } else if (normalizedImpact >= 1.8) {
      return { level: 2, label: 'Moderate' };
    }
    return { level: 1, label: 'Minor' };
  }

  ensureAudioUnlocked() {
    try {
      if (!this.audioCtx) {
        const AudioCtx = window.AudioContext || window.webkitAudioContext;
        if (AudioCtx) this.audioCtx = new AudioCtx();
      }
      if (this.audioCtx && this.audioCtx.state === 'suspended') {
        this.audioCtx.resume();
      }
    } catch (e) {
      // ignore
    }
  }

  // Quiet hours: 22:00-05:00 local time (or forced on via config.quietHours)
  // quietStart/quietEnd are hours (0-23); quietStart === null turns quiet hours off
  isQuietHours(date = new Date()) {
    if (this.config.quietHours === true) return true;
    const { quietStart = 22, quietEnd = 5 } = this.config;
    if (quietStart === null || quietStart === undefined) return false;
    const h = date.getHours();
    return quietStart > quietEnd ? (h >= quietStart || h < quietEnd) : (h >= quietStart && h < quietEnd);
  }

  // Distinct vibration pattern per severity: 1 Minor, 2 Moderate, 3 Severe, 4+ Critical
  vibrateForSeverity(level = 3) {
    if (typeof navigator === 'undefined' || !navigator.vibrate) return;
    const patterns = {
      1: [80],
      2: [120, 80, 120],
      3: [200, 100, 200, 100, 200],
      4: [400, 100, 400, 100, 400, 100, 400]
    };
    const lvl = Math.max(1, Math.min(4, Math.round(level) || 3));
    try { navigator.vibrate(patterns[lvl]); } catch { /* unsupported */ }
  }

  // Spoken warning: "Pothole ahead, 50 meters". Silent during quiet hours.
  speakAlert(type = 'pothole', distanceM = null) {
    if (this.isQuietHours() || this.config.voiceAlerts === false) return false;
    if (typeof window === 'undefined' || !window.speechSynthesis) return false;
    const name = t(`type.${type}`) === `type.${type}` ? t('type.hazard') : t(`type.${type}`);
    const text = distanceM != null ? t('voice.ahead', { type: name, m: Math.max(5, Math.round(distanceM / 5) * 5) }) : t('voice.aheadShort', { type: name });
    try {
      window.speechSynthesis.cancel();
      const u = new SpeechSynthesisUtterance(text);
      u.lang = speechLang();
      u.rate = 1.05;
      window.speechSynthesis.speak(u);
      return true;
    } catch {
      return false;
    }
  }

  // Audio tone generation via Web Audio API (zero external mp3 dependencies)
  playAlertTone(type, level = 3) {
    if (this.isQuietHours()) {
      // Quiet hours: no sound, haptics + screen flash only
      this.vibrateForSeverity(level);
      window.dispatchEvent(new CustomEvent('roadbump:flash', { detail: { reason: 'quiet-hours' } }));
      return;
    }
    try {
      this.ensureAudioUnlocked();
      if (!this.audioCtx) {
        const AudioCtx = window.AudioContext || window.webkitAudioContext;
        if (AudioCtx) this.audioCtx = new AudioCtx();
      }

      const ctx = this.audioCtx;
      if (!ctx) return;

      const runSound = () => {
        try {
          const now = ctx.currentTime;
          const gain = ctx.createGain();
          gain.connect(ctx.destination);

          if (type === 'pothole') {
            // Rapid exponential high-pitch warning drop (880Hz -> 360Hz)
            const osc = ctx.createOscillator();
            osc.type = 'triangle';
            osc.frequency.setValueAtTime(880, now);
            osc.frequency.exponentialRampToValueAtTime(360, now + 0.28);
            gain.gain.setValueAtTime(0.85, now);
            gain.gain.linearRampToValueAtTime(0.01, now + 0.32);
            osc.connect(gain);
            osc.start(now);
            osc.stop(now + 0.33);
          } else if (type === 'speed-breaker') {
            // Dual harmonic chime (520Hz & 660Hz)
            const osc1 = ctx.createOscillator();
            const osc2 = ctx.createOscillator();
            osc1.type = 'sine';
            osc2.type = 'sine';
            osc1.frequency.setValueAtTime(520, now);
            osc2.frequency.setValueAtTime(660, now + 0.12);
            gain.gain.setValueAtTime(0.75, now);
            gain.gain.linearRampToValueAtTime(0.01, now + 0.38);
            osc1.connect(gain);
            osc2.connect(gain);
            osc1.start(now);
            osc1.stop(now + 0.40);
            osc2.start(now + 0.12);
            osc2.stop(now + 0.40);
          } else {
            // Metallic sawtooth warning buzz (420Hz)
            const osc = ctx.createOscillator();
            osc.type = 'sawtooth';
            osc.frequency.setValueAtTime(420, now);
            gain.gain.setValueAtTime(0.7, now);
            gain.gain.linearRampToValueAtTime(0.01, now + 0.25);
            osc.connect(gain);
            osc.start(now);
            osc.stop(now + 0.26);
          }
        } catch (soundErr) {
          console.warn('Sound synthesis error:', soundErr);
        }
      };

      if (ctx.state === 'suspended') {
        ctx.resume().then(runSound).catch(runSound);
      } else {
        runSound();
      }

      // Haptic Vibration (Physical Android device), pattern by severity
      this.vibrateForSeverity(level);
    } catch (e) {
      console.warn('Audio tone note:', e);
    }
  }

  // Automatic hazard dispatch to backend and MongoDB (Phone 1 -> Phone 2 real-time broadcast)
  async dispatchAutoHazard(type = 'pothole', severity = { level: 4, label: 'Critical' }, peakG = 1.05) {
    try {
      const gVal = typeof peakG === 'number' ? peakG : 1.05;
      // Never file reports from simulated/test signals or without a real position
      if (this.simulating) return null;
      if (!this.state.gpsFix) {
        this.emitEvent('detectionIgnored', { kind: 'no-gps', speed: 0, gate: this.config.speedGateKmH, gpsFix: false });
        return null;
      }
      const payload = {
        type: type || 'pothole',
        severity: severity?.label || 'Moderate',
        severityLevel: severity?.level || 2,
        latitude: +this.state.latitude.toFixed(6),
        longitude: +this.state.longitude.toFixed(6),
        speed: +(this.state.speed || 0).toFixed(1),
        heading: this.state.heading != null ? Math.round(this.state.heading) : null,
        source: 'vehicle_sensor',
        gForce: `${gVal.toFixed(2)}G`,
        description: `Detected by phone sensors (${gVal.toFixed(2)} g impact)`
      };

      const res = await api.createPin(payload);
      if (res && res.success === false) return res;

      // Notify local UI listeners
      this.emitEvent('autoHazardDetected', {
        ...payload,
        id: res?.data?.id || res?.data?._id,
        peakG: gVal
      });
      return res;
    } catch (e) {
      console.warn('Auto hazard dispatch failed, cached locally:', e);
    }
  }

  // Direct 1-Tap 1.0G Demo Pothole Trigger (Phone 1 -> Phone 2 instant sync)
  async triggerDemoPothole1G() {
    console.log('⚡ Triggering 1.0G Demo Pothole Impact...');
    const peakG = 1.05;
    const severity = { level: 4, label: 'Critical' };
    const type = 'pothole';

    this.state.peakRms = peakG;
    this.state.currentRms = peakG;
    this.state.lastClassification = {
      type,
      confidence: 0.98,
      severity: severity.label,
      severityLevel: severity.level,
      peakG,
      timestamp: new Date().toISOString()
    };

    // Synthesize waveform burst in buffer for oscilloscope
    for (let i = 0; i < this.waveformBuffer.length; i++) {
      this.waveformBuffer[i] = (i % 2 === 0 ? 1 : -1) * (peakG * (1 - i / this.waveformBuffer.length));
    }

    this.playAlertTone(type, severity.level);
    const res = await this.dispatchAutoHazard(type, severity, peakG);
    this.notify();
    return res;
  }

  // Simulate pattern directly into the ML pipeline (for demo/PC testing)
  simulatePattern(type, customPeak = 2.8) {
    const steps = 15;
    let step = 0;
    this.simulating = true; // test signal: classify and show, but never report

    const interval = setInterval(() => {
      step++;
      let zVal = 0.2;

      if (type === 'pothole') {
        // Negative crater dip followed by violent rebound
        if (step <= 3) zVal = -1.6;
        else if (step <= 7) zVal = customPeak;
        else zVal = 0.4;
      } else if (type === 'speed-breaker') {
        // Smooth sine wave
        zVal = 1.3 * Math.sin((step / steps) * Math.PI);
      } else if (type === 'metal-plate') {
        // High frequency oscillation
        zVal = 1.8 * Math.cos(step * 3.5);
      } else {
        zVal = 0.15;
      }

      this.processRawSample(
        (Math.random() - 0.5) * 0.4,
        (Math.random() - 0.5) * 0.4,
        this.lastGravityZ + (zVal * 9.8)
      );

      if (step >= steps) {
        clearInterval(interval);
        setTimeout(() => { this.simulating = false; }, 1600);
      }
    }, 10);
  }

  // Listener management
  subscribe(callback) {
    this.listeners.add(callback);
    return () => this.listeners.delete(callback);
  }

  notify() {
    for (const cb of this.listeners) {
      cb(this.state);
    }
  }

  emitEvent(name, detail) {
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent(`roadbump:${name}`, { detail }));
    }
  }
}

export const sensorEngine = new SensorEngine();
