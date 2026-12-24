// Complaints this person filed with an authority: { hazardId: { channel, number, at } }.
// Kept only on this phone: the number can open the complaint with their personal details.
const KEY = 'roadbump_complaints';
const MAX = 200;

const read = () => { try { return JSON.parse(localStorage.getItem(KEY) || '{}') || {}; } catch { return {}; } };

export const complaintFor = id => read()[id] || null;
export function saveComplaint(id, channel, number, now = Date.now()) {
  const rest = Object.entries(read()).filter(([k]) => k !== id);
  try {
    localStorage.setItem(KEY, JSON.stringify(Object.fromEntries([...rest, [id, { channel, number: String(number).trim().slice(0, 40), at: now }]].slice(-MAX))));
    return true;
  } catch {
    return false; // storage full
  }
}

// The city's own office first when the hazard is in its area, and hidden when it is not
export const channelsFor = (channels, pin, distanceMeters) => channels.filter(c => !c.area || distanceMeters(c.area.lat, c.area.lng, pin.latitude, pin.longitude) <= c.area.km * 1000);
