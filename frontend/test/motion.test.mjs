import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { MotionFilter, Consensus, ShakeDetector, severityFromPeak, G } from '../src/utils/motion.js';
import { setHazardModel, classifyWindow } from '../src/ml/hazardClassifier.js';

const model = JSON.parse(readFileSync(new URL('../public/models/hazardModel.json', import.meta.url), 'utf8'));
setHazardModel(model);
const FIXTURE = new URL('./fixtures/motion.json', import.meta.url);

const bump = t => (t < 0 || t > 0.6 ? 0 : t < 0.1 ? -1.1 * Math.sin(Math.PI * t / 0.1) : 2.4 * Math.exp(-(t - 0.1) * 24) * Math.cos(2 * Math.PI * 11 * (t - 0.1)));
// Readings of a phone standing in direction `up` (unit vector) while the car hits a bump at 1.5 s
const readings = (hz, up, shape = bump) => Array.from({ length: Math.round(3 * hz) }, (_, i) => {
  const t = i / hz, g = G * (1 + shape(t - 1.5));
  return [...up.map(u => u * g), t * 1000];
});
const run = rs => { const f = new MotionFilter(); return rs.flatMap(r => f.push(...r)); };
const detect = samples => {
  const c = new Consensus(), w = new Array(50).fill(0);
  for (const g of samples) {
    w.shift(); w.push(g);
    if (c.active) { const v = c.step(() => classifyWindow(w), 0.6); if (v !== undefined) return v; }
    else if (Math.sqrt(w.reduce((s, v) => s + v * v, 0) / 50) >= 0.35) c.begin();
  }
  return undefined;
};
const tilted = [0, Math.sin(1), Math.cos(1)];

test('100 samples per second come out whatever rate the phone delivers', () => {
  for (const hz of [50, 60, 100, 200]) assert.ok(Math.abs(run(readings(hz, [0, 0, 1])).length - 298) <= 3, `${hz} Hz`);
});

test('a pothole is recognised flat on the seat and upright in a holder, at 60 and 100 Hz', () => {
  for (const hz of [60, 100]) for (const up of [[0, 0, 1], [0, 1, 0], tilted]) assert.equal(detect(run(readings(hz, up)))?.type, 'pothole', `${hz} Hz ${up}`);
});

test('a still phone and a smooth road produce nothing', () => {
  assert.equal(detect(run(readings(100, tilted, () => 0))), undefined);
  assert.equal(detect(run(readings(100, tilted, t => 0.05 * Math.sin(t * 40)))), undefined);
});

test('two of three must agree and be sure', () => {
  const decide = votes => { const c = new Consensus(); c.begin(); let i = 0, r; for (let n = 0; n < 30; n++) { r = c.step(() => votes[i++], 0.6); } return r; };
  const v = (type, confidence = 0.9) => ({ type, confidence });
  assert.equal(decide([v('pothole', 0.7), v('metal-plate'), v('pothole', 0.8)]).confidence, 0.8);
  assert.equal(decide([v('pothole'), v('metal-plate'), v('speed-breaker')]), null);
  assert.equal(decide([v('pothole'), v('pothole', 0.4), v('flat-road')]), null);
  assert.equal(decide([null, null, null]), null);
});

test('severity uses the whole scale', () => {
  assert.deepEqual([0.5, 1, 1.8, 3].map(p => severityFromPeak(p).label), ['Minor', 'Moderate', 'Severe', 'Critical']);
});

test('only a deliberate shake counts, not a bump or picking the phone up', () => {
  const up = [0, 0, G];
  const feed = fn => { const s = new ShakeDetector(); let hits = 0; for (let t = 0; t < 3000; t += 10) if (s.push(...fn(t / 1000), up, t)) hits += 1; return hits; };
  assert.equal(feed(t => [18 * Math.sin(2 * Math.PI * 4 * t), 0, G]), 1);
  assert.equal(feed(t => [0, 0, G * (1 + bump(t - 1))]), 0);
  assert.equal(feed(t => [t < 0.4 ? 6 : 0, 0, G]), 0);
});

// The background service (Java) reads the same file in ReplayTest.java
test('shared recording gives the agreed result', () => {
  const cases = [[60, tilted], [100, [0, 0, 1]]].map(([hz, up]) => {
    const input = readings(hz, up).map(r => r.map(v => +v.toFixed(6)));
    const output = run(input), v = detect(output);
    return { input, output: output.map(x => +x.toFixed(9)), type: v.type, confidence: +v.confidence.toFixed(6) };
  });
  if (process.env.UPDATE_FIXTURES) writeFileSync(FIXTURE, JSON.stringify(cases));
  assert.deepEqual(cases, JSON.parse(readFileSync(FIXTURE, 'utf8')));
});
