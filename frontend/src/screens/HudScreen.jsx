import React, { memo, useEffect, useMemo, useState } from 'react';
import { sensorEngine } from '../services/sensorEngine';
import { location } from '../services/location';
import { pinStore, pinId } from '../services/pinStore';
import { alerts, RADAR_RANGE_M } from '../services/alerts';
import { tripRecorder } from '../services/tripRecorder';
import { alertRange, distanceMeters, formatDistance } from '../utils/geo';
import { requestPermissions, openAppSettings } from '../utils/nativeBridge';
import { SENSITIVITY } from '../utils/motion';
import { t } from '../i18n';
import { Icon, useService, hazardName, TYPE_ICON, SEVERITY_COLORS } from '../components/ui';

// Each card below listens only to what it shows, so a GPS or sensor update redraws one
// card instead of the whole screen.

const fmtDuration = s => {
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), two = n => String(n).padStart(2, '0');
  return h ? `${h}:${two(m)}:${two(s % 60)}` : `${two(m)}:${two(s % 60)}`;
};
const compass = deg => (deg == null ? '—' : `${['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'][Math.round(deg / 45) % 8]} ${Math.round(deg)}°`);

export async function fixLocationPermission() {
  const p = await requestPermissions(['location']);
  if (p.location === 'granted') location.watch(); else openAppSettings();
}

function GpsCard() {
  const l = useService(location);
  const title = l.fix ? t('gps.on') : l.denied ? t('gps.denied') : t('gps.waiting');
  const signal = !l.fix ? t('gps.noFix') : l.accuracy <= 20 ? t('gps.good') : t('gps.weak');
  return (
    <div className="clay-surface rounded-2xl px-4 py-2.5 flex items-center justify-between gap-2">
      <div className="flex items-center gap-2.5 min-w-0">
        <span className={`w-2.5 h-2.5 rounded-full shrink-0 ${l.fix ? 'bg-emerald-500' : 'bg-amber-500'}`} />
        <div className="min-w-0">
          <p className="text-xs font-extrabold text-clay-dark truncate">{title}</p>
          <p className="text-[11px] font-mono font-semibold text-slate-600 truncate">
            {l.fix ? `${l.latitude.toFixed(6)}, ${l.longitude.toFixed(6)} (±${l.accuracy} m)` : t('gps.none')}
          </p>
        </div>
      </div>
      {l.denied ? (
        <button type="button" onClick={fixLocationPermission} className="shrink-0 h-9 px-3 rounded-full bg-[#1A73E8] text-white text-xs font-bold">{t('gps.fix')}</button>
      ) : (
        <span className={`shrink-0 text-[11px] font-bold px-2.5 py-1 rounded-full clay-surface-sunken ${l.fix && l.accuracy <= 20 ? 'text-emerald-700' : 'text-amber-700'}`}>{signal}</span>
      )}
    </div>
  );
}

