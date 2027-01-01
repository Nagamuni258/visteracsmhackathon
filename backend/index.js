const express = require('express');
const cors = require('cors');
const fs = require('fs');
const path = require('path');
const compression = require('compression');
const { writeReportPdf, reportPdfBuffer } = require('./services/reportPdf');
const { MongoClient, ObjectId } = require('mongodb');
const cron = require('node-cron');
const cityApi = require('./services/governmentUploadService');
const complaintChannels = require('./complaint-channels.json');
const { uploadReportToGoogleSheets, removeLocalSheetsRecord, loadLocalSheetsRecords, getGoogleAppsScriptTemplate } = require('./services/googleSheetsService');
const { comments, cleanText, authorOf } = require('./services/comments');
require('dotenv').config();
const otpAuth = require('./services/otpAuthService');
const googleAuth = require('./services/googleAuth');
const users = require('./services/users');
const helmet = require('helmet');
const { rateLimit, ipKeyGenerator } = require('express-rate-limit');

const app = express();
app.disable('x-powered-by');
const PORT = process.env.PORT || 5000;
const IS_PROD = process.env.NODE_ENV === 'production';

// Behind a reverse proxy / load balancer, set TRUST_PROXY=1 so rate limits see the real client IP
if (process.env.TRUST_PROXY) app.set('trust proxy', Number(process.env.TRUST_PROXY) || process.env.TRUST_PROXY);

app.use(helmet({
  contentSecurityPolicy: false,            // JSON API; the only HTML page is /privacy
  crossOriginResourcePolicy: { policy: 'cross-origin' } // photos/PDFs are loaded by the app
}));

// CORS: the Android app's WebView origin plus anything listed in CORS_ORIGINS (comma separated).
// Requests without an Origin header (native HTTP, curl, server-to-server) are allowed.
const corsAllow = new Set([
  'http://localhost', 'https://localhost', 'capacitor://localhost',
  ...(process.env.CORS_ORIGINS || '').split(',').map(o => o.trim()).filter(Boolean)
]);
app.use(cors({
  origin(origin, cb) {
    if (!origin || corsAllow.has(origin)) return cb(null, true);
    if (!IS_PROD && /^https?:\/\/(localhost|127\.0\.0\.1|\d+\.\d+\.\d+\.\d+)(:\d+)?$/.test(origin)) return cb(null, true);
    return cb(null, false);
  }
}));

// Lists of hazards shrink to about a fifth. The live event stream must not be buffered.
app.use(compression({ filter: (req, res) => !String(res.getHeader('Content-Type') || '').includes('event-stream') && compression.filter(req, res) }));

function sendError(res, error) {
  console.error('❌', error);
  res.status(500).json({ success: false, error: IS_PROD ? 'Internal server error' : error.message });
}

// Rate limits (per IP; per signed-in user where it matters)
const limiter = (windowMin, max, message, keyByUser = false) => rateLimit({
  windowMs: windowMin * 60 * 1000,
  limit: max,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  keyGenerator: (req) => (keyByUser && req.user ? `u:${req.user.sub}` : ipKeyGenerator(req.ip || '')),
  handler: (req, res) => res.status(429).json({ success: false, code: 'rate_limited', message })
});
app.use('/api/', limiter(1, Number(process.env.RATE_LIMIT_PER_MIN) || 300, 'Too many requests. Slow down and try again in a minute.'));
const otpRequestLimit = limiter(60, 10, 'Too many code requests from this network. Try again later.');
const otpVerifyLimit = limiter(15, 30, 'Too many sign-in attempts. Try again later.');
const reportLimit = limiter(10, Number(process.env.REPORT_LIMIT) || 30, 'You are reporting very quickly. Wait a few minutes and try again.', true);
const voteLimit = limiter(10, 60, 'Too many votes in a short time. Try again later.', true);

// Photos arrive as base64 data URLs (often 100KB-2MB); the 100KB default rejected them with 413
app.use(express.json({ limit: '12mb' }));
app.use(otpAuth.attachUser);

// ---- Sign-in: Google, or a code sent to the phone ----
app.get('/api/auth/config', (req, res) => {
  res.json({ success: true, required: otpAuth.authRequired(), provider: otpAuth.provider(), google: googleAuth.clientId(), phone: otpAuth.codesReady(), user: req.user || null });
});
app.post('/api/auth/google', otpVerifyLimit, async (req, res) => {
  try {
    const out = await otpAuth.signInWithGoogle(req.body && req.body.idToken);
    res.status(out.status).json(out.body);
  } catch (error) {
    sendError(res, error);
  }
});
// Everybody who signed in with Google, with what they did. Contains e-mail addresses: admins only.
app.get('/api/users', otpAuth.requireAdmin, async (req, res) => {
  try {
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 50, 1), 200), skip = Math.max(parseInt(req.query.skip, 10) || 0, 0);
    const found = await users.list(limit, skip);
    const data = await Promise.all(found.users.map(async ({ _id, ...u }) => {
      const reported = p => p.reporterId === _id || (p.merges || []).some(m => m.by === _id);
      const [reports, votes, trips, written] = await Promise.all([
        hazardsCollection ? hazardsCollection.countDocuments({ $or: [{ reporterId: _id }, { 'merges.by': _id }] }) : pins.filter(reported).length,
        hazardsCollection ? hazardsCollection.countDocuments({ voters: _id }) : pins.filter(p => (p.voters || []).includes(_id)).length,
        tripsCollection ? tripsCollection.countDocuments({ userId: _id }) : memoryTrips.filter(t => t.userId === _id).length,
        comments.items.countDocuments({ author: `u:${_id}` })
      ]);
      return { id: _id, ...u, reports, votes, trips, comments: written };
    }));
    res.set('Cache-Control', 'no-store').json({ success: true, total: found.total, data });
  } catch (error) {
    sendError(res, error);
  }
});
app.post('/api/auth/otp/request', otpRequestLimit, async (req, res) => {
  const out = await otpAuth.requestOtp(req.body && req.body.phone);
  res.status(out.status).json(out.body);
});
app.post('/api/auth/otp/verify', otpVerifyLimit, (req, res) => {
  const out = otpAuth.verifyOtp(req.body && req.body.phone, req.body && req.body.code);
  res.status(out.status).json(out.body);
});
// Play policy: users must be able to delete their account and data in-app
app.delete('/api/auth/me', async (req, res) => {
  if (!req.user) return res.status(401).json({ success: false, message: 'Not signed in' });
  const sub = req.user.sub;
  try {
    let trips = 0, pinsAnonymised = 0, votesRemoved = 0;
    if (tripsCollection) {
      trips = (await tripsCollection.deleteMany({ userId: sub })).deletedCount;
    } else {
      const before = memoryTrips.length;
      memoryTrips = memoryTrips.filter(t => t.userId !== sub);
      trips = before - memoryTrips.length;
    }
    if (hazardsCollection) {
      pinsAnonymised = (await hazardsCollection.updateMany({ reporterId: sub }, { $set: { reporterId: 'deleted-user', reporterVerified: false } })).modifiedCount;
      votesRemoved = (await hazardsCollection.updateMany({ voters: sub }, { $pull: { voters: sub, rechecks: sub } })).modifiedCount;
      await hazardsCollection.updateMany({ creator: sub }, { $set: { creator: null } });
      await hazardsCollection.updateMany({ 'merges.by': sub }, { $set: { 'merges.$[mine].by': null } }, { arrayFilters: [{ 'mine.by': sub }] });
    } else {
      pins.forEach(p => {
        if (p.creator === sub) p.creator = null;
        (p.merges || []).forEach(m => { if (m.by === sub) m.by = null; });
        if (p.reporterId === sub) { p.reporterId = 'deleted-user'; p.reporterVerified = false; pinsAnonymised++; }
        if (Array.isArray(p.voters) && p.voters.includes(sub)) { p.voters = p.voters.filter(v => v !== sub); votesRemoved++; }
      });
    }
    const written = await comments.removeAuthor(`u:${sub}`);
    for (const id of written.pins) await updateCommentTotals(id);
    await users.remove(sub); // last, so a failure above can be repeated
    console.log(`🗑️ Account deleted (${sub}): ${trips} trips, ${pinsAnonymised} reports anonymised, ${votesRemoved} votes detached, ${written.deleted} comments`);
    res.json({ success: true, deleted: { trips, pinsAnonymised, votesRemoved, comments: written.deleted } });
  } catch (error) {
    sendError(res, error);
  }
});

// Public privacy policy (link this URL in the Play listing)
app.get('/privacy', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'privacy.html'));
});

app.get('/api/auth/me', (req, res) => {
  if (!req.user) return res.status(401).json({ success: false, message: 'Not signed in' });
  res.json({ success: true, user: req.user });
});

// ---- Trip recordings (GPS track + speed stats) ----
const MAX_TRIP_POINTS = 5000;
function cleanTrip(body, user) {
  const num = (v, d = 0) => (Number.isFinite(Number(v)) ? Number(v) : d);
  const points = Array.isArray(body.points) ? body.points.slice(0, MAX_TRIP_POINTS) : [];
  return {
    tripId: String(body.id || `trip-${Date.now()}`).slice(0, 64),
    deviceId: String(body.deviceId || 'unknown').slice(0, 64),
    userId: user ? user.sub : null,
    startedAt: body.startedAt || null,
    endedAt: body.endedAt || null,
    durationS: num(body.durationS),
    distanceM: num(body.distanceM),
    avgSpeedKmh: num(body.avgSpeedKmh),
    maxSpeedKmh: num(body.maxSpeedKmh),
    detections: num(body.detections),
    hazardsPassed: Array.isArray(body.hazardsPassed) ? body.hazardsPassed.slice(0, 500).map(String) : [],
    // The route may have been longer than what is stored; the next piece continues from here
    pointCount: Number.isInteger(body.pointCount) ? Math.min(Math.max(body.pointCount, points.length), 1e6) : points.length,
    points: points
      .filter(p => Number.isFinite(Number(p.lat)) && Number.isFinite(Number(p.lng)))
      .map(p => ({ t: num(p.t), lat: num(p.lat), lng: num(p.lng), speedKmh: p.speedKmh == null ? null : num(p.speedKmh), heading: p.heading == null ? null : num(p.heading), acc: num(p.acc) })),
    receivedAt: new Date().toISOString()
  };
}

app.post('/api/trips', limiter(10, 60, 'Too many uploads. Try again later.', true), async (req, res) => {
  try {
    const trip = cleanTrip(req.body || {}, req.user);
    // A running trip sends only the points added since `fromIndex`, not the whole route again
    const fromIndex = Number.isInteger(req.body && req.body.fromIndex) ? req.body.fromIndex : 0;
    if (fromIndex > 0) {
      const { points, pointCount, tripId, deviceId, ...summary } = trip;
      const total = fromIndex + points.length;
      const key = { tripId, deviceId, pointCount: fromIndex };
      let matched;
      if (tripsCollection) {
        matched = (await tripsCollection.updateOne(key, { $set: { ...summary, pointCount: total }, $push: { points: { $each: points, $slice: -MAX_TRIP_POINTS } } })).matchedCount;
      } else {
        const found = memoryTrips.find(t => t.tripId === tripId && t.deviceId === deviceId && t.pointCount === fromIndex);
        if (found) Object.assign(found, summary, { pointCount: total, points: [...found.points, ...points].slice(-MAX_TRIP_POINTS) });
        matched = found ? 1 : 0;
      }
      if (!matched) return res.status(409).json({ success: false, code: 'resend', message: 'Send the whole trip again' });
      return res.json({ success: true, data: { tripId, pointCount: total } });
    }
    if (tripsCollection) {
      await tripsCollection.updateOne({ tripId: trip.tripId, deviceId: trip.deviceId }, { $set: trip }, { upsert: true });
    } else {
      memoryTrips = [trip, ...memoryTrips.filter(t => !(t.tripId === trip.tripId && t.deviceId === trip.deviceId))].slice(0, 500);
    }
    res.status(201).json({ success: true, data: { tripId: trip.tripId, pointCount: trip.pointCount } });
  } catch (error) {
    sendError(res, error);
  }
});

