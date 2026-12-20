// ============================================================================
// Phone OTP login
//
// Providers (pick with OTP_PROVIDER, default "dev"):
//   dev    - code is logged on the server and returned to the app (demo only)
//   twilio - TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, TWILIO_FROM_NUMBER
//   msg91  - MSG91_AUTH_KEY, MSG91_TEMPLATE_ID (DLT template with ##OTP##)
//
// Tokens are stateless HMAC-signed { sub, exp }. Set AUTH_SECRET in .env so
// tokens survive restarts; otherwise a random secret is used per boot.
// Phone numbers are never stored on pins: users are identified by
// sub = sha256(phone) prefix.
// ============================================================================
const crypto = require('crypto');

const OTP_TTL_MS = 5 * 60 * 1000;
const RESEND_GAP_MS = 30 * 1000;
const MAX_SENDS_PER_HOUR = 5;
const MAX_VERIFY_ATTEMPTS = 5;
const TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000;

const SECRET = process.env.AUTH_SECRET || crypto.randomBytes(32).toString('hex');
if (!process.env.AUTH_SECRET) {
  console.warn('⚠️ AUTH_SECRET not set: login tokens reset when the server restarts');
}

const pending = new Map(); // phone -> { codeHash, expires, attempts, sends: [timestamps] }

const provider = () => (process.env.OTP_PROVIDER || 'dev').toLowerCase();

function normalizePhone(raw) {
  if (!raw) return null;
  let p = String(raw).replace(/[\s\-()]/g, '');
  if (/^\d{10}$/.test(p)) p = `+91${p}`; // default country: India
  if (!/^\+\d{10,15}$/.test(p)) return null;
  return p;
}

// ADMIN_PHONES=+919876543210,+918888888888 -> those numbers sign in as admins
function isAdminPhone(phone) {
  return (process.env.ADMIN_PHONES || '').split(',').map(p => normalizePhone(p.trim())).filter(Boolean).includes(phone);
}

const hash = (v) => crypto.createHash('sha256').update(String(v)).digest('hex');
const userIdFor = (phone) => `u_${hash(`roadbump:${phone}`).slice(0, 16)}`;
const maskPhone = (phone) => `${phone.slice(0, 3)}******${phone.slice(-4)}`;

