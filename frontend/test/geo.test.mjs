import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { hazardAhead, alertRange, distanceMeters, formatDistance, isUnconfirmed, isStale, SpeedEstimator, StepFilter, moveAlong, Course } from '../src/utils/geo.js';
import { usedIcons, unknownIcons } from '../scripts/icon-names.mjs';

const here = { latitude: 17.44, longitude: 78.38, course: 0 };
const M = 1 / 111195; // one metre north in degrees
const pin = (north, east = 0, extra = {}) => ({ id: `${north},${east}`, latitude: 17.44 + north * M, longitude: 78.38 + east * M / Math.cos(17.44 * Math.PI / 180), status: 'provisional', heading: null, ...extra });
const ahead = (pins, at = here) => hazardAhead(pins, at, 500)?.pin.id ?? null;

test('picks the nearest hazard ahead, not behind or on a side street', () => {
  assert.equal(ahead([pin(300), pin(120), pin(-50), pin(5, 100)]), '120,0');
  assert.equal(ahead([pin(-50), pin(5, 100), pin(600)]), null);
});
test('ignores the opposite lane and closed hazards', () => {
  assert.equal(ahead([pin(100, 0, { heading: 180 })]), null);
  assert.equal(ahead([pin(100, 0, { heading: 20 })]), '100,0');
  for (const status of ['flagged', 'faded', 'resolved']) assert.equal(ahead([pin(100, 0, { status })]), null);
  assert.equal(ahead([pin(100, 0, { civicStatus: 'resolved' })]), null);
});
test('warns in every direction while the heading is unknown', () => {
  assert.equal(ahead([pin(-50)], { ...here, course: null }), '-50,0');
});
test('warning distance grows with speed, 50 to 200 m', () => {
  assert.deepEqual([0, 30, 60, 120].map(v => Math.round(alertRange(v))), [50, 100, 200, 200]);
});
test('distances', () => {
  assert.ok(Math.abs(distanceMeters(17.44, 78.38, 17.44 + 100 * M, 78.38) - 100) < 0.5);
  assert.deepEqual([null, 42.4, 1234].map(formatDistance), ['—', '42 m', '1.2 km']);
});
test('every icon used in the code is in the icon font', () => {
  const have = new Set(JSON.parse(readFileSync(new URL('../src/assets/icons.json', import.meta.url), 'utf8')));
  assert.deepEqual(unknownIcons(), []);
  assert.deepEqual(usedIcons().filter(n => !have.has(n)), [], 'run: python scripts/subset-icons.py');
});

test('only a motion sensor report that nobody else confirmed is "possible"', () => {
  const p = (source, confirmations, status = 'provisional') => isUnconfirmed({ source, confirmations, status });
  assert.deepEqual([p('vehicle_sensor', 1), p('background_service', 1), p('vehicle_sensor', 2), p('vehicle_sensor', 1, 'verified'), p('camera_citizen', 1), p(undefined, 1)], [true, true, false, false, false, false]);
});

test('confirmed hazards nobody has seen for 60 days are in question', () => {
  const now = Date.parse('2026-12-22T00:00:00Z'), ago = d => new Date(now - d * 86400000).toISOString();
  assert.equal(isStale({ status: 'verified', createdAt: ago(100) }, now), true);
  assert.equal(isStale({ status: 'verified', createdAt: ago(100), lastConfirmedAt: ago(10) }, now), false);
  assert.equal(isStale({ status: 'provisional', createdAt: ago(100) }, now), false);
  assert.equal(isStale({ status: 'verified', civicStatus: 'resolved', createdAt: ago(100) }, now), false);
  assert.equal(isStale({ status: 'verified' }, now), false);
});