// Guests see only trips recorded while signed out on their own device. Shared fallback
// IDs ('unknown', 'dev-anonymous') belong to nobody, so they never match.
function guestTripFilter(deviceId) {
  const ok = typeof deviceId === 'string' && deviceId.length >= 12 && deviceId !== 'dev-anonymous';
  return ok ? { deviceId, userId: null } : null;
}
function tripOwnerFilter(req) {
  return req.user ? { userId: req.user.sub } : guestTripFilter(req.query.deviceId);
}

// DELETE /api/trips - Delete all movement logs of this person: the signed-in user's
// and those recorded on this device while signed out.
app.delete('/api/trips', limiter(10, 20, 'Too many deletions in a short time. Try again later.', true), async (req, res) => {
  try {
    const mine = [req.user && { userId: req.user.sub }, guestTripFilter(req.body && req.body.deviceId)].filter(Boolean);
    if (!mine.length) return res.status(400).json({ success: false, message: 'deviceId is required' });
    let deleted;
    if (tripsCollection) {
      deleted = (await tripsCollection.deleteMany({ $or: mine })).deletedCount;
    } else {
      const before = memoryTrips.length;
      memoryTrips = memoryTrips.filter(t => !mine.some(f => Object.entries(f).every(([k, v]) => t[k] === v)));
      deleted = before - memoryTrips.length;
    }
    res.json({ success: true, deleted });
  } catch (error) {
    sendError(res, error);
  }
});

// GET /api/trips?deviceId=... -> summaries (no points); signed-in users get their own trips
app.get('/api/trips', async (req, res) => {
  try {
    const filter = tripOwnerFilter(req);
    if (!filter) return res.json({ success: true, data: [] });
    let list;
    if (tripsCollection) {
      list = await tripsCollection.find(filter, { projection: { points: 0, _id: 0 } }).sort({ startedAt: -1 }).limit(50).toArray();
    } else {
      list = memoryTrips.filter(t => Object.entries(filter).every(([k, v]) => t[k] === v)).map(({ points, ...rest }) => rest);
    }
    res.json({ success: true, data: list });
  } catch (error) {
    sendError(res, error);
  }
});

// GET /api/trips/:tripId?deviceId=... -> full trip with GPS points
app.get('/api/trips/:tripId', async (req, res) => {
  const owner = tripOwnerFilter(req);
  if (!owner) return res.status(404).json({ success: false, message: 'Trip not found' });
  const filter = { tripId: req.params.tripId, ...owner };
  const trip = tripsCollection
    ? await tripsCollection.findOne(filter, { projection: { _id: 0 } })
    : memoryTrips.find(t => Object.entries(filter).every(([k, v]) => t[k] === v));
  if (!trip) return res.status(404).json({ success: false, message: 'Trip not found' });
  res.json({ success: true, data: trip });
});

// ---- App crash / error reports (self-hosted; no user identity stored) ----
const crypto = require('crypto');
const clip = (v, n) => (typeof v === 'string' ? v.slice(0, n) : undefined);
// Drop query strings and long numbers (coordinates, IDs) so reports carry no personal data
const scrub = (v, n) => clip(v, n) && clip(v, n).replace(/\?[^\s)]*/g, '').replace(/-?\d+\.\d{3,}/g, '#.#');

app.post('/api/client-errors', limiter(10, 20, 'Too many error reports.'), async (req, res) => {
  const b = req.body || {};
  const message = scrub(b.message, 500);
  if (!message) return res.status(400).json({ success: false, message: 'message is required' });
  const report = {
    message,
    stack: scrub(b.stack, 4000) || null,
    component: scrub(b.component, 1000) || null,
    kind: ['error', 'unhandledrejection', 'boundary'].includes(b.kind) ? b.kind : 'error',
    screen: clip(b.screen, 32) || null,
    appVersion: clip(b.appVersion, 20) || null,
    platform: clip(b.platform, 20) || null,
    lang: clip(b.lang, 5) || null
  };
  // Same message + first stack frame = same bug
  report.fingerprint = crypto.createHash('sha1').update(`${report.message}|${(report.stack || '').split('\n')[1] || ''}`).digest('hex').slice(0, 16);
  const now = new Date().toISOString();
  try {
    if (errorsCollection) {
      await errorsCollection.updateOne(
        { fingerprint: report.fingerprint },
        { $set: { ...report, lastSeen: now }, $setOnInsert: { firstSeen: now }, $inc: { count: 1 } },
        { upsert: true }
      );
    } else {
      const found = memoryErrors.find(e => e.fingerprint === report.fingerprint);
      if (found) Object.assign(found, report, { lastSeen: now, count: found.count + 1 });
      else memoryErrors = [{ ...report, firstSeen: now, lastSeen: now, count: 1 }, ...memoryErrors].slice(0, 500);
    }
    console.warn(`📱 App error [${report.fingerprint}] ${report.message}`);
    res.status(202).json({ success: true });
  } catch (error) {
    sendError(res, error);
  }
});

// Admin: grouped app errors, most recent first
app.get('/api/client-errors', otpAuth.requireAdmin, async (req, res) => {
  try {
    const list = errorsCollection
      ? await errorsCollection.find({}, { projection: { _id: 0 } }).sort({ lastSeen: -1 }).limit(200).toArray()
      : memoryErrors.slice(0, 200);
    res.json({ success: true, data: list });
  } catch (error) {
    sendError(res, error);
  }
});

// ---- Photo duplicate detection (64-bit dHash from the app, hex) ----
const PHOTO_HASH_MAX_DISTANCE = 6; // bits out of 64
function hammingHex(a, b) {
  if (!a || !b || a.length !== b.length) return 64;
  let d = 0;
  for (let i = 0; i < a.length; i += 8) {
    let x = (parseInt(a.slice(i, i + 8), 16) ^ parseInt(b.slice(i, i + 8), 16)) >>> 0;
    while (x) { d += x & 1; x >>>= 1; }
  }
  return d;
}

// --- Real-time Multi-Device Event Stream (SSE) ---
const sseClients = new Set();

function broadcastEvent(eventType, payload) {
  // Live events never carry private fields or inline photos
  if (payload && payload.pin) payload = { ...payload, pin: publicPin(payload.pin) };
  const eventString = `event: ${eventType}\ndata: ${JSON.stringify(payload)}\n\n`;
  for (const client of sseClients) {
    try {
      client.write(eventString);
    } catch (_) {
      sseClients.delete(client);
    }
  }
}

// Lets a phone recognise its own report in the public feed without revealing its device ID
// (which gives access to its movement log). The salt is new each time, so two reports
// from the same phone cannot be linked by anyone else.
function maskDevice(deviceId) {
  if (typeof deviceId !== 'string' || !deviceId) return null;
  const salt = crypto.randomBytes(16).toString('hex');
  return { salt, hash: crypto.createHash('sha256').update(salt + deviceId).digest('hex') };
}

// GET /api/events - Real-time SSE stream for multi-device sync
const MAX_SSE_CLIENTS = Number(process.env.MAX_SSE_CLIENTS) || 1000;
app.get('/api/events', (req, res) => {
  if (sseClients.size >= MAX_SSE_CLIENTS) return res.status(503).json({ success: false, message: 'Live updates are busy; the app will poll instead.' });
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    'Connection': 'keep-alive'
  });

  res.write(`data: ${JSON.stringify({ type: 'connected', clients: sseClients.size + 1, time: new Date().toISOString() })}\n\n`);
  sseClients.add(res);

  const heartbeat = setInterval(() => {
    try {
      res.write(': heartbeat\n\n');
    } catch (_) {
      clearInterval(heartbeat);
      sseClients.delete(res);
    }
  }, 20000);

  req.on('close', () => {
    clearInterval(heartbeat);
    sseClients.delete(res);
  });
});

// --- MongoDB Connection ---
let mongoClient = null;
let hazardsCollection = null;
let tripsCollection = null;
let errorsCollection = null;
let memoryErrors = [];
let memoryTrips = [];

async function connectToMongo() {
  const uri = process.env.MONGO_URI || 'mongodb://localhost:27017';
  const client = new MongoClient(uri);
  try {
    await client.connect();
    console.log('✅ Connected to MongoDB');
    mongoClient = client;
    const db = client.db('roadbump');
    hazardsCollection = db.collection('hazards');
    tripsCollection = db.collection('trips');
    errorsCollection = db.collection('client_errors');
    await comments.useDatabase(db);
    await users.useDatabase(db);
    await errorsCollection.createIndex({ fingerprint: 1 });
    await errorsCollection.createIndex({ lastSeen: -1 });
    await tripsCollection.createIndex({ deviceId: 1, startedAt: -1 });
    await tripsCollection.createIndex({ userId: 1, startedAt: -1 });
    // Ensure indexes for faster queries
    await hazardsCollection.createIndex({ latitude: 1, longitude: 1 });
    await hazardsCollection.createIndex({ status: 1 });
    await hazardsCollection.createIndex({ createdAt: -1 });
    await hazardsCollection.createIndex({ deleteKeyHash: 1 });
    await hazardsCollection.createIndex({ 'merges.keyHash': 1 });
    await hazardsCollection.createIndex({ 'cityUpload.nextAt': 1 }, { sparse: true });
    await hazardsCollection.createIndex({ photoHash: 1 });
    // Start cron job for auto-expiring unverified pins after 7 days
    startExpirationCron();
  } catch (err) {
    console.error('❌ Failed to connect to MongoDB:', err);
    throw err;
  }
}

// --- In-Memory Fallback Store (Syncs / works seamlessly without MongoDB setup) ---
let pins = [
  {
    id: 'sample-pin-1',
    type: 'pothole', // pothole, speed-breaker, metal-plate, flat-road
    severity: 'Severe', // Minor, Moderate, Severe, Critical
    severityLevel: 3,
    latitude: 17.440081,
    longitude: 78.348915,
    speed: 34.5,
    source: 'vehicle', // vehicle | pedestrian
    status: 'approved', // provisional | approved | verified | flagged
    confirmations: 3,
    rejections: 0,
    reportCount: 1,
    address: 'HITEC City Main Rd, Near Mindspace Junction, Hyderabad',
    photoUrl: null,
    reporterId: 'hyd-rover-01',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString()
  }
];

// --- Firebase Admin Initialization (Graceful Fallback for FCM only) ---
let messaging = null;

