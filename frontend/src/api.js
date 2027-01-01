// Dynamically resolve API URL so USB tethering / local network IP works seamlessly on Android
import { dHashFromDataUrl } from './utils/photoHash';
import { newReportKey, enqueue, judge, flushQueue } from './utils/offlineQueue';
import { rememberReports, forgetReport, reportKey, watchHazard } from './utils/myReports';

export const DEFAULT_LAN_IP = '172.16.2.161';
let detectedFastBase = null;

// Production builds set VITE_API_BASE (e.g. https://api.roadbump.app/api) in
// .env.production. Development falls back to the laptop over USB/LAN.
const CONFIGURED_API_BASE = (import.meta.env.VITE_API_BASE || '').replace(/\/$/, '');

const getApiBase = () => {
  if (typeof window !== 'undefined') {
    const devOverride = import.meta.env.DEV || !CONFIGURED_API_BASE;
    if (!devOverride) return CONFIGURED_API_BASE;
    // Check if user set custom host override
    const savedHost = localStorage.getItem('roadbump_api_host');
    if (savedHost) {
      return savedHost;
    }
    if (detectedFastBase) {
      return detectedFastBase;
    }
    const hostname = window.location.hostname || '';
    // If running in browser on LAN (e.g. http://172.16.2.161:3000)
    if (hostname && hostname !== 'localhost' && hostname !== '127.0.0.1') {
      return `http://${hostname}:5000/api`;
    }
    // Inside Capacitor on mobile or localhost
    return `http://${DEFAULT_LAN_IP}:5000/api`;
  }
  return `http://${DEFAULT_LAN_IP}:5000/api`;
};

// Auto-probe fastest reachable backend endpoint on app boot (development only)
if (typeof window !== 'undefined' && !CONFIGURED_API_BASE) {
  (async () => {
    try {
      const probe127 = await Promise.race([
        fetch('http://127.0.0.1:5000/api/health'),
        new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), 800))
      ]);
      if (probe127 && probe127.ok) {
        detectedFastBase = 'http://127.0.0.1:5000/api';
        return;
      }
    } catch (_) {}
    detectedFastBase = `http://${DEFAULT_LAN_IP}:5000/api`;
  })();
}

// ---- Auth (Google, or a code sent to the phone) ----
const AUTH_KEY = 'roadbump_auth';
export const getAuth = () => {
  try { return JSON.parse(localStorage.getItem(AUTH_KEY) || 'null'); } catch { return null; }
};
const setAuth = (auth) => {
  try {
    if (auth) localStorage.setItem(AUTH_KEY, JSON.stringify(auth));
    else localStorage.removeItem(AUTH_KEY);
  } catch { /* storage unavailable */ }
};
const jsonHeaders = () => {
  const h = { 'Content-Type': 'application/json' };
  const auth = getAuth();
  if (auth && auth.token) h.Authorization = `Bearer ${auth.token}`;
  return h;
};

// Stable per-install id so the backend can enforce one vote per device
export const getDeviceId = () => {
  try {
    let id = localStorage.getItem('roadbump_device_id');
    if (!id) {
      id = `dev-${crypto.randomUUID ? crypto.randomUUID() : newReportKey()}`; // unguessable: it gives access to this phone's trips
      localStorage.setItem('roadbump_device_id', id);
    }
    return id;
  } catch {
    return 'dev-anonymous';
  }
};

const send = async (method, path, body, headers = {}) => {
  const res = await fetch(`${getApiBase()}${path}`, { method, headers: { ...jsonHeaders(), ...headers }, body: body && JSON.stringify(body) });
  return await res.json();
};

// ---- Sending reports ----
const postPin = async (pinData) => {
  // Fingerprint the photo so the server can reject re-used images
  if (!pinData.photoHash && typeof pinData.photoUrl === 'string' && pinData.photoUrl.startsWith('data:image')) {
    try { pinData = { ...pinData, photoHash: await dHashFromDataUrl(pinData.photoUrl) }; } catch { /* not decodable */ }
  }
  const res = await fetch(`${getApiBase()}/pins`, {
    method: 'POST',
    headers: jsonHeaders(),
    body: JSON.stringify(pinData),
    // A sleeping server can take up to a minute; without a limit a dead connection blocks the queue
    signal: AbortSignal.timeout ? AbortSignal.timeout(90000) : undefined
  });
  const out = await res.json().catch(() => null); // proxies answer errors in HTML
  if (out && out.success && out.deleteKey && out.data) rememberReports({ [out.data.id]: out.deleteKey });
  return { status: res.status, out };
};

export const flushOfflineQueue = async () => {
  const r = await flushQueue(postPin);
  if ((r.sent || r.rejected) && typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('roadbump:queueFlushed', { detail: r }));
  }
  return r.sent;
};

