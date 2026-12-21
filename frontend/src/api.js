// Dynamically resolve API URL so USB tethering / local network IP works seamlessly on Android
import { dHashFromDataUrl } from './utils/photoHash';
import { newReportKey, queueSize, enqueue, judge, flushQueue } from './utils/offlineQueue';
import { rememberReports, forgetReport, reportKey } from './utils/myReports';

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

// ---- Auth (phone OTP) ----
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
  getTrips: async () => {
    const res = await fetch(`${getApiBase()}/trips?deviceId=${encodeURIComponent(getDeviceId())}`, { headers: jsonHeaders() });
    return await res.json();
  },
  signOut: () => setAuth(null),
  getOfflineQueueSize: () => queueSize(),
  flushOfflineQueue,
  
  setCustomHost: (host) => {
    if (host) {
      localStorage.setItem('roadbump_api_host', host);
    } else {
      localStorage.removeItem('roadbump_api_host');
    }
  },

  // Health
  checkHealth: async () => {
    try {
      const res = await fetch(`${getApiBase()}/health`);
      return await res.json();
    } catch (e) {
      console.warn('API Health failed:', e);
      return { status: 'offline' };
    }
  },

  // Network Info
  getNetworkInfo: async () => {
    try {
      const res = await fetch(`${getApiBase()}/network-info`);
      return await res.json();
    } catch (e) {
      console.warn('Network info failed:', e);
      return null;
    }
  },

  // Hazard Pins
  getPins: async (filters = {}) => {
    try {
      const query = new URLSearchParams(filters).toString();
      const res = await fetch(`${getApiBase()}/pins${query ? `?${query}` : ''}`);
      const data = await res.json();
      return data.data || [];
    } catch (e) {
      console.warn('Fetch pins failed, using fallback:', e);
      return [];
    }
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

  submitFeedback: async (id, vote) => {
    const res = await fetch(`${getApiBase()}/pins/${id}/feedback`, {
      method: 'POST',
      headers: jsonHeaders(),
      body: JSON.stringify({ vote, deviceId: getDeviceId() })
    });
    return await res.json();
  },

  getPhotoUrl: (id) => `${getApiBase()}/pins/${id}/photo`,
  getReportPdfUrl: (id) => `${getApiBase()}/pins/${id}/report`,
  getExportCsvUrl: () => `${getApiBase()}/export/csv`,

  // Hyderabad Location API
  getHyderabadLocation: async () => {
    try {
      const res = await fetch(`${getApiBase()}/location/hyderabad`);
      return await res.json();
    } catch (e) {
      console.warn('Failed to load Hyderabad location config, using client fallback:', e);
      return {
        success: true,
        city: 'Hyderabad',
        authority: 'GHMC (Greater Hyderabad Municipal Corporation)',
        defaultCoords: { latitude: 17.440081, longitude: 78.348915 }
      };
    }
  },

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

  sendNotification: async (payload) => {
    const res = await fetch(`${getApiBase()}/notify`, {
      method: 'POST',
      headers: jsonHeaders(),
      body: JSON.stringify(payload)
    });
    return await res.json();
  },

  // Google Sheets Integration
  syncToGoogleSheets: async (id, webhookUrl) => {
    try {
      const res = await fetch(`${getApiBase()}/pins/${id}/google-sheets`, {
        method: 'POST',
        headers: jsonHeaders(),
        body: JSON.stringify({ webhookUrl })
      });
      return await res.json();
    } catch (e) {
      console.warn('Google Sheets sync failed:', e);
      return { success: false, error: e.message };
    }
  },

  getGoogleSheetsRecords: async () => {
    try {
      const res = await fetch(`${getApiBase()}/google-sheets/records`, { headers: jsonHeaders() });
      return await res.json();
    } catch (e) {
      console.warn('Fetch Google Sheets records failed:', e);
      return { success: false, records: [] };
    }
  },

  getGoogleSheetsTemplate: async () => {
    try {
      const res = await fetch(`${getApiBase()}/google-sheets/template`, { headers: jsonHeaders() });
      return await res.json();
    } catch (e) {
      console.warn('Fetch Google Sheets template failed:', e);
      return null;
    }
  },

  // Real-Time Multi-Device SSE Event Stream
  subscribeToEvents: (onEvent) => {
    if (typeof window === 'undefined' || !window.EventSource) return () => {};

    let eventSource = null;
    let pollInterval = null;
    let reconnectTimeout = null;
    let isClosed = false;

    const connectSSE = () => {
      if (isClosed) return;
      try {
        const streamUrl = `${getApiBase()}/events`;
        eventSource = new EventSource(streamUrl);

        eventSource.addEventListener('hazard_detected', (e) => {
          if (isClosed) return;
          try {
            const data = JSON.parse(e.data);
            if (onEvent) onEvent({ type: 'hazard_detected', ...data });
          } catch (_) {}
        });

        eventSource.addEventListener('hazard_status_changed', (e) => {
          if (isClosed) return;
          try {
            const data = JSON.parse(e.data);
            if (onEvent) onEvent({ type: 'hazard_status_changed', ...data });
          } catch (_) {}
        });

        eventSource.addEventListener('hazard_deleted', (e) => {
          if (isClosed) return;
          try {
            const data = JSON.parse(e.data);
            if (onEvent) onEvent({ type: 'hazard_deleted', ...data });
          } catch (_) {}
        });

        eventSource.addEventListener('hazard_approved', (e) => {
          if (isClosed) return;
          try {
            const data = JSON.parse(e.data);
            if (onEvent) onEvent({ type: 'hazard_approved', ...data });
          } catch (_) {}
        });

        eventSource.onerror = () => {
          if (isClosed) return;
          try { eventSource.close(); } catch (_) {}
          // Fast-poll fallback if SSE stream disconnects
          if (!pollInterval && !isClosed) {
            pollInterval = setInterval(async () => {
              if (isClosed) return;
              try {
                const pins = await api.getPins();
                if (onEvent) onEvent({ type: 'pins_polled', pins });
              } catch (_) {}
            }, 3000);
          }
          if (!isClosed) {
            reconnectTimeout = setTimeout(connectSSE, 6000);
          }
        };
      } catch (err) {
        if (!isClosed && !pollInterval) {
          pollInterval = setInterval(async () => {
            if (isClosed) return;
            try {
              const pins = await api.getPins();
              if (onEvent) onEvent({ type: 'pins_polled', pins });
            } catch (_) {}
          }, 3000);
        }
      }
    };

    connectSSE();

    return () => {
      isClosed = true;
      if (reconnectTimeout) clearTimeout(reconnectTimeout);
      if (eventSource) {
        try { eventSource.close(); } catch (_) {}
      }
      if (pollInterval) clearInterval(pollInterval);
    };
  }
};

export const HYD_DEFAULT_COORDS = {
  latitude: 17.440081,
  longitude: 78.348915,
  city: 'Hyderabad',
  corridor: 'HITEC City • Mindspace'
};
