import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { hazardAhead, alertRange, distanceMeters, formatDistance } from '../src/utils/geo.js';
import { usedIcons, unknownIcons } from '../scripts/icon-names.mjs';

const here = { latitude: 17.44, longitude: 78.38, heading: 0 };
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
  assert.equal(ahead([pin(-50)], { ...here, heading: null }), '-50,0');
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