try {
  const admin = require('firebase-admin');
  const serviceAccountPath = process.env.FIREBASE_SERVICE_ACCOUNT_PATH
    ? path.resolve(__dirname, process.env.FIREBASE_SERVICE_ACCOUNT_PATH)
    : path.resolve(__dirname, 'serviceAccountKey.json');

  if (fs.existsSync(serviceAccountPath)) {
    const serviceAccount = require(serviceAccountPath);
    admin.initializeApp({
      credential: admin.credential.cert(serviceAccount)
    });
    messaging = admin.messaging();
    console.log('✅ Firebase Admin SDK initialized for FCM');
  } else {
    console.log('ℹ️ No serviceAccountKey.json found. FCM notifications disabled.');
  }
} catch (err) {
  console.warn('⚠️ Firebase Admin init skipped or failed:', err.message);
}

// Connect to MongoDB on startup (skipped when the app is imported by tests)
// Production must not run half-configured: refuse to start instead of losing data or leaking codes
function checkProductionConfig() {
  const problems = [];
  if (!process.env.MONGO_URI) problems.push('MONGO_URI is not set (reports would be lost on restart)');
  if (!process.env.AUTH_SECRET || process.env.AUTH_SECRET.length < 32) problems.push('AUTH_SECRET must be at least 32 characters');
  if ((process.env.OTP_PROVIDER || 'dev') === 'dev' && process.env.ALLOW_DEV_OTP !== 'true') {
    problems.push('OTP_PROVIDER=dev returns login codes in the API response; use twilio, msg91 or none (or set ALLOW_DEV_OTP=true for a private test server)');
  }
  return problems;
}

if (require.main === module) {
  if (IS_PROD) {
    const problems = checkProductionConfig();
    if (problems.length) {
      console.error('❌ Refusing to start in production:\n  - ' + problems.join('\n  - '));
      process.exit(1);
    }
    connectToMongo().then(() => startExpirationCron()).catch(err => {
      console.error('❌ MongoDB connection failed in production; exiting so the host restarts us:', err.message);
      process.exit(1);
    });
  } else {
    connectToMongo().catch(() => {
      console.log('⚠️ Continuing with in-memory store only.');
    }).finally(() => startExpirationCron());
  }
}

// ==========================================
// CRON JOB: Auto-expire unverified pins after 7 days
// ==========================================
const UNVERIFIED_STATES = ['provisional', 'pending', 'unverified'];
const PIN_TTL_DAYS = 7;
// Confirmed hazards nobody has seen for this long. The app asks "still there?" from day 60
// (utils/geo.js); one confirmation, or one more report, starts the count again.
const VERIFIED_TTL_DAYS = 90;
const VERIFIED_STATES = ['verified', 'approved'];
const SEEN_FIELDS = ['createdAt', 'lastConfirmedAt', 'verifiedAt', 'approvedAt'];

async function expireStalePins() {
  const cutoff = new Date(Date.now() - PIN_TTL_DAYS * 24 * 60 * 60 * 1000);
  const now = new Date().toISOString();
  let expiredCount = 0;
  const old = new Date(Date.now() - VERIFIED_TTL_DAYS * 24 * 60 * 60 * 1000).toISOString();
  try {
    if (hazardsCollection) {
      const unseen = await hazardsCollection.updateMany(
        { status: { $in: VERIFIED_STATES }, createdAt: { $lt: old }, $nor: SEEN_FIELDS.map(f => ({ [f]: { $gte: old } })) },
        { $set: { status: 'faded', updatedAt: now } }
      );
      const result = await hazardsCollection.updateMany(
        {
          status: { $in: UNVERIFIED_STATES },
          createdAt: { $lt: cutoff.toISOString() },
          // a recent "still there" vote keeps it (missing field also matches)
          lastConfirmedAt: { $not: { $gte: cutoff.toISOString() } }
        },
        { $set: { status: 'faded', updatedAt: now } }
      );
      expiredCount = result.modifiedCount + unseen.modifiedCount;
    } else {
      pins = pins.map(pin => {
        if (VERIFIED_STATES.includes(pin.status) && !SEEN_FIELDS.some(f => pin[f] >= old)) {
          expiredCount += 1;
          return { ...pin, status: 'faded', updatedAt: now };
        }
        if (UNVERIFIED_STATES.includes(pin.status) && new Date(pin.createdAt) < cutoff && !(new Date(pin.lastConfirmedAt || 0) >= cutoff)) {
          expiredCount += 1;
          return { ...pin, status: 'faded', updatedAt: now };
        }
        return pin;
      });
    }
    if (expiredCount) {
      console.log(`🕒 Faded ${expiredCount} hazards nobody confirmed in time`);
      broadcastEvent('pins_expired', { count: expiredCount });
    }
  } catch (err) {
    console.error('❌ Error in expiration job:', err);
  }
  return expiredCount;
}

let expirationCronStarted = false;
function startExpirationCron() {
  if (expirationCronStarted) return;
  expirationCronStarted = true;
  expireStalePins();
  cron.schedule('0 * * * *', expireStalePins); // hourly
  cron.schedule('*/10 * * * *', retryCityUploads);
  retryCityUploads().catch(e => console.error('❌ City upload', e));
  console.log('⏰ Expiration job scheduled (hourly)');
}

// Geo helpers
function distanceMeters(lat1, lng1, lat2, lng2) {
  const R = 6371000;
  const toRad = d => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

// Photos are up to a few hundred KB each: never load them just to compare or count
const NO_PHOTO = { photoUrl: 0 };

const DUPLICATE_RADIUS_M = 50;
function headingDiff(a, b) {
  return Math.abs(((a - b) % 360 + 540) % 360 - 180);
}

// Same hazard = same type, within 50m, and (when both are known) travelling
// in the same direction (< 45 deg) so opposite-lane hazards stay separate.
async function findNearbyDuplicate(type, lat, lng, heading = null) {
  const live = p => p.type === type && !['flagged', 'faded', 'resolved'].includes(p.status) &&
    distanceMeters(lat, lng, p.latitude, p.longitude) <= DUPLICATE_RADIUS_M &&
    (heading == null || p.heading == null || headingDiff(heading, p.heading) < 45);
  if (hazardsCollection) {
    const d = 0.0006; // ~65m bounding box, refined by haversine below
    const candidates = await hazardsCollection.find({
      type,
      latitude: { $gte: lat - d, $lte: lat + d },
      longitude: { $gte: lng - d, $lte: lng + d }
    }, { projection: NO_PHOTO }).toArray();
    return candidates.find(live) || null;
  }
  return pins.find(live) || null;
}


// ==========================================
// 1. HEALTH & ROOT CHECK
// ==========================================
app.get('/', (req, res) => {
  const indexPath = path.join(__dirname, '../frontend/dist/index.html');
  if (fs.existsSync(indexPath) && (!req.headers.accept || !req.headers.accept.includes('application/json'))) {
    return res.sendFile(indexPath);
  }
  res.json({
    name: 'RoadBump Telemetry & Hazard API',
    status: 'online',
    version: '1.0.0',
    documentation: {
      health: 'GET /api/health',
      listPins: 'GET /api/pins',
      createPin: 'POST /api/pins',
      approvePin: 'PATCH /api/pins/:id/approve',
      feedback: 'POST /api/pins/:id/feedback',
      pdfReport: 'GET /api/pins/:id/report',
      exportCsv: 'GET /api/export/csv',
      stats: 'GET /api/stats'
    }
  });
});

app.get('/api/health', (req, res) => {
  if (IS_PROD && !hazardsCollection) {
    return res.status(503).json({ status: 'unavailable', mongoConnected: false });
  }
  res.json({
    status: 'ok',
    message: 'RoadBump API is running',
    mongoConnected: !!hazardsCollection,
    defaultCity: 'Hyderabad'
  });
});

// GET /api/location/hyderabad - Location API for Hyderabad telemetry & civic config
app.get('/api/location/hyderabad', (req, res) => {
  res.json({
    success: true,
    city: 'Hyderabad',
    state: 'Telangana',
    country: 'India',
    authority: 'GHMC (Greater Hyderabad Municipal Corporation)',
    policeDivision: 'Cyberabad Traffic Police',
    zone: 'Zone 05 • West Zone (Serilingampally / Cyberabad)',
    ward: 'Ward #104 (HITEC City & Madhapur)',
    defaultCoords: {
      latitude: 17.440081,
      longitude: 78.348915,
      altitude: 542.0,
      zoom: 15
    },
    corridors: [
      { name: 'HITEC City - Mindspace Corridor', latitude: 17.440081, longitude: 78.348915, severity: 'Severe' },
      { name: 'Madhapur 100ft Road - Cyber Gateway', latitude: 17.450412, longitude: 78.381120, severity: 'Moderate' },
      { name: 'Gachibowli ORR Junction - Financial District', latitude: 17.443520, longitude: 78.357040, severity: 'Minor' },
      { name: 'Jubilee Hills Checkpost - Road #36', latitude: 17.431940, longitude: 78.407320, severity: 'Severe' },
      { name: 'Banjara Hills Road #12 Flyover', latitude: 17.415620, longitude: 78.434710, severity: 'Critical' }
    ]
  });
});

app.get('/api/locations', (req, res) => {
  res.json({
    success: true,
    activeCity: 'Hyderabad',
    supportedCities: [
      { id: 'hyd', name: 'Hyderabad (Cyberabad / GHMC)', default: true, lat: 17.440081, lng: 78.348915 },
      { id: 'blr', name: 'Bengaluru (BBMP)', default: false, lat: 12.971598, lng: 77.594566 }
    ]
  });
});

// ==========================================
// 2. PINS / HAZARD ENDPOINTS
// ==========================================

// Helper: convert MongoDB doc to plain object
function toPinDoc(doc) {
  if (!doc) return null;
  const { _id, ...rest } = doc;
  return { id: _id ? _id.toString() : rest.id, ...rest };
}

// What any client may see about a pin. Voter device IDs and reporter IDs are private;
// photos are served separately from /api/pins/:id/photo so lists stay small.
// A stored pin ready for publicPin(), without loading its photo
async function publicDoc(_id) {
  const [doc] = await hazardsCollection.aggregate([{ $match: { _id } }, { $set: { hasPhoto: { $gt: ['$photoUrl', ''] } } }, { $unset: 'photoUrl' }]).toArray();
  return toPinDoc(doc);
}

function publicPin(pin, { includePhoto = false, admin = false } = {}) {
  if (!pin) return null;
  const { voters, flaggers, reporterId, approvedBy, civicUpdatedBy, photoHash, deleteKeyHash, creator, merges, photoBy, noteBy, rechecks, ...rest } = pin;
  const stored = rest.hasPhoto === true || (typeof rest.photoUrl === 'string' && rest.photoUrl.length > 0);
  const hasPhoto = stored && !rest.contentHidden;
  if (rest.contentHidden) rest.description = '';
  // Sent by older app versions from a phone standing still: a direction that means nothing
  if (!(rest.speed >= 8)) rest.heading = null;
  if (!includePhoto) delete rest.photoUrl;
  // Everybody may know that it was sent; what went wrong is for admins
  if (rest.cityUpload && !admin) {
    if (rest.cityUpload.status === 'sent') rest.cityUpload = { status: 'sent', at: rest.cityUpload.at };
    else delete rest.cityUpload;
  }
  return { ...rest, hasPhoto };
}

// Helper to safely find a document by MongoDB _id or string id or demo fallback
async function findHazardDoc(id, projection) {
  if (!hazardsCollection) return pins.find(p => p.id === id) || null; // in-memory mode
  let doc = null;
  if (id && ObjectId.isValid(id)) {
    try {
      doc = await hazardsCollection.findOne({ _id: new ObjectId(id) }, { projection });
    } catch (e) {
      // ignore
    }
  }
  if (!doc && typeof id === 'string' && id.length <= 64) {
    doc = await hazardsCollection.findOne({ id }, { projection });
  }
  return doc;
}

// GET /api/pins - Get all hazard pins (optional filter by status or location)
app.get('/api/pins', async (req, res) => {
  try {
    const str = v => (typeof v === 'string' ? v.slice(0, 32) : undefined);
    const num = v => (v === undefined || v === '' ? NaN : Number(v));
    const status = str(req.query.status);
    const type = str(req.query.type);
    const lat = num(req.query.lat), lng = num(req.query.lng);
    const radiusKm = Math.min(Math.max(num(req.query.radius) || 0, 0), 200); // cap at 200 km
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 1000, 1), 2000);

    const filter = {};
    if (status) filter.status = status;
    if (type) filter.type = type;
    if (Number.isFinite(lat) && Number.isFinite(lng) && radiusKm > 0) {
      const dLat = radiusKm / 111.32;
      const dLng = radiusKm / (111.32 * Math.max(Math.cos((lat * Math.PI) / 180), 0.01));
      filter.latitude = { $gte: lat - dLat, $lte: lat + dLat };
      filter.longitude = { $gte: lng - dLng, $lte: lng + dLng };
    }

    let results;
    if (hazardsCollection) {
      results = (await hazardsCollection.aggregate([
        { $match: filter },
        { $sort: { createdAt: -1 } },
        { $limit: limit },
        // MongoDB says whether there is a photo; the photo itself stays in the database
        { $set: { hasPhoto: { $gt: ['$photoUrl', ''] } } },
        { $unset: ['photoUrl', 'photoHash', 'voters', 'flaggers', 'deleteKeyHash', 'creator', 'merges', 'photoBy', 'noteBy', 'rechecks'] }
      ]).toArray()).map(toPinDoc);
    } else {
      results = pins.filter(p => Object.entries(filter).every(([k, v]) =>
        typeof v === 'object' ? p[k] >= v.$gte && p[k] <= v.$lte : p[k] === v))
        .sort((x, y) => new Date(y.createdAt) - new Date(x.createdAt))
        .slice(0, limit);
    }
    const pinsOut = results.map(p => publicPin(p, { admin: isAdminRequest(req) }));
    res.json({ success: true, count: pinsOut.length, data: pinsOut });
  } catch (error) {
    sendError(res, error);
  }
});

