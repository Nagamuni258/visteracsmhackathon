import React, { useEffect, useRef, useState } from 'react';
import { api } from '../api';
import { requestPermissions, openAppSettings } from '../utils/nativeBridge';
import { t } from '../i18n';

const TYPES = [
  { id: 'pothole', icon: 'warning' },
  { id: 'speed-breaker', icon: 'speed' },
  { id: 'metal-plate', icon: 'shield' }
];
const SEVERITIES = [
  { level: 1, label: 'Minor', hint: 'Small, easy to avoid', color: '#10b981' },
  { level: 2, label: 'Moderate', hint: 'Uncomfortable, slow down', color: '#f59e0b' },
  { level: 3, label: 'Severe', hint: 'Can damage tyres', color: '#ef4444' },
  { level: 4, label: 'Critical', hint: 'Dangerous, especially for bikes', color: '#7f1d1d' }
];
const MAX_ACCURACY_M = 50;
const MAX_PHOTO_PX = 1280;

// Downscale + JPEG-compress so uploads stay small on mobile data
function compressImage(dataUrl) {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      const scale = Math.min(1, MAX_PHOTO_PX / Math.max(img.width, img.height));
      const c = document.createElement('canvas');
      c.width = Math.round(img.width * scale);
      c.height = Math.round(img.height * scale);
      c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
      resolve(c.toDataURL('image/jpeg', 0.8));
    };
    img.onerror = () => resolve(dataUrl);
    img.src = dataUrl;
  });
}

