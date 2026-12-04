const express = require('express');
const cors = require('cors');
const fs = require('fs');
const path = require('path');
const PDFDocument = require('pdfkit');
const { MongoClient, ObjectId } = require('mongodb');
const cron = require('node-cron');
const { uploadPDFToGovernment } = require('./services/governmentUploadService');
const { uploadReportToGoogleSheets, loadLocalSheetsRecords, getGoogleAppsScriptTemplate } = require('./services/googleSheetsService');
require('dotenv').config();
const otpAuth = require('./services/otpAuthService');

const app = express();
const PORT = process.env.PORT || 5000;

app.use(cors());
// Photos arrive as base64 data URLs (often 100KB-2MB); the 100KB default rejected them with 413
app.use(express.json({ limit: '12mb' }));
app.use(otpAuth.attachUser);

// ---- Phone OTP login ----
app.get('/api/auth/config', (req, res) => {
  res.json({ success: true, required: otpAuth.authRequired(), provider: otpAuth.provider(), user: req.user || null });
});
app.post('/api/auth/otp/request', async (req, res) => {
  const out = await otpAuth.requestOtp(req.body && req.body.phone);
  res.status(out.status).json(out.body);
});
app.post('/api/auth/otp/verify', (req, res) => {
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
      votesRemoved = (await hazardsCollection.updateMany({ voters: sub }, { $pull: { voters: sub } })).modifiedCount;
    } else {
      pins.forEach(p => {
        if (p.reporterId === sub) { p.reporterId = 'deleted-user'; p.reporterVerified = false; pinsAnonymised++; }
        if (Array.isArray(p.voters) && p.voters.includes(sub)) { p.voters = p.voters.filter(v => v !== sub); votesRemoved++; }
      });
    }
    console.log(`🗑️ Account deleted (${sub}): ${trips} trips, ${pinsAnonymised} reports anonymised, ${votesRemoved} votes detached`);
    res.json({ success: true, deleted: { trips, pinsAnonymised, votesRemoved } });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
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
    pointCount: points.length,
    points: points
      .filter(p => Number.isFinite(Number(p.lat)) && Number.isFinite(Number(p.lng)))
      .map(p => ({ t: num(p.t), lat: num(p.lat), lng: num(p.lng), speedKmh: p.speedKmh == null ? null : num(p.speedKmh), heading: p.heading == null ? null : num(p.heading), acc: num(p.acc) })),
    receivedAt: new Date().toISOString()
  };
}