app.get('/api/pins/:id', async (req, res) => {
  try {
    const doc = await findHazardDoc(req.params.id, NO_PHOTO);
    if (!doc) return res.status(404).json({ success: false, code: 'not_found', message: 'This hazard no longer exists' });
    res.json({ success: true, data: publicPin(hazardsCollection ? await publicDoc(doc._id) : doc) });
  } catch (error) {
    sendError(res, error);
  }
});

// Photo for one pin (decoded from the stored data URL)
app.get('/api/pins/:id/photo', async (req, res) => {
  try {
    const doc = await findHazardDoc(req.params.id);
    const isAdmin = req.user && req.user.role === 'admin';
    const url = doc && (!doc.contentHidden || isAdmin) ? doc.photoUrl : null;
    if (!url) return res.status(404).json({ success: false, message: 'No photo' });
    const m = /^data:(image\/(?:jpeg|png|webp));base64,(.+)$/.exec(url);
    if (!m) return res.status(404).json({ success: false, message: 'No photo' });
    res.set('Content-Type', m[1]);
    // Short enough that a deleted or hidden photo disappears soon
    res.set('Cache-Control', doc.contentHidden ? 'no-store' : 'public, max-age=3600');
    res.send(Buffer.from(m[2], 'base64'));
  } catch (error) {
    sendError(res, error);
  }
});

// Guests have no account, so each new report gets a random key that only the
// reporting phone receives. The server stores just its hash.
const DELETE_KEY_RE = /^[0-9a-f]{48}$/;
const hashDeleteKey = key => crypto.createHash('sha256').update(key).digest('hex');
function ownsPin(pin, req) {
  if (req.user && pin.reporterId === req.user.sub && pin.reporterVerified) return true;
  const key = req.body && req.body.deleteKey;
  if (typeof key !== 'string' || !DELETE_KEY_RE.test(key) || !pin.deleteKeyHash) return false;
  return crypto.timingSafeEqual(Buffer.from(hashDeleteKey(key)), Buffer.from(pin.deleteKeyHash));
}

// The person behind a report or vote, so nobody counts twice
const personOf = req => (req.user ? req.user.sub : (typeof req.body?.deviceId === 'string' && req.body.deviceId ? req.body.deviceId.slice(0, 64) : null));

// DELETE /api/pins/:id - Somebody withdraws their own report. If other people also reported
// or confirmed the hazard it stays on the map, without this person's photo, note and identity.
app.delete('/api/pins/:id', limiter(10, 60, 'Too many deletions in a short time. Try again later.', true), async (req, res) => {
  try {
    const { id } = req.params;
    const pin = await findHazardDoc(id, NO_PHOTO);
    if (!pin) return res.status(404).json({ success: false, code: 'not_found', message: 'This report no longer exists' });
    const owner = ownsPin(pin, req);
    const key = req.body && req.body.deleteKey;
    const keyHash = typeof key === 'string' && DELETE_KEY_RE.test(key) ? hashDeleteKey(key) : null;
    const merge = !owner && keyHash ? (pin.merges || []).find(m => m.keyHash === keyHash) : null;
    if (!owner && !merge) return res.status(403).json({ success: false, code: 'not_owner', message: 'Only the person who sent this report can delete it' });

    const pinId = String(pin._id || pin.id);
    const now = new Date().toISOString();
    const open = [...UNVERIFIED_STATES, 'faded', 'flagged'];
    let deleted = false;
    // Their confirmation goes too, unless it was a separate vote. Three are needed to stay
    // verified, unless the city approved it.
    const counted = owner || merge.counted;
    const person = owner ? pin.creator : merge.by;
    const left = Math.max(0, (pin.confirmations || 0) - (counted ? 1 : 0));
    const demoted = pin.status === 'verified' && !pin.approvedBy && left < 3 ? { status: 'provisional' } : {};
    let wipe;
    if (owner) {
      const mine = by => !by || by === pin.deleteKeyHash; // others may have added the photo or note
      wipe = {
        reporterId: 'deleted-user', reporterVerified: false, deleteKeyHash: null, creator: null, updatedAt: now, ...demoted,
        ...(mine(pin.photoBy) ? { photoUrl: null, photoHash: null } : {}), ...(mine(pin.noteBy) ? { description: '' } : {})
      };
      if (hazardsCollection) {
        // The condition is part of the delete, so a vote arriving right now is not lost
        const r = await hazardsCollection.deleteOne({ _id: pin._id, status: { $in: open }, confirmations: { $lte: 1 }, reportCount: { $lte: 1 } });
        deleted = r.deletedCount === 1;
      } else {
        deleted = open.includes(pin.status) && pin.confirmations <= 1 && pin.reportCount <= 1;
        if (deleted) pins = pins.filter(p => p !== pin);
      }
    } else {
      wipe = {
        updatedAt: now, ...demoted,
        ...(pin.photoBy === keyHash ? { photoUrl: null, photoHash: null, photoBy: null } : {}), ...(pin.noteBy === keyHash ? { description: '', noteBy: null } : {})
      };
      // Nobody is left who reported or confirmed it
      if (pin.deleteKeyHash === null && pin.merges.length === 1 && left === 0 && open.includes(pin.status)) {
        if (hazardsCollection) deleted = (await hazardsCollection.deleteOne({ _id: pin._id, confirmations: pin.confirmations })).deletedCount === 1;
        else { pins = pins.filter(p => p !== pin); deleted = true; }
      }
    }

    let kept = null;
    if (!deleted && hazardsCollection) {
      await hazardsCollection.updateOne(
        merge ? { _id: pin._id, 'merges.keyHash': keyHash } : { _id: pin._id },
        {
          $set: wipe,
          $inc: { confirmations: left - (pin.confirmations || 0), reportCount: pin.reportCount > 1 ? -1 : 0 },
          ...(merge || (counted && person) ? { $pull: { ...(merge ? { merges: { keyHash } } : {}), ...(counted && person ? { voters: person } : {}) } } : {})
        }
      );
      kept = await publicDoc(pin._id);
    } else if (!deleted) {
      Object.assign(pin, { merges: (pin.merges || []).filter(m => m !== merge), voters: (pin.voters || []).filter(v => !counted || v !== person), confirmations: left, reportCount: Math.max(1, pin.reportCount - 1) });
      kept = Object.assign(pin, wipe);
    }
    removeLocalSheetsRecord(pinId);
    if (deleted) await comments.removeForPin(pinId);

    if (deleted) broadcastEvent('hazard_deleted', { id: pinId });
    else if (kept) broadcastEvent('hazard_status_changed', { pin: kept });
    res.json({ success: true, deleted, data: kept ? publicPin(kept) : null });
  } catch (error) {
    sendError(res, error);
  }
});

// Another report of a hazard that is already on the map. A different person counts as a
// confirmation; the worst severity is kept, and a photo or note fills an empty place.
const AUTOMATIC = /^(vehicle|background)/;       // reports made by the motion sensor
const AUTOMATIC_NOTE = /^Detected by phone sensors/;
async function mergeReport(id, report, person, keyHash) {
  for (let attempt = 0; attempt < 5; attempt++) {
    const pin = await findHazardDoc(id, NO_PHOTO);
    if (!pin) return null;
    const hasPhoto = hazardsCollection ? (await publicDoc(pin._id))?.hasPhoto : !!pin.photoUrl;
    const now = new Date().toISOString();
    const creator = !!person && pin.creator === person;
    const earlier = creator ? null : (pin.merges || []).find(m => person && m.by === person);
    const counted = !!person && !creator && !earlier && !(pin.voters || []).includes(person);
    const isNew = !creator && !earlier;
    const by = creator ? pin.deleteKeyHash : earlier ? earlier.keyHash : keyHash;
    const confirmations = (pin.confirmations || 0) + (counted ? 1 : 0);
    const update = { updatedAt: now, lastConfirmedAt: now, status: statusAfterVote(pin, confirmations, pin.rejections || 0) };
    if (update.status === 'verified' && pin.status !== 'verified') update.verifiedAt = now;
    if (report.severityLevel > (pin.severityLevel || 0)) Object.assign(update, { severity: report.severity, severityLevel: report.severityLevel });
    if (AUTOMATIC.test(pin.source || '') && !AUTOMATIC.test(report.source)) update.source = report.source; // a person has seen it
    // Only from somebody who can delete it again, and never bringing hidden content back
    if (person && !pin.contentHidden && !pin.contentFlags) {
      if (report.photoUrl && !hasPhoto) Object.assign(update, { photoUrl: report.photoUrl, photoHash: report.photoHash, photoBy: by, contentReviewed: false });
      if (report.description && !AUTOMATIC_NOTE.test(report.description) && (!pin.description || AUTOMATIC_NOTE.test(pin.description))) Object.assign(update, { description: report.description, noteBy: by, contentReviewed: false });
    }
    const entry = person && isNew ? { by: person, keyHash, counted } : null; // what they need to withdraw it
    if (hazardsCollection) {
      const r = await hazardsCollection.updateOne(
        { _id: pin._id, confirmations: pin.confirmations, reportCount: pin.reportCount, status: pin.status, ...(counted ? { voters: { $ne: person } } : {}) },
        { $set: update, $inc: { confirmations: counted ? 1 : 0, reportCount: isNew ? 1 : 0 }, ...(entry ? { $addToSet: { voters: person }, $push: { merges: entry } } : {}) }
      );
      if (!r.matchedCount) continue; // somebody else was faster: look again
      return { pin: await publicDoc(pin._id), keep: !!entry };
    }
    Object.assign(pin, update, { confirmations, reportCount: (pin.reportCount || 1) + (isNew ? 1 : 0) });
    if (entry) Object.assign(pin, { voters: [...new Set([...(pin.voters || []), person])], merges: [...(pin.merges || []), entry] });
    return { pin, keep: !!entry };
  }
  return null;
}

