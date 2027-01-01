// API tests: run with `npm test` (node:test, no extra dependencies).
// The app is imported without MongoDB, so everything runs on the in-memory store.
process.env.NODE_ENV = 'test';
process.env.ADMIN_API_KEY = 'test-admin-key';
process.env.ADMIN_PHONES = '+919000000099';
process.env.OTP_PROVIDER = 'dev';
process.env.GOOGLE_CLIENT_ID = 'test-client.apps.googleusercontent.com';
process.env.ADMIN_EMAILS = 'Boss@gmail.com, boss@example.org';
process.env.AUTH_SECRET = 'test-secret';
process.env.GOOGLE_SHEETS_AUTO_UPLOAD_ENABLED = 'false';
process.env.GOVERNMENT_API_AUTO_UPLOAD_ENABLED = 'false';
process.env.RATE_LIMIT_PER_MIN = '100000';
process.env.COMMENT_LIMIT = '1000';
process.env.REPORT_LIMIT = '1000';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { app, expireStalePins, _testing } = require('../index.js');

let server, base;
const ADMIN = { 'x-admin-key': 'test-admin-key' };
const PRIVATE_FIELDS = ['voters', 'reporterId', 'photoUrl', 'photoHash', 'approvedBy', 'deleteKeyHash', 'creator', 'merges', 'photoBy', 'noteBy'];