if (typeof window !== 'undefined') {
  window.addEventListener('online', () => { flushOfflineQueue(); });
  setInterval(() => { if (navigator.onLine !== false) flushOfflineQueue(); }, 30000);
}

export const api = {
  getBaseUrl: getApiBase,

  getAuthConfig: async () => {
    const res = await fetch(`${getApiBase()}/auth/config`, { headers: jsonHeaders() });
    return await res.json();
  },
  requestOtp: async (phone) => {
    const res = await fetch(`${getApiBase()}/auth/otp/request`, {
      method: 'POST', headers: jsonHeaders(), body: JSON.stringify({ phone })
    });
    return await res.json();
  },
  verifyOtp: async (phone, code) => {
    const res = await fetch(`${getApiBase()}/auth/otp/verify`, {
      method: 'POST', headers: jsonHeaders(), body: JSON.stringify({ phone, code })
    });
    const data = await res.json();
    if (data.success) setAuth({ token: data.token, user: data.user });
    return data;
  },
  signInWithGoogle: async (idToken) => {
    const res = await fetch(`${getApiBase()}/auth/google`, { method: 'POST', headers: jsonHeaders(), body: JSON.stringify({ idToken }) });
    const data = await res.json();
    if (data.success) setAuth({ token: data.token, user: data.user });
    return data;
  },
  getUser: () => (getAuth() || {}).user || null,
  deleteAccount: async () => {
    const res = await fetch(`${getApiBase()}/auth/me`, { method: 'DELETE', headers: jsonHeaders() });
    return await res.json();
  },
  saveTrip: async (trip) => {
    const res = await fetch(`${getApiBase()}/trips`, { method: 'POST', headers: jsonHeaders(), body: JSON.stringify(trip) });
    return await res.json();
  },
  // All movement logs on the server: the signed-in user's and this phone's guest ones
  deleteTrips: async () => {
    const res = await fetch(`${getApiBase()}/trips`, { method: 'DELETE', headers: jsonHeaders(), body: JSON.stringify({ deviceId: getDeviceId() }) });
    return await res.json();
  },
  signOut: () => setAuth(null),
  setCustomHost: (host) => {
    if (host) {
      localStorage.setItem('roadbump_api_host', host);
    } else {
      localStorage.removeItem('roadbump_api_host');
    }
  },

  // Throws when the server cannot be reached: callers must not mistake that for "no hazards"
  getPins: async (filters = {}) => {
    const query = new URLSearchParams(filters).toString();
    const res = await fetch(`${getApiBase()}/pins${query ? `?${query}` : ''}`, { headers: jsonHeaders() });
    const body = await res.json();
    if (!body.success) throw new Error(body.message || `Server error ${res.status}`);
    return body.data;
  },

  // Sends the report; if the network or the server is down it is queued and retried automatically
  createPin: async (pinData) => {
    const payload = { deviceId: getDeviceId(), clientCreatedAt: new Date().toISOString(), deleteKey: newReportKey(), ...pinData };
    try {
      const { status, out } = await postPin(payload);
      const verdict = judge(status, out);
      if (verdict === 'sent' || verdict === 'rejected' || status === 401) {
        return out || { success: false, message: `Report was not accepted (${status})` };
      }
    } catch { /* no connection: queue it below */ }
    if (!enqueue(payload)) {
      return { success: false, message: 'No connection, and there is no space left on the phone to save this report. Try again when you are online.' };
    }
    const { deleteKey: _key, ...pin } = payload;
    return {
      success: true,
      queued: true,
      message: 'Report saved on the phone; it will be sent automatically',
      data: { ...pin, id: `local-${Date.now()}`, status: 'queued', confirmations: 1, rejections: 0 }
    };
  },

  approvePin: async (id) => {
    const res = await fetch(`${getApiBase()}/pins/${id}/approve`, {
      method: 'PATCH',
      headers: jsonHeaders()
    });
    return await res.json();
  },

  // Withdraw a report sent from this phone. deleted=false means others reported it
  // too, so the hazard stays without this person's photo and note.
  deleteMyReport: async (id) => {
    const res = await fetch(`${getApiBase()}/pins/${encodeURIComponent(id)}`, {
      method: 'DELETE',
      headers: jsonHeaders(),
      body: JSON.stringify({ deleteKey: reportKey(id) })
    });
    const out = await res.json();
    if (out.success || out.code === 'not_found') forgetReport(id);
    return out;
  },

  // Votes count only near the hazard; the position is checked, not stored
  submitFeedback: async (id, vote, position) => {
    const res = await fetch(`${getApiBase()}/pins/${id}/feedback`, {
      method: 'POST',
      headers: jsonHeaders(),
      body: JSON.stringify({ vote, deviceId: getDeviceId(), latitude: position?.latitude, longitude: position?.longitude })
    });
    return await res.json();
  },

  // Report an offensive or private photo/note
  flagContent: async (id) => {
    const res = await fetch(`${getApiBase()}/pins/${id}/flag`, {
      method: 'POST', headers: jsonHeaders(), body: JSON.stringify({ deviceId: getDeviceId() })
    });
    return await res.json();
  },
  // Admin: keep | remove
  reviewContent: async (id, action) => {
    const res = await fetch(`${getApiBase()}/pins/${id}/content`, {
      method: 'PATCH', headers: jsonHeaders(), body: JSON.stringify({ action })
    });
    return await res.json();
  },

  // ---- Comments ----
  getComments: async (id) => {
    const out = await send('GET', `/pins/${encodeURIComponent(id)}/comments`, undefined, { 'X-Device-Id': getDeviceId() });
    if (!out.success) throw new Error(out.message);
    return out.data;
  },
  addComment: async (id, text) => {
    const out = await send('POST', `/pins/${encodeURIComponent(id)}/comments`, { text, deviceId: getDeviceId() });
    if (out.success) watchHazard(id); // tell the writer when somebody answers
    return out;
  },
  deleteComment: id => send('DELETE', `/comments/${id}`, { deviceId: getDeviceId() }),
  flagComment: (id, block = false) => send('POST', `/comments/${id}/flag`, { deviceId: getDeviceId(), block }),
  reviewComment: (id, action) => send('PATCH', `/comments/${id}`, { action }),

  // Official places to complain; the last list is kept for when the server is slow to answer
  getComplaintChannels: async () => {
    const KEY = 'roadbump_channels';
    try {
      const out = await send('GET', '/complaint-channels');
      if (!out.success) throw new Error(out.message);
      try { localStorage.setItem(KEY, JSON.stringify(out.channels)); } catch { /* storage full */ }
      return out.channels;
    } catch (e) {
      const saved = JSON.parse(localStorage.getItem(KEY) || 'null');
      if (saved) return saved;
      throw e;
    }
  },
  sendToCity: id => send('POST', `/pins/${encodeURIComponent(id)}/city-upload`),

  getPin: async (id) => {
    const out = await send('GET', `/pins/${encodeURIComponent(id)}`);
    return out.success ? out.data : null;
  },

  getPhotoBlob: async (id) => {
    const res = await fetch(`${getApiBase()}/pins/${id}/photo`, { headers: jsonHeaders() });
    return res.ok ? res.blob() : null;
  },
  getPhotoUrl: (id) => `${getApiBase()}/pins/${id}/photo`,
  getReportPdfUrl: (id) => `${getApiBase()}/pins/${id}/report`,

  aiAnalyzePin: async (id) => {
    const res = await fetch(`${getApiBase()}/pins/${id}/ai-analyze`, { method: 'POST', headers: jsonHeaders() });
    return await res.json();
  },

  // Admin: pending | dispatched | resolved | rejected
  updateCivicStatus: async (id, civicStatus, note) => {
    const res = await fetch(`${getApiBase()}/pins/${id}/civic`, {
      method: 'PATCH', headers: jsonHeaders(), body: JSON.stringify({ civicStatus, note })
    });
    return await res.json();
  },

  // Admin CSV export (needs the auth header, so fetch it rather than opening a URL)
  exportCsvBlob: async () => {
    const res = await fetch(`${getApiBase()}/export/csv`, { headers: jsonHeaders() });
    if (!res.ok) throw new Error(res.status === 401 || res.status === 403 ? 'Admin access required' : `Export failed (${res.status})`);
    return await res.blob();
  },

  syncToGoogleSheets: async (id) => {
    const res = await fetch(`${getApiBase()}/pins/${id}/google-sheets`, { method: 'POST', headers: jsonHeaders(), body: '{}' });
    return await res.json();
  },

  // Live feed of new, changed and deleted hazards. pinStore handles reconnecting.
  openEvents: ({ onOpen, onEvent, onError }) => {
    if (typeof EventSource === 'undefined') return () => {};
    const source = new EventSource(`${getApiBase()}/events`);
    source.onopen = onOpen;
    source.onerror = onError;
    for (const type of ['hazard_detected', 'hazard_status_changed', 'hazard_approved', 'hazard_deleted', 'hazard_comments_changed']) {
      source.addEventListener(type, e => {
        try { onEvent({ ...JSON.parse(e.data), type }); } catch { /* malformed event */ }
      });
    }
    return () => source.close();
  }
};

// Shown on the map until the first position arrives
export const HYD_DEFAULT_COORDS = {
  latitude: 17.440081,
  longitude: 78.348915,
  city: 'Hyderabad',
  corridor: 'HITEC City • Mindspace'
};
