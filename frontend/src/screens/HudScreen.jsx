import React, { memo, useEffect, useMemo, useState } from 'react';
import { sensorEngine } from '../services/sensorEngine';
import { location } from '../services/location';
import { pinStore, pinId } from '../services/pinStore';
import { alerts, RADAR_RANGE_M } from '../services/alerts';
import { tripRecorder } from '../services/tripRecorder';
import { distanceMeters, formatDistance, isUnconfirmed } from '../utils/geo';
import { requestPermissions, openAppSettings } from '../utils/nativeBridge';
import { SENSITIVITY } from '../utils/motion';
import { theme } from '../utils/theme';
import { t } from '../i18n';
import { Icon, SeverityDot, useService, hazardName, TYPE_ICON } from '../components/ui';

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
    <div className="flex items-center gap-3 min-h-[44px]">
      <span className={`w-2 h-2 rounded-full shrink-0 ${l.fix ? 'bg-good' : 'bg-warn'}`} />
      <div className="min-w-0 flex-1">
        <p className="text-sm font-medium truncate">{title}</p>
        <p className="text-xs text-muted truncate">{l.fix ? `${l.latitude.toFixed(6)}, ${l.longitude.toFixed(6)} (±${l.accuracy} m)` : t('gps.none')}</p>
      </div>
      {l.denied ? <button type="button" onClick={fixLocationPermission} className="btn btn-primary h-11 shrink-0">{t('gps.fix')}</button>
        : <span className={`shrink-0 text-xs ${l.fix && l.accuracy <= 20 ? 'text-muted' : 'text-warn'}`}>{signal}</span>}
    </div>
  );
}

