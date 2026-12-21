import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { rememberReports, forgetReport, reportKey, isMyReport, collectNativeKeys } from '../src/utils/myReports.js';

let full = false;
beforeEach(() => {
  const m = new Map();
  full = false;
  globalThis.localStorage = {
    getItem: k => m.get(k) ?? null,
    setItem: (k, v) => { if (full) throw new Error('QuotaExceededError'); m.set(k, v); }
  };
});
const plugin = keys => ({
  keys: { ...keys },
  async getReportKeys() { return { keys: { ...this.keys } }; },
  async removeReportKeys({ ids }) { ids.forEach(id => delete this.keys[id]); }
});

test('background report keys move into the app and make reports deletable', async () => {
  rememberReports({ manual: 'k0' });
  const p = plugin({ a: 'k1', b: 'k2' });
  assert.equal(await collectNativeKeys(p), 2);
  assert.equal(reportKey('a'), 'k1');
  assert.ok(isMyReport('b') && isMyReport('manual') && !isMyReport('other'));
  assert.deepEqual(p.keys, {});
  assert.equal(await collectNativeKeys(p), 0);
});

test('native keys are kept when the app cannot store them', async () => {
  const p = plugin({ a: 'k1' });
  full = true;
  assert.equal(await collectNativeKeys(p), 0);
  assert.deepEqual(p.keys, { a: 'k1' });
});

test('a key saved during collection is not lost', async () => {
  const p = plugin({ a: 'k1' });
  const remove = p.removeReportKeys;
  p.removeReportKeys = async function (x) { this.keys.late = 'k9'; return remove.call(this, x); };
  await collectNativeKeys(p);
  assert.deepEqual(p.keys, { late: 'k9' });
});

test('forgetting a report and the 500 limit', () => {
  rememberReports({ x: 'k' });
  forgetReport('x');
  assert.equal(isMyReport('x'), false);
  rememberReports(Object.fromEntries(Array.from({ length: 501 }, (_, i) => [`p${i}`, 'k'])));
  assert.equal(isMyReport('p0'), false);
  assert.ok(isMyReport('p500'));
});
