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
const SAME_DIRECTION_DEG = 45; // reports from the opposite lane are not ours
const AHEAD_DEG = 60;          // wider than the road ahead, narrower than side streets

// Nearest open hazard ahead: { pin, distance } or null.
// position: { latitude, longitude, heading } with heading null when unknown.
export function hazardAhead(pins, position, rangeM) {
  const { latitude, longitude, heading } = position;
  const dLat = rangeM / 111000;
  let best = null;
  for (const pin of pins) {
    if (Math.abs(pin.latitude - latitude) > dLat) continue; // cheap test first
    if (CLOSED.includes(pin.status) || pin.civicStatus === 'resolved') continue;
    if (heading != null && pin.heading != null && headingDiff(heading, pin.heading) >= SAME_DIRECTION_DEG) continue;
    const distance = distanceMeters(latitude, longitude, pin.latitude, pin.longitude);
    if (distance > rangeM || (best && distance >= best.distance)) continue;
    if (heading != null && distance >= 15 && headingDiff(heading, bearingDegrees(latitude, longitude, pin.latitude, pin.longitude)) > AHEAD_DEG) continue;
    best = { pin, distance };
  }
  return best;
}

// Warn about 12 seconds before reaching the hazard: 50 m on foot, 200 m at 60 km/h and above
export const alertRange = speedKmh => Math.min(200, Math.max(50, (speedKmh / 3.6) * 12));
