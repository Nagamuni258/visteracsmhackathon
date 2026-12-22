// Distance, bearing and "is it ahead of me" rules. Pure functions; the background
// service has the same rules in NearbyHazards.java.
const rad = d => (d * Math.PI) / 180;

export function distanceMeters(lat1, lng1, lat2, lng2) {
  const a = Math.sin(rad(lat2 - lat1) / 2) ** 2 +
    Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(rad(lng2 - lng1) / 2) ** 2;
  return 2 * 6371000 * Math.asin(Math.sqrt(a));
}

export function bearingDegrees(lat1, lng1, lat2, lng2) {
  const y = Math.sin(rad(lng2 - lng1)) * Math.cos(rad(lat2));
  const x = Math.cos(rad(lat1)) * Math.sin(rad(lat2)) - Math.sin(rad(lat1)) * Math.cos(rad(lat2)) * Math.cos(rad(lng2 - lng1));
  return ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
}

// Smallest angle between two headings, 0..180
export const headingDiff = (a, b) => Math.abs(((a - b) % 360 + 540) % 360 - 180);

export const formatDistance = m => (m == null ? '—' : m < 1000 ? `${Math.round(m)} m` : `${(m / 1000).toFixed(1)} km`);

const CLOSED = ['flagged', 'faded', 'resolved'];
const OPPOSITE_DEG = 120;      // reported from the opposite lane: not ours
const AHEAD_DEG = 60;          // wider than the road ahead, narrower than side streets

// Nearest open hazard ahead: { pin, distance } or null.
// position: { latitude, longitude, course }. Without a course (standing, walking) nothing is
// hidden for being behind or in another lane: the nearest one counts.
export function hazardAhead(pins, position, rangeM) {
  const { latitude, longitude, course: heading = null } = position;
  const dLat = rangeM / 111000;
  let best = null;
  for (const pin of pins) {
    if (Math.abs(pin.latitude - latitude) > dLat) continue; // cheap test first
    if (CLOSED.includes(pin.status) || pin.civicStatus === 'resolved') continue;
    if (heading != null && pin.heading != null && headingDiff(heading, pin.heading) >= OPPOSITE_DEG) continue;
    const distance = distanceMeters(latitude, longitude, pin.latitude, pin.longitude);
    if (distance > rangeM || (best && distance >= best.distance)) continue;
    if (heading != null && distance >= 15 && headingDiff(heading, bearingDegrees(latitude, longitude, pin.latitude, pin.longitude)) > AHEAD_DEG) continue;
    best = { pin, distance };
  }
  return best;
}

// Warn about 12 seconds before reaching the hazard: 50 m on foot, 200 m at 60 km/h and above
export const alertRange = speedKmh => Math.min(200, Math.max(50, (speedKmh / 3.6) * 12));

// Only a motion sensor has noticed it so far: it may be nothing, and warnings say so
export const isUnconfirmed = pin => /^(vehicle|background)/.test(pin.source || '') && (pin.confirmations || 1) < 2 && !['verified', 'approved'].includes(pin.status);

// A confirmed hazard nobody has seen for 60 days. The server lets it fade after 90.
const STALE_MS = 60 * 24 * 3600 * 1000;
export const lastSeen = pin => Math.max(0, ...[pin.createdAt, pin.lastConfirmedAt, pin.verifiedAt, pin.approvedAt].map(v => Date.parse(v) || 0));
export const isStale = (pin, now = Date.now()) => ['verified', 'approved'].includes(pin.status) && pin.civicStatus !== 'resolved' && lastSeen(pin) > 0 && now - lastSeen(pin) > STALE_MS;

// Speed from the positions of the last seconds, for phones that do not report it. The wander
// of a phone that stands still stays within the position's own error, so it counts as zero.
export class SpeedEstimator {
  constructor() { this.fixes = []; this.kmh = 0; }

  push(latitude, longitude, accuracy, timeMs) {
    this.fixes = this.fixes.filter(f => timeMs - f.t <= 8000 && f.t < timeMs);
    const from = this.fixes[0];
    this.fixes.push({ latitude, longitude, t: timeMs });
    if (!from) this.kmh = 0; // the first position, or the first after a gap
    else if (timeMs - from.t >= 2500) {
      const d = distanceMeters(from.latitude, from.longitude, latitude, longitude), kmh = (d / (timeMs - from.t)) * 3600;
      if (d <= Math.max(6, accuracy || 0)) this.kmh = 0;
      else if (kmh < 200) this.kmh = kmh;
      else this.fixes = [this.fixes.at(-1)]; // a jump is not a speed: measure again from here
    }
    return this.kmh;
  }
}

// The point `meters` further along `heading` (negative: back)
export function moveAlong(latitude, longitude, heading, meters) {
  const north = (meters * Math.cos(rad(heading))) / 111195, east = (meters * Math.sin(rad(heading))) / (111195 * Math.cos(rad(latitude)));
  return { latitude: latitude + north, longitude: longitude + east };
}

// Did the phone really move since the last counted point? The GPS chip's own speed says so
// while driving, but it often reports 0 at walking pace. Then a step counts when it is clearly
// larger than the error of the position and the next position agrees.
export class StepFilter {
  constructor() { this.far = 0; }

  // d: metres since the last counted point, speedKmh: the chip's speed or null
  moved(d, speedKmh, accuracy) {
    if (speedKmh !== null && speedKmh > 1.5 && d >= 3) { this.far = 0; return true; }
    if (d < Math.max(6, 1.5 * (accuracy || 0))) { this.far = 0; return false; }
    this.far += 1;
    if (this.far < 2) return false;
    this.far = 0;
    return true;
  }
}

// The driving direction. GPS knows it only at some speed: the direction of a phone that is
// carried or lies still is noise. It is remembered through a stop at a junction.
const COURSE_KMH = 8, COURSE_KEEP_MS = 3 * 60000, COURSE_KEEP_M = 60;
export class Course {
  constructor() { this.last = null; }

  update({ latitude, longitude, heading, speedKmh, time }) {
    if (heading !== null && speedKmh >= COURSE_KMH) this.last = { heading, latitude, longitude, time };
    else if (this.last && (time - this.last.time > COURSE_KEEP_MS || distanceMeters(this.last.latitude, this.last.longitude, latitude, longitude) > COURSE_KEEP_M)) this.last = null;
    return this.last ? this.last.heading : null;
  }
}