// POST /api/pins - Report / Create new hazard pin
app.post('/api/pins', reportLimit, otpAuth.requireUserIfEnabled, async (req, res) => {
  try {
    const {
      type = 'pothole',
      severity = 'Moderate',
      latitude,
      longitude,
      speed = 0,
      source = 'camera_citizen',
      photoUrl = null,
      imageUrl = null,
      description = '',
      address = '',
      depthCm = null,
      ward = null
    } = req.body;
    const ALLOWED_TYPES = ['pothole', 'speed-breaker', 'metal-plate'];
    const ALLOWED_SEVERITIES = ['Minor', 'Moderate', 'Severe', 'Critical'];
    if (!ALLOWED_TYPES.includes(type)) return res.status(400).json({ success: false, message: 'Unknown hazard type' });
    if (!ALLOWED_SEVERITIES.includes(severity)) return res.status(400).json({ success: false, message: 'Unknown severity' });

    if (latitude === undefined || longitude === undefined ||
        !(Math.abs(parseFloat(latitude)) <= 90) || !(Math.abs(parseFloat(longitude)) <= 180)) {
      return res.status(400).json({ success: false, message: 'Latitude and Longitude are required.' });
    }

    const latFloat = parseFloat(latitude);
    const lngFloat = parseFloat(longitude);
    const rawPhoto = photoUrl || imageUrl || null;
    if (rawPhoto !== null && (typeof rawPhoto !== 'string' || !/^data:image\/(?:jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(rawPhoto))) {
      return res.status(400).json({ success: false, message: 'The photo must be a JPEG, PNG or WebP image' });
    }
    // Plain text only: the address is shown on map labels
    const plain = (v, n) => String(v ?? '').replace(/[<>]/g, '').slice(0, n);
    const photoHash = typeof req.body.photoHash === 'string' && /^[0-9a-f]{16}$/.test(req.body.photoHash) ? req.body.photoHash : null;
    const heading = Number.isFinite(parseFloat(req.body.heading)) ? ((parseFloat(req.body.heading) % 360) + 360) % 360 : null;

    // Offline queues resend when an answer got lost. The phone makes the key for those
    // reports, so the same key means the same report: return it instead of counting it twice.
    const clientKey = typeof req.body.deleteKey === 'string' && DELETE_KEY_RE.test(req.body.deleteKey) ? req.body.deleteKey : null;
    if (clientKey) {
      const deleteKeyHash = hashDeleteKey(clientKey);
      const sent = hazardsCollection
        ? toPinDoc(await hazardsCollection.findOne({ $or: [{ deleteKeyHash }, { 'merges.keyHash': deleteKeyHash }] }))
        : pins.find(p => p.deleteKeyHash === deleteKeyHash || (p.merges || []).some(m => m.keyHash === deleteKeyHash));
      if (sent) return res.status(200).json({ success: true, repeated: true, message: 'Already received', data: publicPin(sent), deleteKey: clientKey });
    }

    // Reject a photo that was already used for another report (spam / re-upload)
    if (photoHash) {
      const all = hazardsCollection
        ? await hazardsCollection.find({ photoHash: { $gt: '' } }, { projection: { photoHash: 1 } }).toArray()
        : pins.filter(p => p.photoHash);
      const match = all.find(p => hammingHex(p.photoHash, photoHash) <= PHOTO_HASH_MAX_DISTANCE);
      if (match) {
        return res.status(409).json({
          success: false,
          code: 'duplicate_photo',
          message: 'This photo was already used for another report. Take a new photo.',
          matchId: String(match.id || match._id)
        });
      }
    }

    const person = personOf(req);
    const deleteKey = clientKey || crypto.randomBytes(24).toString('hex');
    const note = plain(description, 500);
    const level = ALLOWED_SEVERITIES.indexOf(severity) + 1;

    // The same hazard within 50 m is one hazard, however many people report it
    if (!req.body.allowDuplicate) {
      const dup = await findNearbyDuplicate(type, latFloat, lngFloat, heading);
      const merged = dup && await mergeReport(String(dup._id || dup.id), { severity, severityLevel: level, source: plain(source, 32), photoUrl: rawPhoto, photoHash, description: note }, person, hashDeleteKey(deleteKey));
      if (merged) {
        broadcastEvent('hazard_status_changed', { pin: merged.pin });
        return res.status(200).json({ success: true, merged: true, message: 'Merged with existing hazard within 50m', data: publicPin(merged.pin), ...(merged.keep ? { deleteKey } : {}) });
      }
    }

    const resolvedAddress = plain(address, 200) || `${latFloat.toFixed(5)}, ${lngFloat.toFixed(5)}`;

    const newPin = {
      type,
      severity,
      severityLevel: level,
      latitude: latFloat,
      longitude: lngFloat,
      speed: parseFloat(speed) || 0,
      source: plain(source, 32),
      photoUrl: rawPhoto,
      description: note,
      address: resolvedAddress,
      depthCm: Number.isFinite(parseFloat(depthCm)) ? parseFloat(depthCm) : null,
      civicStatus: 'pending',
      ward: ward ? plain(ward, 100) : null,
      reporterId: req.user ? req.user.sub : 'anonymous',
      reporterVerified: !!req.user,
      photoHash,
      deleteKeyHash: hashDeleteKey(deleteKey),
      creator: person,
      voters: person ? [person] : [], // reporting is already a confirmation
      heading,
      status: req.user && req.user.role === 'admin' && req.body.status ? String(req.body.status) : 'provisional',
      confirmations: 1,
      rejections: 0,
      reportCount: 1,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };

    let savedPin;
    if (hazardsCollection) {
      const result = await hazardsCollection.insertOne(newPin);
      newPin._id = result.insertedId;
      savedPin = toPinDoc(newPin);
    } else {
      newPin.id = `pin-${Date.now()}`;
      pins.unshift(newPin);
      savedPin = newPin;
    }

    // Trigger FCM Notification for admin if available
    if (messaging) {
      try {
        await messaging.send({
          topic: process.env.ADMIN_FCM_TOPIC || 'admin_alerts',
          notification: {
            title: `⚠️ New Hazard Reported: ${type.toUpperCase()}`,
            body: `Severity: ${severity} at [${latitude}, ${longitude}]`
          },
          data: {
            pinId: String(savedPin.id),
            severity: String(severity),
            type: String(type)
          }
        });
      } catch (fcmErr) {
        console.warn('FCM send failed:', fcmErr.message);
      }
    }

    // ⚡ Real-Time Multi-Device Broadcast (Phone 1 -> Phone 2 instant sync)
    const impactData = {
      gForce: req.body.gForce || (newPin.severity === 'Critical' ? '2.85G' : newPin.severity === 'Severe' ? '1.95G' : '1.30G'),
      rmsVibration: req.body.rmsVibration || (newPin.severity === 'Critical' ? 2.62 : 1.45),
      depthCm: newPin.depthCm,
      severity: newPin.severity,
      severityLevel: newPin.severityLevel,
      type: newPin.type,
      latitude: newPin.latitude,
      longitude: newPin.longitude,
      address: newPin.address,
      speed: newPin.speed,
      source: newPin.source,
      timestamp: newPin.createdAt
    };

    broadcastEvent('hazard_detected', {
      pin: savedPin,
      impact: impactData,
      source: maskDevice(req.body.deviceId)
    });

    // Auto-sync to Google Sheets in background
    if (process.env.GOOGLE_SHEETS_AUTO_UPLOAD_ENABLED !== 'false') {
      uploadReportToGoogleSheets(null, reportMetadata(savedPin), {
        enabled: true,
        webhookUrl: process.env.GOOGLE_SHEETS_WEBHOOK_URL || '',
        spreadsheetId: process.env.GOOGLE_SPREADSHEET_ID || ''
      }).catch(err => console.warn('Background Sheets sync note:', err.message));
    }

    res.status(201).json({ success: true, message: 'Hazard registered', data: publicPin(savedPin), deleteKey, impact: impactData });
  } catch (error) {
    sendError(res, error);
  }
});

// ==========================================
// 3. ADMIN APPROVAL LOOP
// ==========================================

// An approved hazard goes to the road department's API, when one is set up. The state is kept
// with the hazard (cityUpload), so a restart or a sleeping server loses nothing.
const CITY_RETRY_MIN = [10, 60, 6 * 60, 24 * 60, 48 * 60]; // waits after each failed try
const CITY_LOCK_MIN = 5;                                    // longer than one try can take
const inMinutes = m => new Date(Date.now() + m * 60000).toISOString();

async function setCityUpload(id, cityUpload, expectedNextAt) {
  if (hazardsCollection) {
    const filter = { _id: new ObjectId(String(id)), ...(expectedNextAt === undefined ? {} : { 'cityUpload.nextAt': expectedNextAt }) };
    if (!(await hazardsCollection.updateOne(filter, { $set: { cityUpload } })).matchedCount) return null;
    return publicDoc(filter._id);
  }
  const pin = pins.find(p => p.id === id);
  if (!pin || (expectedNextAt !== undefined && pin.cityUpload?.nextAt !== expectedNextAt)) return null;
  return Object.assign(pin, { cityUpload });
}

// One try. Two servers, or a click during a retry, cannot send the same report twice at once.
async function sendToCity(id) {
  const before = (await findHazardDoc(id, NO_PHOTO))?.cityUpload;
  if (!before || before.status !== 'waiting' || !cityApi.isConfigured()) return null;
  if (before.nextAt > new Date().toISOString()) return null; // not due, or somebody else is sending it
  const nextAt = inMinutes(CITY_LOCK_MIN);
  if (!await setCityUpload(id, { ...before, nextAt, sending: true }, before.nextAt)) return null;
  const pin = toPinDoc(await findHazardDoc(id));
  let out;
  try {
    out = await cityApi.uploadReport(await reportPdfBuffer(pin), reportMetadata(pin));
  } catch (e) {
    out = { ok: false, retry: false, error: `Report could not be made: ${e.message}` };
  }
  const tries = (before.tries || 0) + 1, at = new Date().toISOString(), again = !out.ok && out.retry && tries <= CITY_RETRY_MIN.length;
  if (!out.ok) console.warn(`⚠️ City upload ${id}, try ${tries}: ${out.error}`);
  const updated = await setCityUpload(id, out.ok
    ? { status: 'sent', at, tries, reference: out.reference }
    : { status: again ? 'waiting' : 'failed', at, tries, error: out.error, ...(again ? { nextAt: inMinutes(CITY_RETRY_MIN[tries - 1]) } : {}) });
  if (updated) broadcastEvent('hazard_status_changed', { pin: updated });
  return updated;
}

// Approving starts the first try; { force } sends a failed one again
async function queueForCity(id, force = false) {
  if (!cityApi.isConfigured()) return null;
  const now = (await findHazardDoc(id, NO_PHOTO))?.cityUpload;
  if (now && (now.status === 'sent' || (now.status === 'waiting' && !force))) return null;
  if (now?.sending && now.nextAt > new Date().toISOString()) return null;
  await setCityUpload(id, { status: 'waiting', tries: 0, nextAt: new Date().toISOString() });
  return sendToCity(id);
}

async function retryCityUploads() {
  if (!cityApi.isConfigured()) return;
  const now = new Date().toISOString();
  const due = hazardsCollection
    ? (await hazardsCollection.find({ 'cityUpload.status': 'waiting', 'cityUpload.nextAt': { $lte: now } }, { projection: { _id: 1 } }).limit(20).toArray()).map(d => String(d._id))
    : pins.filter(p => p.cityUpload?.status === 'waiting' && p.cityUpload.nextAt <= now).map(p => p.id);
  for (const id of due) await sendToCity(id).catch(e => console.error('❌ City upload', e));
}

// What leaves for outside services: never who reported it
const reportMetadata = pin => ({
  pinId: String(pin.id || pin._id), timestamp: pin.createdAt, location: { latitude: pin.latitude, longitude: pin.longitude },
  hazardType: pin.type, severity: pin.severity, severityLevel: pin.severityLevel, status: pin.status,
  confirmations: pin.confirmations, rejections: pin.rejections, speed: pin.speed, source: pin.source,
  address: pin.address, depthCm: pin.depthCm, civicStatus: pin.civicStatus, ward: pin.ward
});

// PATCH /api/pins/:id/approve - Admin approves provisional pin
app.patch('/api/pins/:id/approve', otpAuth.requireAdmin, async (req, res) => {
  try {
    const { id } = req.params;
    let updateResult;
    let updatedPin;

    if (hazardsCollection) {
      const doc = await findHazardDoc(id, NO_PHOTO);
      if (!doc) {
        return res.status(404).json({ success: false, message: 'Pin not found' });
      }
      await hazardsCollection.updateOne(
        { _id: doc._id },
        {
          $set: {
            status: 'verified',
            civicStatus: 'dispatched',
            updatedAt: new Date().toISOString(),
            approvedBy: req.user ? req.user.sub : 'admin-key',
            approvedAt: new Date().toISOString(),
            verifiedAt: doc.verifiedAt || new Date().toISOString()
          }
        }
      );
      updatedPin = await publicDoc(doc._id);
    } else {
      const index = pins.findIndex(p => p.id === id);
      if (index === -1) return res.status(404).json({ success: false, message: 'Pin not found' });
      pins[index].status = 'verified';
      pins[index].civicStatus = 'dispatched';
      pins[index].approvedBy = req.user ? req.user.sub : 'admin-key';
      pins[index].approvedAt = new Date().toISOString();
      pins[index].verifiedAt = pins[index].verifiedAt || new Date().toISOString();
      pins[index].updatedAt = new Date().toISOString();
      updatedPin = pins[index];
    }

    // Push broadcast alert to nearby crossing users
    if (messaging) {
      try {
        await messaging.send({
          topic: process.env.NEARBY_USERS_FCM_TOPIC || 'hazard_alerts',
          notification: {
            title: `🚨 Road Hazard Alert: ${updatedPin.type.toUpperCase()}`,
            body: `Verified ${updatedPin.severity} hazard near your route!`
          },
          data: {
            pinId: String(updatedPin.id),
            latitude: String(updatedPin.latitude),
            longitude: String(updatedPin.longitude),
            severity: String(updatedPin.severity)
          }
        });
      } catch (fcmErr) {
        console.warn('FCM Broadcast error:', fcmErr.message);
      }
    }

    // ⚡ Real-Time Multi-Device Broadcast
    broadcastEvent('hazard_approved', { pin: updatedPin });
    queueForCity(id).catch(e => console.error('❌ City upload', e));

    res.json({ success: true, message: 'Pin approved and broadcasted', data: publicPin(updatedPin) });
  } catch (error) {
    sendError(res, error);
  }
});

// POST /api/pins/:id/city-upload - Admin sends an approved hazard (again)
app.post('/api/pins/:id/city-upload', otpAuth.requireAdmin, async (req, res) => {
  try {
    if (!cityApi.isConfigured()) return res.status(409).json({ success: false, code: 'not_configured', message: 'No road department is connected. Set GOVERNMENT_API_URL and GOVERNMENT_API_KEY on the server.' });
    const doc = await findHazardDoc(req.params.id, NO_PHOTO);
    if (!doc) return res.status(404).json({ success: false, message: 'Pin not found' });
    if (!VERIFIED_STATES.includes(doc.status)) return res.status(409).json({ success: false, message: 'Approve the hazard first' });
    const id = String(doc._id || doc.id);
    await queueForCity(id, true);
    const now = hazardsCollection ? await publicDoc(doc._id) : doc;
    res.json({ success: true, data: publicPin(now, { admin: true }) });
  } catch (error) {
    sendError(res, error);
  }
});

// GET /api/complaint-channels - Where people can file a road complaint themselves. Kept here,
// not in the app, so a changed address needs no app update.
app.get('/api/complaint-channels', (req, res) => {
  res.set('Cache-Control', 'public, max-age=3600');
  res.json({ success: true, ...complaintChannels });
});

// ==========================================
// 4. COMMUNITY FEEDBACK / VERIFICATION
// ==========================================

// POST /api/pins/:id/feedback - Cast positive or negative confirmation vote
const VOTE_RADIUS_M = 500;
const RECHECK_AFTER_DAYS = 30;
const VOTABLE = [...UNVERIFIED_STATES, 'verified', 'approved', 'flagged', 'faded'];

// Plan rules: 3 confirmations -> verified, 2 rejections -> flagged. A faded hazard that
// somebody sees again comes back. Repaired hazards are the city's decision, not a vote's.
function statusAfterVote(pin, confirmations, rejections) {
  if (rejections >= 2 && rejections >= confirmations - 1) return 'flagged';
  if (confirmations >= 3) return 'verified';
  return pin.status === 'faded' && confirmations > (pin.confirmations || 0) ? 'provisional' : pin.status;
}

app.post('/api/pins/:id/feedback', voteLimit, otpAuth.requireUserIfEnabled, async (req, res) => {
  try {
    const { id } = req.params;
    const { vote } = req.body || {}; // 'confirm' or 'reject'
    const voter = personOf(req);
    if (!['confirm', 'reject'].includes(vote)) {
      return res.status(400).json({ success: false, message: 'Vote must be "confirm" or "reject"' });
    }
    if (!voter) return res.status(400).json({ success: false, message: 'deviceId is required' });

    // Two people can vote at the same moment: apply the vote only if nothing changed since it was read
    for (let attempt = 0; attempt < 5; attempt++) {
      const pin = await findHazardDoc(id, NO_PHOTO);
      if (!pin) return res.status(404).json({ success: false, message: 'Pin not found' });
      const lat = Number(req.body.latitude), lng = Number(req.body.longitude);
      if (!Number.isFinite(lat) || !Number.isFinite(lng) || distanceMeters(lat, lng, pin.latitude, pin.longitude) > VOTE_RADIUS_M) {
        return res.status(403).json({ success: false, code: 'too_far', message: `You can vote only within ${VOTE_RADIUS_M} m of the hazard` });
      }
      // Somebody who voted before may answer again when nobody has seen the hazard for a month:
      // "yes" renews it, "no" turns their earlier confirmation around, once
      const again = (pin.voters || []).includes(voter);
      const month = new Date(Date.now() - RECHECK_AFTER_DAYS * 24 * 3600 * 1000).toISOString();
      if (again && (SEEN_FIELDS.some(f => pin[f] >= month) || (vote === 'reject' && (pin.rechecks || []).includes(voter)))) {
        return res.status(409).json({ success: false, code: 'already_voted', message: 'You already voted on this hazard' });
      }
      if (!VOTABLE.includes(pin.status)) return res.status(409).json({ success: false, message: 'This hazard is closed' });

      const now = new Date().toISOString();
      const confirmations = Math.max(0, (pin.confirmations || 0) + (vote === 'confirm' ? (again ? 0 : 1) : (again ? -1 : 0)));
      const rejections = (pin.rejections || 0) + (vote === 'reject' ? 1 : 0);
      const update = { confirmations, rejections, status: statusAfterVote(pin, confirmations, rejections), updatedAt: now };
      if (vote === 'confirm') update.lastConfirmedAt = now;
      if (update.status === 'verified' && pin.status !== 'verified') update.verifiedAt = now;

      let updated;
      if (hazardsCollection) {
        const r = await hazardsCollection.updateOne(
          { _id: pin._id, confirmations: pin.confirmations, rejections: pin.rejections, status: pin.status, ...(again ? {} : { voters: { $ne: voter } }) },
          { $set: update, $addToSet: { voters: voter, ...(again && vote === 'reject' ? { rechecks: voter } : {}) } }
        );
        if (!r.matchedCount) continue;
        updated = await publicDoc(pin._id);
      } else {
        updated = Object.assign(pin, update, { voters: [...new Set([...(pin.voters || []), voter])], ...(again && vote === 'reject' ? { rechecks: [...(pin.rechecks || []), voter] } : {}) });
      }
      broadcastEvent('hazard_status_changed', { pin: updated });
      return res.json({ success: true, data: publicPin(updated) });
    }
    res.status(503).json({ success: false, message: 'Please try again' });
  } catch (error) {
    sendError(res, error);
  }
});

// POST /api/pins/:id/flag - Report an offensive or private photo/note. Two different people
// hide it until an admin decides; the hazard itself stays on the map.
const FLAGS_TO_HIDE = 2;
app.post('/api/pins/:id/flag', voteLimit, async (req, res) => {
  try {
    const who = req.user ? req.user.sub : (typeof req.body?.deviceId === 'string' ? req.body.deviceId.slice(0, 64) : null);
    if (!who) return res.status(400).json({ success: false, message: 'deviceId is required' });
    const pin = await findHazardDoc(req.params.id, NO_PHOTO);
    if (!pin) return res.status(404).json({ success: false, message: 'Pin not found' });
    if (pin.contentReviewed) return res.json({ success: true, hidden: false }); // an admin already checked it
    let updated;
    if (hazardsCollection) {
      await hazardsCollection.updateOne({ _id: pin._id }, [
        { $set: { flaggers: { $setUnion: [{ $ifNull: ['$flaggers', []] }, [who]] } } },
        { $set: { contentFlags: { $size: '$flaggers' }, contentHidden: { $gte: [{ $size: '$flaggers' }, FLAGS_TO_HIDE] } } }
      ]);
      updated = await publicDoc(pin._id);
    } else {
      pin.flaggers = [...new Set([...(pin.flaggers || []), who])];
      pin.contentFlags = pin.flaggers.length;
      pin.contentHidden = pin.contentFlags >= FLAGS_TO_HIDE;
      updated = pin;
    }
    broadcastEvent('hazard_status_changed', { pin: updated });
    res.json({ success: true, hidden: !!updated.contentHidden, data: publicPin(updated) });
  } catch (error) {
    sendError(res, error);
  }
});

// PATCH /api/pins/:id/content - Admin decision on a flagged photo/note
app.patch('/api/pins/:id/content', otpAuth.requireAdmin, async (req, res) => {
  const action = req.body && req.body.action;
  if (!['keep', 'remove'].includes(action)) return res.status(400).json({ success: false, message: 'action must be keep or remove' });
  try {
    const pin = await findHazardDoc(req.params.id, NO_PHOTO);
    if (!pin) return res.status(404).json({ success: false, message: 'Pin not found' });
    const update = {
      flaggers: [], contentFlags: 0, contentHidden: false, updatedAt: new Date().toISOString(),
      ...(action === 'keep' ? { contentReviewed: true } : { photoUrl: null, photoHash: null, description: '' })
    };
    let updated;
    if (hazardsCollection) {
      await hazardsCollection.updateOne({ _id: pin._id }, { $set: update });
      updated = await publicDoc(pin._id);
    } else {
      updated = Object.assign(pin, update);
    }
    broadcastEvent('hazard_status_changed', { pin: updated });
    res.json({ success: true, data: publicPin(updated) });
  } catch (error) {
    sendError(res, error);
  }
});

// ==========================================
// 4B. COMMENTS
// ==========================================
const commentLimit = limiter(10, Number(process.env.COMMENT_LIMIT) || 10, 'You are commenting very quickly. Wait a few minutes and try again.', true);
const isAdminRequest = req => !!req.user && req.user.role === 'admin';

// Keeps the numbers stored with the hazard right and tells everybody looking at it
async function updateCommentTotals(pinId, event = {}) {
  const doc = await findHazardDoc(pinId, NO_PHOTO);
  if (!doc) return null;
  const totals = await comments.totals(pinId);
  let pin;
  if (hazardsCollection) {
    await hazardsCollection.updateOne({ _id: doc._id }, { $set: totals });
    pin = await publicDoc(doc._id);
  } else {
    pin = Object.assign(doc, totals);
  }
  broadcastEvent('hazard_comments_changed', { pin, ...event });
  return totals;
}

app.get('/api/pins/:id/comments', async (req, res) => {
  try {
    res.set('Cache-Control', 'no-store');
    res.json({ success: true, data: await comments.list(String(req.params.id), authorOf(req), isAdminRequest(req)) });
  } catch (error) {
    sendError(res, error);
  }
});

app.post('/api/pins/:id/comments', commentLimit, otpAuth.requireUserIfEnabled, async (req, res) => {
  try {
    const author = authorOf(req);
    if (!author) return res.status(400).json({ success: false, message: 'deviceId is required' });
    const clean = cleanText(req.body && req.body.text);
    if (clean.error) return res.status(400).json({ success: false, code: clean.error, message: clean.message });
    const pin = await findHazardDoc(req.params.id, NO_PHOTO);
    if (!pin) return res.status(404).json({ success: false, code: 'not_found', message: 'This hazard no longer exists' });
    const pinId = String(pin._id || pin.id), admin = isAdminRequest(req);
    const out = await comments.add(pinId, author, clean.text, admin);
    if (out.full) return res.status(409).json({ success: false, code: 'full', message: 'This hazard has too many comments' });
    if (!out.repeated) await updateCommentTotals(pinId, { added: true, source: maskDevice(req.body.deviceId) });
    res.status(out.repeated ? 200 : 201).json({ success: true, data: comments.publicView(out.comment, author, admin) });
  } catch (error) {
    sendError(res, error);
  }
});

// The writer, or an admin, deletes a comment
app.delete('/api/comments/:id', limiter(10, 60, 'Too many deletions in a short time. Try again later.', true), async (req, res) => {
  try {
    const comment = await comments.get(req.params.id);
    if (!comment) return res.status(404).json({ success: false, code: 'not_found', message: 'This comment no longer exists' });
    if (comment.author !== authorOf(req) && !isAdminRequest(req)) return res.status(403).json({ success: false, code: 'not_owner', message: 'Only the person who wrote this can delete it' });
    await comments.remove(comment.id);
    await updateCommentTotals(comment.pinId);
    res.json({ success: true });
  } catch (error) {
    sendError(res, error);
  }
});

// Complain about a comment: two people hide it until an admin decides.
// { block: true } also hides everything that person writes, for the one who asked.
app.post('/api/comments/:id/flag', voteLimit, async (req, res) => {
  try {
    const me = authorOf(req);
    if (!me) return res.status(400).json({ success: false, message: 'deviceId is required' });
    const comment = await comments.get(req.params.id);
    if (!comment) return res.status(404).json({ success: false, code: 'not_found', message: 'This comment no longer exists' });
    if (comment.author === me) return res.status(400).json({ success: false, message: 'This is your own comment' });
    const hidden = await comments.flag(comment, me);
    if (req.body && req.body.block === true) await comments.block(me, comment.author);
    await updateCommentTotals(comment.pinId);
    res.json({ success: true, hidden });
  } catch (error) {
    sendError(res, error);
  }
});

app.patch('/api/comments/:id', otpAuth.requireAdmin, async (req, res) => {
  const action = req.body && req.body.action;
  if (!['keep', 'remove'].includes(action)) return res.status(400).json({ success: false, message: 'action must be keep or remove' });
  try {
    const comment = await comments.get(req.params.id);
    if (!comment) return res.status(404).json({ success: false, code: 'not_found', message: 'This comment no longer exists' });
    await (action === 'keep' ? comments.keep(comment.id) : comments.remove(comment.id));
    await updateCommentTotals(comment.pinId);
    res.json({ success: true });
  } catch (error) {
    sendError(res, error);
  }
});

// ==========================================
// 4C. NEWS ABOUT MY REPORTS
// ==========================================
// The phone asks now and then, also with the app closed, and shows what is new as
// notifications. { ids: [hazards], since: time of the last answer }. Nothing is stored.
app.post('/api/updates', limiter(10, 30, 'Too many requests. Try again later.'), async (req, res) => {
  try {
    const now = new Date().toISOString();
    const ids = [...new Set((Array.isArray(req.body && req.body.ids) ? req.body.ids : []).filter(id => typeof id === 'string' && /^[\w-]{1,64}$/.test(id)))].slice(0, 100);
    const asked = Date.parse(req.body && req.body.since);
    // Never more than two weeks back; the first request only starts the clock
    if (!ids.length || !Number.isFinite(asked)) return res.json({ success: true, now, data: [] });
    const since = new Date(Math.max(asked, Date.now() - 14 * 24 * 3600 * 1000)).toISOString();
    let list;
    if (hazardsCollection) {
      const _ids = ids.filter(id => ObjectId.isValid(id)).map(id => new ObjectId(id));
      list = (await hazardsCollection.find({ _id: { $in: _ids } }, { projection: { type: 1, civicStatus: 1, civicUpdatedAt: 1, verifiedAt: 1 } }).toArray()).map(toPinDoc);
    } else {
      list = pins.filter(p => ids.includes(p.id));
    }
    const written = await comments.since(ids, since, authorOf(req) || '');
    const data = [];
    for (const p of list) {
      const id = String(p.id);
      if (p.civicStatus === 'resolved' && p.civicUpdatedAt > since) data.push({ id, type: p.type, kind: 'repaired' });
      else if (p.verifiedAt > since) data.push({ id, type: p.type, kind: 'verified' });
      const mine = written.filter(c => c.pinId === id);
      if (mine.length) data.push({ id, type: p.type, kind: 'comment', count: mine.length, text: mine.sort((x, y) => (x.createdAt < y.createdAt ? 1 : -1))[0].text });
    }
    res.json({ success: true, now, data });
  } catch (error) {
    sendError(res, error);
  }
});

// ==========================================
// 5. NOTIFICATION DISPATCH (TEST / MANUAL)
// ==========================================

// POST /api/notify - Send direct FCM notification test
app.post('/api/notify', otpAuth.requireAdmin, async (req, res) => {
  try {
    const { title, body, topic, data } = req.body || {};
    if (typeof title !== 'string' || typeof body !== 'string' || !title.trim() || title.length > 100 || body.length > 500) {
      return res.status(400).json({ success: false, message: 'title (≤100 chars) and body (≤500 chars) are required' });
    }
    if (topic !== undefined && !/^[a-zA-Z0-9_-]{1,64}$/.test(String(topic))) {
      return res.status(400).json({ success: false, message: 'Invalid topic' });
    }
    if (!messaging) {
      return res.json({
        success: true,
        mocked: true,
        message: 'Firebase Messaging not initialized. Notification logged locally.',
        payload: { title, body, topic, data }
      });
    }

    const response = await messaging.send({
      topic: topic || 'hazard_alerts',
      notification: { title, body },
      data: data || {}
    });

    res.json({ success: true, messageId: response });
  } catch (error) {
    sendError(res, error);
  }
});

// ==========================================
// 6. MUNICIPAL REPORT GENERATION (PDF & CSV)
// ==========================================

// GET /api/pins/:id/report - Generate formatted municipal PDF report
app.get('/api/pins/:id/report', limiter(10, 30, 'Too many reports requested. Try again later.'), async (req, res) => {
  try {
    const pin = toPinDoc(await findHazardDoc(req.params.id));
    if (!pin) return res.status(404).json({ success: false, message: 'Pin not found' });
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="RoadBump-${String(pin.id).replace(/[^\w-]/g, '')}.pdf"`);
    writeReportPdf(pin, res);
  } catch (error) {
    sendError(res, error);
  }
});

// GET /api/pins/export/csv - Export CSV of all hazards
app.get('/api/export/csv', otpAuth.requireAdmin, async (req, res) => {
  try {
    let list = pins;
    if (hazardsCollection) {
      const snap = await hazardsCollection.find({}, { projection: NO_PHOTO }).toArray();
      list = snap.map(toPinDoc);
    }

    const header = ['id', 'type', 'severity', 'latitude', 'longitude', 'status', 'confirmations', 'createdAt'].join(',');
    const rows = list.map(p => [
      `"${p.id}"`,
      `"${p.type}"`,
      `"${p.severity}"`,
      p.latitude,
      p.longitude,
      `"${p.status}"`,
      p.confirmations,
      `"${p.createdAt}"`
    ].join(','));

    const csvContent = [header, ...rows].join('\n');
    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', 'attachment; filename="roadbump-hazards.csv"');
    res.send(csvContent);
  } catch (error) {
    sendError(res, error);
  }
});

// ==========================================
// 6B. GOOGLE SHEETS SYNC ENDPOINTS
// ==========================================

// POST /api/pins/:id/google-sheets - Sync a hazard pin & PDF report to Google Sheets
app.post('/api/pins/:id/google-sheets', otpAuth.requireAdmin, async (req, res) => {
  try {
    const pin = toPinDoc(await findHazardDoc(req.params.id));
    if (!pin) return res.status(404).json({ success: false, error: 'Hazard not found' });
    const result = await uploadReportToGoogleSheets(await reportPdfBuffer(pin), reportMetadata(pin), {
      enabled: true,
      webhookUrl: process.env.GOOGLE_SHEETS_WEBHOOK_URL || ''
    });
    res.json({ message: 'Hazard report synced to Google Sheets', ...result, success: true });
  } catch (error) {
    sendError(res, error);
  }
});

// GET /api/google-sheets/records - Get all local cached Google Sheets records
app.get('/api/google-sheets/records', otpAuth.requireAdmin, (req, res) => {
  try {
    const records = loadLocalSheetsRecords();
    res.json({
      success: true,
      count: records.length,
      records: records,
      webhookConfigured: Boolean(process.env.GOOGLE_SHEETS_WEBHOOK_URL)
    });
  } catch (error) {
    sendError(res, error);
  }
});

// GET /api/google-sheets/template - Get Google Apps Script Webhook template for zero-friction setup
app.get('/api/google-sheets/template', otpAuth.requireAdmin, (req, res) => {
  try {
    const script = getGoogleAppsScriptTemplate();
    res.json({
      success: true,
      instructions: [
        '1. Open Google Sheets (https://sheets.new) and create a new spreadsheet',
        '2. In the top menu, go to Extensions -> Apps Script',
        '3. Delete any default code, paste the script provided in `script` below, and click Save (Floppy disk icon)',
        '4. Click Deploy -> New deployment -> Select type: Web app',
        '5. Set "Execute as": "Me" and "Who has access": "Anyone"',
        '6. Click Deploy, copy the Web App URL, and paste it into backend/.env as GOOGLE_SHEETS_WEBHOOK_URL'
      ],
      script: script
    });
  } catch (error) {
    sendError(res, error);
  }
});

// ==========================================
// 7. STATISTICS ENDPOINT
// ==========================================
app.get('/api/stats', otpAuth.requireAdmin, async (req, res) => {
  try {
    let stats = {
      total: 0,
      byStatus: {},
      byType: {},
      recent24h: 0
    };
    const now = new Date();
    const yesterday = new Date(now.getTime() - 24 * 60 * 60 * 1000);

    if (hazardsCollection) {
      // Aggregation pipeline for stats
      const aggResult = await hazardsCollection.aggregate([
        {
          $facet: {
            total: [{ $count: 'count' }],
            byStatus: [
              { $group: { _id: '$status', count: { $sum: 1 } } }
            ],
            byType: [
              { $group: { _id: '$type', count: { $sum: 1 } } }
            ],
            recent24h: [
              { $match: { createdAt: { $gte: yesterday.toISOString() } } },
              { $count: 'count' }
            ]
          }
        }
      ]).toArray();

      if (aggResult.length > 0) {
        const [result] = aggResult;
        stats.total = result.total[0]?.count || 0;
        result.byStatus.forEach(item => {
          stats.byStatus[item._id] = item.count;
        });
        result.byType.forEach(item => {
          stats.byType[item._id] = item.count;
        });
        stats.recent24h = result.recent24h[0]?.count || 0;
      }
    } else {
      // in-memory fallback
      stats.total = pins.length;
      pins.forEach(pin => {
        stats.byStatus[pin.status] = (stats.byStatus[pin.status] || 0) + 1;
        stats.byType[pin.type] = (stats.byType[pin.type] || 0) + 1;
        const pinDate = new Date(pin.createdAt);
        if (pinDate >= yesterday) {
          stats.recent24h += 1;
        }
      });
    }

    res.json({ success: true, data: stats });
  } catch (error) {
    sendError(res, error);
  }
});

// ==========================================
// 8. AI HAZARD TRIAGE & DISPATCH RECOMMENDATIONS (FreeLLMAPI on port 3001)
// ==========================================
app.post('/api/pins/:id/ai-analyze', otpAuth.requireAdmin, async (req, res) => {
  try {
    const pin = await findHazardDoc(req.params.id);
    if (!pin) return res.status(404).json({ success: false, message: 'Pin not found' });

    // Any OpenAI-compatible chat endpoint (LLM_API_URL, LLM_API_KEY, LLM_MODEL)
    const url = process.env.LLM_API_URL || 'http://127.0.0.1:3001/v1/chat/completions';
    let analysis = null;
    try {
      const llmRes = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${process.env.LLM_API_KEY || ''}` },
        signal: AbortSignal.timeout(15000),
        body: JSON.stringify({
          model: process.env.LLM_MODEL || 'gpt-4o-mini',
          max_tokens: 200,
          messages: [
            { role: 'system', content: 'You help a municipal road department triage citizen hazard reports. Reply with exactly 3 short bullet points: risk to road users, suggested repair type, suggested urgency. Use only the facts given; do not invent crew names, ward numbers or deadlines.' },
            { role: 'user', content: `Type: ${pin.type}. Severity reported: ${pin.severity}. Community confirmations: ${pin.confirmations || 0}, disputes: ${pin.rejections || 0}. Reports merged: ${pin.reportCount || 1}. Source: ${pin.source}. Note: ${pin.description || 'none'}.` }
          ]
        })
      });
      if (llmRes.ok) {
        const data = await llmRes.json();
        analysis = data.choices?.[0]?.message?.content || null;
      }
    } catch (_) { /* unreachable or timed out */ }

    if (!analysis) {
      return res.status(503).json({ success: false, message: 'AI triage is not available right now. Configure LLM_API_URL on the server.' });
    }
    res.json({ success: true, hazardId: String(pin.id || pin._id), analysis });
  } catch (error) {
    sendError(res, error);
  }
});

