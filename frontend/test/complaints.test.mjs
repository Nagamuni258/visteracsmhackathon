import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const store = {};
globalThis.localStorage = { getItem: k => store[k] ?? null, setItem: (k, v) => { store[k] = v; } };
const { complaintFor, saveComplaint, channelsFor } = await import('../src/utils/complaints.js');
const { distanceMeters } = await import('../src/utils/geo.js');

test('a complaint number is kept per hazard and can be corrected', () => {
  assert.equal(complaintFor('a'), null);
  assert.ok(saveComplaint('a', 'ghmc', ' 1234 ', 5));
  saveComplaint('b', 'nhai', '9');
  saveComplaint('a', 'ghmc', '12345', 6);
  assert.deepEqual(complaintFor('a'), { channel: 'ghmc', number: '12345', at: 6 });
  assert.equal(complaintFor('b').number, '9');
});

test('GHMC is offered only for hazards around Hyderabad', () => {
  const { channels } = JSON.parse(readFileSync(new URL('../../backend/complaint-channels.json', import.meta.url), 'utf8'));
  const ids = (latitude, longitude) => channelsFor(channels, { latitude, longitude }, distanceMeters).map(c => c.id);
  assert.deepEqual(ids(17.32, 78.54), ['ghmc', 'nhai', 'cpgrams']);
  assert.deepEqual(ids(12.97, 77.59), ['nhai', 'cpgrams']);
});
