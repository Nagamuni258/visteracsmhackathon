// Offline map tiles.
//
// Every tile the user views is stored in Cache Storage and served from there
// when the phone is offline (or the copy is fresh). This "cache what you see"
// approach is allowed by the OpenStreetMap tile usage policy.
//
// Bulk "save this area" downloads are NOT allowed on the public OSM servers,
// so they are only offered when a tile service that permits offline use is
// configured at build time (VITE_TILE_URL, e.g. MapTiler or your own server).
import L from 'leaflet';

const CACHE = 'roadbump-tiles-v1';
const INDEX_KEY = 'roadbump_tile_index';     // { url: fetchedAtMs }
const MAX_TILES = 3000;                       // ~30-60 MB
const REFRESH_MS = 30 * 24 * 3600 * 1000;     // refetch when older than 30 days (online only)
const MAX_AREA_TILES = 2500;

export const TILE_PROVIDERS = {
  osm: {
    name: 'Streets',
    url: 'https://tile.openstreetmap.org/{z}/{x}/{y}.png',
    maxZoom: 19,
    attribution: '© OpenStreetMap contributors',
    allowBulk: false
  },
  ...(import.meta.env.VITE_TILE_URL ? {
    custom: {
      name: import.meta.env.VITE_TILE_NAME || 'Offline-ready map',
      url: import.meta.env.VITE_TILE_URL,
      maxZoom: Number(import.meta.env.VITE_TILE_MAX_ZOOM) || 19,
      attribution: import.meta.env.VITE_TILE_ATTRIBUTION || '© OpenStreetMap contributors',
      allowBulk: true
    }
  } : {})
};
export const DEFAULT_PROVIDER = TILE_PROVIDERS.custom ? 'custom' : 'osm';

const hasCacheApi = () => typeof caches !== 'undefined';
const readIndex = () => { try { return JSON.parse(localStorage.getItem(INDEX_KEY) || '{}'); } catch { return {}; } };
const writeIndex = (i) => { try { localStorage.setItem(INDEX_KEY, JSON.stringify(i)); } catch { /* full */ } };

let index = readIndex();
let flushTimer = null;
const touch = (url) => {
  index[url] = Date.now();
  clearTimeout(flushTimer);
  flushTimer = setTimeout(() => { writeIndex(index); prune(); }, 1500);
};

async function prune() {
  const urls = Object.keys(index);
  if (urls.length <= MAX_TILES || !hasCacheApi()) return;
  const cache = await caches.open(CACHE);
  const oldest = urls.sort((a, b) => index[a] - index[b]).slice(0, urls.length - MAX_TILES);
  await Promise.all(oldest.map(u => cache.delete(u)));
  oldest.forEach(u => delete index[u]);
  writeIndex(index);
}

async function fetchAndStore(url) {
  const res = await fetch(url, { mode: 'cors', credentials: 'omit' });
  if (!res.ok) throw new Error(`tile ${res.status}`);
  if (hasCacheApi()) {
    const cache = await caches.open(CACHE);
    await cache.put(url, res.clone());
    touch(url);
  }
  return res.blob();
}

// Cache-first when the copy is fresh or the phone is offline; network-first otherwise.
async function getTileBlob(url) {
  if (!hasCacheApi()) return (await fetch(url)).blob();
  const cache = await caches.open(CACHE);
  const hit = await cache.match(url);
  const fresh = hit && index[url] && Date.now() - index[url] < REFRESH_MS;
  if (hit && (fresh || navigator.onLine === false)) return hit.blob();
  try {
    return await fetchAndStore(url);
  } catch (e) {
    if (hit) return hit.blob();   // network failed: stale copy is better than nothing
    throw e;
  }
}

export const CachedTileLayer = L.TileLayer.extend({
  createTile(coords, done) {
    const img = document.createElement('img');
    img.alt = '';
    img.setAttribute('role', 'presentation');
    const url = this.getTileUrl(coords);
    getTileBlob(url)
      .then(blob => {
        const objectUrl = URL.createObjectURL(blob);
        img.onload = () => { URL.revokeObjectURL(objectUrl); done(null, img); };
        img.onerror = () => { URL.revokeObjectURL(objectUrl); done(new Error('decode'), img); };
        img.src = objectUrl;
      })
      .catch(err => done(err, img));
    return img;
  }
});

export function createTileLayer(providerId) {
  const p = TILE_PROVIDERS[providerId] || TILE_PROVIDERS[DEFAULT_PROVIDER];
  return new CachedTileLayer(p.url, { maxZoom: p.maxZoom, attribution: p.attribution, crossOrigin: true });
}

export async function getCacheStats() {
  index = readIndex();
  const tiles = Object.keys(index).length;
  let bytes = null;
  try {
    if (navigator.storage && navigator.storage.estimate) bytes = (await navigator.storage.estimate()).usage;
  } catch { /* unsupported */ }
  return { tiles, bytes, maxTiles: MAX_TILES };
}

export async function clearTileCache() {
  if (hasCacheApi()) await caches.delete(CACHE);
  index = {};
  writeIndex(index);
}

// --- Bulk area download (only for providers that allow it) ---
const lon2x = (lon, z) => Math.floor(((lon + 180) / 360) * 2 ** z);
const lat2y = (lat, z) => {
  const r = (lat * Math.PI) / 180;
  return Math.floor(((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2) * 2 ** z);
};

export function countAreaTiles(bounds, minZ, maxZ) {
  let n = 0;
  for (let z = minZ; z <= maxZ; z++) {
    const xs = lon2x(bounds.getWest(), z), xe = lon2x(bounds.getEast(), z);
    const ys = lat2y(bounds.getNorth(), z), ye = lat2y(bounds.getSouth(), z);
    n += (xe - xs + 1) * (ye - ys + 1);
  }
  return n;
}

export async function downloadArea(providerId, bounds, minZ, maxZ, onProgress, signal) {
  const p = TILE_PROVIDERS[providerId];
  if (!p || !p.allowBulk) throw new Error('This map source does not allow offline downloads');
  const total = countAreaTiles(bounds, minZ, maxZ);
  if (total > MAX_AREA_TILES) throw new Error(`Area too large (${total} tiles). Zoom in and try again.`);
  const urls = [];
  for (let z = minZ; z <= maxZ; z++) {
    for (let x = lon2x(bounds.getWest(), z); x <= lon2x(bounds.getEast(), z); x++) {
      for (let y = lat2y(bounds.getNorth(), z); y <= lat2y(bounds.getSouth(), z); y++) {
        urls.push(L.Util.template(p.url, { x, y, z, s: 'a', r: '' }));
      }
    }
  }
  let done = 0, failed = 0;
  const worker = async () => {
    while (urls.length) {
      if (signal && signal.aborted) return;
      const u = urls.pop();
      try { await fetchAndStore(u); } catch { failed++; }
      done++;
      onProgress && onProgress(done, total, failed);
    }
  };
  await Promise.all([worker(), worker(), worker(), worker()]); // 4 parallel requests
  return { done, failed, total };
}