// Admin workflow: dispatched -> resolved (repaired), or rejected (not a real hazard)
app.patch('/api/pins/:id/civic', otpAuth.requireAdmin, async (req, res) => {
  const { civicStatus, note } = req.body || {};
  const allowed = { pending: null, dispatched: 'verified', resolved: 'resolved', rejected: 'flagged' };
  if (!(civicStatus in allowed)) return res.status(400).json({ success: false, message: 'civicStatus must be pending, dispatched, resolved or rejected' });
  try {
    const doc = await findHazardDoc(req.params.id, NO_PHOTO);
    if (!doc) return res.status(404).json({ success: false, message: 'Pin not found' });
    const update = {
      civicStatus,
      civicNote: note ? String(note).slice(0, 500) : (doc.civicNote || null),
      civicUpdatedAt: new Date().toISOString(),
      civicUpdatedBy: req.user ? req.user.sub : 'admin-key',
      updatedAt: new Date().toISOString()
    };
    if (allowed[civicStatus]) update.status = allowed[civicStatus];
    let updated;
    if (hazardsCollection) {
      await hazardsCollection.updateOne({ _id: doc._id }, { $set: update });
      updated = await publicDoc(doc._id);
    } else {
      Object.assign(doc, update);
      updated = doc;
    }
    broadcastEvent('hazard_status_changed', { pin: updated });
    res.json({ success: true, data: publicPin(updated) });
  } catch (error) {
    sendError(res, error);
  }
});