async function call(method, path, { body, headers = {} } = {}) {
  const res = await fetch(base + path, {
    method,
    headers: { 'Content-Type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: res.status, body: json, headers: res.headers, text };
}

// Unique coordinates per test so duplicate-merging never links unrelated tests
let seq = 0;
const spot = () => { seq += 1; return { latitude: 20 + seq * 0.01, longitude: 80 + seq * 0.01 }; };
const newPin = async (extra = {}) => (await call('POST', '/api/pins', { body: { type: 'pothole', severity: 'Severe', ...spot(), ...extra } })).body.data;

async function signIn(phone) {
  const r = await call('POST', '/api/auth/otp/request', { body: { phone } });
  assert.equal(r.status, 200);
  const v = await call('POST', '/api/auth/otp/verify', { body: { phone, code: r.body.devCode } });
  assert.equal(v.status, 200);
  return { user: v.body.user, auth: { Authorization: `Bearer ${v.body.token}` } };
}

// One sign-in shared by tests that just need some user (codes are limited to 10 per hour per network)
let shared;
let adminUser;
const admin = () => (adminUser ??= signIn('+919000000099'));
const sharedUser = () => (shared ??= signIn('+919000000071'));

before(async () => {
  await new Promise(resolve => { server = app.listen(0, '127.0.0.1', resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => new Promise(resolve => server.close(resolve)));

test('health endpoint', async () => {
  const r = await call('GET', '/api/health');
  assert.equal(r.status, 200);
  assert.equal(r.body.status, 'ok');
});

test('security headers are set and x-powered-by is hidden', async () => {
  const r = await call('GET', '/api/health');
  assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(r.headers.get('x-powered-by'), null);
});

test('CORS allows the app origin and refuses unknown websites', async () => {
  const ok = await fetch(base + '/api/health', { headers: { Origin: 'http://localhost' } });
  assert.equal(ok.headers.get('access-control-allow-origin'), 'http://localhost');
  const evil = await fetch(base + '/api/health', { headers: { Origin: 'https://evil.example' } });
  assert.equal(evil.headers.get('access-control-allow-origin'), null);
});

test('report validation rejects bad type, severity and coordinates', async () => {
  assert.equal((await call('POST', '/api/pins', { body: { ...spot(), type: 'banana', severity: 'Severe' } })).status, 400);
  assert.equal((await call('POST', '/api/pins', { body: { ...spot(), type: 'pothole', severity: 'Huge' } })).status, 400);
  assert.equal((await call('POST', '/api/pins', { body: { latitude: 200, longitude: 10, type: 'pothole', severity: 'Minor' } })).status, 400);
});

test('clients cannot mark their own report verified', async () => {
  const pin = await newPin({ status: 'verified', confirmations: 50 });
  assert.equal(pin.status, 'provisional');
  assert.equal(pin.confirmations, 1);
});

test('responses never expose private fields', async () => {
  const pin = await newPin({ photoUrl: 'data:image/jpeg;base64,/9j/2Q==', deviceId: 'secret-device' });
  for (const f of PRIVATE_FIELDS) assert.ok(!(f in pin), `create leaked ${f}`);
  assert.equal(pin.hasPhoto, true);
  await call('POST', `/api/pins/${pin.id}/feedback`, { body: { latitude: pin.latitude, longitude: pin.longitude, vote: 'confirm', deviceId: 'secret-device-2' } });
  const list = await call('GET', '/api/pins');
  assert.ok(!list.text.includes('secret-device'), 'device IDs leaked in list');
  for (const p of list.body.data) for (const f of PRIVATE_FIELDS) assert.ok(!(f in p), `list leaked ${f}`);
});

test('photo is served from its own endpoint', async () => {
  const pin = await newPin({ photoUrl: 'data:image/jpeg;base64,/9j/2Q==' });
  const res = await fetch(`${base}/api/pins/${pin.id}/photo`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'image/jpeg');
  assert.equal((await fetch(`${base}/api/pins/${(await newPin()).id}/photo`)).status, 404);
});

test('reusing the same photo is rejected', async () => {
  await newPin({ photoHash: '0123456789abcdef' });
  const again = await call('POST', '/api/pins', { body: { type: 'pothole', severity: 'Minor', ...spot(), photoHash: '0123456789abcdee' } });
  assert.equal(again.status, 409);
  assert.equal(again.body.code, 'duplicate_photo');
});

test('reports within 50 m merge only when travelling the same way', async () => {
  const s = spot();
  const first = (await call('POST', '/api/pins', { body: { type: 'pothole', severity: 'Severe', ...s, heading: 90 } })).body.data;
  const same = await call('POST', '/api/pins', { body: { type: 'pothole', severity: 'Severe', latitude: s.latitude + 0.0001, longitude: s.longitude, heading: 100 } });
  assert.equal(same.body.merged, true);
  assert.equal(same.body.data.id, first.id);
  const opposite = await call('POST', '/api/pins', { body: { type: 'pothole', severity: 'Severe', latitude: s.latitude + 0.0001, longitude: s.longitude, heading: 270 } });
  assert.ok(!opposite.body.merged);
});

test('community votes: 3 confirms verify, one vote per device, 2 rejects flag', async () => {
  const pin = await newPin();
  for (const d of ['a', 'b']) await call('POST', `/api/pins/${pin.id}/feedback`, { body: { latitude: pin.latitude, longitude: pin.longitude, vote: 'confirm', deviceId: d } });
  const dup = await call('POST', `/api/pins/${pin.id}/feedback`, { body: { latitude: pin.latitude, longitude: pin.longitude, vote: 'confirm', deviceId: 'a' } });
  assert.equal(dup.status, 409);
  const third = await call('POST', `/api/pins/${pin.id}/feedback`, { body: { latitude: pin.latitude, longitude: pin.longitude, vote: 'confirm', deviceId: 'c' } });
  assert.equal(third.body.data.status, 'verified');

  const other = await newPin();
  for (const d of ['x', 'y']) await call('POST', `/api/pins/${other.id}/feedback`, { body: { latitude: other.latitude, longitude: other.longitude, vote: 'reject', deviceId: d } });
  const list = (await call('GET', '/api/pins')).body.data;
  assert.equal(list.find(p => p.id === other.id).status, 'flagged');
});

test('unknown pin IDs return 404 instead of touching another pin', async () => {
  assert.equal((await call('POST', '/api/pins/no-such-pin/feedback', { body: { vote: 'confirm', deviceId: 'z' } })).status, 404);
  assert.equal((await call('PATCH', '/api/pins/no-such-pin/civic', { body: { civicStatus: 'resolved' }, headers: ADMIN })).status, 404);
});

test('pin list supports bounding box and limit', async () => {
  const pin = await newPin();
  const near = await call('GET', `/api/pins?lat=${pin.latitude}&lng=${pin.longitude}&radius=1`);
  assert.ok(near.body.data.some(p => p.id === pin.id));
  const far = await call('GET', '/api/pins?lat=-40&lng=-70&radius=1');
  assert.equal(far.body.count, 0);
  assert.equal((await call('GET', '/api/pins?limit=1')).body.count, 1);
});

test('admin routes need an admin', async () => {
  const pin = await newPin();
  const routes = [['PATCH', `/api/pins/${pin.id}/approve`], ['GET', '/api/export/csv'], ['GET', '/api/stats'], ['PATCH', `/api/pins/${pin.id}/civic`]];
  for (const [m, path] of routes) {
    assert.equal((await call(m, path, { body: m === 'GET' ? undefined : { civicStatus: 'resolved' } })).status, 401, `${m} ${path}`);
  }
  const citizen = await signIn('+919000000011');
  assert.equal((await call('GET', '/api/export/csv', { headers: citizen.auth })).status, 403);
});

test('civic workflow: approve, resolve, reject, validation', async () => {
  const pin = await newPin();
  const approved = await call('PATCH', `/api/pins/${pin.id}/approve`, { headers: ADMIN });
  assert.equal(approved.body.data.status, 'verified');
  assert.equal(approved.body.data.civicStatus, 'dispatched');
  assert.equal(approved.body.data.confirmations, 1, 'approve must not invent confirmations');

  const resolved = await call('PATCH', `/api/pins/${pin.id}/civic`, { headers: ADMIN, body: { civicStatus: 'resolved', note: 'patched' } });
  assert.equal(resolved.body.data.status, 'resolved');
  assert.equal(resolved.body.data.civicNote, 'patched');

  const rejected = await call('PATCH', `/api/pins/${(await newPin()).id}/civic`, { headers: ADMIN, body: { civicStatus: 'rejected' } });
  assert.equal(rejected.body.data.status, 'flagged');

  assert.equal((await call('PATCH', `/api/pins/${pin.id}/civic`, { headers: ADMIN, body: { civicStatus: 'bogus' } })).status, 400);
});

test('AI triage reports honestly when no AI service is reachable', async () => {
  process.env.LLM_API_URL = 'http://127.0.0.1:9/v1/chat/completions';
  const r = await call('POST', `/api/pins/${(await newPin()).id}/ai-analyze`, { headers: ADMIN });
  assert.equal(r.status, 503);
  assert.equal(r.body.success, false);
});

test('OTP sign-in: wrong code fails, right code signs in, admins get the admin role', async () => {
  const req = await call('POST', '/api/auth/otp/request', { body: { phone: '+919000000012' } });
  assert.match(req.body.devCode, /^\d{6}$/);
  const wrongCode = req.body.devCode === '000000' ? '111111' : '000000';
  assert.equal((await call('POST', '/api/auth/otp/verify', { body: { phone: '+919000000012', code: wrongCode } })).status, 401);
  const ok = await call('POST', '/api/auth/otp/verify', { body: { phone: '+919000000012', code: req.body.devCode } });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.user.role, 'citizen');
  assert.ok(!JSON.stringify(ok.body.user).includes('9000000012'), 'full phone number must not be returned');

  const admin = await signIn('+919000000099');
  assert.equal(admin.user.role, 'admin');
  assert.equal((await call('GET', '/api/auth/me', { headers: { Authorization: 'Bearer forged.token' } })).status, 401);
});

// Tokens signed with our own key, which stands in for Google's
const crypto = require('node:crypto');
const keys = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const part = o => Buffer.from(JSON.stringify(o)).toString('base64url');
function googleToken(claims, key = keys.privateKey) {
  const now = Math.floor(Date.now() / 1000);
  const body = `${part({ alg: 'RS256', kid: 'k1' })}.${part({ iss: 'https://accounts.google.com', aud: process.env.GOOGLE_CLIENT_ID, iat: now, exp: now + 3600, email_verified: true, ...claims })}`;
  return `${body}.${crypto.sign('RSA-SHA256', Buffer.from(body), key).toString('base64url')}`;
}
require('../services/googleAuth')._client.getFederatedSignonCertsAsync = async () => ({ certs: { k1: keys.publicKey.export({ type: 'spki', format: 'pem' }) } });
const google = (claims, key) => call('POST', '/api/auth/google', { body: { idToken: googleToken(claims, key) } });

test('Google sign-in accepts only tokens Google made for this app', async () => {
  const me = { sub: '111', email: 'Asha.Rao@gmail.com', name: 'Asha Rao' };
  const other = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey;
  const past = Math.floor(Date.now() / 1000) - 7200;
  const unsigned = `${part({ alg: 'none' })}.${part({ ...me, aud: process.env.GOOGLE_CLIENT_ID })}.`;
  for (const [what, status] of [['other key', (await google(me, other)).status], ['other app', (await google({ ...me, aud: 'x.apps.googleusercontent.com' })).status],
    ['other issuer', (await google({ ...me, iss: 'https://evil.example' })).status], ['expired', (await google({ ...me, iat: past, exp: past + 60 })).status],
    ['unconfirmed e-mail', (await google({ ...me, email_verified: false })).status], ['unsigned', (await call('POST', '/api/auth/google', { body: { idToken: unsigned } })).status]]) assert.equal(status, 401, what);
  assert.equal((await call('POST', '/api/auth/google', { body: { idToken: { $ne: 1 } } })).status, 400);

  const ok = await google(me);
  assert.equal(ok.status, 200);
  assert.equal(ok.body.user.role, 'citizen');
  assert.equal(ok.body.user.phoneMasked, 'as***@gmail.com');
  assert.ok(!ok.text.includes('asha.rao'), 'the full address is not returned');
  assert.equal((await google(me)).body.user.sub, ok.body.user.sub);
  const cfg = (await call('GET', '/api/auth/config')).body;
  assert.deepEqual([cfg.google, cfg.phone], [process.env.GOOGLE_CLIENT_ID, true]);
});

test('ADMIN_EMAILS makes admins, but only of addresses Google vouches for', async () => {
  assert.equal((await google({ sub: '201', email: 'boss@gmail.com' })).body.user.role, 'admin');
  assert.equal((await google({ sub: '202', email: 'boss@example.org' })).body.user.role, 'citizen');
  assert.equal((await google({ sub: '203', email: 'boss@example.org', hd: 'example.org' })).body.user.role, 'admin');
});

test('the users list links an address to its activity, for admins only, and account deletion removes it', async () => {
  const s = (await google({ sub: '301', email: 'ravi@gmail.com', name: 'Ravi' })).body;
  const auth = { Authorization: `Bearer ${s.token}` };
  const pin = await call('POST', '/api/pins', { headers: auth, body: { type: 'pothole', severity: 'Severe', ...spot() } });
  await call('POST', `/api/pins/${pin.body.data.id}/comments`, { headers: auth, body: { text: 'Deep' } });
  assert.equal((await call('GET', '/api/users')).status, 401);
  assert.equal((await call('GET', '/api/users', { headers: auth })).status, 403);
  const find = async () => (await call('GET', '/api/users?limit=200', { headers: ADMIN })).body.data.find(u => u.email === 'ravi@gmail.com');
  const row = await find();
  assert.deepEqual([row.id, row.name, row.role, row.signIns, row.reports, row.comments, row.trips], [s.user.sub, 'Ravi', 'citizen', 1, 1, 1, 0]);
  assert.ok(!(await call('GET', '/api/pins')).text.includes('ravi@'), 'addresses never reach the public list');
  assert.equal((await call('DELETE', '/api/auth/me', { headers: auth })).status, 200);
  assert.equal(await find(), undefined);
});

test('OTP resend is throttled', async () => {
  assert.equal((await call('POST', '/api/auth/otp/request', { body: { phone: '+919000000013' } })).status, 200);
  assert.equal((await call('POST', '/api/auth/otp/request', { body: { phone: '+919000000013' } })).status, 429);
});

test('trips are private to their owner and removed on account deletion', async () => {
  const me = await signIn('+919000000014');
  const save = await call('POST', '/api/trips', { headers: me.auth, body: { id: 'trip-1', deviceId: 'dev-1', distanceM: 1200, points: [{ t: 1, lat: 17, lng: 78 }] } });
  assert.equal(save.status, 201);
  assert.equal((await call('GET', '/api/trips', { headers: me.auth })).body.data.length, 1);
  const stranger = await signIn('+919000000015');
  assert.equal((await call('GET', '/api/trips', { headers: stranger.auth })).body.data.length, 0);

  assert.equal((await call('DELETE', '/api/auth/me')).status, 401);
  const del = await call('DELETE', '/api/auth/me', { headers: me.auth });
  assert.equal(del.body.deleted.trips, 1);
  assert.equal((await call('GET', '/api/trips', { headers: me.auth })).body.data.length, 0);
});

test('unconfirmed reports fade after 7 days, verified ones do not', async () => {
  const stale = await newPin();
  const verified = await newPin();
  await call('PATCH', `/api/pins/${verified.id}/approve`, { headers: ADMIN });
  assert.ok(_testing.agePin(stale.id, 8));
  assert.ok(_testing.agePin(verified.id, 8));
  await expireStalePins();
  const list = (await call('GET', '/api/pins?limit=2000')).body.data;
  assert.equal(list.find(p => p.id === stale.id).status, 'faded');
  assert.equal(list.find(p => p.id === verified.id).status, 'verified');
});

test('app error reports are stored, grouped, scrubbed and admin-only to read', async () => {
  const body = { message: 'Boom at 17.440081,78.348915 https://x.test/a?token=secret', stack: 'Error: Boom\n    at foo (app.js:1:2)', kind: 'error', screen: 'map' };
  assert.equal((await call('POST', '/api/client-errors', { body })).status, 202);
  assert.equal((await call('POST', '/api/client-errors', { body })).status, 202);
  assert.equal((await call('POST', '/api/client-errors', { body: {} })).status, 400);
  assert.equal((await call('GET', '/api/client-errors')).status, 401);
  const list = (await call('GET', '/api/client-errors', { headers: ADMIN })).body.data;
  const e = list.find(x => x.message.startsWith('Boom'));
  assert.equal(e.count, 2, 'same bug is grouped');
  assert.ok(!e.message.includes('17.440081') && !e.message.includes('token=secret'), 'coordinates and query strings are scrubbed');
});

const createRaw = async (extra = {}, headers = {}) => (await call('POST', '/api/pins', { headers, body: { type: 'pothole', severity: 'Severe', ...spot(), ...extra } })).body;

test('a guest can delete their own report with its key, once', async () => {
  const { data, deleteKey } = await createRaw({ photoUrl: 'data:image/jpeg;base64,/9j/2Q==' });
  assert.match(deleteKey, /^[0-9a-f]{48}$/);
  const r = await call('DELETE', `/api/pins/${data.id}`, { body: { deleteKey } });
  assert.equal(r.status, 200);
  assert.equal(r.body.deleted, true);
  assert.ok(!(await call('GET', '/api/pins')).body.data.some(p => p.id === data.id));
  assert.equal((await call('GET', `/api/pins/${data.id}/photo`)).status, 404);
  assert.equal((await call('DELETE', `/api/pins/${data.id}`, { body: { deleteKey } })).status, 404);
});

test('nobody else can delete a report', async () => {
  const a = await createRaw({ reporterId: 'someone' });
  const b = await createRaw();
  for (const body of [undefined, {}, { deleteKey: '' }, { deleteKey: b.deleteKey }, { deleteKey: { $ne: null } }, { deleteKey: 'f'.repeat(48) }]) {
    assert.equal((await call('DELETE', `/api/pins/${a.data.id}`, { body })).status, 403);
  }
  const { auth } = await sharedUser();
  assert.equal((await call('DELETE', `/api/pins/${a.data.id}`, { headers: auth, body: {} })).status, 403);
  assert.ok((await call('GET', '/api/pins')).body.data.some(p => p.id === a.data.id));
});

test('delete keys never appear in lists, and unknown phones get none when merging', async () => {
  const at = spot();
  const a = await createRaw(at);
  const merged = await createRaw(at);
  assert.equal(merged.merged, true);
  assert.equal(merged.deleteKey, undefined);
  const list = await call('GET', '/api/pins');
  assert.ok(!list.text.includes(a.deleteKey) && !list.text.includes('deleteKeyHash'));
});

test('a signed-in reporter can delete without the key', async () => {
  const { auth } = await sharedUser();
  const { data } = await createRaw({}, auth);
  const r = await call('DELETE', `/api/pins/${data.id}`, { headers: auth, body: {} });
  assert.equal(r.body.deleted, true);
});

test('a hazard others confirmed stays, without the reporter\'s photo and note', async () => {
  const { data, deleteKey } = await createRaw({ photoUrl: 'data:image/jpeg;base64,/9j/2Q==', description: 'outside my house' });
  await call('POST', `/api/pins/${data.id}/feedback`, { body: { latitude: data.latitude, longitude: data.longitude, vote: 'confirm', deviceId: 'other-phone' } });
  const r = await call('DELETE', `/api/pins/${data.id}`, { body: { deleteKey } });
  assert.equal(r.body.deleted, false);
  const kept = (await call('GET', '/api/pins')).body.data.find(p => p.id === data.id);
  assert.equal(kept.hasPhoto, false);
  assert.equal(kept.description, '');
  assert.equal((await call('GET', `/api/pins/${data.id}/photo`)).status, 404);
  assert.equal((await call('DELETE', `/api/pins/${data.id}`, { body: { deleteKey } })).status, 403);
});

test('a report resent after a lost answer is not counted twice', async () => {
  const deleteKey = 'ab'.repeat(24);
  const body = { type: 'pothole', severity: 'Minor', ...spot(), deleteKey };
  const first = await call('POST', '/api/pins', { body });
  const again = await call('POST', '/api/pins', { body });
  assert.equal(first.status, 201);
  assert.equal(first.body.deleteKey, deleteKey);
  assert.equal(again.status, 200);
  assert.equal(again.body.repeated, true);
  assert.equal(again.body.data.id, first.body.data.id);
  assert.equal(again.body.data.reportCount, 1);
  assert.equal((await call('DELETE', `/api/pins/${first.body.data.id}`, { body: { deleteKey } })).body.deleted, true);
});

test('malformed client keys are replaced by a server key', async () => {
  const { auth } = await sharedUser(); // own rate-limit bucket: guests share 30 reports per 10 min
  for (const bad of ['short', { $ne: null }, 'Z'.repeat(48)]) {
    const r = await createRaw({ deleteKey: bad }, auth);
    assert.match(r.deleteKey, /^[0-9a-f]{48}$/);
  }
});

test('the public live feed never reveals the reporting device ID', async () => {
  const { auth } = await sharedUser();
  const ctl = new AbortController();
  const stream = await fetch(base + '/api/events', { signal: ctl.signal });
  const reader = stream.body.getReader();
  let text = '';
  const until = async s => { while (!text.includes(s)) text += Buffer.from((await reader.read()).value).toString(); };
  await until('connected');
  await createRaw({ deviceId: 'dev-secret-device-id' }, auth);
  await until('hazard_detected');
  await until('"source":{"salt"');
  ctl.abort();
  assert.ok(!text.includes('dev-secret-device-id'));
  const { salt, hash } = JSON.parse(text.split('event: hazard_detected\ndata: ')[1].split('\n')[0]).source;
  assert.equal(require('node:crypto').createHash('sha256').update(salt + 'dev-secret-device-id').digest('hex'), hash);
});

test('a device ID does not open trips of a signed-in user, and shared IDs open nothing', async () => {
  const { auth } = await sharedUser();
  const deviceId = 'dev-0123456789abcdef';
  await call('POST', '/api/trips', { headers: auth, body: { id: 'mine', deviceId } });
  await call('POST', '/api/trips', { body: { id: 'guest', deviceId } });
  await call('POST', '/api/trips', { body: { id: 'nobody' } });
  const guest = (await call('GET', `/api/trips?deviceId=${deviceId}`)).body.data.map(t => t.tripId);
  assert.deepEqual(guest, ['guest']);
  assert.equal((await call('GET', `/api/trips/mine?deviceId=${deviceId}`)).status, 404);
  for (const q of ['', '?deviceId=unknown', '?deviceId=dev-anonymous']) assert.deepEqual((await call('GET', '/api/trips' + q)).body.data, []);
});

test('guests can delete their own movement logs and nobody else\'s', async () => {
  const { auth } = await sharedUser();
  const mine = 'dev-guest-aaaaaaaa', other = 'dev-guest-bbbbbbbb';
  const ids = async (deviceId, headers) => (await call('GET', `/api/trips?deviceId=${deviceId}`, { headers })).body.data.map(t => t.tripId);
  await call('POST', '/api/trips', { body: { id: 'g1', deviceId: mine } });
  await call('POST', '/api/trips', { body: { id: 'g2', deviceId: mine } });
  await call('POST', '/api/trips', { body: { id: 'o1', deviceId: other } });
  await call('POST', '/api/trips', { headers: auth, body: { id: 'u1', deviceId: mine } });

  for (const body of [undefined, {}, { deviceId: 'unknown' }, { deviceId: 'dev-anonymous' }, { deviceId: { $ne: null } }]) {
    assert.equal((await call('DELETE', '/api/trips', { body })).status, 400);
  }
  assert.equal((await call('DELETE', '/api/trips', { body: { deviceId: mine } })).body.deleted, 2);
  assert.deepEqual(await ids(mine), []);
  assert.deepEqual(await ids(other), ['o1']);
  assert.ok((await ids(mine, auth)).includes('u1'), 'a guest must not delete a signed-in user\'s logs');

  // Signed in: both the account's logs and this phone's earlier guest logs
  await call('POST', '/api/trips', { body: { id: 'g3', deviceId: mine } });
  await call('DELETE', '/api/trips', { headers: auth, body: { deviceId: mine } });
  assert.deepEqual(await ids(mine), []);
  assert.deepEqual(await ids(mine, auth), []);
  assert.deepEqual(await ids(other), ['o1']);
});

const vote = (pin, deviceId, v = 'confirm', at = pin) => call('POST', `/api/pins/${pin.id}/feedback`, { body: { vote: v, deviceId, latitude: at.latitude, longitude: at.longitude } });

test('only people near the hazard can vote', async () => {
  const pin = await createRaw({}, (await sharedUser()).auth).then(r => r.data);
  assert.equal((await vote(pin, 'v-far', 'confirm', { latitude: pin.latitude + 0.01, longitude: pin.longitude })).body.code, 'too_far');
  assert.equal((await call('POST', `/api/pins/${pin.id}/feedback`, { body: { vote: 'confirm', deviceId: 'v-none' } })).status, 403);
  assert.equal((await vote(pin, 'v-near')).status, 200);
});

test('a faded hazard comes back when someone sees it again and then stays', async () => {
  const pin = await createRaw({}, (await sharedUser()).auth).then(r => r.data);
  _testing.agePin(pin.id, 8);
  await expireStalePins();
  assert.equal((await call('GET', '/api/pins')).body.data.find(p => p.id === pin.id).status, 'faded');
  assert.equal((await vote(pin, 'v-again')).body.data.status, 'provisional');
  await expireStalePins();
  assert.equal((await call('GET', '/api/pins')).body.data.find(p => p.id === pin.id).status, 'provisional');
});

test('two people flagging a photo hide it; an admin can restore or remove it', async () => {
  const { auth } = await sharedUser();
  const pin = (await createRaw({ photoUrl: 'data:image/jpeg;base64,/9j/2Q==', description: 'rude' }, auth)).data;
  const flag = d => call('POST', `/api/pins/${pin.id}/flag`, { body: { deviceId: d } });
  await flag('f1'); await flag('f1');
  assert.equal((await call('GET', `/api/pins/${pin.id}/photo`)).status, 200, 'one person cannot hide it');
  assert.equal((await flag('f2')).body.hidden, true);
  assert.equal((await call('GET', `/api/pins/${pin.id}/photo`)).status, 404);
  const listed = (await call('GET', '/api/pins')).body.data.find(p => p.id === pin.id);
  assert.equal(listed.description, ''); assert.equal(listed.hasPhoto, false); assert.equal(listed.flaggers, undefined);
  assert.equal((await call('PATCH', `/api/pins/${pin.id}/content`, { body: { action: 'keep' } })).status, 401);
  await call('PATCH', `/api/pins/${pin.id}/content`, { headers: ADMIN, body: { action: 'keep' } });
  assert.equal((await call('GET', `/api/pins/${pin.id}/photo`)).status, 200);
  await flag('f3'); await flag('f4');
  assert.equal((await call('GET', `/api/pins/${pin.id}/photo`)).status, 200, 'a reviewed photo stays');
  await call('PATCH', `/api/pins/${pin.id}/content`, { headers: ADMIN, body: { action: 'remove' } });
  assert.equal((await call('GET', `/api/pins/${pin.id}/photo`)).status, 404);
});

test('reports cannot carry HTML or non-image photos', async () => {
  const { auth } = await sharedUser();
  const r = await createRaw({ address: '<img src=x onerror=alert(1)>', source: '<b>' }, auth);
  assert.ok(!/[<>]/.test(r.data.address + r.data.source));
  for (const photoUrl of ['https://evil.example/x.jpg', 'data:text/html;base64,PGI+', 'data:image/svg+xml;base64,PHN2Zz4=', { a: 1 }]) {
    assert.equal((await call('POST', '/api/pins', { headers: auth, body: { type: 'pothole', severity: 'Minor', ...spot(), photoUrl } })).status, 400);
  }
});

test('the public PDF report never names the reporter or claims to be official', async () => {
  const { auth, user } = await sharedUser();
  const { data } = await createRaw({}, auth);
  const res = await fetch(`${base}/api/pins/${data.id}/report`);
  assert.equal(res.headers.get('content-type'), 'application/pdf');
  assert.ok((await res.arrayBuffer()).byteLength > 800);
  const { reportPdfBuffer } = require('../services/reportPdf');
  const src = require('fs').readFileSync(require.resolve('../services/reportPdf'), 'utf8');
  assert.ok(!/reporterId|GHMC|Municipal Corporation/.test(src));
  assert.ok((await reportPdfBuffer({ ...data, reporterId: user.sub })).length > 800);
});

test('a running trip can send only its new points', async () => {
  const deviceId = 'dev-append-000001', id = 'trip-append';
  const pts = (a, b) => Array.from({ length: b - a }, (_, i) => ({ t: a + i, lat: 17, lng: 78 }));
  const get = async () => (await call('GET', `/api/trips/${id}?deviceId=${deviceId}`)).body.data;
  await call('POST', '/api/trips', { body: { id, deviceId, points: pts(0, 3) } });
  assert.equal((await call('POST', '/api/trips', { body: { id, deviceId, distanceM: 50, fromIndex: 3, points: pts(3, 5) } })).status, 200);
  assert.deepEqual((await get()).points.map(p => p.t), [0, 1, 2, 3, 4]);
  assert.equal((await get()).distanceM, 50);
  const lost = await call('POST', '/api/trips', { body: { id, deviceId, fromIndex: 9, points: pts(9, 10) } });
  assert.equal(lost.body.code, 'resend');
  assert.equal((await get()).points.length, 5);
});

test('large lists are compressed, the live feed is not', async () => {
  const list = await fetch(base + '/api/pins', { headers: { 'Accept-Encoding': 'gzip' } });
  assert.equal(list.headers.get('content-encoding'), 'gzip');
  const ctl = new AbortController();
  const feed = await fetch(base + '/api/events', { headers: { 'Accept-Encoding': 'gzip' }, signal: ctl.signal });
  assert.equal(feed.headers.get('content-encoding'), null);
  ctl.abort();
});

// ---- Comments ----
const phone = n => `dev-comment-phone-${n}`;
const say = (pin, n, text, headers) => call('POST', `/api/pins/${pin.id}/comments`, { body: { text, deviceId: phone(n) }, headers });
// Reported by a signed-in user, who has their own report allowance
const makePin = async () => (await call('POST', '/api/pins', { body: { type: 'pothole', severity: 'Minor', ...spot() }, headers: (await admin()).auth })).body;
const read = async (pin, n, headers = {}) => (await call('GET', `/api/pins/${pin.id}/comments`, { headers: { 'x-device-id': phone(n), ...headers } })).body.data;
const pinNow = async pin => (await call('GET', '/api/pins')).body.data.find(p => p.id === pin.id);

test('comments: anyone reads them, only the writer sees them as theirs, nobody sees who wrote them', async () => {
  const pin = (await makePin()).data;
  const sent = await say(pin, 1, '  Very <b>deep</b> after\nthe rain ');
  assert.equal(sent.status, 201);
  assert.equal(sent.body.data.text, 'Very b deep /b after the rain');
  assert.equal((await say(pin, 1, 'Very <b>deep</b> after the rain')).status, 200); // resent, not doubled
  assert.deepEqual((await read(pin, 1)).map(c => c.mine), [true]);
  const [seen] = await read(pin, 2);
  assert.deepEqual(Object.keys(seen).sort(), ['createdAt', 'id', 'mine', 'official', 'pinId', 'text']);
  assert.equal(seen.mine, false);
  assert.equal((await pinNow(pin)).commentCount, 1);
  const one = (await call('GET', `/api/pins/${pin.id}`)).body.data;
  assert.equal(one.commentCount, 1);
  PRIVATE_FIELDS.forEach(f => assert.ok(!(f in one), f));
  assert.equal((await call('GET', '/api/pins/nope')).status, 404);
  assert.equal((await call('DELETE', `/api/comments/${seen.id}`, { body: { deviceId: phone(2) } })).status, 403);
  assert.equal((await call('DELETE', `/api/comments/${seen.id}`, { body: { deviceId: phone(1) } })).status, 200);
  assert.equal((await pinNow(pin)).commentCount, 0);
});

test('comments: rules for the text', () => {
  const { cleanText } = require('../services/comments');
  for (const bad of ['', '   ', 'x'.repeat(301), 'see http://spam.example', 'buy at shop.com', 'mail me@site.org', 'call 98765 43210', 'फ़ोन ९८७६५४३२१०']) assert.ok(cleanText(bad).error, bad);
  for (const good of ['గుంత చాలా లోతుగా ఉంది', 'बहुत गहरा गड्ढा', 'Repaired on 22-12-2026', 'Big hole.in front of the school', '3 bikes fell here']) assert.ok(cleanText(good).text, good);
  assert.equal(cleanText('ర\u200dహ').text, 'ర\u200dహ'); // joiners belong to the script
});

test('comments: two complaints hide one, an admin brings it back or removes it', async () => {
  const pin = (await makePin()).data, { body: { data: c } } = await say(pin, 3, 'Rude words');
  const flag = (n, extra) => call('POST', `/api/comments/${c.id}/flag`, { body: { deviceId: phone(n), ...extra } });
  assert.equal((await flag(3)).status, 400); // own comment
  assert.equal((await flag(4)).body.hidden, false);
  assert.equal((await flag(4)).body.hidden, false); // the same person counts once
  assert.equal((await flag(5)).body.hidden, true);
  assert.equal((await read(pin, 6)).length, 0);
  const now = await pinNow(pin);
  assert.deepEqual([now.commentCount, now.commentFlags], [0, 1]);
  const { auth } = await admin();
  assert.deepEqual((await read(pin, 6, auth)).map(x => [x.flags, x.hidden]), [[2, true]]);
  assert.equal((await call('PATCH', `/api/comments/${c.id}`, { body: { action: 'keep' } })).status, 401);
  await call('PATCH', `/api/comments/${c.id}`, { body: { action: 'keep' }, headers: ADMIN });
  assert.equal((await flag(4)).body.hidden, false);
  assert.equal((await flag(5)).body.hidden, false); // already checked
  assert.equal((await read(pin, 6)).length, 1);
  await call('PATCH', `/api/comments/${c.id}`, { body: { action: 'remove' }, headers: ADMIN });
  assert.equal((await read(pin, 6)).length, 0);
});

test('comments: blocking hides everything that person writes, only for the one who asked', async () => {
  const a = (await makePin()).data, b = (await makePin()).data;
  const { body: { data: c } } = await say(a, 7, 'First');
  await say(b, 7, 'Second');
  await call('POST', `/api/comments/${c.id}/flag`, { body: { deviceId: phone(8), block: true } });
  assert.equal((await read(b, 8)).length, 0);
  assert.equal((await read(b, 9)).length, 1);
});

test('comments go with the deleted report and with the deleted account', async () => {
  const { auth } = await sharedUser();
  const made = await makePin(), pin = made.data, other = (await makePin()).data;
  await say(pin, 1, 'Soon gone');
  await say(other, 1, 'From an account', auth);
  assert.equal((await read(other, 1)).length, 1);
  await call('DELETE', `/api/pins/${pin.id}`, { body: { deleteKey: made.deleteKey } });
  assert.equal((await read(pin, 1)).length, 0);
  assert.equal((await call('DELETE', '/api/auth/me', { headers: auth })).body.deleted.comments, 1);
  assert.equal((await read(other, 1)).length, 0);
  assert.equal((await pinNow(other)).commentCount, 0);
});

test('updates: comments by others, confirmation and repair, each told once', async () => {
  const pin = (await makePin()).data;
  const ask = since => call('POST', '/api/updates', { body: { ids: [pin.id, 'nope', { $gt: '' }], since, deviceId: phone(10) } }).then(r => r.body);
  const first = await ask(undefined);
  assert.deepEqual(first.data, []);
  await new Promise(r => setTimeout(r, 5));
  await say(pin, 10, 'My own words');
  assert.deepEqual((await ask(first.now)).data, []);
  await say(pin, 11, 'Still there');
  await call('PATCH', `/api/pins/${pin.id}/approve`, { headers: ADMIN });
  const second = await ask(first.now);
  assert.deepEqual(second.data.map(u => u.kind).sort(), ['comment', 'verified']);
  assert.equal(second.data.find(u => u.kind === 'comment').text, 'Still there');
  await new Promise(r => setTimeout(r, 5));
  assert.deepEqual((await ask(second.now)).data, []);
  await call('PATCH', `/api/pins/${pin.id}/civic`, { headers: ADMIN, body: { civicStatus: 'resolved' } });
  assert.deepEqual((await ask(second.now)).data.map(u => u.kind), ['repaired']);
});

// ---- Several people report the same hazard ----
const PNG = 'data:image/png;base64,iVBORw0KGgo=';
const reportAt = async (at, n, extra = {}) => (await call('POST', '/api/pins', { body: { type: 'pothole', severity: 'Minor', source: 'vehicle_sensor', deviceId: `dev-merge-${n}`, ...at, ...extra } })).body;

test('other phones reporting a hazard confirm it; worst severity, photo and note are kept', async () => {
  const at = spot(), first = await reportAt(at, 1, { description: 'Detected by phone sensors (1.2 g)' });
  assert.equal(first.data.confirmations, 1);
  const again = await reportAt(at, 1);
  assert.deepEqual([again.data.confirmations, again.data.reportCount, again.deleteKey], [1, 1, undefined]); // same phone
  const second = await reportAt(at, 2, { severity: 'Critical', source: 'camera_citizen', photoUrl: PNG, description: 'Two feet wide' });
  assert.match(second.deleteKey, /^[0-9a-f]{48}$/);
  const { confirmations, reportCount, severity, severityLevel, hasPhoto, description, source, status } = second.data;
  assert.deepEqual({ confirmations, reportCount, severity, severityLevel, hasPhoto, description, source, status },
    { confirmations: 2, reportCount: 2, severity: 'Critical', severityLevel: 4, hasPhoto: true, description: 'Two feet wide', source: 'camera_citizen', status: 'provisional' });
  const third = await reportAt(at, 3, { photoUrl: PNG, description: 'Another note' });
  assert.deepEqual([third.data.status, third.data.severity, third.data.description], ['verified', 'Critical', 'Two feet wide']);
  PRIVATE_FIELDS.forEach(f => assert.ok(!(f in third.data), f));
  // Reporting was the confirmation; voting too would count the same person twice
  const vote = n => call('POST', `/api/pins/${first.data.id}/feedback`, { body: { ...at, vote: 'confirm', deviceId: `dev-merge-${n}` } });
  assert.deepEqual([(await vote(1)).status, (await vote(2)).status, (await vote(4)).status], [409, 409, 200]);
});

test('each person can take back only their own part of a shared report', async () => {
  const at = spot(), a = await reportAt(at, 1, { description: 'First note' }), b = await reportAt(at, 2, { photoUrl: PNG }), c = await reportAt(at, 3);
  const del = deleteKey => call('DELETE', `/api/pins/${a.data.id}`, { body: { deleteKey } }).then(r => r.body);
  assert.equal(c.data.status, 'verified');
  const own = await del(a.deleteKey);
  assert.deepEqual([own.deleted, own.data.description, own.data.hasPhoto, own.data.confirmations, own.data.status], [false, '', true, 2, 'provisional']); // the photo is b's
  const photo = await del(b.deleteKey);
  assert.deepEqual([photo.deleted, photo.data.hasPhoto, photo.data.confirmations, photo.data.reportCount], [false, false, 1, 1]);
  assert.equal((await del(b.deleteKey)).success, false);
  assert.equal((await del(c.deleteKey)).deleted, true); // nobody is left
});

test('a merged report resent after a lost answer changes nothing', async () => {
  const at = spot(), deleteKey = 'cd'.repeat(24);
  await reportAt(at, 1);
  const one = await reportAt(at, 2, { deleteKey }), two = await reportAt(at, 2, { deleteKey });
  assert.equal(one.deleteKey, deleteKey);
  assert.deepEqual([two.repeated, two.data.confirmations, two.data.reportCount], [true, 2, 2]);
});

test('a voter who adds a photo can delete it, and hidden content is never brought back', async () => {
  const at = spot(), a = await reportAt(at, 1);
  await call('POST', `/api/pins/${a.data.id}/feedback`, { body: { ...at, vote: 'confirm', deviceId: 'dev-merge-2' } });
  const b = await reportAt(at, 2, { photoUrl: PNG });
  assert.deepEqual([b.data.confirmations, b.data.hasPhoto], [2, true]);
  for (const d of ['x1', 'x2']) await call('POST', `/api/pins/${a.data.id}/flag`, { body: { deviceId: d } });
  const c = await reportAt(at, 3, { photoUrl: PNG, description: 'New' });
  assert.deepEqual([c.data.hasPhoto, c.data.contentHidden, c.data.description], [false, true, '']);
  const gone = (await call('DELETE', `/api/pins/${a.data.id}`, { body: { deleteKey: b.deleteKey } })).body;
  assert.equal(gone.data.confirmations, 3 - 0); // their vote was separate and stays
  assert.equal((await call('GET', `/api/pins/${a.data.id}/photo`, { headers: ADMIN })).status, 404);
});

test('severity level always follows the severity name', async () => {
  assert.equal((await reportAt(spot(), 1, { severity: 'Moderate', severityLevel: 99 })).data.severityLevel, 2);
});

test('verified hazards fade 90 days after anybody last saw them', async () => {
  const seen = async (days, then) => {
    const at = spot(), pin = (await reportAt(at, 1)).data;
    await call('PATCH', `/api/pins/${pin.id}/approve`, { headers: ADMIN });
    _testing.agePin(pin.id, days);
    if (then) await then(at);
    await expireStalePins();
    return (await call('GET', `/api/pins/${pin.id}`)).body.data.status;
  };
  assert.equal(await seen(80), 'verified');
  assert.equal(await seen(91), 'faded');
  assert.equal(await seen(91, at => reportAt(at, 1)), 'verified'); // the same phone still feels it
});

test('people who voted before can answer again after a month without news', async () => {
  const at = spot(), pin = (await reportAt(at, 1)).data;
  const vote = (n, v) => call('POST', `/api/pins/${pin.id}/feedback`, { body: { ...at, vote: v, deviceId: `dev-merge-${n}` } });
  await vote(2, 'confirm'); await vote(3, 'confirm');
  assert.equal((await vote(2, 'confirm')).body.code, 'already_voted');
  _testing.agePin(pin.id, 61);
  const yes = (await vote(2, 'confirm')).body.data;
  assert.deepEqual([yes.confirmations, yes.status, Date.now() - Date.parse(yes.lastConfirmedAt) < 5000], [3, 'verified', true]);
  assert.equal((await vote(3, 'reject')).body.code, 'already_voted'); // just renewed
  _testing.agePin(pin.id, 61);
  const no = (await vote(3, 'reject')).body.data;
  assert.deepEqual([no.confirmations, no.rejections], [2, 1]);
  assert.ok(!('rechecks' in no));
  assert.equal((await vote(3, 'reject')).body.code, 'already_voted'); // once
  assert.equal((await vote(2, 'reject')).body.data.status, 'flagged');
});

test('a direction is shown only when the reporter was driving', async () => {
  const heading = async speed => (await reportAt(spot(), 1, { heading: 298, speed })).data.heading;
  assert.deepEqual([await heading(0), await heading(undefined), await heading(30)], [null, null, 298]);
});

// ---- Road department ----
const http = require('node:http');
async function withCity(answer, run) {
  const got = [];
  const city = http.createServer((q, r) => { const c = []; q.on('data', d => c.push(d)); q.on('end', () => { got.push({ headers: q.headers, body: Buffer.concat(c) }); const [status, body, headers] = answer(got.length); setTimeout(() => { r.writeHead(status, headers); r.end(body); }, 30); }); });
  await new Promise(ok => city.listen(0, '127.0.0.1', ok));
  Object.assign(process.env, { GOVERNMENT_API_AUTO_UPLOAD_ENABLED: 'true', GOVERNMENT_API_URL: `http://127.0.0.1:${city.address().port}/reports`, GOVERNMENT_API_KEY: 'city-key' });
  try { await run(got); } finally { process.env.GOVERNMENT_API_AUTO_UPLOAD_ENABLED = 'false'; await new Promise(ok => city.close(ok)); }
}
const approve = async () => { const { data } = await makePin(); await call('PATCH', `/api/pins/${data.id}/approve`, { headers: ADMIN }); return data; };
const asAdmin = async pin => (await call('GET', '/api/pins', { headers: (await admin()).auth })).body.data.find(p => p.id === pin.id).cityUpload;
const until = async check => { for (let i = 0; i < 100; i++) { const v = await check(); if (v) return v; await new Promise(r => setTimeout(r, 20)); } throw new Error('waited too long'); };

test('an approved hazard reaches the city with an undamaged PDF, once', async () => {
  await withCity(() => [201, '{"reference":"RD-77"}'], async got => {
    const pin = await approve();
    const state = await until(async () => { const s = await asAdmin(pin); return s?.status === 'sent' && s; });
    assert.deepEqual([state.reference, state.tries], ['RD-77', 1]);
    const { headers, body } = got[0], start = body.indexOf('%PDF-'), end = body.lastIndexOf('%%EOF');
    assert.equal(headers.authorization, 'Bearer city-key');
    assert.equal(headers['idempotency-key'], `roadbump-${pin.id}`);
    // Every compressed part of the PDF can still be opened
    const pdf = body.subarray(start, end), zlib = require('node:zlib');
    let at = 0, parts = 0;
    while ((at = pdf.indexOf('stream\n', at)) > 0) { if (pdf.subarray(at - 3, at).toString() !== 'end') { zlib.inflateSync(pdf.subarray(at + 7, pdf.indexOf('\nendstream', at))); parts++; } at += 7; }
    assert.ok(parts > 0);
    const facts = JSON.parse(/name="metadata"[\s\S]*?\r\n\r\n([\s\S]*?)\r\n--/.exec(body.toString('latin1'))[1]);
    assert.equal(facts.hazardType, 'pothole');
    assert.ok(!('reporterId' in facts));
    await call('PATCH', `/api/pins/${pin.id}/approve`, { headers: ADMIN });
    await call('POST', `/api/pins/${pin.id}/city-upload`, { headers: ADMIN });
    assert.equal(got.length, 1);
    assert.deepEqual(Object.keys((await pinNow(pin)).cityUpload).sort(), ['at', 'status']); // the public sees no more
  });
});

test('a city server in trouble is asked again later; a refusal is not', async () => {
  await withCity(n => (n < 3 ? [503, ''] : [200, 'ok']), async got => {
    const pin = await approve();
    const first = await until(async () => { const s = await asAdmin(pin); return s?.at && s; });
    assert.deepEqual([first.status, first.tries, first.error], ['waiting', 1, 'Refused with status 503']);
    assert.equal((await pinNow(pin)).cityUpload, undefined);
    await _testing.retryCityUploads();
    assert.equal(got.length, 1); // not due yet
    _testing.makeCityUploadDue(pin.id);
    await Promise.all([_testing.retryCityUploads(), _testing.retryCityUploads()]);
    assert.equal(got.length, 2); // two at once send it once
    _testing.makeCityUploadDue(pin.id);
    await _testing.retryCityUploads();
    assert.equal((await asAdmin(pin)).status, 'sent');
  });
  await withCity(n => (n === 1 ? [401, ''] : n === 2 ? [302, '', { Location: 'http://127.0.0.1:1/' }] : [200, '{}']), async got => {
    const pin = await approve();
    assert.equal((await until(async () => { const s = await asAdmin(pin); return s?.at && s; })).status, 'failed');
    const again = () => call('POST', `/api/pins/${pin.id}/city-upload`, { headers: ADMIN }).then(r => r.body.data.cityUpload.status);
    assert.equal(await again(), 'waiting'); // the key is never sent on to another address
    assert.equal(await again(), 'sent');
    assert.equal(got.length, 3);
  });
});

test('without a connected city nothing is sent and the button says so', async () => {
  const pin = await approve();
  assert.equal(await asAdmin(pin), undefined);
  assert.equal((await call('POST', `/api/pins/${pin.id}/city-upload`, { headers: ADMIN })).body.code, 'not_configured');
  assert.equal((await call('POST', `/api/pins/${pin.id}/city-upload`)).status, 401);
});

test('complaint channels: secure links, dialable numbers, all three languages', async () => {
  const { channels } = (await call('GET', '/api/complaint-channels')).body;
  assert.ok(channels.length >= 3 && channels.some(c => !c.area));
  for (const c of channels) {
    for (const url of [c.web, c.app?.url].filter(Boolean)) assert.match(url, /^https:\/\/([\w.-]+\.gov\.in|play\.google\.com)\//);
    if (c.phone) assert.match(c.phone, /^\d{4,12}$/);
    assert.ok(c.web || c.app || c.phone);
    for (const texts of [c.name, c.note]) assert.equal(texts.filter(Boolean).length, 3);
  }
});
