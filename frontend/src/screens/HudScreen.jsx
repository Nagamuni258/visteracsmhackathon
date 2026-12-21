import React, { useState, useEffect, useRef, useMemo } from 'react';
import { sensorEngine, sameDirection, bearingDegrees, headingDiff } from '../services/sensorEngine';
import { api } from '../api';
import { tripRecorder } from '../services/tripRecorder';
import { t } from '../i18n';
import { requestPermissions, openAppSettings } from '../utils/nativeBridge';

// Helper to compute exact distance in meters using Haversine formula
function calculateDistanceMeters(lat1, lon1, lat2, lon2) {
  const nLat1 = Number(lat1);
  const nLon1 = Number(lon1);
  const nLat2 = Number(lat2);
  const nLon2 = Number(lon2);
  if (!Number.isFinite(nLat1) || !Number.isFinite(nLon1) || !Number.isFinite(nLat2) || !Number.isFinite(nLon2)) {
    return 20;
  }
  const R = 6371000; // Earth radius in meters
  const dLat = ((nLat2 - nLat1) * Math.PI) / 180;
  const dLon = ((nLon2 - nLon1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos((nLat1 * Math.PI) / 180) *
      Math.cos((nLat2 * Math.PI) / 180) *
      Math.sin(dLon / 2) *
      Math.sin(dLon / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return Math.round(R * c);
}

const fmtDuration = (sec) => {
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), x = sec % 60;
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(x).padStart(2, '0')}` : `${String(m).padStart(2, '0')}:${String(x).padStart(2, '0')}`;
};
const fmtDistance = (m) => (m >= 1000 ? `${(m / 1000).toFixed(2)} km` : `${m} m`);
const compass = (deg) => (deg == null ? '—' : `${['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'][Math.round(deg / 45) % 8]} ${Math.round(deg)}°`);

// Recorded route (north up) with nearby hazards plotted in the same frame
function RouteSketch({ points, hazards }) {
  const view = useMemo(() => {
    if (!points || points.length < 2) return null;
    const all = [...points, ...(hazards || []).map(h => ({ lat: h.latitude, lng: h.longitude }))];
    const lats = all.map(p => p.lat), lngs = all.map(p => p.lng);
    const minLat = Math.min(...lats), maxLat = Math.max(...lats);
    const minLng = Math.min(...lngs), maxLng = Math.max(...lngs);
    const kx = Math.cos((((minLat + maxLat) / 2) * Math.PI) / 180);
    const w = Math.max((maxLng - minLng) * kx, 1e-6), h = Math.max(maxLat - minLat, 1e-6);
    const sc = Math.min(280 / w, 100 / h), ox = (300 - w * sc) / 2, oy = (120 - h * sc) / 2;
    const pt = (lat, lng) => [ox + (lng - minLng) * kx * sc, 120 - (oy + (lat - minLat) * sc)];
    const xy = points.map(p => pt(p.lat, p.lng));
    return {
      d: xy.map(([x, y], i) => `${i ? 'L' : 'M'}${x.toFixed(1)},${y.toFixed(1)}`).join(' '),
      start: xy[0], end: xy[xy.length - 1],
      hz: (hazards || []).map(hz => pt(hz.latitude, hz.longitude))
    };
  }, [points, hazards]);
  return (
    <svg viewBox="0 0 300 120" className="w-full h-24 rounded-xl bg-white/60 border border-slate-100" role="img" aria-label="Recorded route">
      {view ? (
        <>
          {view.hz.map(([x, y], i) => <circle key={i} cx={x} cy={y} r="4" fill="#F59E0B" />)}
          <path d={view.d} fill="none" stroke="#3B82F6" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round" />
          <circle cx={view.start[0]} cy={view.start[1]} r="4" fill="#10B981" />
          <circle cx={view.end[0]} cy={view.end[1]} r="6" fill="#EF4444" stroke="#fff" strokeWidth="2" />
        </>
      ) : (
        <text x="150" y="64" textAnchor="middle" fontSize="12" fill="#64748B">Your route draws here as you move</text>
      )}
    </svg>
  );
}

export default function HudScreen({ onNavigateMap, onToast }) {
  // Vehicle Telemetry
  const [gForce, setGForce] = useState(0.34);
  const [peakG, setPeakG] = useState(2.85);
  const [speed, setSpeed] = useState(0); // km/h from GPS
  const [flashArmed, setFlashArmed] = useState(true);
  const [hardwareLive, setHardwareLive] = useState(false);

  // Live User GPS Telemetry
  const [userLocation, setUserLocation] = useState({
    latitude: null,
    longitude: null,
    accuracy: null,
    speed: 0,
    heading: null,
    isRealGps: false, // flips true on the first real GPS fix
    timestamp: null
  });
  const [gpsError, setGpsError] = useState(null);
  const fixLocationPermission = async () => {
    const p = await requestPermissions(['location']);
    if (p.location === 'granted') { setGpsError(null); window.location.reload(); }
    else openAppSettings();
  };

  // Backend Pins & Auto Walking Simulation (20m)
  const [pins, setPins] = useState([]);
  const [simulationActive, setSimulationActive] = useState(false); // demo only, user-toggled
  const [simDistance, setSimDistance] = useState(20);
  const [simProgress, setSimProgress] = useState(15);

  // Movement tracking (always on while the app is open)
  const [move, setMove] = useState(tripRecorder.snapshot());
  useEffect(() => {
    tripRecorder.ensureRunning();
    return tripRecorder.subscribe(setMove);
  }, []);
  useEffect(() => { tripRecorder.checkHazards(pins); }, [pins, move.pointCount]);

  // Audio & Alarm Controls
  const [alarmArmed, setAlarmArmed] = useState(true);
  const audioCtxRef = useRef(null);
  const lastAlertTimeRef = useRef(0);

  // 1. Fetch live registered pins from backend API
  const fetchPins = async () => {
    try {
      const pinList = await api.getPins();
      if (Array.isArray(pinList)) setPins(pinList);
    } catch (err) {
      console.warn('Failed to load pins for HUD proximity:', err);
    }
  };

  useEffect(() => {
    fetchPins();
    const pinPoll = setInterval(fetchPins, 8000);
    return () => clearInterval(pinPoll);
  }, []);

  // 2. High-Accuracy Hardware GPS Tracking of the User
  useEffect(() => {
    let watchId = null;

    if (typeof navigator !== 'undefined' && navigator.geolocation) {
      navigator.geolocation.getCurrentPosition(
        (pos) => {
          if (pos?.coords) {
            setUserLocation({
              latitude: pos.coords.latitude,
              longitude: pos.coords.longitude,
              accuracy: Math.round(pos.coords.accuracy),
              speed: pos.coords.speed ? +(pos.coords.speed * 3.6).toFixed(1) : 0,
              heading: Number.isFinite(pos.coords.heading) ? pos.coords.heading : null,
              isRealGps: true,
              timestamp: new Date()
            });
          }
        },
        (err) => setGpsError(err.code === 1 ? 'Location permission denied' : 'Waiting for GPS signal…'),
        { enableHighAccuracy: true, timeout: 6000, maximumAge: 0 }
      );

      watchId = navigator.geolocation.watchPosition(
        (pos) => {
          if (pos?.coords) {
            setUserLocation(prev => ({
              ...prev,
              latitude: pos.coords.latitude,
              longitude: pos.coords.longitude,
              accuracy: Math.round(pos.coords.accuracy),
              speed: pos.coords.speed !== null && !isNaN(pos.coords.speed)
                ? +(pos.coords.speed * 3.6).toFixed(1)
                : prev.speed,
              heading: Number.isFinite(pos.coords.heading) ? pos.coords.heading : prev.heading,
              isRealGps: true,
              timestamp: new Date()
            }));
            setGpsError(null);
            setSpeed(pos.coords.speed !== null && !isNaN(pos.coords.speed) ? +(pos.coords.speed * 3.6).toFixed(1) : 0);
          }
        },
        (err) => { if (err.code === 1) setGpsError('Location permission denied'); },
        { enableHighAccuracy: true, maximumAge: 1000, timeout: 6000 }
      );
    }

    return () => {
      if (watchId !== null && typeof navigator !== 'undefined' && navigator.geolocation) {
        navigator.geolocation.clearWatch(watchId);
      }
    };
  }, []);

  // 3. Sensor Engine 100Hz Telemetry
  useEffect(() => {
    sensorEngine.init();
    const unsubscribe = sensorEngine.subscribe((engineState) => {
      setGForce(+(engineState.currentRms.toFixed(2)));
      setPeakG(+(engineState.peakRms.toFixed(2)));
      setHardwareLive(engineState.hardwareAvailable);

      // Only trust the engine's position once it has a real GPS fix
      if (engineState.gpsFix && engineState.latitude && engineState.longitude) {
        setUserLocation(prev => ({
          ...prev,
          latitude: engineState.latitude,
          longitude: engineState.longitude,
          accuracy: Number.isFinite(engineState.accuracy) ? Math.round(engineState.accuracy) : prev.accuracy,
          isRealGps: true
        }));
      }
    });

    return () => unsubscribe();
  }, []);

  // 4. Loud Piercing Alarm Siren Generator (Web Audio + Vibration)
  const triggerAlarmTone = (dist = 10) => {
    try {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) return;
      if (!audioCtxRef.current) {
        audioCtxRef.current = new AudioCtx();
      }
      const ctx = audioCtxRef.current;
      if (ctx.state === 'suspended') {
        ctx.resume();
      }

      const now = ctx.currentTime;
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();

      osc.type = 'sawtooth';
      osc.frequency.setValueAtTime(950, now);
      osc.frequency.linearRampToValueAtTime(620, now + 0.16);
      osc.frequency.linearRampToValueAtTime(1020, now + 0.32);

      gain.gain.setValueAtTime(0.85, now);
      gain.gain.linearRampToValueAtTime(0.01, now + 0.38);

      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now);
      osc.stop(now + 0.40);

      // Haptic Vibration on device
      if (typeof navigator !== 'undefined' && navigator.vibrate) {
        navigator.vibrate([180, 80, 180, 80, 300]);
      }
    } catch (e) {
      console.warn('Alarm sound note:', e);
    }
  };

  // 5. Nearest real hazard ahead (same direction) within radar range
  const RADAR_RANGE_M = 500;
  const ALERT_RANGE_M = 200;
  const nearestHazard = useMemo(() => {
    if (simulationActive) {
      return {
        id: 'demo-sim', type: 'pothole', severity: 'Severe', severityLevel: 3,
        latitude: userLocation.latitude, longitude: userLocation.longitude,
        address: 'Demo simulation — not a real hazard', status: 'demo', isDemo: true
      };
    }
    if (!userLocation.isRealGps) return null;
    const userHeading = sensorEngine.state.heading;
    let best = null;
    for (const p of pins || []) {
      if (['flagged', 'faded', 'resolved'].includes(p.status)) continue;
      if (!sameDirection(userHeading, p.heading)) continue; // opposite-lane report
      const dist = calculateDistanceMeters(userLocation.latitude, userLocation.longitude, p.latitude, p.longitude);
      if (dist > RADAR_RANGE_M) continue;
      if (userHeading != null && dist >= 15) {
        const toPin = bearingDegrees(userLocation.latitude, userLocation.longitude, p.latitude, p.longitude);
        if (headingDiff(userHeading, toPin) > 90) continue; // already behind us
      }
      if (!best || dist < best.realDistanceMeters) best = { ...p, realDistanceMeters: dist };
    }
    return best;
  }, [pins, userLocation.latitude, userLocation.longitude, userLocation.isRealGps, simulationActive]);

  // 6. Distance shown on the radar (null = nothing ahead)
  const currentDistanceMeters = simulationActive
    ? simDistance
    : nearestHazard ? nearestHazard.realDistanceMeters : null;

  // ETA from real GPS speed; walking pace as a floor so it still counts down on foot
  const liveSpeedKmh = move.recording && move.pointCount > 1 ? move.currentSpeedKmh : speed;
  const etaSpeedMps = Math.max(liveSpeedKmh / 3.6, 1.2);
  const dynamicEta = currentDistanceMeters == null ? null : Math.max(1, Math.round(currentDistanceMeters / etaSpeedMps));

  // 7. Auto Walking Simulation of 20m (Smoothly walks from 20m down to 0m)
  useEffect(() => {
    if (!simulationActive) return;

    const walkInterval = setInterval(() => {
      setSimDistance(prev => {
        if (prev <= 1) {
          // Rebound back to 20m after reaching 0m
          setSimProgress(10);
          return 20;
        }
        // Walk forward ~1.5m every step
        const nextDist = Math.max(0, +(prev - 1.5).toFixed(1));
        const progress = Math.min(100, Math.round(((20 - nextDist) / 20) * 100));
        setSimProgress(progress);
        return nextDist;
      });
    }, 850);

    return () => clearInterval(walkInterval);
  }, [simulationActive]);

  // 8a. Early heads-up within 200m: voice + severity haptics + flash (once per hazard)
  const announcedRef = useRef(new Set());
  useEffect(() => {
    if (!alarmArmed || !nearestHazard) return;
    const key = String(nearestHazard.id || nearestHazard._id);
    if (currentDistanceMeters == null) return;
    if (currentDistanceMeters <= ALERT_RANGE_M && currentDistanceMeters > 10 && !announcedRef.current.has(key)) {
      announcedRef.current.add(key);
      sensorEngine.speakAlert(nearestHazard.type, currentDistanceMeters);
      sensorEngine.vibrateForSeverity(nearestHazard.severityLevel || 3);
      window.dispatchEvent(new CustomEvent('roadbump:flash', { detail: { reason: 'proximity', pin: nearestHazard } }));
    }
    if (currentDistanceMeters > 250) announcedRef.current.delete(key);
  }, [currentDistanceMeters, nearestHazard, alarmArmed]);

  // 8b. Automatic Proximity Alarm Trigger (Runs alarm when approaching <= 10m)
  useEffect(() => {
    if (!alarmArmed || currentDistanceMeters == null) return;

    const now = Date.now();
    if (currentDistanceMeters <= 10 && now - lastAlertTimeRef.current > 1800) {
      lastAlertTimeRef.current = now;
      if (sensorEngine.isQuietHours()) {
        sensorEngine.vibrateForSeverity(nearestHazard?.severityLevel || 4);
        window.dispatchEvent(new CustomEvent('roadbump:flash', { detail: { reason: 'quiet-hours' } }));
      } else {
        triggerAlarmTone(currentDistanceMeters);
      }
    }
  }, [currentDistanceMeters, alarmArmed, nearestHazard]);

  // Calculate arc angle for SVG dial
  const ratio = Math.min(1, Math.max(0, gForce / 3.0));
  const angle = Math.PI - ratio * Math.PI;
  const radius = 96;
  const cx = 120;
  const cy = 120;
  const pointerX = cx + radius * Math.cos(angle);
  const pointerY = cy - radius * Math.sin(angle);

  // Proximity Progress Bar Fill (0 to 100% as distance approaches 0m)
  const proximityProgressPct = simulationActive
    ? simProgress
    : currentDistanceMeters == null ? 0
    : Math.min(100, Math.max(4, Math.round((1 - currentDistanceMeters / ALERT_RANGE_M) * 100)));

  const hasTarget = currentDistanceMeters != null;
  const isCriticalProximity = hasTarget && currentDistanceMeters <= 10;
  const isImpactImminent = hasTarget && currentDistanceMeters <= 4;
  const hazardName = ['pothole', 'speed-breaker', 'metal-plate'].includes(nearestHazard?.type) ? t(`type.${nearestHazard.type}`) : t('type.hazard');

  return (
    <div className="flex flex-col relative w-full screen-top-safe screen-bottom-safe px-4 gap-4 max-w-md mx-auto animate-fadeIn">
      {/* Subheader Tactile Status Pill with User's Exact GPS */}
      <div className="clay-surface rounded-2xl px-4 py-2.5 flex items-center justify-between border border-white/60 shadow-sm">
        <div className="flex items-center gap-2 min-w-0">
          <div className="w-2.5 h-2.5 rounded-full shrink-0 bg-[#10B981] animate-ping"></div>
          <div className="flex flex-col min-w-0">
            <span className="text-[11px] font-extrabold text-clay-dark tracking-wide uppercase truncate">
              {userLocation.isRealGps ? 'LIVE GPS ACTIVE' : (gpsError || 'Waiting for GPS…')}
            </span>
            <span className="text-[10px] font-mono font-semibold text-clay-subtle truncate">
              {userLocation.isRealGps
                ? `${userLocation.latitude.toFixed(4)}°N, ${userLocation.longitude.toFixed(4)}°E ${userLocation.accuracy == null ? '(checking accuracy…)' : `(±${userLocation.accuracy}m)`}`
                : 'No position yet'}
            </span>
          </div>
        </div>
        {gpsError === 'Location permission denied' ? (
          <button type="button" onClick={fixLocationPermission}
            className="shrink-0 h-8 px-3 rounded-full bg-[#1A73E8] text-white text-[11px] font-bold">Fix</button>
        ) : (
        <div className="flex items-center gap-1.5 clay-surface-sunken px-2.5 py-1 rounded-full shrink-0">
          <span aria-hidden="true" className="material-symbols-outlined text-[14px] text-clay-teal font-bold">
            satellite_alt
          </span>
          <span className="text-[10px] font-bold text-clay-teal font-mono">
            {!userLocation.isRealGps ? 'NO FIX' : userLocation.accuracy == null ? 'CHECKING' : userLocation.accuracy <= 20 ? 'REAL LOCK' : 'WEAK FIX'}
          </span>
        </div>
        )}
      </div>

      {/* Shake-to-Register Indicator Pill */}
      <div
        onClick={() => {
          sensorEngine.triggerShakeHazard(5.5);
        }}
        role="button"
        tabIndex={0}
        className="clay-surface rounded-2xl px-4 py-2.5 flex items-center justify-between border border-white/70 shadow-sm bg-gradient-to-r from-orange-50/40 to-amber-50/40 cursor-pointer active:scale-95 transition-all hover:border-amber-400"
      >
        <div className="flex items-center gap-2.5 min-w-0">
          <div className="w-7 h-7 rounded-xl bg-gradient-to-tr from-amber-400 to-orange-500 text-white flex items-center justify-center shadow-sm shrink-0">
            <span aria-hidden="true" className="material-symbols-outlined text-[17px]">vibration</span>
          </div>
          <div className="flex flex-col min-w-0">
            <span className="text-[11px] font-extrabold text-[#1E293B] tracking-wide uppercase truncate">
              SHAKE TO REGISTER HAZARD
            </span>
            <span className="text-[10px] font-semibold text-[#64748B] truncate">
              Shake phone to detect &amp; sync pin to Phone 2 live (or tap)
            </span>
          </div>
        </div>
        <span className="text-[10px] font-bold px-2.5 py-1 rounded-full bg-emerald-100 text-emerald-800 border border-emerald-300 font-mono shrink-0 animate-pulse">
          SHAKE / TAP
        </span>
      </div>

      {/* Proximity Radar Intercept Clay Card: APPROACHING POTHOLE HAZARD */}
      <div className={`clay-surface rounded-[28px] p-5 relative overflow-hidden border transition-all duration-300 flex flex-col gap-3.5 shadow-md ${
        isCriticalProximity ? 'border-red-400 bg-red-50/40 ring-2 ring-red-400/40' : 'border-white/70'
      }`}>
        <div className={`absolute -right-8 -top-8 w-36 h-36 rounded-full blur-2xl pointer-events-none ${
          isCriticalProximity ? 'bg-red-500/25 animate-pulse' : 'bg-clay-coral/15'
        }`}></div>

        {/* Card Header: Radar Intercept & ETA */}
        <div className="flex items-center justify-between relative z-10">
          <div className="flex items-center gap-2">
            <div className={`w-9 h-9 rounded-xl flex items-center justify-center shadow-inner ${
              isCriticalProximity ? 'bg-red-500 text-white animate-bounce' : 'bg-clay-coralSoft text-clay-coral'
            }`}>
              <span aria-hidden="true" className="material-symbols-outlined text-[20px]">
                {isCriticalProximity ? 'emergency' : 'crisis_alert'}
              </span>
            </div>
            <div className="flex flex-col">
              <span className={`text-[11px] font-extrabold tracking-wider uppercase ${
                isCriticalProximity ? 'text-red-600' : 'text-clay-coral'
              }`}>
                {isImpactImminent
                  ? '🚨 IMPACT IMMINENT (<5M)'
                  : isCriticalProximity
                  ? '⚠️ 10M PROXIMITY INTERCEPT'
                  : 'PROXIMITY RADAR INTERCEPT'}
              </span>
              <span className="text-[10px] font-semibold text-slate-500">
                {simulationActive ? 'Demo simulation (not real)' : hasTarget ? `Nearest hazard ahead • ${RADAR_RANGE_M}m radar` : `Scanning ${RADAR_RANGE_M}m ahead`}
              </span>
            </div>
          </div>

          <div className={`px-3 py-1.5 rounded-full flex items-center gap-1.5 text-xs font-bold font-mono shadow-sm ${
            isCriticalProximity ? 'bg-red-600 text-white animate-pulse' : 'clay-pill-coral text-white'
          }`}>
            <span aria-hidden="true" className="material-symbols-outlined text-[14px]">timer</span>
            <span>{dynamicEta == null ? 'CLEAR' : `ETA ~${dynamicEta}s`}</span>
          </div>
        </div>

        {/* Dynamic Approaching Distance & Hazard Specs */}
        <div className="flex flex-col z-10 gap-1">
          <div className="flex items-baseline justify-between">
            <h3 className="text-xl font-extrabold text-clay-dark tracking-tight leading-tight">
              {!hasTarget ? (
                <span className="text-emerald-700">{userLocation.isRealGps ? t('radar.clear') : t('radar.locating')}</span>
              ) : isImpactImminent ? (
                <span className="text-red-600 animate-pulse">IMPACT IMMINENT ({currentDistanceMeters}m)!</span>
              ) : isCriticalProximity ? (
                <span className="text-red-600">{hazardName}: <span className="font-mono">{currentDistanceMeters}m</span> Ahead</span>
              ) : (
                <span>Approaching {hazardName} in <span className="text-red-500 font-mono">{currentDistanceMeters}m</span></span>
              )}
            </h3>
            <span className="text-[11px] font-mono font-bold text-slate-600 bg-white/80 px-2 py-0.5 rounded-lg border border-slate-200">
              {speed} km/h
            </span>
          </div>

          <p className="text-xs font-semibold text-clay-subtle">
            {hasTarget
              ? `${nearestHazard?.severity || 'Unknown'} ${hazardName}${nearestHazard?.depthCm ? ` (Depth ~${nearestHazard.depthCm}cm)` : ''} • ${nearestHazard?.confirmations || 1} report(s)`
              : `No reported hazards within ${RADAR_RANGE_M}m in your direction`}
          </p>

          <p className="text-[11px] font-medium text-slate-600 truncate mt-0.5">
            📍 {hasTarget ? (nearestHazard?.address || 'Location on map') : `${(pins || []).length} hazards on the map in total`}
          </p>
        </div>

        {/* Target Pothole Telemetry GPS Pill */}
        <div className="flex items-center justify-between p-2.5 bg-white/70 clay-surface-sunken rounded-xl text-[11px] font-mono z-10 border border-slate-100">
          <div className="flex items-center gap-1.5 text-slate-600 min-w-0 truncate">
            <span aria-hidden="true" className="material-symbols-outlined text-[15px] text-red-500">location_on</span>
            <span className="truncate">{hasTarget && nearestHazard?.latitude != null ? `TARGET: ${nearestHazard.latitude.toFixed(4)}°, ${nearestHazard.longitude.toFixed(4)}°` : 'TARGET: none'}</span>
          </div>
          <span className="text-emerald-700 font-bold bg-emerald-50 px-2 py-0.5 rounded-md border border-emerald-200 shrink-0">
            {!hasTarget ? 'CLEAR' : nearestHazard?.isDemo ? 'DEMO' : nearestHazard?.status === 'verified' ? 'VERIFIED' : 'UNVERIFIED'}
          </span>
        </div>

        {/* Tactile Inset Progress Bar (Fills up as user nears the hazard) */}
        <div className="w-full clay-surface-sunken h-4 rounded-full p-0.5 flex items-center relative overflow-hidden z-10">
          <div
            className={`h-full rounded-full transition-all duration-300 ease-out ${
              isCriticalProximity
                ? 'bg-gradient-to-r from-orange-500 to-red-600 animate-pulse'
                : 'clay-pill-coral'
            }`}
            style={{ width: `${proximityProgressPct}%` }}
          ></div>
        </div>

        {/* Live movement log: speed, distance, heading, route */}
        <div className="flex flex-col gap-2 z-10">
          <div className="flex items-center justify-between">
            <span className="text-[10px] font-bold tracking-wider text-slate-500 uppercase flex items-center gap-1.5">
              <span className={`w-2 h-2 rounded-full ${move.recording ? 'bg-red-500 animate-pulse' : 'bg-slate-300'}`} />
              Movement log {move.recording ? `• ${fmtDuration(move.durationS)}` : ''}
            </span>
            <button
              type="button"
              onClick={async () => {
                const t = await tripRecorder.stop();
                if (t) onToast && onToast(`🏁 Saved ${fmtDistance(t.distanceM)} in ${fmtDuration(t.durationS)} • new log started`);
                tripRecorder.ensureRunning();
              }}
              className="text-[10px] font-bold px-2 py-1 rounded-lg bg-white border border-slate-200 text-slate-700 active:scale-95"
            >
              Save &amp; reset
            </button>
          </div>
          <div className="grid grid-cols-4 gap-1.5">
            {[
              ['Speed', `${(move.currentSpeedKmh || 0).toFixed(1)}`, 'km/h'],
              ['Avg', `${move.avgSpeedKmh || 0}`, 'km/h'],
              ['Max', `${(move.maxSpeedKmh || 0).toFixed(1)}`, 'km/h'],
              ['Distance', fmtDistance(move.distanceM || 0), ''],
              ['Heading', compass(move.heading), ''],
              ['GPS ±', move.accuracy != null ? `${move.accuracy}` : '—', 'm'],
              ['Points', `${move.pointCount || 0}`, ''],
              ['Passed', `${move.hazardsPassed || 0}`, 'hazards']
            ].map(([label, val, unit]) => (
              <div key={label} className="flex flex-col bg-white/70 rounded-lg px-2 py-1.5 border border-slate-100 min-w-0">
                <span className="text-[10px] font-bold tracking-wider text-slate-500 uppercase">{label}</span>
                <span className="text-[12px] font-extrabold text-clay-dark font-mono truncate">{val}<span className="text-[10px] text-slate-500 ml-0.5">{unit}</span></span>
              </div>
            ))}
          </div>
          <RouteSketch
            points={move.points}
            hazards={(pins || []).filter(p => move.last && calculateDistanceMeters(move.last.lat, move.last.lng, p.latitude, p.longitude) <= RADAR_RANGE_M)}
          />
          <p className="text-[10px] font-mono text-slate-600 truncate">
            📍 {move.last ? `${move.last.lat.toFixed(5)}, ${move.last.lng.toFixed(5)} • ${new Date(move.last.t).toLocaleTimeString()}` : 'Waiting for first GPS fix…'}
          </p>
        </div>

        {/* Proximity Footer & Action Controls: 20M RANGE + Auto Walk Toggle + View on Map */}
        <div className="flex items-center justify-between text-xs font-semibold text-clay-subtle pt-1 z-10">
          <div className="flex items-center gap-2">
            <span className="font-mono text-[11px] font-bold text-clay-dark/80 bg-slate-200/60 px-2 py-0.5 rounded-md">
              {ALERT_RANGE_M}M ALERT
            </span>

            {import.meta.env.DEV && (<>
            {/* Auto Walking Simulation of 20m Toggle Button */}
            <button
              onClick={() => {
                const next = !simulationActive;
                setSimulationActive(next);
                if (next) {
                  setSimDistance(20);
                  setSimProgress(15);
                  triggerAlarmTone(20);
                }
              }}
              className={`text-[10px] font-bold px-2.5 py-1 rounded-lg border transition-all shadow-sm ${
                simulationActive
                  ? 'bg-amber-100 text-amber-900 border-amber-300 font-extrabold'
                  : 'bg-white text-slate-700 border-slate-200 hover:bg-slate-50'
              }`}
              title="Toggle 20m Auto Walking Simulation"
            >
              {simulationActive ? '⏹ Stop Demo' : '▶ Demo Walk'}
            </button>
            </>)}
          </div>

          {/* Jump to Map Focus */}
          <button
            onClick={() => onNavigateMap && onNavigateMap(hasTarget && !nearestHazard?.isDemo ? nearestHazard : null)}
            className="flex items-center gap-1.5 text-blue-600 hover:text-blue-800 font-bold text-[11px] bg-blue-50 px-2.5 py-1 rounded-lg border border-blue-200 active:scale-95 transition-all shadow-sm"
          >
            <span>View on Map</span>
            <span aria-hidden="true" className="material-symbols-outlined text-[14px]">explore</span>
          </button>
        </div>
      </div>

      {/* 3-Axis Accelerometry / Z-Peak Telemetry Clay Card */}
      <div className="clay-surface rounded-[28px] p-5 flex flex-col gap-4 border border-white/70 relative shadow-sm">
        <div className="flex items-center justify-between">
          <div>
            <span className="text-[11px] font-bold text-clay-subtle tracking-wider uppercase">
              3-AXIS ACCELEROMETRY
            </span>
            <h2 className="text-lg font-bold text-clay-dark tracking-tight leading-tight">
              Z-Peak Telemetry
            </h2>
          </div>
          <div className="clay-surface-sunken px-3 py-1 rounded-full flex items-center gap-1.5">
            <span aria-hidden="true" className="material-symbols-outlined text-[15px] text-clay-amber">sensors</span>
            <span className="text-[11px] font-bold text-clay-amber font-mono">100 Hz SYNC</span>
          </div>
        </div>

        {/* Claymorphic Arc Dial Visualizer Container */}
        <div className="clay-surface-sunken rounded-2xl p-4 flex flex-col items-center justify-center relative overflow-hidden">
          <svg className="w-64 h-36 overflow-visible" fill="none" viewBox="0 0 240 135">
            <path
              d="M 24 120 A 96 96 0 0 1 216 120"
              stroke="#CBD8E6"
              strokeLinecap="round"
              strokeWidth="16"
            ></path>
            <path
              d="M 176 40 A 96 96 0 0 1 216 120"
              stroke="#FFD8D8"
              strokeLinecap="round"
              strokeWidth="16"
            ></path>
            <defs>
              <linearGradient id="gArcGrad" x1="0%" x2="100%" y1="100%" y2="0%">
                <stop offset="0%" stopColor="#4D7CFE"></stop>
                <stop offset="60%" stopColor="#FF9F1C"></stop>
                <stop offset="100%" stopColor="#FF6B6B"></stop>
              </linearGradient>
            </defs>
            <path
              className="transition-all duration-300"
              d={`M 24 120 A 96 96 0 0 1 ${pointerX.toFixed(1)} ${pointerY.toFixed(1)}`}
              stroke="url(#gArcGrad)"
              strokeLinecap="round"
              strokeWidth="16"
            ></path>
            <circle
              cx={pointerX.toFixed(1)}
              cy={pointerY.toFixed(1)}
              fill="#FFFFFF"
              filter="drop-shadow(0px 3px 6px rgba(0,0,0,0.2))"
              r="8"
              stroke="#FF9F1C"
              strokeWidth="3"
            ></circle>
            <circle cx="192" cy="52" fill="#FF6B6B" r="5"></circle>
          </svg>

          {/* Center Inset Readout */}
          <div className="flex flex-col items-center -mt-16 text-center z-10">
            <div className="flex items-baseline gap-1">
              <span className="text-4xl font-extrabold text-clay-dark tracking-tight font-mono">
                {gForce}
              </span>
              <span className="text-xl font-bold text-clay-coral font-mono">G</span>
            </div>
            <div className="flex items-center gap-2 mt-2">
              <span className="clay-pill-amber text-[10px] text-white px-2.5 py-0.5 rounded-full font-bold font-mono tracking-wider">
                PEAK: {peakG} G
              </span>
              <span className="clay-surface px-2 py-0.5 rounded-full text-[10px] font-semibold text-clay-subtle border border-white">
                ±0.02G NOISE
              </span>
            </div>
          </div>
        </div>

        {/* Secondary Telemetry Shelf */}
        <div className="grid grid-cols-2 gap-3">
          <div className="clay-surface-sunken p-3.5 rounded-2xl flex flex-col justify-between">
            <div className="flex items-center justify-between text-clay-subtle">
              <span className="text-[10px] font-bold tracking-wider uppercase">SPEED (OBD/GPS)</span>
              <span aria-hidden="true" className="material-symbols-outlined text-[16px] text-clay-blue">directions_walk</span>
            </div>
            <div className="flex items-baseline gap-1 my-1">
              <span className="text-2xl font-extrabold text-clay-dark font-mono">{speed}</span>
              <span className="text-xs font-bold text-clay-subtle">km/h</span>
            </div>
            <div className="flex items-center gap-1.5 text-clay-teal">
              <span className="w-1.5 h-1.5 rounded-full bg-clay-teal"></span>
              <span className="text-[10px] font-medium">GPS Active Tracking</span>
            </div>
          </div>

          <div className="clay-surface-sunken p-3.5 rounded-2xl flex flex-col justify-between">
            <div className="flex items-center justify-between text-clay-subtle">
              <span className="text-[10px] font-bold tracking-wider uppercase">VIBE SEVERITY</span>
              <span aria-hidden="true" className="material-symbols-outlined text-[16px] text-clay-amber">vibration</span>
            </div>
            <div className="flex items-baseline gap-1 my-1">
              <span className="text-2xl font-extrabold text-clay-amber font-mono">
                {gForce > 2.0 ? 'CRITICAL' : gForce > 1.2 ? 'MODERATE' : 'NORMAL'}
              </span>
            </div>
            <div className="flex items-center gap-1.5 text-clay-subtle">
              <span className="w-1.5 h-1.5 rounded-full bg-clay-amber"></span>
              <span className="text-[10px] font-medium font-mono">DSP Window 40ms</span>
            </div>
          </div>
        </div>
      </div>

      {/* Flagged Hazard Corridor Shelf */}
      <div className="clay-surface rounded-[28px] p-5 flex flex-col gap-3 border border-white/70 shadow-sm">
        <div className="flex items-center justify-between">
          <span className="text-[11px] font-bold text-clay-subtle tracking-wider uppercase">
            LIVE FLAGGED CORRIDOR HAZARDS
          </span>
          <button
            onClick={() => onNavigateMap && onNavigateMap(null)}
            className="text-[11px] font-bold text-clay-blue hover:underline flex items-center gap-1"
          >
            <span>All Pins</span>
            <span aria-hidden="true" className="material-symbols-outlined text-[14px]">arrow_forward</span>
          </button>
        </div>

        {/* Display live pins from DB */}
        {pins.length === 0 && (
          <p className="text-xs text-slate-500 px-1">No hazards reported yet.</p>
        )}
        {[...pins]
          .filter(p => !['faded'].includes(p.status))
          .sort((a, b) => userLocation.isRealGps
            ? calculateDistanceMeters(userLocation.latitude, userLocation.longitude, a.latitude, a.longitude)
              - calculateDistanceMeters(userLocation.latitude, userLocation.longitude, b.latitude, b.longitude)
            : 0)
          .slice(0, 3)
          .map((item, idx) => {
          const itemDist = calculateDistanceMeters(
            userLocation.latitude,
            userLocation.longitude,
            item.latitude,
            item.longitude
          );
          const isPothole = item.type === 'pothole';

          return (
            <div
              key={item.id || idx}
              onClick={() => onNavigateMap && onNavigateMap(item)}
              className="flex items-center justify-between p-3 clay-surface-sunken rounded-2xl cursor-pointer hover:bg-slate-100/60 active:scale-[0.98] transition-all"
            >
              <div className="flex items-center gap-3 min-w-0">
                <div className={`w-9 h-9 rounded-xl flex items-center justify-center text-white shrink-0 shadow-sm ${
                  isPothole ? 'clay-pill-coral' : 'clay-pill-amber'
                }`}>
                  <span aria-hidden="true" className="material-symbols-outlined text-[18px]">
                    {isPothole ? 'crisis_alert' : 'texture'}
                  </span>
                </div>
                <div className="flex flex-col min-w-0">
                  <span className="text-xs font-bold text-clay-dark truncate">
                    {item.address || `${(item?.type || 'pothole').toUpperCase()} • Ward #104`}
                  </span>
                  <span className="text-[10px] text-clay-subtle truncate font-mono">
                    {!userLocation.isRealGps ? 'distance pending GPS' : itemDist >= 1000 ? `${(itemDist / 1000).toFixed(1)} km away` : `${itemDist} m away`} • {item.confirmations || 1} votes
                  </span>
                </div>
              </div>
              <span className={`text-[10px] font-bold px-2 py-0.5 rounded-full uppercase shrink-0 ${
                item.status === 'verified'
                  ? 'bg-emerald-100 text-emerald-800 border border-emerald-300'
                  : isPothole
                  ? 'clay-pill-coral text-white'
                  : 'clay-pill-amber text-white'
              }`}>
                {item.status === 'verified' ? 'VERIFIED' : 'FLAGGED'}
              </span>
            </div>
          );
        })}
      </div>
    </div>
  );
}