// ==========================================
// 9. NETWORK INFO (for debugging / adb reverse)
// ==========================================

// GET /api/network-info - Returns host IP addresses and USB tethering connection info
app.get('/api/network-info', (req, res, next) => (process.env.NODE_ENV === 'production' ? otpAuth.requireAdmin(req, res, next) : next()), (req, res) => {
  const os = require('os');
  const interfaces = os.networkInterfaces();
  const addresses = [];

  for (const name of Object.keys(interfaces)) {
    for (const iface of interfaces[name]) {
      if (iface.family === 'IPv4' && !iface.internal) {
        addresses.push({
          interface: name,
          ip: iface.address
        });
      }
    }
  }

  res.json({
    success: true,
    port: PORT,
    clientIp: req.ip,
    hostAddresses: addresses,
    adbCommands: {
      reverseFrontend: 'adb reverse tcp:3000 tcp:3000',
      reverseBackend: 'adb reverse tcp:5000 tcp:5000',
      oneLiner: 'adb reverse tcp:3000 tcp:3000 && adb reverse tcp:5000 tcp:5000'
    }
  });
});

// ==========================================
// 10. SERVE STATIC FRONTEND & CLIENT ROUTING
// ==========================================
const distPath = path.join(__dirname, '../frontend/dist');
if (fs.existsSync(distPath)) {
  app.use(express.static(distPath));
  console.log(`📦 Serving production frontend build from ${distPath}`);
}