export default function ReportScreen({ onToast, onApproveAndNavigateToMap, onReportSubmitted }) {
  const [photo, setPhoto] = useState(null);
  const [cameraOn, setCameraOn] = useState(false);
  const [cameraError, setCameraError] = useState(null);
  const [type, setType] = useState('pothole');
  const [severity, setSeverity] = useState(2);
  const [note, setNote] = useState('');
  const [fix, setFix] = useState(null);
  const [gpsError, setGpsError] = useState(null);
  const [submitting, setSubmitting] = useState(false);
  const [result, setResult] = useState(null);

  const videoRef = useRef(null);
  const streamRef = useRef(null);
  const fileRef = useRef(null);

  // Live GPS while this screen is open
  useEffect(() => {
    if (!navigator.geolocation) { setGpsError('This device has no GPS'); return undefined; }
    const id = navigator.geolocation.watchPosition(
      p => { setFix({ lat: p.coords.latitude, lng: p.coords.longitude, acc: Math.round(p.coords.accuracy), heading: p.coords.heading }); setGpsError(null); },
      e => setGpsError(e.code === 1 ? 'Location permission is off. Allow it in Android settings to report.' : 'Waiting for GPS signal…'),
      { enableHighAccuracy: true, maximumAge: 0, timeout: 20000 }
    );
    return () => navigator.geolocation.clearWatch(id);
  }, []);

  const stopCamera = () => {
    if (streamRef.current) streamRef.current.getTracks().forEach(track => track.stop());
    streamRef.current = null;
    setCameraOn(false);
  };

  const startCamera = async () => {
    setCameraError(null);
    const p = await requestPermissions(['camera']);
    if (p.camera === 'denied') {
      setCameraError('Camera permission is off. Allow it in Android settings, or choose a photo instead.');
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: 'environment', width: { ideal: 1920 }, height: { ideal: 1080 } }, audio: false
      });
      streamRef.current = stream;
      setCameraOn(true);
    } catch (e) {
      setCameraError(e.name === 'NotAllowedError' ? 'Camera permission is off. Allow it in Android settings, or choose a photo instead.' : 'Camera unavailable. Choose a photo instead.');
    }
  };

  // Attach the stream only once React has rendered the <video>
  useEffect(() => {
    const v = videoRef.current;
    if (!cameraOn || !v || !streamRef.current) return;
    v.srcObject = streamRef.current;
    v.play().catch(e => {
      if (e.name === 'AbortError') return; // camera closed while starting
      stopCamera();
      setCameraError('Camera unavailable. Choose a photo instead.');
    });
  }, [cameraOn]);

  useEffect(() => () => stopCamera(), []);

  const capture = async () => {
    const v = videoRef.current;
    if (!v || !v.videoWidth) return;
    const c = document.createElement('canvas');
    c.width = v.videoWidth;
    c.height = v.videoHeight;
    c.getContext('2d').drawImage(v, 0, 0);
    setPhoto(await compressImage(c.toDataURL('image/jpeg', 0.9)));
    stopCamera();
  };

  const onFile = e => {
    const f = e.target.files && e.target.files[0];
    if (!f) return;
    const r = new FileReader();
    r.onload = async ev => setPhoto(await compressImage(ev.target.result));
    r.readAsDataURL(f);
    e.target.value = '';
  };

  const gpsOk = fix && fix.acc <= MAX_ACCURACY_M;
  const canSubmit = photo && gpsOk && !submitting;

  const submit = async () => {
    if (!canSubmit) return;
    setSubmitting(true);
    const sev = SEVERITIES.find(s => s.level === severity);
    try {
      const res = await api.createPin({
        type,
        severity: sev.label,
        severityLevel: severity,
        latitude: +fix.lat.toFixed(6),
        longitude: +fix.lng.toFixed(6),
        heading: Number.isFinite(fix.heading) ? Math.round(fix.heading) : undefined,
        photoUrl: photo,
        description: note.trim(),
        source: 'camera_citizen'
      });
      if (res && res.success === false) {
        onToast(`⚠️ ${res.message || 'Report was not accepted'}`);
        if (res.code === 'duplicate_photo') setPhoto(null);
        return;
      }
      setResult({ pin: res.data, merged: !!res.merged, queued: !!res.queued });
      if (onReportSubmitted) onReportSubmitted(res.data);
    } catch {
      onToast('Could not send the report. Check your connection and try again.');
    } finally {
      setSubmitting(false);
    }
  };

  const reset = () => { setResult(null); setPhoto(null); setNote(''); setSeverity(2); setType('pothole'); };

  if (result) {
    return (
      <div className="screen-top-safe screen-bottom-safe px-4 max-w-md mx-auto flex flex-col items-center text-center gap-4 pt-10">
        <span aria-hidden="true" className="material-symbols-outlined text-[64px] text-emerald-500">task_alt</span>
        <h2 className="text-xl font-extrabold text-slate-900">
          {result.queued ? t('report.queued') : result.merged ? t('report.merged') : t('report.sent')}
        </h2>
        <p className="text-sm text-slate-600">
          {result.queued
            ? t('report.queuedBody')
            : result.merged
              ? t('report.mergedBody')
              : t('report.sentBody')}
        </p>
        <div className="flex gap-2 w-full">
          {!result.queued && result.pin && (
            <button type="button" className="flex-1 h-12 rounded-2xl bg-[#1A73E8] text-white font-bold"
              onClick={() => onApproveAndNavigateToMap && onApproveAndNavigateToMap(result.pin)}>{t('report.viewMap')}</button>
          )}
          <button type="button" className="flex-1 h-12 rounded-2xl bg-white border border-slate-200 font-bold text-slate-700" onClick={reset}>{t('report.another')}</button>
        </div>
      </div>
    );
  }

  return (
    <div className="screen-top-safe screen-bottom-safe px-4 max-w-md mx-auto flex flex-col gap-4">
      <h1 className="text-xl font-extrabold text-slate-900 pt-2">{t('report.title')}</h1>

      {/* 1. Photo */}
      <section className="bg-white rounded-3xl p-3 flex flex-col gap-3 shadow-sm">
        <div className="relative w-full aspect-[4/3] rounded-2xl overflow-hidden bg-slate-900 flex items-center justify-center">
          {photo ? (
            <img src={photo} alt="Your hazard photo" className="w-full h-full object-cover" />
          ) : cameraOn ? (
            <video ref={videoRef} autoPlay playsInline muted className="w-full h-full object-cover" />
          ) : (
            <div className="flex flex-col items-center gap-2 text-slate-300 px-6 text-center">
              <span aria-hidden="true" className="material-symbols-outlined text-[48px]">photo_camera</span>
              <span className="text-sm">{t('report.photoHint')}</span>
              {cameraError && <span className="text-xs text-amber-300">{cameraError}</span>}
              {cameraError && cameraError.startsWith('Camera permission') && (
                <button type="button" className="mt-1 h-9 px-3 rounded-xl bg-white text-slate-800 text-xs font-bold" onClick={openAppSettings}>Open Android settings</button>
              )}
            </div>
          )}
        </div>
        <input ref={fileRef} type="file" accept="image/*" capture="environment" className="hidden" onChange={onFile} />
        <div className="flex gap-2">
          {photo ? (
            <button type="button" className="flex-1 h-11 rounded-xl bg-slate-100 font-bold text-slate-700" onClick={() => { setPhoto(null); startCamera(); }}>{t('report.retake')}</button>
          ) : cameraOn ? (
            <button type="button" className="flex-1 h-11 rounded-xl bg-[#EA4335] text-white font-bold flex items-center justify-center gap-1.5" onClick={capture}>
              <span aria-hidden="true" className="material-symbols-outlined text-[20px]">camera</span> {t('report.capture')}
            </button>
          ) : (
            <button type="button" className="flex-1 h-11 rounded-xl bg-[#EA4335] text-white font-bold flex items-center justify-center gap-1.5" onClick={startCamera}>
              <span aria-hidden="true" className="material-symbols-outlined text-[20px]">photo_camera</span> {t('report.openCamera')}
            </button>
          )}
          <button type="button" className="h-11 px-4 rounded-xl bg-slate-100 font-bold text-slate-700" onClick={() => { stopCamera(); fileRef.current && fileRef.current.click(); }}>
            {t('report.choose')}
          </button>
        </div>
      </section>

      {/* 2. What and how bad */}
      <section className="bg-white rounded-3xl p-4 flex flex-col gap-3 shadow-sm">
        <h2 className="text-sm font-bold text-slate-700">{t('report.what')}</h2>
        <div className="grid grid-cols-3 gap-2" role="radiogroup" aria-label="Hazard type">
          {TYPES.map(ty => (
            <button key={ty.id} type="button" role="radio" aria-checked={type === ty.id} onClick={() => setType(ty.id)}
              className={`h-16 rounded-2xl border flex flex-col items-center justify-center gap-0.5 text-xs font-bold ${type === ty.id ? 'border-[#1A73E8] bg-blue-50 text-[#1A73E8]' : 'border-slate-200 text-slate-600'}`}>
              <span aria-hidden="true" className="material-symbols-outlined text-[22px]">{ty.icon}</span>{t(`type.${ty.id}`)}
            </button>
          ))}
        </div>
        <h2 className="text-sm font-bold text-slate-700 pt-1">{t('report.howBad')}</h2>
        <div className="grid grid-cols-2 gap-2" role="radiogroup" aria-label="Severity">
          {SEVERITIES.map(s => (
            <button key={s.level} type="button" role="radio" aria-checked={severity === s.level} onClick={() => setSeverity(s.level)}
              className={`rounded-2xl border px-3 py-2 text-left ${severity === s.level ? 'border-2' : 'border-slate-200'}`}
              style={severity === s.level ? { borderColor: s.color, background: `${s.color}14` } : undefined}>
              <span className="flex items-center gap-1.5 text-sm font-bold text-slate-800">
                <span className="w-2.5 h-2.5 rounded-full" style={{ background: s.color }} />{t(`sev.${s.label}`)}
              </span>
              <span className="block text-[11px] text-slate-500">{t(`sevhint.${s.level}`)}</span>
            </button>
          ))}
        </div>
        <label htmlFor="report-note" className="text-sm font-bold text-slate-700 pt-1">{t('report.note')} <span className="font-normal text-slate-500">{t('report.optional')}</span></label>
        <textarea id="report-note" rows={2} maxLength={280} value={note} onChange={e => setNote(e.target.value)}
          placeholder={t('report.notePlaceholder')}
          className="rounded-2xl border-slate-200 text-sm" />
      </section>

      {/* 3. Where */}
      <section className="bg-white rounded-3xl p-4 flex items-center gap-3 shadow-sm">
        <span aria-hidden="true" className={`material-symbols-outlined text-[26px] ${gpsOk ? 'text-emerald-500' : 'text-amber-500'}`}>{gpsOk ? 'location_on' : 'location_searching'}</span>
        <div className="flex-1 min-w-0">
          <p className="text-sm font-bold text-slate-800">{gpsOk ? t('report.locked') : fix ? t('report.improving') : t('report.finding')}</p>
          <p className="text-xs text-slate-500 font-mono truncate">
            {fix ? `${fix.lat.toFixed(5)}, ${fix.lng.toFixed(5)} • ±${fix.acc} m` : gpsError || t('report.standNear')}
          </p>
        </div>
        {!fix && gpsError && gpsError.startsWith('Location permission') && (
          <button type="button" className="h-9 px-3 rounded-xl bg-[#1A73E8] text-white text-xs font-bold"
            onClick={async () => { const p = await requestPermissions(['location']); if (p.location === 'granted') window.location.reload(); else openAppSettings(); }}>
            Fix
          </button>
        )}
      </section>

      <button type="button" disabled={!canSubmit} onClick={submit}
        className="h-14 rounded-2xl bg-[#1A73E8] text-white font-extrabold text-base disabled:bg-slate-300 disabled:text-slate-500">
        {submitting ? t('report.sending') : !photo ? t('report.needPhoto') : !gpsOk ? t('report.needGps') : t('report.send')}
      </button>
      <p className="text-[11px] text-slate-500 text-center -mt-2">{t('report.public')}</p>
    </div>
  );
}
