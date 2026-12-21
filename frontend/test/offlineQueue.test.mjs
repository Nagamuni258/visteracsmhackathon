import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { enqueue, flushQueue, queueSize, newReportKey, judge } from '../src/utils/offlineQueue.js';
import { isOwnEvent } from '../src/utils/ownEvent.js';

let full;
beforeEach(() => {
  const m = new Map();
  full = false;
  globalThis.localStorage = {
    getItem: k => m.get(k) ?? null,
    setItem: (k, v) => { if (full) throw new Error('QuotaExceededError'); m.set(k, v); }
  };
});
const ok = { status: 201, out: { success: true } };
const add = n => enqueue({ n, deleteKey: newReportKey() });

test('server errors and rate limits keep the report', async () => {
  for (const r of [{ status: 500, out: { success: false } }, { status: 503, out: null }, { status: 429, out: { success: false } }, { status: 200, out: null }]) {
    add(1);
    assert.deepEqual(await flushQueue(async () => r), { sent: 0, rejected: 0 });
    assert.equal(queueSize(), 1);
    await flushQueue(async () => ok);
    assert.equal(queueSize(), 0);
  }
});

test('refused reports are dropped, others still go out', async () => {
  add(1); add(2);
  const r = await flushQueue(async p => (p.n === 1 ? { status: 409, out: { success: false } } : ok));
  assert.deepEqual(r, { sent: 1, rejected: 1 });
  assert.equal(queueSize(), 0);
});

test('a report added while sending is not lost', async () => {
  add(1);
  await flushQueue(async p => { if (p.n === 1) add(2); return ok; });
  assert.equal(queueSize(), 1);
});

test('losing the connection keeps everything, with the same key on retry', async () => {
  enqueue({ n: 1 }); // saved by an older version, without a key
  const keys = [];
  await flushQueue(async p => { keys.push(p.deleteKey); throw new TypeError('Failed to fetch'); });
  await flushQueue(async p => { keys.push(p.deleteKey); return ok; });
  assert.match(keys[0], /^[0-9a-f]{48}$/);
  assert.equal(keys[0], keys[1]);
  assert.equal(queueSize(), 0);
});

test('a full phone is reported, not hidden', () => {
  full = true;
  assert.equal(add(1), false);
});

test('judge', () => {
  assert.equal(judge(400, null), 'rejected');
  assert.equal(judge(401, {}), 'retry');
});

test('a phone recognises only its own live events', async () => {
  const source = { salt: 'ab', hash: createHash('sha256').update('ab' + 'dev-me').digest('hex') };
  assert.equal(await isOwnEvent(source, 'dev-me'), true);
  assert.equal(await isOwnEvent(source, 'dev-other'), false);
  assert.equal(await isOwnEvent(null, 'dev-me'), false);
});