async function sendSms(phone, code) {
  const p = provider();
  if (p === 'twilio') {
    const sid = process.env.TWILIO_ACCOUNT_SID;
    const auth = Buffer.from(`${sid}:${process.env.TWILIO_AUTH_TOKEN}`).toString('base64');
    const body = new URLSearchParams({
      To: phone,
      From: process.env.TWILIO_FROM_NUMBER || '',
      Body: `Your RoadBump code is ${code}. It expires in 5 minutes.`
    });
    const res = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${sid}/Messages.json`, {
      method: 'POST',
      headers: { Authorization: `Basic ${auth}`, 'Content-Type': 'application/x-www-form-urlencoded' },
      body
    });
    if (!res.ok) throw new Error(`Twilio error ${res.status}`);
    return;
  }
  if (p === 'msg91') {
    const url = new URL('https://control.msg91.com/api/v5/otp');
    url.searchParams.set('template_id', process.env.MSG91_TEMPLATE_ID || '');
    url.searchParams.set('mobile', phone.replace('+', ''));
    url.searchParams.set('otp', code);
    const res = await fetch(url, { method: 'POST', headers: { authkey: process.env.MSG91_AUTH_KEY || '' } });
    if (!res.ok) throw new Error(`MSG91 error ${res.status}`);
    return;
  }
  console.log(`🔐 [DEV OTP] ${maskPhone(phone)} -> ${code}`);
}

async function requestOtp(rawPhone) {
  const phone = normalizePhone(rawPhone);
  if (!phone) return { status: 400, body: { success: false, message: 'Enter a valid phone number' } };

  const now = Date.now();
  const entry = pending.get(phone) || { sends: [] };
  entry.sends = entry.sends.filter(t => now - t < 60 * 60 * 1000);
  const last = entry.sends[entry.sends.length - 1];
  if (last && now - last < RESEND_GAP_MS) {
    return { status: 429, body: { success: false, message: `Wait ${Math.ceil((RESEND_GAP_MS - (now - last)) / 1000)}s before requesting another code` } };
  }
  if (entry.sends.length >= MAX_SENDS_PER_HOUR) {
    return { status: 429, body: { success: false, message: 'Too many codes requested. Try again later.' } };
  }

  const code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
  entry.codeHash = hash(`${phone}:${code}`);
  entry.expires = now + OTP_TTL_MS;
  entry.attempts = 0;
  entry.sends.push(now);
  pending.set(phone, entry);

  try {
    await sendSms(phone, code);
  } catch (e) {
    console.error('OTP send failed:', e.message);
    return { status: 502, body: { success: false, message: 'Could not send the code. Try again.' } };
  }

  const body = { success: true, message: `Code sent to ${maskPhone(phone)}`, expiresInSec: OTP_TTL_MS / 1000 };
  // Demo mode only. Never returned in production unless the operator explicitly allows it.
  if (provider() === 'dev' && (process.env.NODE_ENV !== 'production' || process.env.ALLOW_DEV_OTP === 'true')) body.devCode = code;
  return { status: 200, body };
}

function signToken(payload) {
  const data = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = crypto.createHmac('sha256', SECRET).update(data).digest('base64url');
  return `${data}.${sig}`;
}

function verifyToken(token) {
  if (!token || !token.includes('.')) return null;
  const [data, sig] = token.split('.');
  const expected = crypto.createHmac('sha256', SECRET).update(data).digest('base64url');
  if (sig.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return null;
  try {
    const payload = JSON.parse(Buffer.from(data, 'base64url').toString());
    if (!payload.exp || payload.exp < Date.now()) return null;
    return payload;
  } catch {
    return null;
  }
}

function verifyOtp(rawPhone, code) {
  const phone = normalizePhone(rawPhone);
  const entry = phone && pending.get(phone);
  if (!entry || !entry.codeHash) return { status: 400, body: { success: false, message: 'Request a code first' } };
  if (Date.now() > entry.expires) {
    entry.codeHash = null;
    return { status: 400, body: { success: false, message: 'Code expired. Request a new one.' } };
  }
  entry.attempts += 1;
  if (entry.attempts > MAX_VERIFY_ATTEMPTS) {
    entry.codeHash = null;
    return { status: 429, body: { success: false, message: 'Too many wrong attempts. Request a new code.' } };
  }
  if (hash(`${phone}:${String(code).trim()}`) !== entry.codeHash) {
    return { status: 401, body: { success: false, message: 'Wrong code' } };
  }
  pending.delete(phone);
  const user = { sub: userIdFor(phone), phoneMasked: maskPhone(phone), role: isAdminPhone(phone) ? 'admin' : 'citizen' };
  const token = signToken({ ...user, exp: Date.now() + TOKEN_TTL_MS });
  return { status: 200, body: { success: true, token, user } };
}

// Express middleware: attaches req.user when a valid Bearer token is sent
function attachUser(req, _res, next) {
  const h = req.headers.authorization || '';
  const payload = h.startsWith('Bearer ') ? verifyToken(h.slice(7)) : null;
  if (payload) req.user = { sub: payload.sub, phoneMasked: payload.phoneMasked, role: payload.role || 'citizen' };
  next();
}

const authRequired = () => process.env.REQUIRE_AUTH === 'true';

// Blocks the route only when REQUIRE_AUTH=true
function requireUserIfEnabled(req, res, next) {
  if (authRequired() && !req.user) {
    return res.status(401).json({ success: false, code: 'auth_required', message: 'Sign in with your phone to report or vote' });
  }
  next();
}

// Admin-only routes: an admin login token, or the ADMIN_API_KEY header for server scripts
function requireAdmin(req, res, next) {
  const key = process.env.ADMIN_API_KEY;
  const given = req.headers['x-admin-key'];
  const digest = v => crypto.createHash('sha256').update(String(v)).digest();
  const keyOk = Boolean(key && given) && crypto.timingSafeEqual(digest(key), digest(given));
  if (keyOk || (req.user && req.user.role === 'admin')) return next();
  return res.status(req.user ? 403 : 401).json({ success: false, code: 'admin_required', message: 'Admin access required' });
}

module.exports = {
  requireAdmin,
  requestOtp,
  verifyOtp,
  attachUser,
  requireUserIfEnabled,
  authRequired,
  provider,
  _internal: { normalizePhone, signToken, verifyToken }
};
