// Simulated drives: what a phone in a car or on a motorcycle feels on a road with a known
// hazard. Road shape -> tyre -> wheel -> suspension -> body -> phone holder -> sensor.
// It stands in for real recordings until enough of those exist; it does not replace them.
import { G } from '../frontend/src/utils/motion.js';

export function makeRandom(seed) {
  let s = seed | 0;
  const next = () => { s = (s + 0x6D2B79F5) | 0; let t = Math.imul(s ^ (s >>> 15), 1 | s); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  return {
    uniform: (a, b) => a + (b - a) * next(),
    normal: () => Math.sqrt(-2 * Math.log(next() + 1e-12)) * Math.cos(2 * Math.PI * next()),
    chance: p => next() < p,
    pick: list => list[Math.floor(next() * list.length)]
  };
}

const smooth = x => { const c = Math.max(0, Math.min(1, x)); return c * c * (3 - 2 * c); };

// Height of the road in metres, x metres after the start of the hazard
const HAZARDS = {
  pothole(r, size) {
    const depth = size ?? r.uniform(0.025, 0.09), length = r.uniform(0.25, 0.9), edge = r.uniform(0.03, 0.12);
    return { length, height: x => -depth * smooth(x / edge) * smooth((length - x) / edge) };
  },
  'speed-breaker'(r, size) {
    // Short rubber or asphalt humps, and the long 3.7 m ones
    const long = r.chance(0.4), length = long ? r.uniform(1.5, 3.7) : r.uniform(0.35, 1);
    const height = size ?? (long ? r.uniform(0.06, 0.12) : r.uniform(0.04, 0.09));
    return { length, height: x => (x <= 0 || x >= length ? 0 : height * Math.sin((Math.PI * x) / length) ** 2) };
  },
  'metal-plate'(r, size) {
    // A plate lying on the road: hard step up, slightly loose surface, hard step down
    const step = size ?? r.uniform(0.012, 0.035), length = r.uniform(0.8, 2.5), wave = r.uniform(0.08, 0.2), loose = step * r.uniform(0.15, 0.4);
    return { length, height: x => (x <= 0 || x >= length ? 0 : (step + loose * Math.sin((2 * Math.PI * x) / wave)) * smooth(x / 0.02) * smooth((length - x) / 0.02)) };
  }
};

export const ROADS = { smooth: 12e-6, normal: 50e-6, rough: 200e-6, broken: 700e-6 }; // ISO 8608 roughness at 0.1 cycles/m

// Returns { readings: [[x, y, z, ms]...], hazardMs }: raw accelerometer readings of the phone
export function simulateDrive(r, { type = null, size, road = r.pick(['smooth', 'normal', 'normal', 'rough']), vehicle = r.pick(['car', 'bike']), kmh = r.uniform(12, 50), seconds = 4, at = 2.4, hz = r.pick([60, 100]) } = {}) {
  if (type === 'speed-breaker') kmh = Math.min(kmh, r.uniform(12, 32)); // people slow down for them
  const bike = vehicle === 'bike', v = kmh / 3.6, dt = 0.001, n = Math.round(seconds / dt), dx = v * dt;
  const wheelbase = bike ? r.uniform(1.2, 1.4) : r.uniform(2.3, 2.8);
  const hazard = type ? HAZARDS[type](r, size) : null;

  // Road height under the front wheel; the tyre smooths anything shorter than its footprint
  const slope = Math.sqrt((4 * Math.PI ** 2 * 0.01 * ROADS[road]) / (2 * dx));
  const lead = Math.ceil(wheelbase / dx), raw = new Float64Array(n + lead);
  let h = 0;
  for (let i = 0; i < raw.length; i++) {
    h = h * (1 - 0.05 * dx) + slope * r.normal() * dx;
    raw[i] = h + (hazard ? hazard.height((i - lead - at / dt) * dx) : 0);
  }
  const foot = Math.max(1, Math.round((bike ? 0.09 : 0.14) / dx)), ground = new Float64Array(raw.length);
  for (let i = 0, sum = 0; i < raw.length; i++) { sum += raw[i] - (i >= foot ? raw[i - foot] : 0); ground[i] = sum / foot; }

  const axle = () => {
    const ws = 2 * Math.PI * (bike ? r.uniform(1.6, 2.6) : r.uniform(1.1, 1.7)), z = r.uniform(0.2, 0.4);
    const wt = 2 * Math.PI * r.uniform(10, 15), mass = bike ? r.uniform(0.12, 0.2) : r.uniform(0.09, 0.15), hard = r.uniform(0.02, 0.08);
    let xs = 0, vs = 0, xu = 0, vu = 0;
    return road => {
      const spring = ws * ws * (xs - xu) + 2 * z * ws * (vs - vu);
      const tyre = Math.max(-G * (1 + mass) / mass, wt * wt * (road - xu)); // it can only push
      const as = -spring, au = spring / mass + tyre;
      vs += as * dt; xs += vs * dt; vu += au * dt; xu += vu * dt;
      return as + hard * au; // rubber mounts let part of the wheel's hit straight through
    };
  };
  const front = axle(), rear = axle(), share = r.uniform(0.45, 0.85);

  // Phone holder: a small spring of its own
  const wm = 2 * Math.PI * r.uniform(14, 40), zm = r.uniform(0.15, 0.6);
  const engine = bike ? r.uniform(0.05, 0.4) : r.uniform(0, 0.08), engineHz = r.uniform(22, 48), phase = r.uniform(0, 6);
  const noise = r.uniform(0.01, 0.04), tilt = r.uniform(0, 1.3), up = [0, Math.sin(tilt), Math.cos(tilt)];
  let xm = 0, vm = 0, sum = 0, count = 0, next = 1 / hz;
  const readings = [];
  for (let i = 0; i < n; i++) {
    const body = share * front(ground[i + lead]) + (1 - share) * rear(ground[i]);
    const am = -wm * wm * xm - 2 * zm * wm * vm - body; // movement of the phone against the body
    vm += am * dt; xm += vm * dt;
    sum += body + am; count++;
    if (i * dt < next) continue;
    const t = i * dt, g = 1 + sum / count / G + engine * Math.sin(2 * Math.PI * engineHz * t + phase) + noise * r.normal();
    if (t > 0.5) readings.push([up[0] * g * G + noise * r.normal(), up[1] * g * G, up[2] * g * G, t * 1000]);
    sum = 0; count = 0; next += 1 / hz;
  }
  return { readings, hazardMs: at * 1000, kmh, vehicle, road };
}
