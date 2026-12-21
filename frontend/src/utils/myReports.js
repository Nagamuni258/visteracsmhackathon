// Delete keys for reports sent from this phone: { pinId: key }.
// Guests have no account, so holding the key is what proves a report is theirs.
const KEY = 'roadbump_my_reports';
const MAX = 500;

const read = () => {
  try { return JSON.parse(localStorage.getItem(KEY) || '{}') || {}; } catch { return {}; }
};
const write = (map) => {
  try { localStorage.setItem(KEY, JSON.stringify(map)); return true; } catch { return false; /* storage full */ }
};

// Adds { id: key } pairs (newest last); returns false if they could not be stored
export const rememberReports = (found) => {
  const fresh = Object.entries(found).filter(([id, key]) => id && key);
  if (!fresh.length) return true;
  const ids = new Set(fresh.map(([id]) => id));
  const old = Object.entries(read()).filter(([id]) => !ids.has(id));
  return write(Object.fromEntries([...old, ...fresh].slice(-MAX)));
};
export const forgetReport = (id) => {
  const map = read();
  delete map[String(id)];
  write(map);
};
export const reportKey = (id) => read()[String(id)];
export const isMyReport = (id) => !!id && Object.hasOwn(read(), String(id));

// Collect keys the native background service saved while the app was closed.
// They are only removed there once stored here, so a failure loses nothing.
export async function collectNativeKeys(plugin) {
  const { keys = {} } = await plugin.getReportKeys();
  const ids = Object.keys(keys);
  if (!ids.length || !rememberReports(keys)) return 0;
  await plugin.removeReportKeys({ ids });
  return ids.length;
}
