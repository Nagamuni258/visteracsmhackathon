// Motion signal processing. MotionFilter and BumpDetector have twins in Java
// (MotionFilter.java, BumpDetector.java) for the background service; keep them the same.
export const G = 9.80665;
const STEP_MS = 10; // the classifier was trained on 100 samples per second

// Turns raw accelerometer readings into the up/down movement in g, whatever way the
// phone is mounted, at exactly 100 samples per second whatever rate the phone delivers.
export class MotionFilter {
  constructor() {
    this.up = null;      // slow average of gravity: which way is up
    this.baseline = null; // fast average of the vertical signal (high-pass filter)
    this.last = null;
  }

  // Returns the 100 Hz samples (g) covered since the previous reading
  push(x, y, z, timeMs) {
    const k = 0.98;
    this.up = this.up ? this.up.map((v, i) => k * v + (1 - k) * [x, y, z][i]) : [x, y, z];
    const len = Math.hypot(...this.up) || 1;
    const vertical = (x * this.up[0] + y * this.up[1] + z * this.up[2]) / len;
    const prev = this.last;
    this.last = { t: timeMs, v: vertical };
    if (!prev || timeMs <= prev.t || timeMs - prev.t > 200) { // first reading or a gap
      this.baseline = vertical;
      this.next = timeMs + STEP_MS;
      return [];
    }
    const out = [];
    while (this.next <= timeMs) {
      const v = prev.v + (vertical - prev.v) * ((this.next - prev.t) / (timeMs - prev.t));
      this.baseline = 0.85 * this.baseline + 0.15 * v;
      out.push((v - this.baseline) / G);
      this.next += STEP_MS;
    }
    return out;
  }
}

// The jolt (g) that counts as a bump, for each sensitivity setting
export const SENSITIVITY = { low: 0.8, normal: 0.45, high: 0.28 };

const angleDeg = (a, b) => {
  const cos = (a[0] * b[0] + a[1] * b[1] + a[2] * b[2]) / ((Math.hypot(...a) * Math.hypot(...b)) || 1);
  return (Math.acos(Math.max(-1, Math.min(1, cos))) * 180) / Math.PI;
};

// Finds single jolts that stand out from how the road and engine shake anyway, waits until
// the bump is over, then lets the classifier name it. The bump always starts at the same
// place in the window, which is also how the classifier was trained.
export class BumpDetector {
  constructor(size = 80, before = 12) {
    this.size = size;
    this.before = before;
    this.reset();
  }

  reset() {
    this.window = new Array(this.size).fill(0);
    this.power = 0.0025; // running average of g squared: the normal shaking
    this.seen = 0;
    this.wait = 0;       // samples until the running bump is complete
    this.rest = 0;       // samples until the next bump may start
  }

  get noise() { return Math.sqrt(this.power); }

  // The jolt needed right now: the chosen sensitivity, or more on a road that shakes a lot
  level(threshold) { return Math.max(threshold, Math.min(1.5, 4 * this.noise)); }

  // One 100 Hz sample; `up` is MotionFilter.up. Returns undefined, or
  // { type, confidence, peak, handled, accepted, ... } when a bump ended.
  push(g, up, threshold, classify, minConfidence = 0.6) {
    this.window.shift();
    this.window.push(g);
    this.seen += 1;
    if (this.wait) {
      this.wait -= 1;
      if (this.wait) return undefined;
      const peak = Math.max(...this.window.map(Math.abs)), vote = classify(this.window);
      const handled = angleDeg(up, this.upBefore) > 20; // somebody turned the phone: not the road
      const accepted = !handled && !!vote && vote.type !== 'flat-road' && vote.confidence >= minConfidence;
      this.rest = accepted ? 60 : 10; // the same bump must not count twice
      return { ...vote, peak, handled, accepted };
    }
    // One jolt must not raise the average much, a rough road within a second should
    this.power += (Math.min(g * g, 9 * this.power) - this.power) / 200;
    if (this.rest) { this.rest -= 1; return undefined; }
    if (this.seen > this.size && Math.abs(g) >= this.level(threshold)) {
      this.wait = this.size - this.before;
      this.upBefore = [...up];
    }
    return undefined;
  }
}

// How bad a bump was, from the strongest jolt in g (same steps as the background service)
export const severityFromPeak = peak => (
  peak >= 2.4 ? { level: 4, label: 'Critical' }
    : peak >= 1.6 ? { level: 3, label: 'Severe' }
      : peak >= 0.9 ? { level: 2, label: 'Moderate' }
        : { level: 1, label: 'Minor' });

// A deliberate shake: five strong changes of direction in quick succession. One bump in
// the road, or picking the phone up, does not count.
export class ShakeDetector {
  constructor() { this.reset(); this.quietUntil = 0; }

  reset() { this.turns = 0; this.dir = null; this.first = 0; this.lastTurn = 0; }

  push(x, y, z, up, timeMs) {
    if (!up || timeMs < this.quietUntil) return false;
    const a = [x - up[0], y - up[1], z - up[2]];
    if (this.turns && timeMs - this.lastTurn > 500) this.reset();
    if (Math.hypot(...a) < 0.9 * G) return false;
    if (this.dir && a[0] * this.dir[0] + a[1] * this.dir[1] + a[2] * this.dir[2] >= 0) return false;
    if (!this.turns) this.first = timeMs;
    this.turns += 1;
    this.dir = a;
    this.lastTurn = timeMs;
    if (this.turns < 5) return false;
    const deliberate = timeMs - this.first <= 2000;
    this.reset();
    if (deliberate) this.quietUntil = timeMs + 3000;
    return deliberate;
  }
}
