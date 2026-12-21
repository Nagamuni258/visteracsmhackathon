// Reports waiting to be sent, kept in localStorage. A report leaves the queue only when
// the server has accepted it or refused it for good. Each one carries its own delete key,
// so the server recognises a repeated send instead of counting the hazard twice.
const KEY = 'roadbump_offline_queue';
const MAX_FAILURES = 3;

const read = () => {
  try { const q = JSON.parse(localStorage.getItem(KEY) || '[]'); return Array.isArray(q) ? q : []; } catch { return []; }
};
const write = (q) => {
  try { localStorage.setItem(KEY, JSON.stringify(q)); return true; } catch { return false; /* storage full */ }
};

export const newReportKey = () => [...crypto.getRandomValues(new Uint8Array(24))].map(b => b.toString(16).padStart(2, '0')).join('');
export const queueSize = () => read().length;

// Returns false when the phone has no room, so the user is not told it was saved
export const enqueue = (report) => write([...read(), report]);

// 'sent' | 'rejected' | 'retry' (server trouble) | 'stop' (too fast, or not our server)
export const judge = (status, out) => {
  if (status >= 200 && status < 300) return out && out.success ? 'sent' : 'stop';
  if (status === 429) return 'stop';
  if (status === 401 || status === 408 || status >= 500) return 'retry';
  return 'rejected';
};

let running = false;
// send(report) resolves to { status, out } and throws when there is no connection
export async function flushQueue(send) {
  const result = { sent: 0, rejected: 0 };
  if (running) return result;
  running = true;
  try {
    // Reports saved by older versions have no key yet
    const all = read();
    if (all.some(r => !r.deleteKey) && !write(all.map(r => (r.deleteKey ? r : { ...r, deleteKey: newReportKey() })))) return result;
    let failures = 0;
    for (const report of read()) {
      let verdict;
      try {
        const { status, out } = await send(report);
        verdict = judge(status, out);
      } catch {
        verdict = 'stop';
      }
      if (verdict === 'stop') break;
      if (verdict === 'retry') {
        if (++failures >= MAX_FAILURES) break;
        continue;
      }
      result[verdict] += 1;
      // Re-read: a new report may have been added while this one was being sent
      write(read().filter(r => r.deleteKey !== report.deleteKey));
    }
  } finally {
    running = false;
  }
  return result;
}