function RadarHeadline() {
  const { target, distance, etaS, ahead } = useService(alerts);
  const { fix, speedKmh, course } = useService(location);
  const { loaded, online, updatedAt } = useService(pinStore);
  const known = loaded || updatedAt; // never say "clear" without a list to check
  const close = distance !== null && distance <= 10;
  const spoken = target ? (close ? t('radar.now', { type: hazardName(target) }) : t(ahead ? 'radar.ahead' : 'radar.away', { type: hazardName(target), d: formatDistance(distance) }))
    : !fix ? t('radar.locating') : known ? t(course === null ? 'radar.clearNear' : 'radar.clear') : t('radar.unknown');
  const saved = !online && updatedAt && t('radar.savedFrom', { time: new Date(updatedAt).toLocaleString([], { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) });
  const speed = <span className="shrink-0 text-sm font-medium">{Math.round(speedKmh)} km/h</span>;

  if (!target) {
    return (
      <div className="card p-5">
        <div className="flex items-start justify-between gap-3">
          <p className="text-sm text-muted">{t(course === null ? 'radar.scanAround' : 'radar.scanning', { m: RADAR_RANGE_M })}</p>{speed}
        </div>
        <p aria-live="polite" className={`mt-3 text-[28px] leading-8 font-semibold ${known && fix ? '' : 'text-warn'}`}>{spoken}</p>
        <p className="mt-1 text-sm text-ink2">{saved || (known && fix ? t(course === null ? 'radar.noneNear' : 'radar.none', { m: RADAR_RANGE_M }) : '')}</p>
        {known && fix && <div aria-hidden="true" className="lane mt-5 text-line" />}
      </div>
    );
  }
  // A full sign only for what people have confirmed; a "possible" hazard gets the outline
  const [value, unit] = formatDistance(distance).split(' ');
  return (
    <div className={`p-5 ${isUnconfirmed(target) ? 'sign sign-open' : 'sign'}`}>
      <div className="flex items-center justify-between gap-3">
        <p className="text-sm font-medium">{t(ahead ? 'radar.near' : 'radar.nearest')}</p>{speed}
      </div>
      <p aria-live="polite" className="sr-only">{spoken}</p>
      <div aria-hidden="true" className="mt-3 flex items-end justify-between gap-3">
        <p className="min-w-0 text-2xl leading-7 font-semibold break-words">{hazardName(target)}</p>
        <p className="shrink-0 font-sign font-bold text-[72px] leading-[56px] pt-3">{value}<span className="text-2xl"> {unit}</span></p>
      </div>
      {/* The lane line gets shorter as the hazard comes closer */}
      <div aria-hidden="true" className="mt-4 h-7 flex items-center">
        <Icon name="directions_car" className="text-[24px] shrink-0" />
        <span className="lane mx-2 min-w-[8px]" style={{ width: `${Math.min(100, (distance / RADAR_RANGE_M) * 100)}%` }} />
        <Icon name={TYPE_ICON[target.type] || 'warning'} className="text-[24px] shrink-0" />
      </div>
      <p className="mt-2 text-sm font-medium">{[target.severity && t(`sev.${target.severity}`), t('radar.confirms', { n: target.confirmations || 1 }), etaS && t('radar.eta', { s: etaS })].filter(Boolean).join(', ')}</p>
      <p className="text-sm truncate">{saved || target.address}</p>
    </div>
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
    <svg viewBox="0 0 300 120" className="w-full h-28 rounded-xl bg-raised" role="img" aria-label={t('move.routeLabel')}>
      {view ? (
        <>
          <path d={view.d} fill="none" stroke="currentColor" strokeWidth="4" strokeDasharray="12 7" strokeLinejoin="round" />
          {view.hazards.map(([x, y], i) => <path key={i} d={`M${x},${y - 6} l6,10 h-12 z`} fill="#FFC700" stroke="#1A1600" strokeWidth="1.5" strokeLinejoin="round" />)}
          <circle cx={view.start[0]} cy={view.start[1]} r="4" className="fill-card" stroke="currentColor" strokeWidth="2" />
          <circle cx={view.end[0]} cy={view.end[1]} r="6" fill="currentColor" />
        </>
      ) : <text x="150" y="64" textAnchor="middle" fontSize="12" className="fill-muted">{t('move.route')}</text>}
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
    <section className="card p-5 flex flex-col gap-4">
      <div className="flex items-center justify-between gap-2">
        <h2 className="text-base font-semibold">{t('move.title')} <span className="font-normal text-muted">{fmtDuration(move.durationS || 0)}</span></h2>
        <button type="button" onClick={save} className="btn btn-quiet h-11">{t('move.save')}</button>
      </div>
      <dl className="grid grid-cols-4 gap-x-3 gap-y-4">
        {stats.map(([key, value, unit]) => (
          <div key={key} className="min-w-0 flex flex-col">
            <dt className="text-xs text-muted truncate">{t(`move.${key}`)}</dt>
            <dd className="text-base font-medium whitespace-nowrap">{value}{unit && <span className="text-xs text-muted"> {unit}</span>}</dd>
          </div>
        ))}
      </dl>
      <RouteSketch points={move.points} count={move.pointCount} pins={pins} />
    </section>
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
  const g = s.jolt, share = Math.min(1, g / 2);
  const [label, colour] = !s.hardwareAvailable ? [t('bump.waiting'), 'text-muted'] : g >= SENSITIVITY.low ? [t('bump.hard'), 'text-bad'] : g >= SENSITIVITY.high ? [t('bump.rough'), 'text-warn'] : [t('bump.smooth'), 'text-good'];
  return (
    <section className="card p-5">
      <h2 className="text-base font-semibold">{t('bump.title')}</h2>
      <p className="text-sm text-muted">{t('bump.subtitle')}</p>
      <div className="mt-4 flex items-end justify-between gap-3">
        <p className="shrink-0 whitespace-nowrap text-[32px] leading-8 font-medium">{g.toFixed(2)}<span className="text-base text-muted"> g</span></p>
        <p className="text-right text-sm"><span className={`block font-medium ${colour}`}>{label}</span><span className="text-muted">{t('bump.peak', { g: s.peak.toFixed(2) })}</span></p>
      </div>
      <div aria-hidden="true" className={`mt-3 h-2 rounded-full bg-raised overflow-hidden ${colour}`}><span className="block h-full w-full origin-left bg-current transition-transform duration-150" style={{ transform: `scaleX(${share.toFixed(3)})` }} /></div>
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
    <section className="card pt-5 pb-1">
      <div className="px-5 flex items-center justify-between">
        <h2 className="text-base font-semibold">{t('near.title')}</h2>
        <button type="button" onClick={() => onNavigateMap(null)} className="h-11 -my-2 text-sm font-medium text-ink2 flex items-center gap-1">{t('near.all')} <Icon name="arrow_forward" /></button>
      </div>
      {!list.length && <p className="px-5 py-4 text-sm text-muted">{loaded || updatedAt ? t('near.empty') : t('map.loading')}</p>}
      <div className="mt-2 divide-y divide-line">
        {list.map(({ p }) => (
          <button key={pinId(p)} type="button" onClick={() => onNavigateMap(p)} className="w-full px-5 py-3 flex items-center gap-3 text-left active:bg-raised">
            <SeverityDot severity={p.severity} />
            <span className="flex-1 min-w-0">
              <span className="block text-sm font-medium truncate">{hazardName(p)}</span>
              <span className="block text-xs text-muted truncate">{p.address}</span>
            </span>
            <span className="text-right shrink-0">
              <span className="block text-sm font-medium">{l.fix ? formatDistance(distanceMeters(l.latitude, l.longitude, p.latitude, p.longitude)) : '—'}</span>
              <span className={`block text-xs ${p.status === 'verified' ? 'text-good' : 'text-muted'}`}>{t(`status.${p.status || 'unverified'}`)}</span>
            </span>
          </button>
        ))}
      </div>
    </section>
  );
}

function ThemeSwitch({ onToggle }) {
  const { dark } = useService(theme);
  return (
    <button type="button" role="switch" aria-checked={dark} aria-label={t('theme.switch')} onClick={onToggle}
      className="card shrink-0 w-16 flex flex-col items-center justify-center gap-1 text-xs text-ink2 active:bg-raised">
      <Icon name={dark ? 'dark_mode' : 'light_mode'} className="text-ink" />{t(dark ? 'theme.dark' : 'theme.light')}
    </button>
  );
}

export default function HudScreen({ onNavigateMap, onToast, onQuickReport, onToggleTheme }) {
  return (
    <div className="flex flex-col w-full screen-top-safe screen-bottom-safe px-4 gap-3 max-w-md mx-auto">
      <GpsCard />
      <div className="flex gap-2">
        <button type="button" onClick={onQuickReport} className="card flex-1 min-w-0 px-4 min-h-[60px] py-2 flex items-center gap-3 text-left active:bg-raised">
          <Icon name="mobile_vibrate" className="text-ink2" />
          <span className="min-w-0 flex-1">
            <span className="block text-sm font-medium">{t('quick.title')}</span>
            <span className="block text-xs text-muted">{t('quick.hint')}</span>
          </span>
          <Icon name="chevron_right" className="text-muted" />
        </button>
        <ThemeSwitch onToggle={onToggleTheme} />
      </div>
      <RadarHeadline />
      <div className="flex items-center justify-between gap-2 px-1">
        <span className="text-xs text-muted">{t('hud.alertRange')}</span>
        <button type="button" onClick={() => onNavigateMap(alerts.state.target)} className="shrink-0 h-11 text-sm font-medium text-ink2 flex items-center gap-1.5">{t('hud.viewMap')} <Icon name="arrow_forward" /></button>
      </div>
      <MovementLog onToast={onToast} />
      <BumpMeter />
      <NearestList onNavigateMap={onNavigateMap} />
    </div>
  );
}
