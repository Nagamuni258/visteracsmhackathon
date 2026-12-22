import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { MotionFilter, BumpDetector, ShakeDetector, SENSITIVITY, severityFromPeak, G } from '../src/utils/motion.js';
import { simulateDrive, makeRandom } from '../../ml/simulate.mjs';
import { detect, measure } from '../../ml/train_classifier.mjs';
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
const detectAt = (rs, level) => detect(rs, SENSITIVITY[level], classifyWindow);
const tilted = [0, Math.sin(1), Math.cos(1)];

test('100 samples per second come out whatever rate the phone delivers', () => {
  for (const hz of [50, 60, 100, 200]) assert.ok(Math.abs(run(readings(hz, [0, 0, 1])).length - 298) <= 3, `${hz} Hz`);
});

test('a still phone and a smooth road produce nothing', () => {
  assert.deepEqual(detectAt(readings(100, tilted, () => 0), 'high'), []);
  assert.deepEqual(detectAt(readings(100, tilted, t => 0.05 * Math.sin(t * 40)), 'high'), []);
});

test('each sensitivity needs a weaker jolt than the one before, and a rough road needs a stronger one', () => {
  const starts = (g, threshold, shake = 0) => {
    const d = new BumpDetector();
    for (let i = 0; i < 1000; i++) d.push(i % 2 ? shake : -shake, [0, 0, 1], 99, () => null);
    d.push(g, [0, 0, 1], threshold, () => null);
    return d.wait > 0;
  };
  assert.deepEqual([0.3, 0.5, 0.9].map(g => ['low', 'normal', 'high'].filter(s => starts(g, SENSITIVITY[s]))), [['high'], ['normal', 'high'], ['low', 'normal', 'high']]);
  assert.equal(starts(0.5, SENSITIVITY.high, 0.2), false);
  assert.equal(starts(0.9, SENSITIVITY.high, 0.2), true);
});

test('turning the phone in the hand is not a bump', () => {
  const turn = Array.from({ length: 300 }, (_, i) => {
    const a = Math.max(0, Math.min(1, (i - 150) / 30)) * 1.4, shake = i > 150 && i < 185 ? 1 + 0.8 * Math.sin(i) : 1;
    return [0, G * shake * Math.sin(a), G * shake * Math.cos(a), i * 10];
  });
  const found = detect(turn, SENSITIVITY.high, () => ({ type: 'pothole', confidence: 1 }));
  assert.ok(found.length && found[0].handled && !found[0].accepted);
});

test('simulated drives: hazards are found and named, ordinary roads stay quiet', () => {
  const m = measure(5, 120);
  assert.ok(m.normal.pothole.found > 0.8 && m.normal.pothole.named > 0.9, JSON.stringify(m.normal));
  assert.ok(m.normal['speed-breaker'].found > 0.5 && m.normal['speed-breaker'].named > 0.85, JSON.stringify(m.normal));
  for (const type of ['pothole', 'speed-breaker', 'metal-plate']) assert.ok(m.low[type].found < m.normal[type].found && m.normal[type].found < m.high[type].found + 0.02, type);
  assert.ok(m.normal.falsePerHour.normal <= 3 && m.normal.falsePerHour.broken <= 25, JSON.stringify(m.normal.falsePerHour));
});

test('the test buttons work at every sensitivity', () => {
  for (const [type, window] of Object.entries(model.examples)) for (const level of Object.values(SENSITIVITY)) {
    const d = new BumpDetector();
    const hits = [...new Array(120).fill(0), ...window, ...new Array(80).fill(0)].map(g => d.push(g, [0, 0, 1], level, classifyWindow)).filter(Boolean);
    assert.deepEqual(hits.map(h => [h.type, h.accepted]), [[type, true]]);
  }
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
test('shared recordings give the agreed result', () => {
  const r = makeRandom(8), round = rs => rs.map(row => row.map(v => +v.toFixed(6)));
  const drives = [['pothole', 60, 'car', 0.07], ['speed-breaker', 100, 'bike', 0.08], ['metal-plate', 100, 'bike', 0.03], [null, 100, 'bike']];
  const cases = drives.map(([type, hz, vehicle, size]) => {
    const input = round(simulateDrive(r, { type, hz, vehicle, size, road: type ? 'normal' : 'broken', seconds: 4 }).readings);
    const bumps = detectAt(input, 'normal').map(b => ({ type: b.type, confidence: +b.confidence.toFixed(6), peak: +b.peak.toFixed(6), accepted: b.accepted, handled: b.handled }));
    return { input, output: run(input).map(x => +x.toFixed(9)), bumps };
  });
  if (process.env.UPDATE_FIXTURES) writeFileSync(FIXTURE, JSON.stringify(cases));
  assert.deepEqual(cases, JSON.parse(readFileSync(FIXTURE, 'utf8')));
  assert.ok(cases.slice(0, 3).every((c, i) => c.bumps.some(b => b.accepted && b.type === drives[i][0])));
});