function RadarHeadline() {
  const { target, distance, etaS, ahead } = useService(alerts);
  const { fix, speedKmh, course } = useService(location);
  const { pins, loaded, online, updatedAt } = useService(pinStore);
  const known = loaded || updatedAt; // never say "clear" without a list to check
  const close = distance !== null && distance <= 10;
  const progress = distance === null ? 0 : Math.min(100, Math.max(4, Math.round((1 - distance / RADAR_RANGE_M) * 100)));
  const near = distance !== null && distance <= alertRange(speedKmh);
  return (
    <>
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2.5 min-w-0">
          <span className={`w-10 h-10 rounded-xl flex items-center justify-center shrink-0 ${near ? 'bg-red-500 text-white' : 'bg-clay-coralSoft text-clay-coral'}`}>
            <Icon name="crisis_alert" className="text-[22px]" />
          </span>
          <div className="min-w-0">
            <h2 className="text-sm font-extrabold text-red-700">{t('radar.title')}</h2>
            <p className="text-[11px] font-semibold text-slate-600">{target ? t(ahead ? 'radar.near' : 'radar.nearest') : t(course === null ? 'radar.scanAround' : 'radar.scanning', { m: RADAR_RANGE_M })}</p>
          </div>
        </div>
        <span className="shrink-0 px-3 py-1.5 rounded-full text-xs font-bold font-mono text-slate-700 bg-white/80 border border-slate-200">{Math.round(speedKmh)} km/h</span>
      </div>

      <div aria-live="polite">
        <p className={`text-2xl font-extrabold tracking-tight leading-tight ${target ? (near ? 'text-red-600' : 'text-clay-dark') : known && fix ? 'text-emerald-700' : 'text-amber-700'}`}>
          {target ? (close ? t('radar.now', { type: hazardName(target) }) : t(ahead ? 'radar.ahead' : 'radar.away', { type: hazardName(target), d: formatDistance(distance) }))
            : !fix ? t('radar.locating') : known ? t(course === null ? 'radar.clearNear' : 'radar.clear') : t('radar.unknown')}
        </p>
        <p className="text-xs font-semibold text-slate-600 mt-1">
          {target
            ? [target.severity && t(`sev.${target.severity}`), t('radar.confirms', { n: target.confirmations || 1 }), etaS && t('radar.eta', { s: etaS })].filter(Boolean).join(' • ')
            : known && fix ? t(course === null ? 'radar.noneNear' : 'radar.none', { m: RADAR_RANGE_M }) : ''}
        </p>
        <p className="text-[11px] font-medium text-slate-600 truncate mt-0.5">
          {!online && updatedAt ? t('radar.savedFrom', { time: new Date(updatedAt).toLocaleString([], { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) })
            : target ? target.address : known ? t('radar.total', { n: pins.length }) : ''}
        </p>
      </div>
      <div className="w-full clay-surface-sunken h-3.5 rounded-full p-0.5">
        <div className={`h-full rounded-full transition-[width] duration-500 ${near ? 'bg-red-600' : 'clay-pill-coral'}`} style={{ width: `${progress}%` }} />
      </div>
    </>
  );
}

const MAX_SKETCH_POINTS = 200;
const RouteSketch = memo(function RouteSketch({ points, count, pins }) {
  const view = useMemo(() => {
    if (count < 2) return null;
    const step = Math.max(1, Math.ceil(count / MAX_SKETCH_POINTS));
    const route = points.filter((_, i) => i % step === 0 || i === count - 1);
    const last = points[count - 1];
    const near = pins.filter(p => distanceMeters(last.lat, last.lng, p.latitude, p.longitude) <= RADAR_RANGE_M).map(p => ({ lat: p.latitude, lng: p.longitude }));
    let s = Infinity, n = -Infinity, w = Infinity, e = -Infinity;
    for (const p of [...route, ...near]) { s = Math.min(s, p.lat); n = Math.max(n, p.lat); w = Math.min(w, p.lng); e = Math.max(e, p.lng); }
    const kx = Math.cos(((s + n) / 2) * Math.PI / 180);
    const width = Math.max((e - w) * kx, 1e-6), height = Math.max(n - s, 1e-6);
    const scale = Math.min(280 / width, 100 / height), ox = (300 - width * scale) / 2, oy = (120 - height * scale) / 2;
    const xy = p => [ox + (p.lng - w) * kx * scale, 120 - (oy + (p.lat - s) * scale)];
    const line = route.map(xy);
    return { d: line.map(([x, y], i) => `${i ? 'L' : 'M'}${x.toFixed(1)},${y.toFixed(1)}`).join(' '), start: line[0], end: line[line.length - 1], hazards: near.map(xy) };
  }, [points, count, pins]);
  return (
    <svg viewBox="0 0 300 120" className="w-full h-24 rounded-xl bg-white/60 border border-slate-100" role="img" aria-label={t('move.routeLabel')}>
      {view ? (
        <>
          {view.hazards.map(([x, y], i) => <circle key={i} cx={x} cy={y} r="4" fill="#F59E0B" />)}
          <path d={view.d} fill="none" stroke="#3B82F6" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round" />
          <circle cx={view.start[0]} cy={view.start[1]} r="4" fill="#10B981" />
          <circle cx={view.end[0]} cy={view.end[1]} r="6" fill="#EF4444" stroke="#fff" strokeWidth="2" />
        </>
      ) : <text x="150" y="64" textAnchor="middle" fontSize="12" fill="#475569">{t('move.route')}</text>}
    </svg>
  );
});

function MovementLog({ onToast }) {
  const [move, setMove] = useState(() => tripRecorder.snapshot());
  const { pins } = useService(pinStore);
  useEffect(() => { tripRecorder.ensureRunning(); return tripRecorder.subscribe(setMove); }, []);
  useEffect(() => { tripRecorder.checkHazards(pins); }, [pins, move.pointCount]);

  const save = async () => {
    const done = await tripRecorder.reset();
    if (done) onToast(t('move.saved', { d: formatDistance(done.distanceM), time: fmtDuration(done.durationS) }));
  };
  const stats = [
    ['speed', (move.currentSpeedKmh || 0).toFixed(0), 'km/h'], ['avg', (move.avgSpeedKmh || 0).toFixed(0), 'km/h'],
    ['max', (move.maxSpeedKmh || 0).toFixed(0), 'km/h'], ['distance', formatDistance(move.distanceM || 0), ''],
    ['heading', compass(move.heading), ''], ['accuracy', move.accuracy ?? '—', 'm'],
    ['points', move.pointCount || 0, ''], ['passed', move.hazardsPassed || 0, '']
  ];
  return (
    <div className="flex flex-col gap-2 pt-1">
      <div className="flex items-center justify-between gap-2">
        <span className="text-[11px] font-bold text-slate-600 flex items-center gap-1.5">
          <span className="w-2 h-2 rounded-full bg-red-500" />{t('move.title')} • {fmtDuration(move.durationS || 0)}
        </span>
        <button type="button" onClick={save} className="text-[11px] font-bold px-2.5 py-1.5 rounded-lg bg-white border border-slate-200 text-slate-700">{t('move.save')}</button>
      </div>
      <div className="grid grid-cols-4 gap-1.5">
        {stats.map(([key, value, unit]) => (
          <div key={key} className="bg-white/70 rounded-lg px-2 py-1.5 border border-slate-100 min-w-0">
            <p className="text-[10px] font-bold text-slate-600 truncate">{t(`move.${key}`)}</p>
            <p className="text-xs font-extrabold text-clay-dark font-mono whitespace-nowrap">{value}{unit && <span className="text-[9px] text-slate-600"> {unit}</span>}</p>
          </div>
        ))}
      </div>
      <RouteSketch points={move.points} count={move.pointCount} pins={pins} />
    </div>
  );
}

function BumpMeter() {
  const [s, setS] = useState({ ...sensorEngine.state });
  useEffect(() => {
    let last = 0;
    return sensorEngine.subscribe(state => {
      if (Date.now() - last < 250) return;
      last = Date.now();
      setS({ ...state });
    });
  }, []);
  const g = s.jolt;
  const angle = Math.PI * (1 - Math.min(1, g / 2));
  const x = 120 + 96 * Math.cos(angle), y = 120 - 96 * Math.sin(angle);
  const [label, color] = !s.hardwareAvailable ? [t('bump.waiting'), 'text-slate-600'] : g >= SENSITIVITY.low ? [t('bump.hard'), 'text-red-600'] : g >= SENSITIVITY.high ? [t('bump.rough'), 'text-amber-700'] : [t('bump.smooth'), 'text-emerald-700'];
  return (
    <section className="clay-surface rounded-[28px] p-5 flex flex-col gap-3">
      <div>
        <h2 className="text-base font-extrabold text-clay-dark">{t('bump.title')}</h2>
        <p className="text-[11px] font-semibold text-slate-600">{t('bump.subtitle')}</p>
      </div>
      <div className="clay-surface-sunken rounded-2xl p-4 flex flex-col items-center">
        <svg className="w-56 h-32" fill="none" viewBox="0 0 240 135" aria-hidden="true">
          <path d="M 24 120 A 96 96 0 0 1 216 120" stroke="#CBD8E6" strokeLinecap="round" strokeWidth="16" />
          {g > 0.01 && <path d={`M 24 120 A 96 96 0 0 1 ${x.toFixed(1)} ${y.toFixed(1)}`} stroke={g >= SENSITIVITY.low ? '#EF4444' : g >= SENSITIVITY.high ? '#F59E0B' : '#10B981'} strokeLinecap="round" strokeWidth="16" />}
          <circle cx={x.toFixed(1)} cy={y.toFixed(1)} r="8" fill="#fff" stroke="#F97316" strokeWidth="3" />
        </svg>
        <p className="-mt-14 text-4xl font-extrabold text-clay-dark font-mono">{g.toFixed(2)}<span className="text-lg text-slate-600"> g</span></p>
        <p className={`text-sm font-bold mt-1 ${color}`}>{label}</p>
        <p className="text-[11px] font-mono text-slate-600">{t('bump.peak', { g: s.peak.toFixed(2) })}</p>
      </div>
    </section>
  );
}

function NearestList({ onNavigateMap }) {
  const { pins, loaded, updatedAt } = useService(pinStore);
  const l = useService(location);
  const lat = l.fix ? +l.latitude.toFixed(3) : null, lng = l.fix ? +l.longitude.toFixed(3) : null; // re-sort every ~100 m, not every second
  const list = useMemo(() => pins
    .filter(p => !['faded', 'resolved'].includes(p.status) && p.civicStatus !== 'resolved')
    .map(p => ({ p, d: lat === null ? null : distanceMeters(lat, lng, p.latitude, p.longitude) }))
    .sort((a, b) => (a.d ?? 0) - (b.d ?? 0)).slice(0, 3), [pins, lat, lng]);
  return (
    <section className="clay-surface rounded-[28px] p-5 flex flex-col gap-3">
      <div className="flex items-center justify-between">
        <h2 className="text-base font-extrabold text-clay-dark">{t('near.title')}</h2>
        <button type="button" onClick={() => onNavigateMap(null)} className="h-9 px-2 text-xs font-bold text-blue-700 flex items-center gap-1">{t('near.all')} <Icon name="arrow_forward" className="text-[16px]" /></button>
      </div>
      {!list.length && <p className="text-xs text-slate-600">{loaded || updatedAt ? t('near.empty') : t('map.loading')}</p>}
      {list.map(({ p }) => (
        <button key={pinId(p)} type="button" onClick={() => onNavigateMap(p)} className="flex items-center gap-3 p-3 clay-surface-sunken rounded-2xl text-left">
          <span className="w-9 h-9 rounded-xl flex items-center justify-center text-white shrink-0" style={{ background: SEVERITY_COLORS[p.severity] || '#ef4444' }}><Icon name={TYPE_ICON[p.type] || 'warning'} className="text-[18px]" /></span>
          <span className="flex-1 min-w-0">
            <span className="block text-sm font-bold text-clay-dark truncate">{hazardName(p)}</span>
            <span className="block text-[11px] text-slate-600 truncate">{p.address}</span>
          </span>
          <span className="text-right shrink-0">
            <span className="block text-sm font-extrabold text-clay-dark">{l.fix ? formatDistance(distanceMeters(l.latitude, l.longitude, p.latitude, p.longitude)) : '—'}</span>
            <span className={`block text-[10px] font-bold ${p.status === 'verified' ? 'text-emerald-700' : 'text-amber-700'}`}>{t(`status.${p.status || 'unverified'}`)}</span>
          </span>
        </button>
      ))}
    </section>
  );
}

export default function HudScreen({ onNavigateMap, onToast, onQuickReport }) {
  return (
    <div className="flex flex-col w-full screen-top-safe screen-bottom-safe px-4 gap-4 max-w-md mx-auto">
      <GpsCard />
      <button type="button" onClick={onQuickReport} className="clay-surface rounded-2xl px-4 py-2.5 flex items-center gap-3 text-left active:scale-[0.98] transition-transform">
        <span className="w-9 h-9 rounded-xl bg-gradient-to-tr from-amber-400 to-orange-500 text-white flex items-center justify-center shrink-0"><Icon name="mobile_vibrate" className="text-[20px]" /></span>
        <span className="min-w-0">
          <span className="block text-sm font-extrabold text-clay-dark">{t('quick.title')}</span>
          <span className="block text-[11px] font-semibold text-slate-600">{t('quick.hint')}</span>
        </span>
      </button>
      <section className="clay-surface rounded-[28px] p-5 flex flex-col gap-3.5">
        <RadarHeadline />
        <MovementLog onToast={onToast} />
        <div className="flex items-center justify-between gap-2">
          <span className="text-[11px] font-semibold text-slate-600">{t('hud.alertRange')}</span>
          <button type="button" onClick={() => onNavigateMap(alerts.state.target)} className="shrink-0 h-9 px-3 rounded-xl bg-blue-50 border border-blue-200 text-blue-700 text-xs font-bold flex items-center gap-1.5">{t('hud.viewMap')} <Icon name="explore" className="text-[16px]" /></button>
        </div>
      </section>
      <BumpMeter />
      <NearestList onNavigateMap={onNavigateMap} />
    </div>
  );
}