app.use((req, res, next) => {
  if (req.method === 'GET' && !req.path.startsWith('/api')) {
    const indexPath = path.join(__dirname, '../frontend/dist/index.html');
    if (fs.existsSync(indexPath)) {
      return res.sendFile(indexPath);
    }
  }
  next();
});

function startServer() {
  // Start Server listening on all network interfaces (0.0.0.0)
  app.listen(PORT, '0.0.0.0', () => {
    console.log(`🚀 RoadBump Server is running on all interfaces: http://0.0.0.0:${PORT}`);
  });

  // Port 80 listener so http://172.16.2.161 (without port number) opens RoadBump immediately
  // Development convenience only: serve the web build on port 80 of the LAN IP
  if (!IS_PROD && process.env.ENABLE_PORT80 !== 'false') try {
    const http80 = express();
    http80.use(cors());
    if (fs.existsSync(distPath)) {
      http80.use(express.static(distPath));
    }
    http80.use((req, res) => {
      const indexPath = path.join(__dirname, '../frontend/dist/index.html');
      if (fs.existsSync(indexPath)) {
        return res.sendFile(indexPath);
      }
      res.redirect(`http://${req.hostname}:${PORT}${req.url}`);
    });
    http80.listen(80, '0.0.0.0', () => {
      console.log(`🌐 Port 80 HTTP server active: http://0.0.0.0/ serving RoadBump`);
    }).on('error', (e) => {
      console.log('Port 80 notice:', e.message);
    });
  } catch (_) {}
}

if (require.main === module) {
  startServer();
  // Render/containers send SIGTERM on deploy: finish in-flight requests, close the DB
  const shutdown = (sig) => {
    console.log(`${sig} received, shutting down`);
    for (const c of sseClients) { try { c.end(); } catch { /* gone */ } }
    Promise.resolve(mongoClient && mongoClient.close()).finally(() => process.exit(0));
    setTimeout(() => process.exit(0), 8000).unref();
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

// For tests: the Express app without network listeners or a database
module.exports = {
  app,
  expireStalePins,
  _testing: {
    retryCityUploads,
    makeCityUploadDue(id) { const p = pins.find(x => x.id === id); if (p?.cityUpload) p.cityUpload.nextAt = new Date(0).toISOString(); },
    distanceMeters,
    headingDiff,
    // In-memory only: backdate a pin to test fading
    agePin(id, days) {
      const p = pins.find(x => x.id === id), back = v => v && new Date(Date.parse(v) - days * 24 * 3600 * 1000).toISOString();
      if (p) for (const f of ['createdAt', 'lastConfirmedAt', 'verifiedAt', 'approvedAt']) p[f] = back(p[f]);
      return !!p;
    }
  }
};