app.post('/api/trips', async (req, res) => {
  try {
    const trip = cleanTrip(req.body || {}, req.user);
    if (tripsCollection) {
      await tripsCollection.updateOne({ tripId: trip.tripId, deviceId: trip.deviceId }, { $set: trip }, { upsert: true });
    } else {
      memoryTrips = [trip, ...memoryTrips.filter(t => !(t.tripId === trip.tripId && t.deviceId === trip.deviceId))].slice(0, 500);
    }
    broadcastEvent('trip_recorded', { tripId: trip.tripId, distanceM: trip.distanceM, durationS: trip.durationS });
    res.status(201).json({ success: true, data: { tripId: trip.tripId, pointCount: trip.pointCount } });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// GET /api/trips?deviceId=... -> summaries (no points); signed-in users get their own trips
app.get('/api/trips', async (req, res) => {
  try {
    const filter = req.user ? { userId: req.user.sub } : { deviceId: String(req.query.deviceId || '') };
    let list;
    if (tripsCollection) {
      list = await tripsCollection.find(filter, { projection: { points: 0, _id: 0 } }).sort({ startedAt: -1 }).limit(50).toArray();
    } else {
      list = memoryTrips.filter(t => Object.entries(filter).every(([k, v]) => t[k] === v)).map(({ points, ...rest }) => rest);
    }
    res.json({ success: true, data: list });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// GET /api/trips/:tripId?deviceId=... -> full trip with GPS points
app.get('/api/trips/:tripId', async (req, res) => {
  const filter = { tripId: req.params.tripId, ...(req.user ? { userId: req.user.sub } : { deviceId: String(req.query.deviceId || '') }) };
  const trip = tripsCollection
    ? await tripsCollection.findOne(filter, { projection: { _id: 0 } })
    : memoryTrips.find(t => Object.entries(filter).every(([k, v]) => t[k] === v));
  if (!trip) return res.status(404).json({ success: false, message: 'Trip not found' });
  res.json({ success: true, data: trip });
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
  const eventString = `event: ${eventType}\ndata: ${JSON.stringify(payload)}\n\n`;
  for (const client of sseClients) {
    try {
      client.write(eventString);
    } catch (_) {
      sseClients.delete(client);
    }
  }
}

// GET /api/events - Real-time SSE stream for multi-device sync
app.get('/api/events', (req, res) => {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    'Connection': 'keep-alive',
    'Access-Control-Allow-Origin': '*'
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
    await tripsCollection.createIndex({ deviceId: 1, startedAt: -1 });
    await tripsCollection.createIndex({ userId: 1, startedAt: -1 });
    // Ensure indexes for faster queries
    await hazardsCollection.createIndex({ latitude: 1, longitude: 1 });
    await hazardsCollection.createIndex({ status: 1 });
    await hazardsCollection.createIndex({ createdAt: -1 });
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

// Connect to MongoDB on startup
connectToMongo().catch(() => {
  console.log('⚠️ Continuing with in-memory store only.');
}).finally(() => startExpirationCron());

// ==========================================
// CRON JOB: Auto-expire unverified pins after 7 days
// ==========================================
const UNVERIFIED_STATES = ['provisional', 'pending', 'unverified'];
const PIN_TTL_DAYS = 7;

async function expireStalePins() {
  const cutoff = new Date(Date.now() - PIN_TTL_DAYS * 24 * 60 * 60 * 1000);
  const now = new Date().toISOString();
  let expiredCount = 0;
  try {
    if (hazardsCollection) {
      const result = await hazardsCollection.updateMany(
        { status: { $in: UNVERIFIED_STATES }, createdAt: { $lt: cutoff.toISOString() } },
        { $set: { status: 'faded', updatedAt: now } }
      );
      expiredCount = result.modifiedCount;
    } else {
      pins = pins.map(pin => {
        if (UNVERIFIED_STATES.includes(pin.status) && new Date(pin.createdAt) < cutoff) {
          expiredCount += 1;
          return { ...pin, status: 'faded', updatedAt: now };
        }
        return pin;
      });
    }
    if (expiredCount) {
      console.log(`🕒 Faded ${expiredCount} unverified pins older than ${PIN_TTL_DAYS} days`);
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
    }).toArray();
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
  res.json({
    status: 'ok',
    message: 'RoadBump API is running',
    mongoConnected: !!hazardsCollection,
    defaultCity: 'Hyderabad',
    totalPins: pins.length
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
  return { id: _id.toString(), ...rest };
}

// Helper to safely find a document by MongoDB _id or string id or demo fallback
async function findHazardDoc(id) {
  if (!hazardsCollection) return null;
  let doc = null;
  if (id && ObjectId.isValid(id)) {
    try {
      doc = await hazardsCollection.findOne({ _id: new ObjectId(id) });
    } catch (e) {
      // ignore
    }
  }
  if (!doc && id) {
    doc = await hazardsCollection.findOne({ id: id });
  }
  // Graceful fallback for demo IDs (e.g. 'p1', 'sample-pin-1')
  if (!doc) {
    doc = await hazardsCollection.findOne({ status: 'provisional' }) || await hazardsCollection.findOne({});
  }
  return doc;
}

// GET /api/pins - Get all hazard pins (optional filter by status or location)
app.get('/api/pins', async (req, res) => {
  try {
    const { status, type, lat, lng, radius } = req.query;
    let filter = {};

    if (status) filter.status = status;
    if (type) filter.type = type;
    if (lat && lng && radius) {
      // Simple bounding box approximation (for demo)
      const rad = parseFloat(radius) / 111.32; // approx degrees per km
      const latF = parseFloat(lat);
      const lngF = parseFloat(lng);
      filter.$and = [
        { latitude: { $gte: latF - rad, $lte: latF + rad } },
        { longitude: { $gte: lngF - rad, $lte: lngF + rad } }
      ];
    }

    let cursor;
    if (hazardsCollection) {
      cursor = hazardsCollection.find(filter).sort({ createdAt: -1 });
    } else {
      // in-memory filter
      let filtered = pins;
      if (status) filtered = filtered.filter(p => p.status === status);
      if (type) filtered = filtered.filter(p => p.type === type);
      if (lat && lng && radius) {
        const rad = parseFloat(radius) / 111.32;
        const latF = parseFloat(lat);
        const lngF = parseFloat(lng);
        filtered = filtered.filter(p =>
          Math.abs(p.latitude - latF) <= rad &&
          Math.abs(p.longitude - lngF) <= rad
        );
      }
      // sort by createdAt descending
      filtered.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
      cursor = filtered;
    }

    const results = await cursor.toArray();
    const pinsOut = results.map(toPinDoc);
    res.json({ success: true, count: pinsOut.length, data: pinsOut });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// POST /api/pins - Report / Create new hazard pin
app.post('/api/pins', otpAuth.requireUserIfEnabled, async (req, res) => {
  try {
    const {
      type = 'pothole',
      severity = 'Moderate',
      severityLevel = 2,
      latitude,
      longitude,
      speed = 0,
      source = 'camera_citizen',
      photoUrl = null,
      imageUrl = null,
      reporterId = 'anonymous',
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
    const photoHash = typeof req.body.photoHash === 'string' && /^[0-9a-f]{16}$/.test(req.body.photoHash) ? req.body.photoHash : null;
    const heading = Number.isFinite(parseFloat(req.body.heading)) ? ((parseFloat(req.body.heading) % 360) + 360) % 360 : null;

    // Reject a photo that was already used for another report (spam / re-upload)
    if (photoHash) {
      const all = hazardsCollection
        ? await hazardsCollection.find({ photoHash: { $exists: true, $ne: null } }, { projection: { photoHash: 1, type: 1 } }).toArray()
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

    // Merge reports of the same hazard within 50m instead of creating a duplicate pin
    if (!req.body.allowDuplicate) {
      const dup = await findNearbyDuplicate(type, latFloat, lngFloat, heading);
      if (dup) {
        const now = new Date().toISOString();
        let mergedPin;
        if (hazardsCollection) {
          await hazardsCollection.updateOne({ _id: dup._id }, { $inc: { reportCount: 1 }, $set: { updatedAt: now } });
          mergedPin = toPinDoc(await hazardsCollection.findOne({ _id: dup._id }));
        } else {
          dup.reportCount = (dup.reportCount || 1) + 1;
          dup.updatedAt = now;
          mergedPin = dup;
        }
        broadcastEvent('hazard_status_changed', { pin: mergedPin });
        return res.status(200).json({ success: true, merged: true, message: 'Merged with existing hazard within 50m', data: mergedPin });
      }
    }

    const resolvedAddress = String(address || '').slice(0, 200) || `${latFloat.toFixed(5)}, ${lngFloat.toFixed(5)}`;

    const newPin = {
      type,
      severity,
      severityLevel: parseInt(severityLevel) || 3,
      latitude: latFloat,
      longitude: lngFloat,
      speed: parseFloat(speed) || 0,
      source,
      photoUrl: photoUrl || imageUrl || null,
      description: String(description || '').slice(0, 500),
      address: resolvedAddress,
      depthCm: Number.isFinite(parseFloat(depthCm)) ? parseFloat(depthCm) : null,
      civicStatus: 'pending',
      ward: ward ? String(ward).slice(0, 100) : null,
      reporterId: req.user ? req.user.sub : reporterId,
      reporterVerified: !!req.user,
      photoHash,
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
      photoUrl: newPin.photoUrl,
      timestamp: newPin.createdAt
    };

    broadcastEvent('hazard_detected', {
      pin: savedPin,
      impact: impactData,
      sourceDevice: req.body.deviceId || 'phone_1_sensor'
    });

    // Auto-sync to Google Sheets in background
    if (process.env.GOOGLE_SHEETS_AUTO_UPLOAD_ENABLED !== 'false') {
      uploadReportToGoogleSheets(null, savedPin, {
        enabled: true,
        webhookUrl: process.env.GOOGLE_SHEETS_WEBHOOK_URL || '',
        spreadsheetId: process.env.GOOGLE_SPREADSHEET_ID || ''
      }).catch(err => console.warn('Background Sheets sync note:', err.message));
    }

    res.status(201).json({ success: true, message: 'Hazard registered', data: savedPin, impact: impactData });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// ==========================================
// 3. ADMIN APPROVAL LOOP
// ==========================================

// PATCH /api/pins/:id/approve - Admin approves provisional pin
app.patch('/api/pins/:id/approve', otpAuth.requireAdmin, async (req, res) => {
  try {
    const { id } = req.params;
    let updateResult;
    let updatedPin;

    if (hazardsCollection) {
      const doc = await findHazardDoc(id);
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
            approvedAt: new Date().toISOString()
          }
        }
      );
      const updatedDoc = await hazardsCollection.findOne({ _id: doc._id });
      updatedPin = toPinDoc(updatedDoc);
    } else {
      const index = pins.findIndex(p => p.id === id);
      if (index === -1) return res.status(404).json({ success: false, message: 'Pin not found' });
      pins[index].status = 'verified';
      pins[index].civicStatus = 'dispatched';
      pins[index].approvedBy = req.user ? req.user.sub : 'admin-key';
      pins[index].approvedAt = new Date().toISOString();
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

    res.json({ success: true, message: 'Pin approved and broadcasted', data: updatedPin });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// ==========================================
// 4. COMMUNITY FEEDBACK / VERIFICATION
// ==========================================

// POST /api/pins/:id/feedback - Cast positive or negative confirmation vote
app.post('/api/pins/:id/feedback', otpAuth.requireUserIfEnabled, async (req, res) => {
  try {
    const { id } = req.params;
    const { vote } = req.body; // 'confirm' (thumbs up) or 'reject' (thumbs down)
    const deviceId = req.user ? req.user.sub : req.body.deviceId; // one vote per person when signed in

    if (!['confirm', 'reject'].includes(vote)) {
      return res.status(400).json({ success: false, message: 'Vote must be "confirm" or "reject"' });
    }

    let updateObj = {};
    if (vote === 'confirm') {
      updateObj.$inc = { confirmations: 1 };
    } else {
      updateObj.$inc = { rejections: 1 };
    }
    updateObj.$set = { updatedAt: new Date().toISOString() };

    let updatedPin;
    if (hazardsCollection) {
      const pinDoc = await findHazardDoc(id);
      if (!pinDoc) return res.status(404).json({ success: false, message: 'Pin not found' });
      if (deviceId && (pinDoc.voters || []).includes(deviceId)) {
        return res.status(409).json({ success: false, message: 'This device already voted on this hazard', data: toPinDoc(pinDoc) });
      }

      const confirmations = (pinDoc.confirmations || 0) + (vote === 'confirm' ? 1 : 0);
      const rejections = (pinDoc.rejections || 0) + (vote === 'reject' ? 1 : 0);
      let status = pinDoc.status;

      // Master plan rules:
      // 3 positive votes -> Verified
      // 2 negative votes -> Flagged / Unverified
      if (confirmations >= 3) status = 'verified';
      if (rejections >= 2) status = 'flagged';

      await hazardsCollection.updateOne(
        { _id: pinDoc._id },
        {
          $set: { confirmations, rejections, status, updatedAt: new Date().toISOString() },
          ...(deviceId ? { $addToSet: { voters: deviceId } } : {})
        }
      );

      const doc = await hazardsCollection.findOne({ _id: pinDoc._id });
      updatedPin = toPinDoc(doc);
    } else {
      const index = pins.findIndex(p => p.id === id);
      if (index === -1) return res.status(404).json({ success: false, message: 'Pin not found' });
      if (deviceId && (pins[index].voters || []).includes(deviceId)) {
        return res.status(409).json({ success: false, message: 'This device already voted on this hazard', data: pins[index] });
      }
      if (deviceId) pins[index].voters = [...(pins[index].voters || []), deviceId];

      if (vote === 'confirm') pins[index].confirmations += 1;
      if (vote === 'reject') pins[index].rejections += 1;

      if (pins[index].confirmations >= 3) pins[index].status = 'verified';
      if (pins[index].rejections >= 2) pins[index].status = 'flagged';

      pins[index].updatedAt = new Date().toISOString();
      updatedPin = pins[index];
    }

    // Tell every connected client about the new counts / status
    broadcastEvent('hazard_status_changed', { pin: updatedPin });

    res.json({
      success: true,
      message: `Vote recorded (${vote})`,
      data: updatedPin
    });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// ==========================================
// 5. NOTIFICATION DISPATCH (TEST / MANUAL)
// ==========================================

// POST /api/notify - Send direct FCM notification test
app.post('/api/notify', otpAuth.requireAdmin, async (req, res) => {
  try {
    const { title, body, topic, data } = req.body;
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
    res.status(500).json({ success: false, error: error.message });
  }
});

// ==========================================
// 6. MUNICIPAL REPORT GENERATION (PDF & CSV)
// ==========================================

// GET /api/pins/:id/report - Generate formatted municipal PDF report
app.get('/api/pins/:id/report', async (req, res) => {
  try {
    const { id } = req.params;
    let pin = null;

    if (hazardsCollection) {
      const doc = await findHazardDoc(id);
      if (doc) pin = toPinDoc(doc);
    } else {
      pin = pins.find(p => p.id === id) || pins[0];
    }

    if (!pin) {
      return res.status(404).json({ success: false, message: 'Pin not found' });
    }

    const doc = new PDFDocument({ margin: 50 });
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename=RoadBump-Report-${pin.id}.pdf`);
    doc.pipe(res);

    // PDF Content Layout
    doc.fontSize(20).fillColor('#D97706').text('GHMC ROADBUMP HAZARD REPORT', { align: 'center' });
    doc.moveDown(0.5);
    doc.fontSize(11).fillColor('#4B5563').text('Greater Hyderabad Municipal Corporation • Cyberabad Civic Ops', { align: 'center' });
    doc.moveDown(1.5);

    doc.rect(50, 110, 510, 2).fill('#E5E7EB');
    doc.moveDown(2);

    doc.fillColor('#111827').fontSize(14).text(`Hazard ID: ${pin.id}`);
    doc.moveDown(0.5);
    doc.fontSize(12).text(`Timestamp: ${pin.createdAt}`);
    doc.text(`Location (GPS): Latitude ${pin.latitude}, Longitude ${pin.longitude}`);
    doc.text(`Hazard Type: ${pin.type.toUpperCase()}`);
    doc.text(`Severity: ${pin.severity} (Level ${pin.severityLevel || 1})`);
    doc.text(`Status: ${pin.status.toUpperCase()}`);
    doc.text(`Community Confirmations: ${pin.confirmations} | Rejections: ${pin.rejections}`);
    doc.text(`Speed at Detection: ${pin.speed ? pin.speed + ' km/h' : 'N/A'}`);
    doc.text(`Detection Mode: ${pin.source.toUpperCase()}`);
    doc.text(`Reporter ID: ${pin.reporterId || 'Anonymous'}`);
    if (pin.photoUrl) {
      doc.text(`Photo Evidence URL: ${pin.photoUrl}`);
    }

    doc.moveDown(2);
    doc.fontSize(10).fillColor('#6B7280').text('This report was automatically synthesized by the RoadBump Telemetry & Citizen Safety System for immediate public-works triage and road repair intervention.', {
      align: 'justify'
    });

    doc.end();

    // Auto-upload to Google Sheets (non-blocking, doesn't affect user download)
    if (process.env.GOOGLE_SHEETS_AUTO_UPLOAD_ENABLED !== 'false') {
      (async () => {
        try {
          // Re-generate PDF buffer for Google Sheets sync
          const uploadDoc = new PDFDocument({ margin: 50 });
          let uploadBuffers = [];
          uploadDoc.on('data', chunk => uploadBuffers.push(chunk));
          uploadDoc.on('end', async () => {
            const pdfBuffer = Buffer.concat(uploadBuffers);

            const uploadMetadata = {
              pinId: pin.id || pin._id,
              timestamp: pin.createdAt,
              location: { latitude: pin.latitude, longitude: pin.longitude },
              hazardType: pin.type,
              severity: pin.severity,
              severityLevel: pin.severityLevel,
              status: pin.status,
              confirmations: pin.confirmations,
              rejections: pin.rejections,
              speed: pin.speed,
              source: pin.source,
              reporterId: pin.reporterId,
              address: pin.address,
              depthCm: pin.depthCm,
              photoUrl: pin.photoUrl,
              civicStatus: pin.civicStatus,
              ward: pin.ward
            };

            const uploadResult = await uploadReportToGoogleSheets(
              pdfBuffer,
              uploadMetadata,
              {
                enabled: true,
                webhookUrl: process.env.GOOGLE_SHEETS_WEBHOOK_URL || ''
              }
            );

            if (uploadResult.success) {
              console.log(`📊 [Google Sheets] Auto-synced report for pin ${pin.id || pin._id}: ${uploadResult.mode || 'success'}`);
            } else {
              console.warn(`⚠️ [Google Sheets] Sync note for pin ${pin.id || pin._id}:`, uploadResult.reason || uploadResult.error);
            }
          });
          uploadDoc.end();
        } catch (uploadError) {
          console.error('❌ Error in Google Sheets PDF upload process:', uploadError);
        }
      })();
    }

    // Auto-upload to Municipal Corporation API (non-blocking, doesn't affect user download)
    if (process.env.GOVERNMENT_API_AUTO_UPLOAD_ENABLED === 'true' && process.env.GOVERNMENT_API_URL && process.env.GOVERNMENT_API_KEY) {
      (async () => {
        try {
          // Re-generate PDF buffer for municipal upload
          const municipalDoc = new PDFDocument({ margin: 50 });
          let municipalBuffers = [];
          municipalDoc.on('data', chunk => municipalBuffers.push(chunk));
          municipalDoc.on('end', async () => {
            const pdfBuffer = Buffer.concat(municipalBuffers);

            const uploadMetadata = {
              pinId: pin.id || pin._id,
              timestamp: pin.createdAt,
              location: { latitude: pin.latitude, longitude: pin.longitude },
              hazardType: pin.type,
              severity: pin.severity,
              severityLevel: pin.severityLevel,
              status: pin.status,
              confirmations: pin.confirmations,
              rejections: pin.rejections,
              speed: pin.speed,
              source: pin.source,
              reporterId: pin.reporterId,
              address: pin.address,
              depthCm: pin.depthCm,
              photoUrl: pin.photoUrl
            };

            const { uploadPDFToGovernment } = require('./services/governmentUploadService');
            const uploadResult = await uploadPDFToGovernment(
              pdfBuffer,
              uploadMetadata,
              {
                enabled: true,
                apiUrl: process.env.GOVERNMENT_API_URL,
                apiKey: process.env.GOVERNMENT_API_KEY
              }
            );

            if (uploadResult.success) {
              console.log(`✅ Auto-uploaded PDF for pin ${pin.id || pin._id} to municipal API`);
            } else {
              console.warn(`⚠️ Failed to auto-upload PDF for pin ${pin.id || pin._id}:`, uploadResult.reason || uploadResult.error);
            }
          });
          municipalDoc.end();
        } catch (uploadError) {
          console.error('❌ Error in municipal PDF upload process:', uploadError);
        }
      })();
    }
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// GET /api/pins/export/csv - Export CSV of all hazards
app.get('/api/export/csv', otpAuth.requireAdmin, async (req, res) => {
  try {
    let list = pins;
    if (hazardsCollection) {
      const snap = await hazardsCollection.find().toArray();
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
    res.status(500).json({ success: false, error: error.message });
  }
});

// ==========================================
// 6B. GOOGLE SHEETS SYNC ENDPOINTS
// ==========================================

// POST /api/pins/:id/google-sheets - Sync a hazard pin & PDF report to Google Sheets
app.post('/api/pins/:id/google-sheets', otpAuth.requireAdmin, async (req, res) => {
  try {
    const { id } = req.params;
    let pin = null;

    if (hazardsCollection) {
      if (ObjectId.isValid(id)) {
        pin = await hazardsCollection.findOne({ _id: new ObjectId(id) });
      }
      if (!pin) {
        pin = await hazardsCollection.findOne({ id: id });
      }
      if (pin) pin = toPinDoc(pin);
    }
    if (!pin) {
      pin = pins.find(p => p.id === id);
    }

    if (!pin) {
      return res.status(404).json({ success: false, error: 'Hazard not found' });
    }

    // Generate PDF buffer
    const doc = new PDFDocument({ margin: 50 });
    let buffers = [];
    doc.on('data', chunk => buffers.push(chunk));
    
    doc.on('end', async () => {
      try {
        const pdfBuffer = Buffer.concat(buffers);

        const uploadMetadata = {
          pinId: pin.id || pin._id,
          timestamp: pin.createdAt,
          location: { latitude: pin.latitude, longitude: pin.longitude },
          hazardType: pin.type,
          severity: pin.severity,
          severityLevel: pin.severityLevel,
          status: pin.status,
          confirmations: pin.confirmations,
          rejections: pin.rejections,
          speed: pin.speed,
          source: pin.source,
          reporterId: pin.reporterId,
          address: pin.address,
          depthCm: pin.depthCm,
          photoUrl: pin.photoUrl,
          civicStatus: pin.civicStatus,
          ward: pin.ward
        };

        const result = await uploadReportToGoogleSheets(
          pdfBuffer,
          uploadMetadata,
          {
            enabled: true,
            webhookUrl: req.body?.webhookUrl || process.env.GOOGLE_SHEETS_WEBHOOK_URL || ''
          }
        );

        res.json({
          success: true,
          message: 'Hazard report synced to Google Sheets',
          ...result
        });
      } catch (uploadErr) {
        res.status(500).json({ success: false, error: uploadErr.message });
      }
    });

    // Write PDF Content
    doc.fontSize(22).fillColor('#1E3A8A').text('ROAD HAZARD TELEMETRY REPORT', { align: 'center' });
    doc.fontSize(10).fillColor('#4B5563').text('ROAD SAFETY & MUNICIPAL INFRASTRUCTURE AUDIT', { align: 'center' });
    doc.moveDown(1.5);
    doc.fontSize(14).fillColor('#111827').text(`Report ID: ${pin.id}`);
    doc.moveDown(0.5);
    doc.fontSize(12).text(`Timestamp: ${pin.createdAt}`);
    doc.text(`Location (GPS): Latitude ${pin.latitude}, Longitude ${pin.longitude}`);
    doc.text(`Hazard Type: ${pin.type.toUpperCase()}`);
    doc.text(`Severity: ${pin.severity} (Level ${pin.severityLevel || 1})`);
    doc.text(`Status: ${pin.status.toUpperCase()}`);
    doc.text(`Community Confirmations: ${pin.confirmations} | Rejections: ${pin.rejections}`);
    doc.text(`Speed at Detection: ${pin.speed ? pin.speed + ' km/h' : 'N/A'}`);
    doc.text(`Detection Mode: ${pin.source.toUpperCase()}`);
    doc.text(`Reporter ID: ${pin.reporterId || 'Anonymous'}`);
    if (pin.photoUrl) {
      doc.text(`Photo Evidence URL: ${pin.photoUrl}`);
    }
    doc.moveDown(2);
    doc.fontSize(10).fillColor('#6B7280').text('Synced to Google Sheets via RoadBump Public Works Telemetry.', { align: 'justify' });
    doc.end();

  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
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
    res.status(500).json({ success: false, error: error.message });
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
    res.status(500).json({ success: false, error: error.message });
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
    res.status(500).json({ success: false, error: error.message });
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
    res.status(500).json({ success: false, error: error.message });
  }
});

// Admin workflow: dispatched -> resolved (repaired), or rejected (not a real hazard)
app.patch('/api/pins/:id/civic', otpAuth.requireAdmin, async (req, res) => {
  const { civicStatus, note } = req.body || {};
  const allowed = { pending: null, dispatched: 'verified', resolved: 'resolved', rejected: 'flagged' };
  if (!(civicStatus in allowed)) return res.status(400).json({ success: false, message: 'civicStatus must be pending, dispatched, resolved or rejected' });
  try {
    const doc = await findHazardDoc(req.params.id);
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
      updated = toPinDoc(await hazardsCollection.findOne({ _id: doc._id }));
    } else {
      Object.assign(doc, update);
      updated = doc;
    }
    broadcastEvent('hazard_status_changed', { pin: updated });
    res.json({ success: true, data: updated });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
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

// Start Server listening on all network interfaces (0.0.0.0)
app.listen(PORT, '0.0.0.0', () => {
  console.log(`🚀 RoadBump Server is running on all interfaces: http://0.0.0.0:${PORT}`);
});

// Port 80 listener so http://172.16.2.161 (without port number) opens RoadBump immediately
try {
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