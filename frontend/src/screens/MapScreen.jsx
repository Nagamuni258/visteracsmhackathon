import React, { useState, useEffect, useRef } from 'react';
import L from 'leaflet';
import { api, HYD_DEFAULT_COORDS } from '../api';
import { isMyReport } from '../utils/myReports';
import { t } from '../i18n';
import { createTileLayer, TILE_PROVIDERS, DEFAULT_PROVIDER, downloadArea, countAreaTiles } from '../utils/tileCache';

// Haversine distance calculator in meters
function calculateDistanceMeters(lat1, lon1, lat2, lon2) {
  if (!lat1 || !lon1 || !lat2 || !lon2) return null;
  const R = 6371e3; // Earth radius in meters
  const phi1 = (lat1 * Math.PI) / 180;
  const phi2 = (lat2 * Math.PI) / 180;
  const deltaPhi = ((lat2 - lat1) * Math.PI) / 180;
  const deltaLambda = ((lon2 - lon1) * Math.PI) / 180;

  const a =
    Math.sin(deltaPhi / 2) * Math.sin(deltaPhi / 2) +
    Math.cos(phi1) * Math.cos(phi2) * Math.sin(deltaLambda / 2) * Math.sin(deltaLambda / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return Math.round(R * c);
}

function formatDistance(meters) {
  const m = Number(meters);
  if (!Number.isFinite(m) || m < 0) return '~75m';
  if (m < 1000) return `${Math.round(m)}m`;
  return `${(m / 1000).toFixed(1)}km`;
}


// Claude Live Map Severity Palette
const SEVERITY_COLORS = {
  Minor: '#10b981',      // emerald green
  Moderate: '#f59e0b',   // amber
  Severe: '#ef4444',     // red
  Critical: '#7f1d1d'    // dark red
};

// Create custom Google Maps teardrop marker for Leaflet
function createGoogleTeardropIcon(pin, isSelected) {
  const isSpeedBreaker = pin.type === 'speed-breaker';
  const isMetalPlate = pin.type === 'metal-plate';
  const isFaded = pin.status === 'faded';
  const isFlagged = pin.status === 'flagged';
  const isVerified = pin.status === 'verified';
  const pinColor = isFaded ? '#9AA0A6' : (SEVERITY_COLORS[pin.severity] || '#EA4335');
  const statusBadge = isVerified ? '✓' : isFlagged ? '⚑' : isFaded ? '…' : '';
  const iconSymbol = isSpeedBreaker ? 'speed' : isMetalPlate ? 'shield' : 'warning';
  const label = (pin?.address ? String(pin.address).split(',')[0].replace('Incident at ', '') : pin?.type) || 'Hazard';

  return L.divIcon({
    className: 'custom-leaflet-gpin',
    html: `
      <div style="display:flex;flex-direction:column;align-items:center;cursor:pointer;transform:translate(-50%,-100%);opacity:${isFaded ? 0.45 : 1};">
        <div style="background:${isSelected ? '#202124' : '#ffffff'};color:${isSelected ? '#ffffff' : '#202124'};padding:2px 8px;border-radius:12px;font-size:10px;font-weight:700;box-shadow:0 2px 6px rgba(0,0,0,0.25);margin-bottom:2px;white-space:nowrap;border:1px solid #e2e8f0;display:flex;align-items:center;gap:4px;">
          <span style="width:6px;height:6px;border-radius:50%;background:${pinColor};display:inline-block;"></span>
          <span style="max-width:110px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;${isFlagged ? 'text-decoration:line-through;' : ''}">${label}</span>
          ${statusBadge ? `<span style="font-weight:800;color:${isVerified ? '#10b981' : isFlagged ? '#ef4444' : '#9aa0a6'};">${statusBadge}</span>` : ''}
        </div>
        <div style="position:relative;width:30px;height:38px;">
          <svg width="30" height="38" viewBox="0 0 24 32" style="filter:drop-shadow(0 3px 4px rgba(0,0,0,0.3));">
            <path d="M 12 0 C 5.37 0 0 5.37 0 12 C 0 21 12 32 12 32 C 12 32 24 21 24 12 C 24 5.37 18.63 0 12 0 Z" fill="${pinColor}"/>
            <circle cx="12" cy="11.5" r="6" fill="#FFFFFF"/>
          </svg>
          <span aria-hidden="true" class="material-symbols-outlined" style="position:absolute;top:5px;left:7.5px;font-size:15px;font-weight:700;color:${pinColor};pointer-events:none;">
            ${iconSymbol}
          </span>
        </div>
        <div style="width:12px;height:4px;border-radius:50%;background:rgba(0,0,0,0.3);margin-top:-2px;filter:blur(1px);"></div>
      </div>
    `,
    iconSize: [0, 0],
    iconAnchor: [0, 0]
  });
}

// User Vehicle GPS pulsating marker
function createUserGpsIcon() {
  return L.divIcon({
    className: 'custom-leaflet-usergps',
    html: `
      <div style="position:relative;display:flex;align-items:center;justify-content:center;transform:translate(-50%,-50%);">
        <span style="position:absolute;width:44px;height:44px;border-radius:50%;background:rgba(66,133,244,0.25);animation:ping 1.8s cubic-bezier(0,0,0.2,1) infinite;"></span>
        <div style="flex-shrink:0;width:22px;height:22px;border-radius:50%;background:#ffffff;box-shadow:0 2px 6px rgba(0,0,0,0.35);display:flex;align-items:center;justify-content:center;border:2.5px solid #1A73E8;">
          <div style="width:11px;height:11px;border-radius:50%;background:#1A73E8;"></div>
        </div>
      </div>
    `,
    iconSize: [0, 0],
    iconAnchor: [0, 0]
  });
}

const FILTERS = [
  { id: 'all' }, { id: 'verified' }, { id: 'critical' }, { id: 'unverified' }, { id: 'speedbreakers' }
];
const typeLabel = k => (['pothole', 'speed-breaker', 'metal-plate'].includes(k) ? t(`type.${k}`) : t('type.hazard'));
const TYPE_ICON = { pothole: 'warning', 'speed-breaker': 'speed', 'metal-plate': 'shield' };
const STATUS_STYLE = {
  verified: 'bg-emerald-50 text-emerald-700 border-emerald-200',
  flagged: 'bg-red-50 text-red-700 border-red-200',
  faded: 'bg-slate-100 text-slate-500 border-slate-200'
};
const pinKey = p => String(p?.id || p?._id || '');

// Map fills the space between the app header and the bottom tab bar
function useChromeInsets() {
  const [insets, setInsets] = useState({ top: 0, bottom: 0 });
  useEffect(() => {
    const measure = () => {
      const h = document.querySelector('header');
      const n = document.querySelector('nav');
      setInsets({
        top: h ? Math.round(h.getBoundingClientRect().bottom) : 0,
        bottom: n ? Math.round(window.innerHeight - n.getBoundingClientRect().top) : 0
      });
    };
    measure();
    const t = setTimeout(measure, 300);
    window.addEventListener('resize', measure);
    return () => { clearTimeout(t); window.removeEventListener('resize', measure); };
  }, []);
  return insets;
}

export default function MapScreen({ onEmergencyReport, onToast, focusedPin }) {
  const [activeFilter, setActiveFilter] = useState('all');
  const [mapType, setMapType] = useState(DEFAULT_PROVIDER);
  const [online, setOnline] = useState(navigator.onLine !== false);
  const [areaJob, setAreaJob] = useState(null); // { done, total, failed } while saving an area
  const [votedIds, setVotedIds] = useState(() => new Set());
  const [gpsLocation, setGpsLocation] = useState(null); // real fix only
  const [livePins, setLivePins] = useState([]);
  const [selectedHazard, setSelectedHazard] = useState(null);
  const [listOpen, setListOpen] = useState(false);
  const [clickedCoords, setClickedCoords] = useState(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState(null);
  const [deleting, setDeleting] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const insets = useChromeInsets();

  const mapContainerRef = useRef(null);
  const mapInstanceRef = useRef(null);
  const tileLayerRef = useRef(null);
  const markersGroupRef = useRef(null);
  const userMarkerRef = useRef(null);
  const followedOnceRef = useRef(false);

  const fetchPins = async () => {
    try {
      const pins = await api.getPins();
      if (Array.isArray(pins)) {
        setLivePins(pins);
        setSelectedHazard(prev => (prev ? pins.find(p => pinKey(p) === pinKey(prev)) || null : prev));
      }
    } catch (e) {
      console.warn('Pin fetch error:', e);
    } finally {
      setLoaded(true);
    }
  };

  // Focus a pin handed over from another screen (HUD, report, civic)
  useEffect(() => {
    if (!focusedPin) return;
    const lat = parseFloat(focusedPin.latitude);
    const lng = parseFloat(focusedPin.longitude);
    if (isNaN(lat) || isNaN(lng)) return;
    setLivePins(prev => (prev.some(p => pinKey(p) === pinKey(focusedPin)) ? prev : [focusedPin, ...prev]));
    setSelectedHazard(focusedPin);
    setListOpen(false);
    if (mapInstanceRef.current) mapInstanceRef.current.flyTo([lat, lng], 17, { duration: 0.8 });
  }, [focusedPin]);

  // Initialise Leaflet once
  useEffect(() => {
    if (!mapContainerRef.current) return;
    if (mapContainerRef.current._leaflet_id) delete mapContainerRef.current._leaflet_id;

    const map = L.map(mapContainerRef.current, {
      center: [HYD_DEFAULT_COORDS.latitude, HYD_DEFAULT_COORDS.longitude],
      zoom: 15,
      zoomControl: false,
      attributionControl: false
    });
    tileLayerRef.current = createTileLayer(DEFAULT_PROVIDER).addTo(map);
    markersGroupRef.current = L.featureGroup().addTo(map);
    map.on('click', e => {
      setSelectedHazard(null);
      setClickedCoords({ lat: +e.latlng.lat.toFixed(6), lng: +e.latlng.lng.toFixed(6) });
    });
    mapInstanceRef.current = map;
    setTimeout(() => map.invalidateSize(), 200);

    fetchPins();
    const poll = setInterval(fetchPins, 5000);

    let geoWatchId = null;
    if (navigator.geolocation) {
      geoWatchId = navigator.geolocation.watchPosition(
        pos => {
          const loc = {
            latitude: pos.coords.latitude,
            longitude: pos.coords.longitude,
            accuracy: Math.round(pos.coords.accuracy)
          };
          setGpsLocation(loc);
          if (!userMarkerRef.current) {
            userMarkerRef.current = L.marker([loc.latitude, loc.longitude], { icon: createUserGpsIcon(), zIndexOffset: 1000 }).addTo(map);
          } else {
            userMarkerRef.current.setLatLng([loc.latitude, loc.longitude]);
          }
          if (!followedOnceRef.current) {
            followedOnceRef.current = true;
            map.setView([loc.latitude, loc.longitude], 16);
          }
        },
        err => console.log('Map GPS:', err.message),
        { enableHighAccuracy: true, maximumAge: 2000, timeout: 15000 }
      );
    }

    const unsubscribe = api.subscribeToEvents(event => {
      if (['hazard_detected', 'hazard_approved', 'hazard_status_changed', 'hazard_deleted'].includes(event.type)) fetchPins();
    });

    return () => {
      clearInterval(poll);
      if (geoWatchId !== null) navigator.geolocation.clearWatch(geoWatchId);
      if (unsubscribe) unsubscribe();
      try { map.remove(); } catch (_) { /* already gone */ }
      mapInstanceRef.current = null;
      userMarkerRef.current = null;
    };
  }, []);

  useEffect(() => {
    const up = () => setOnline(true), down = () => setOnline(false);
    window.addEventListener('online', up); window.addEventListener('offline', down);
    return () => { window.removeEventListener('online', up); window.removeEventListener('offline', down); };
  }, []);

  const provider = TILE_PROVIDERS[mapType] || TILE_PROVIDERS[DEFAULT_PROVIDER];
  const providerIds = Object.keys(TILE_PROVIDERS);

  const saveArea = async () => {
    const map = mapInstanceRef.current;
    if (!map) return;
    const z = Math.round(map.getZoom());
    const minZ = Math.max(12, z - 1), maxZ = Math.min(provider.maxZoom, z + 2);
    const total = countAreaTiles(map.getBounds(), minZ, maxZ);
    if (total > 2500) return onToast(`That area needs ${total} tiles. Zoom in a little and try again.`);
    setAreaJob({ done: 0, total, failed: 0 });
    try {
      const r = await downloadArea(mapType, map.getBounds(), minZ, maxZ, (done, t, failed) => setAreaJob({ done, total: t, failed }));
      onToast(r.failed ? `Saved ${r.done - r.failed} of ${r.total} map tiles (${r.failed} failed)` : `Saved this area for offline use (${r.total} tiles)`);
    } catch (e) {
      onToast(`⚠️ ${e.message}`);
    } finally {
      setAreaJob(null);
    }
  };

  // Keep Leaflet sized to its box when the chrome is measured
  useEffect(() => {
    if (mapInstanceRef.current) setTimeout(() => mapInstanceRef.current && mapInstanceRef.current.invalidateSize(), 50);
  }, [insets.top, insets.bottom]);

  // Tile style
  useEffect(() => {
    const map = mapInstanceRef.current;
    if (!map) return;
    if (tileLayerRef.current) map.removeLayer(tileLayerRef.current);
    tileLayerRef.current = createTileLayer(mapType).addTo(map);
  }, [mapType]);

  const distanceTo = p => (gpsLocation ? calculateDistanceMeters(gpsLocation.latitude, gpsLocation.longitude, p.latitude, p.longitude) : null);

  // Repaired hazards are gone from the road: keep them off the map
  const activePins = livePins.filter(pin => pin.status !== 'resolved' && pin.civicStatus !== 'resolved');
  const filteredPins = activePins.filter(pin => {
    if (activeFilter === 'verified') return pin.status === 'verified';
    if (activeFilter === 'critical') return pin.severity === 'Critical' || pin.severityLevel >= 4;
    if (activeFilter === 'unverified') return !['verified', 'flagged', 'faded'].includes(pin.status);
    if (activeFilter === 'speedbreakers') return pin.type === 'speed-breaker';
    return true;
  });
  const counts = Object.fromEntries(FILTERS.map(f => [f.id, activePins.filter(pin => {
    if (f.id === 'verified') return pin.status === 'verified';
    if (f.id === 'critical') return pin.severity === 'Critical' || pin.severityLevel >= 4;
    if (f.id === 'unverified') return !['verified', 'flagged', 'faded'].includes(pin.status);
    if (f.id === 'speedbreakers') return pin.type === 'speed-breaker';
    return true;
  }).length]));

  // Markers (tap = select; no Leaflet popups covering the map)
  useEffect(() => {
    const group = markersGroupRef.current;
    if (!group) return;
    group.clearLayers();
    filteredPins.forEach(pin => {
      const lat = parseFloat(pin.latitude);
      const lng = parseFloat(pin.longitude);
      if (isNaN(lat) || isNaN(lng)) return;
      const isSelected = selectedHazard && pinKey(pin) === pinKey(selectedHazard);
      const label = `${typeLabel(pin.type)}, ${pin.severity ? t(`sev.${pin.severity}`) : '—'}, ${t(`status.${pin.status || 'unverified'}`)}`;
      const marker = L.marker([lat, lng], { icon: createGoogleTeardropIcon(pin, isSelected), zIndexOffset: isSelected ? 500 : 100, title: label, alt: label, keyboard: true });
      marker.on('click', e => {
        L.DomEvent.stopPropagation(e);
        setClickedCoords(null);
        setListOpen(false);
        setSelectedHazard(pin);
        mapInstanceRef.current && mapInstanceRef.current.panTo([lat, lng], { animate: true });
      });
      group.addLayer(marker);
    });
  }, [livePins, activeFilter, selectedHazard]);

  const nearby = [...filteredPins]
    .map(p => ({ ...p, _dist: distanceTo(p) }))
    .sort((a, b) => (a._dist ?? Infinity) - (b._dist ?? Infinity));

  const focusPin = p => {
    setSelectedHazard(p);
    setListOpen(false);
    mapInstanceRef.current && mapInstanceRef.current.flyTo([p.latitude, p.longitude], 17, { duration: 0.6 });
  };

  const handleRecenter = () => {
    if (!gpsLocation) return onToast('Waiting for GPS…');
    mapInstanceRef.current && mapInstanceRef.current.flyTo([gpsLocation.latitude, gpsLocation.longitude], 17, { duration: 0.6 });
  };

  const handleVote = async type => {
    if (!selectedHazard) return;
    const hazardId = pinKey(selectedHazard);
    if (votedIds.has(hazardId)) return onToast('You already voted on this hazard.');
    try {
      const res = await api.submitFeedback(hazardId, type === 'up' ? 'confirm' : 'reject');
      if (res && !res.success) return onToast(res.message || 'Vote not recorded');
      setVotedIds(prev => new Set(prev).add(hazardId));
      const serverPin = res && res.data;
      if (serverPin) {
        setLivePins(prev => prev.map(p => (pinKey(p) === hazardId ? { ...p, ...serverPin } : p)));
        setSelectedHazard(prev => (prev ? { ...prev, ...serverPin } : prev));
        if (serverPin.status !== selectedHazard.status && serverPin.status === 'verified') onToast('✅ Now verified by the community');
        else if (serverPin.status !== selectedHazard.status && serverPin.status === 'flagged') onToast('🚩 Now flagged as disputed');
        else onToast(type === 'up' ? '👍 Confirmed' : '👎 Marked as not there');
      }
    } catch {
      onToast('Could not reach the server');
    }
  };

  const deleteMine = async () => {
    const id = pinKey(selectedHazard);
    setDeleting(true);
    try {
      const res = await api.deleteMyReport(id);
      if (!res.success && res.code !== 'not_found') return onToast(`⚠️ ${res.message || t('mine.failed')}`);
      if (res.success && !res.deleted) {
        setSelectedHazard(res.data);
        onToast(t('mine.kept'));
      } else {
        setSelectedHazard(null);
        setLivePins(prev => prev.filter(p => pinKey(p) !== id));
        onToast(t('mine.deleted'));
      }
      fetchPins();
    } catch {
      onToast(t('mine.failed'));
    } finally {
      setDeleting(false);
      setConfirmDeleteId(null);
    }
  };

  const dropPin = async (lat, lng) => {
    try {
      const res = await api.createPin({
        latitude: lat, longitude: lng, type: 'pothole', severity: 'Moderate', severityLevel: 2,
        source: 'map_drop', address: `Reported on map [${lat.toFixed(5)}, ${lng.toFixed(5)}]`
      });
      if (res && res.success === false) return onToast(`⚠️ ${res.message}`);
      setClickedCoords(null);
      if (res && res.data) {
        await fetchPins();
        setSelectedHazard(res.data);
        onToast(res.merged ? 'Merged with an existing hazard nearby' : '📍 Hazard added');
      }
    } catch (e) {
      onToast(`Failed to add hazard: ${e.message}`);
    }
  };

  const sel = selectedHazard;
  const selDist = sel ? distanceTo(sel) : null;
  const selMine = !!sel && isMyReport(pinKey(sel));
  const ctrlBtn = 'w-10 h-10 rounded-xl bg-white shadow-md border border-slate-200 flex items-center justify-center text-slate-700 active:scale-95';

  return (
    <div className="fixed inset-x-0 z-10 select-none" style={{ top: insets.top, bottom: insets.bottom }}>
      <div ref={mapContainerRef} className="absolute inset-0 z-0 bg-slate-200" />

      {/* Filters */}
      <div className="absolute top-0 inset-x-0 z-[400] px-3 pt-3 pointer-events-none">
        <div className="flex gap-2 overflow-x-auto no-scrollbar pointer-events-auto">
          {FILTERS.map(f => (
            <button
              key={f.id}
              type="button"
              onClick={() => setActiveFilter(f.id)}
              className={`shrink-0 h-8 px-3 rounded-full text-xs font-bold shadow-sm border transition-colors ${
                activeFilter === f.id ? 'bg-[#1A73E8] text-white border-[#1A73E8]' : 'bg-white/95 text-slate-700 border-slate-200'
              }`}
            >
              {t(`map.${f.id}`)} <span className="opacity-70">{counts[f.id]}</span>
            </button>
          ))}
        </div>
      </div>

      {/* Offline / saving status */}
      {(!online || areaJob) && (
        <div role="status" className="absolute top-14 left-3 right-16 z-[400] bg-slate-900/85 text-white text-xs font-semibold rounded-xl px-3 py-2">
          {areaJob
            ? `Saving map for offline… ${areaJob.done}/${areaJob.total}`
            : t('map.offline')}
        </div>
      )}

      {/* Tile licence attribution (required) */}
      <div className="absolute left-3 z-[400] text-[10px] text-slate-700 bg-white/80 rounded px-1.5 py-0.5 pointer-events-none" style={{ top: online && !areaJob ? '3.5rem' : '6.25rem' }}>
        {provider.attribution}
      </div>

      {/* Map controls */}
      <div className={`absolute right-3 top-14 z-[400] flex flex-col gap-2 transition-opacity ${listOpen ? 'opacity-0 pointer-events-none' : ''}`}>
        {providerIds.length > 1 && (
          <button type="button" aria-label={`Map style: ${provider.name}. Change`} className={ctrlBtn}
            onClick={() => setMapType(cur => providerIds[(providerIds.indexOf(cur) + 1) % providerIds.length])}>
            <span aria-hidden="true" className="material-symbols-outlined text-[20px]">layers</span>
          </button>
        )}
        {provider.allowBulk && (
          <button type="button" aria-label="Save this map area for offline use" className={ctrlBtn} onClick={saveArea} disabled={!!areaJob || !online}>
            <span aria-hidden="true" className="material-symbols-outlined text-[20px]">download_for_offline</span>
          </button>
        )}
        <button type="button" aria-label="Center on my location" className={ctrlBtn} onClick={handleRecenter}>
          <span aria-hidden="true" className={`material-symbols-outlined text-[20px] ${gpsLocation ? 'text-[#1A73E8]' : 'text-slate-500'}`}>my_location</span>
        </button>
        <div className="flex flex-col rounded-xl bg-white shadow-md border border-slate-200 overflow-hidden">
          <button type="button" aria-label="Zoom in" className="w-10 h-10 flex items-center justify-center text-slate-700"
            onClick={() => mapInstanceRef.current && mapInstanceRef.current.zoomIn()}>
            <span aria-hidden="true" className="material-symbols-outlined text-[20px]">add</span>
          </button>
          <div className="h-px bg-slate-200" />
          <button type="button" aria-label="Zoom out" className="w-10 h-10 flex items-center justify-center text-slate-700"
            onClick={() => mapInstanceRef.current && mapInstanceRef.current.zoomOut()}>
            <span aria-hidden="true" className="material-symbols-outlined text-[20px]">remove</span>
          </button>
        </div>
      </div>

      {/* Bottom sheet */}
      <div className="absolute inset-x-0 bottom-0 z-[500] px-3 pb-3 flex flex-col gap-2 pointer-events-none">
        <div className="flex items-end justify-between pointer-events-auto">
          <button type="button" onClick={() => { setListOpen(o => !o); setSelectedHazard(null); setClickedCoords(null); }}
            className="h-9 px-3 rounded-full bg-white shadow-md border border-slate-200 text-xs font-bold text-slate-700 flex items-center gap-1.5">
            <span aria-hidden="true" className="material-symbols-outlined text-[18px]">{listOpen ? 'expand_more' : 'list'}</span>
            {listOpen ? t('map.hideList') : t('map.nearby', { n: filteredPins.length })}
          </button>
          <button type="button" onClick={() => onEmergencyReport && onEmergencyReport()}
            className="h-11 px-4 rounded-2xl bg-[#EA4335] text-white shadow-lg font-bold text-sm flex items-center gap-1.5 active:scale-95">
            <span aria-hidden="true" className="material-symbols-outlined text-[20px]">add_a_photo</span> {t('map.report')}
          </button>
        </div>

        {clickedCoords && (
          <div className="pointer-events-auto bg-white rounded-2xl shadow-xl border border-slate-200 p-3 flex items-center gap-3">
            <span aria-hidden="true" className="material-symbols-outlined text-[#EA4335]">add_location_alt</span>
            <div className="flex-1 min-w-0">
              <p className="text-sm font-bold text-slate-800">{t('map.addHere')}</p>
              <p className="text-[11px] font-mono text-slate-500 truncate">{clickedCoords.lat}, {clickedCoords.lng}</p>
            </div>
            <button type="button" className="h-9 px-3 rounded-xl text-sm font-semibold text-slate-600" onClick={() => setClickedCoords(null)}>{t('map.cancel')}</button>
            <button type="button" className="h-9 px-3 rounded-xl bg-[#1A73E8] text-white text-sm font-bold" onClick={() => dropPin(clickedCoords.lat, clickedCoords.lng)}>{t('map.add')}</button>
          </div>
        )}

        {sel && !clickedCoords && (
          <div className="pointer-events-auto bg-white rounded-2xl shadow-xl border border-slate-200 p-4 flex flex-col gap-3">
            <div className="flex items-start gap-3">
              <div className="w-11 h-11 rounded-xl flex items-center justify-center text-white shrink-0"
                style={{ background: SEVERITY_COLORS[sel.severity] || '#ef4444' }}>
                <span aria-hidden="true" className="material-symbols-outlined text-[22px]">{TYPE_ICON[sel.type] || 'warning'}</span>
              </div>
              <div className="flex-1 min-w-0">
                <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                  <h3 className="text-base font-extrabold text-slate-900 truncate">{typeLabel(sel.type)}</h3>
                  <span className={`text-[10px] font-bold uppercase px-2 py-0.5 rounded-full border ${STATUS_STYLE[sel.status] || 'bg-amber-50 text-amber-700 border-amber-200'}`}>
                    {t(`status.${sel.status || 'unverified'}`)}
                  </span>
                </div>
                <p className="text-xs text-slate-500 truncate">{sel.address || `${(+sel.latitude).toFixed(5)}, ${(+sel.longitude).toFixed(5)}`}</p>
                <p className="text-xs text-slate-600 mt-0.5">
                  {sel.severity ? t(`sev.${sel.severity}`) : '—'}
                  {sel.depthCm ? ` • ~${sel.depthCm} cm deep` : ''}
                  {sel.createdAt ? ` • ${new Date(sel.createdAt).toLocaleDateString([], { month: 'short', day: 'numeric' })}` : ''}
                </p>
              </div>
              <div className="text-right shrink-0">
                <p className="text-lg font-extrabold text-slate-900 leading-none">{selDist != null ? formatDistance(selDist) : '—'}</p>
                <p className="text-[10px] text-slate-500">{t('map.fromYou')}</p>
              </div>
              <button type="button" aria-label="Close" className="-mr-1 -mt-1 w-8 h-8 flex items-center justify-center text-slate-500" onClick={() => setSelectedHazard(null)}>
                <span aria-hidden="true" className="material-symbols-outlined text-[18px]">close</span>
              </button>
            </div>

            <div className="flex items-center gap-3 text-xs text-slate-600">
              <span>{t('map.confirmed', { n: sel.confirmations || 0 })}</span>
              <span>{t('map.disputed', { n: sel.rejections || 0 })}</span>
              {(sel.reportCount || 0) > 1 && <span><b>{sel.reportCount}</b> reports</span>}
              {sel.hasPhoto && (
                <a href={api.getPhotoUrl(pinKey(sel))} target="_blank" rel="noreferrer" className="ml-auto text-[#1A73E8] font-semibold">{t('map.viewPhoto')}</a>
              )}
            </div>

            {/* Your own report: delete it instead of voting on it */}
            {selMine ? (confirmDeleteId === pinKey(sel) ? (
              <div className="flex flex-col gap-2" role="alertdialog" aria-label={t('mine.confirm')}>
                <p className="text-sm font-bold text-slate-800">{t('mine.confirm')}</p>
                <p className="text-xs text-slate-600">{t('mine.confirmBody')}</p>
                <div className="grid grid-cols-2 gap-2">
                  <button type="button" onClick={() => setConfirmDeleteId(null)} disabled={deleting}
                    className="h-11 rounded-xl bg-slate-100 text-slate-700 text-sm font-bold">{t('map.cancel')}</button>
                  <button type="button" onClick={deleteMine} disabled={deleting}
                    className="h-11 rounded-xl bg-red-600 text-white text-sm font-bold disabled:opacity-60">{t('mine.yes')}</button>
                </div>
              </div>
            ) : (
              <button type="button" onClick={() => setConfirmDeleteId(pinKey(sel))}
                className="h-11 rounded-xl bg-red-50 text-red-700 border border-red-200 text-sm font-bold flex items-center justify-center gap-1.5">
                <span aria-hidden="true" className="material-symbols-outlined text-[18px]">delete</span> {t('mine.delete')}
              </button>
            )) : (
            <div className="grid grid-cols-2 gap-2">
              <button type="button" onClick={() => handleVote('up')} disabled={votedIds.has(pinKey(sel))}
                className="h-10 rounded-xl bg-[#1A73E8] text-white text-sm font-bold flex items-center justify-center gap-1.5 disabled:opacity-50">
                <span aria-hidden="true" className="material-symbols-outlined text-[18px]">thumb_up</span> {t('map.stillThere')}
              </button>
              <button type="button" onClick={() => handleVote('down')} disabled={votedIds.has(pinKey(sel))}
                className="h-10 rounded-xl bg-slate-100 text-slate-700 text-sm font-bold flex items-center justify-center gap-1.5 disabled:opacity-50">
                <span aria-hidden="true" className="material-symbols-outlined text-[18px]">thumb_down</span> {t('map.notThere')}
              </button>
            </div>
            )}
          </div>
        )}

        {listOpen && !sel && !clickedCoords && (
          <div className="pointer-events-auto bg-white rounded-2xl shadow-xl border border-slate-200 max-h-[45vh] overflow-y-auto">
            {nearby.length === 0 ? (
              <p className="p-4 text-sm text-slate-500">{loaded ? t('map.noMatch') : t('map.loading')}</p>
            ) : nearby.map(p => (
              <button key={pinKey(p)} type="button" onClick={() => focusPin(p)}
                className="w-full flex items-center gap-3 px-4 py-3 border-b border-slate-100 last:border-0 text-left active:bg-slate-50">
                <span className="w-8 h-8 rounded-lg flex items-center justify-center text-white shrink-0"
                  style={{ background: p.status === 'faded' ? '#9AA0A6' : (SEVERITY_COLORS[p.severity] || '#ef4444') }}>
                  <span aria-hidden="true" className="material-symbols-outlined text-[16px]">{TYPE_ICON[p.type] || 'warning'}</span>
                </span>
                <span className="flex-1 min-w-0">
                  <span className="block text-sm font-bold text-slate-800">{typeLabel(p.type)} • {p.severity ? t(`sev.${p.severity}`) : '—'}</span>
                  <span className="block text-[11px] text-slate-500 truncate">{p.address || `${(+p.latitude).toFixed(4)}, ${(+p.longitude).toFixed(4)}`}</span>
                </span>
                <span className="text-right shrink-0">
                  <span className="block text-sm font-extrabold text-slate-800">{p._dist != null ? formatDistance(p._dist) : '—'}</span>
                  <span className={`block text-[10px] font-bold uppercase ${p.status === 'verified' ? 'text-emerald-600' : p.status === 'flagged' ? 'text-red-600' : p.status === 'faded' ? 'text-slate-500' : 'text-amber-600'}`}>{t(`status.${p.status || 'unverified'}`)}</span>
                </span>
              </button>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