// The same cases as in SpeedEstimatorTest.java
test('speed from positions: driving, standing, jumps and gaps', () => {
  const run = (e, fixes, acc) => fixes.map(([north, s]) => e.push(17.44 + north * M, 78.38, acc, s * 1000)).at(-1);
  const seconds = (n, f) => Array.from({ length: n + 1 }, (_, s) => [f(s), s]);
  let e = new SpeedEstimator();
  assert.ok(Math.abs(run(e, seconds(10, s => s * 10), 8) - 36) < 0.5);
  assert.ok(Math.abs(run(e, [[5000, 11]], 8) - 36) < 0.5);
  assert.ok(Math.abs(run(e, seconds(3, s => 5000 + s * 5).map(([n, s]) => [n, 11 + s]).slice(1), 4) - 18) < 0.5); // after a jump it recovers within 3 s
  assert.equal(run(new SpeedEstimator(), seconds(20, s => (s % 3) * 3), 12), 0);
  e = new SpeedEstimator();
  run(e, seconds(5, s => s * 10), 8);
  assert.equal(run(e, [[9000, 600]], 8), 0);
});

test('moving along a direction, there and back', () => {
  for (const heading of [0, 90, 215]) {
    const p = moveAlong(17.44, 78.38, heading, 100), back = moveAlong(p.latitude, p.longitude, heading, -100);
    assert.ok(Math.abs(distanceMeters(17.44, 78.38, p.latitude, p.longitude) - 100) < 0.5);
    assert.ok(distanceMeters(17.44, 78.38, back.latitude, back.longitude) < 0.1);
  }
});

// Positions once a second with the slowly wandering error of a real receiver
test('distance: a walk and a drive are measured, a phone on a table stays at zero', () => {
  const measure = (mps, seconds, chip, sigma, seed) => {
    let s = seed;
    const n = () => { let t = 0; for (let i = 0; i < 12; i++) { s = (s * 1103515245 + 12345) % 2147483648; t += s / 2147483648; } return t - 6; };
    const f = new StepFilter();
    let ex = 0, ey = 0, last = [0, 0], total = 0;
    for (let t = 1; t <= seconds; t++) {
      ex = 0.95 * ex + 0.31 * sigma * n(); ey = 0.95 * ey + 0.31 * sigma * n();
      const here = [mps * t + ex, ey], d = Math.hypot(here[0] - last[0], here[1] - last[1]);
      if (f.moved(d, chip, 2 * sigma)) { total += d; last = here; }
    }
    return total;
  };
  for (const seed of [1, 2, 3, 4, 5]) {
    const walk = measure(1.3, 300, 0, 1.5, seed), blind = measure(1.3, 300, null, 1.5, seed), drive = measure(11, 300, 40, 2, seed), table = measure(0, 1800, 0, 1.2, seed);
    assert.ok(Math.abs(walk / 390 - 1) < 0.12, `walk ${walk}`);
    assert.ok(Math.abs(blind / 390 - 1) < 0.12, `walk without speed ${blind}`);
    assert.ok(Math.abs(drive / 3300 - 1) < 0.04, `drive ${drive}`);
    assert.ok(table < 25, `half an hour on a table: ${table}`);
  }
});

test('a carried phone has no direction, so a hazard next to it is never hidden', () => {
  const c = new Course(), at = (north, speedKmh, heading, s) => c.update({ latitude: 17.44 + north * M, longitude: 78.38, speedKmh, heading, time: s * 1000 });
  assert.equal(at(0, 2, 84, 0), null);
  assert.equal(ahead([pin(-12, 0, { heading: 200 })], { ...here, course: null }), '-12,0');
  assert.equal(at(10, 30, 0, 10), 0);
  assert.equal(at(15, 0, 170, 40), 0);     // waiting at a junction
  assert.equal(at(15, 0, 170, 400), null); // parked
  at(20, 30, 0, 410);
  assert.equal(at(100, 5, 90, 440), null); // walked away from the car
});

test('hazards reported from a crossing road still count, the opposite lane does not', () => {
  assert.equal(ahead([pin(100, 0, { heading: 90 })]), '100,0');
  assert.equal(ahead([pin(100, 0, { heading: 175 })]), null);
});
