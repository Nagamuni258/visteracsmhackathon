import React, { useEffect, useRef, useState } from 'react';
import { sensorEngine } from '../services/sensorEngine';
import { getModelInfo, loadHazardModel } from '../ml/hazardClassifier';
import { SENSITIVITY } from '../utils/motion';
import { location } from '../services/location';
import { useService } from '../components/ui';
import { t } from '../i18n';
import TrainingRecorder from '../components/TrainingRecorder';

// Sensor check: shows what the phone's sensors and the detection model are
// actually doing. Test patterns are simulated and never create reports.

const classLabel = c => t(`type.${c}`);
const LEVELS = ['low', 'normal', 'high'];

function StatusRow({ ok, warn, label, value }) {
  const color = ok ? 'text-emerald-600' : warn ? 'text-amber-600' : 'text-slate-500';
  const icon = ok ? 'check_circle' : warn ? 'error' : 'radio_button_unchecked';
  return (
    <div className="flex items-center gap-3 px-4 py-3 border-b border-slate-100 last:border-0">
      <span aria-hidden="true" className={`material-symbols-outlined text-[22px] ${color}`}>{icon}</span>
      <span className="flex-1 text-sm font-semibold text-slate-800">{label}</span>
      <span className="text-xs text-slate-500 text-right">{value}</span>
    </div>
  );
}

export default function SensorScreen({ onToast, settings, onSettingsChange }) {
  const gps = useService(location);
  const [state, setState] = useState({ ...sensorEngine.state });
  const [model, setModel] = useState(getModelInfo());
  const canvasRef = useRef(null);

  useEffect(() => {
    loadHazardModel().then(() => setModel(getModelInfo()));
    return sensorEngine.subscribe(s => setState({ ...s }));
  }, []);

  // Live waveform of the last 0.8 s (gravity removed)
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return undefined;
    const ctx = canvas.getContext('2d');
    const dpr = window.devicePixelRatio || 1;
    const rect = canvas.getBoundingClientRect();
    canvas.width = rect.width * dpr;
    canvas.height = rect.height * dpr;
    ctx.scale(dpr, dpr);
    let id;
    const draw = () => {
      const buf = sensorEngine.waveform;
      const w = rect.width, h = rect.height, mid = h / 2, scale = h / 3; // ±1.5 g fills the box
      ctx.clearRect(0, 0, w, h);
      ctx.strokeStyle = '#CBD5E1'; ctx.lineWidth = 1; ctx.setLineDash([4, 4]);
      [-1, 1].forEach(g => {
        const y = mid - g * scale * sensorEngine.state.level;
        ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(w, y); ctx.stroke();
      });
      ctx.setLineDash([]);
      ctx.strokeStyle = '#1A73E8'; ctx.lineWidth = 2; ctx.beginPath();
      buf.forEach((v, i) => {
        const x = (i / (buf.length - 1)) * w;
        const y = mid - Math.max(-1.5, Math.min(1.5, v)) * scale;
        if (i) ctx.lineTo(x, y); else ctx.moveTo(x, y);
      });
      ctx.stroke();
      id = requestAnimationFrame(draw);
    };
    draw();
    return () => cancelAnimationFrame(id);
  }, []);

  const setSensitivity = id => {
    onSettingsChange({ ...settings, sensitivity: id });
    onToast(t('sensor.sensSet', { level: t(`sensor.${id}`) }));
  };
  const road = state.noise < 0.08 ? 'smooth' : state.noise < 0.16 ? 'uneven' : 'rough';

  const c = state.lastClassification;
  const probs = c && c.probabilities ? Object.entries(c.probabilities).sort((a, b) => b[1] - a[1]) : null;
  const fast = gps.fix && gps.speedKmh >= settings.speedGateKmH;

  return (
    <div className="screen-top-safe screen-bottom-safe px-4 max-w-md mx-auto flex flex-col gap-4">
      <div className="pt-2">
        <h1 className="text-xl font-extrabold text-slate-900">{t('sensor.title')}</h1>
        <p className="text-xs text-slate-500">{t('sensor.subtitle')}</p>
      </div>

      <section className="bg-white rounded-3xl shadow-sm overflow-hidden">
        <StatusRow ok={state.hardwareAvailable} label={t('sensor.motion')} value={state.hardwareAvailable ? t('sensor.receiving') : t('sensor.waitingMove')} />
        <StatusRow ok={gps.fix && gps.accuracy <= 20} warn={gps.fix && gps.accuracy > 20} label={t('sensor.gps')}
          value={gps.fix ? `±${gps.accuracy} m • ${Math.round(gps.speedKmh)} km/h` : t('sensor.noFix')} />
        <StatusRow ok={fast} warn={!fast}
          label={t('sensor.autoReport')} value={fast ? t('sensor.active') : t('sensor.paused', { kmh: settings.speedGateKmH })} />
        <StatusRow ok={state.hardwareAvailable && road === 'smooth'} warn={state.hardwareAvailable} label={t('sensor.road')} value={state.hardwareAvailable ? t(`road.${road}`) : t('sensor.waitingMove')} />
        <StatusRow ok={!!model} label={t('sensor.model')}
          value={model ? (model.dataSource === 'synthetic' ? t('sensor.modelSynthetic') : t('sensor.modelReal')) : t('sensor.loading')} />
      </section>

      <section className="bg-white rounded-3xl shadow-sm p-4 flex flex-col gap-3">
        <div className="flex items-center justify-between">
          <h2 className="text-sm font-bold text-slate-700">{t('sensor.live')}</h2>
          <span className="text-xs font-mono text-slate-500">{t('sensor.nowPeak', { now: state.jolt.toFixed(2), peak: state.peak.toFixed(2) })}</span>
        </div>
        <canvas ref={canvasRef} className="w-full h-28 rounded-xl bg-slate-50" aria-label={t('sensor.waveLabel')} />
        <p className="text-[11px] text-slate-600">{t('sensor.dashed', { g: state.level.toFixed(2) })}</p>
      </section>

      <section className="bg-white rounded-3xl shadow-sm p-4 flex flex-col gap-3">
        <h2 className="text-sm font-bold text-slate-700">{t('sensor.last')}</h2>
        {c ? (
          <>
            <p className="text-base font-extrabold text-slate-900">
              {classLabel(c.type)}
              <span className="text-xs font-semibold text-slate-500"> • {t('sensor.sure', { p: Math.round((c.confidence || 0) * 100) })}
                {c.why ? ` • ${t('sensor.notReported')}` : ''} • {new Date(c.timestamp).toLocaleTimeString()}</span>
            </p>
            {c.why && <p className="text-xs text-slate-600">{t(`why.${c.why}`, { kmh: settings.speedGateKmH })}</p>}
            {probs && probs.map(([cls, p]) => (
              <div key={cls} className="flex items-center gap-2 text-xs">
                <span className="w-24 text-slate-600">{classLabel(cls)}</span>
                <span className="flex-1 h-2 rounded-full bg-slate-100 overflow-hidden">
                  <span className="block h-full bg-[#1A73E8]" style={{ width: `${Math.round(p * 100)}%` }} />
                </span>
                <span className="w-9 text-right font-mono text-slate-500">{Math.round(p * 100)}%</span>
              </div>
            ))}
          </>
        ) : (
          <p className="text-sm text-slate-500">{t('sensor.nothing')}</p>
        )}
      </section>

      <section className="bg-white rounded-3xl shadow-sm p-4 flex flex-col gap-3">
        <div>
          <h2 className="text-sm font-bold text-slate-700">{t('sensor.test')}</h2>
          <p className="text-[11px] text-slate-500">{t('sensor.testHint')}</p>
        </div>
        <div className="grid grid-cols-2 gap-2">
          {['pothole', 'speed-breaker', 'metal-plate', 'flat-road'].map(cls => (
            <button key={cls} type="button" onClick={() => sensorEngine.simulatePattern(cls)}
              className="h-10 rounded-xl bg-slate-100 text-sm font-bold text-slate-700 active:scale-95">{classLabel(cls)}</button>
          ))}
        </div>
        <h2 className="text-sm font-bold text-slate-700 pt-1">{t('sensor.testAlerts')}</h2>
        <div className="grid grid-cols-4 gap-2">
          <button type="button" className="h-10 rounded-xl bg-slate-100 text-xs font-bold text-slate-700" onClick={() => sensorEngine.emitEvent('flash', { reason: 'test' })}>{t('sensor.flash')}</button>
          <button type="button" className="h-10 rounded-xl bg-slate-100 text-xs font-bold text-slate-700" onClick={() => sensorEngine.playAlertTone('pothole', 4)}>{t('sensor.sound')}</button>
          <button type="button" className="h-10 rounded-xl bg-slate-100 text-xs font-bold text-slate-700" onClick={() => sensorEngine.vibrateForSeverity(4)}>{t('sensor.vibration')}</button>
          <button type="button" className="h-10 rounded-xl bg-slate-100 text-xs font-bold text-slate-700"
            onClick={() => { if (!sensorEngine.speakAlert('pothole', 50)) onToast(sensorEngine.isQuietHours() ? t('sensor.voiceQuiet') : t('sensor.voiceOff')); }}>{t('sensor.voice')}</button>
        </div>
      </section>

      <TrainingRecorder onToast={onToast} />

      <section className="bg-white rounded-3xl shadow-sm p-4 flex flex-col gap-3">
        <h2 className="text-sm font-bold text-slate-700">{t('sensor.sensitivity')}</h2>
        <div className="grid grid-cols-3 gap-2" role="radiogroup" aria-label={t('sensor.sensitivity')}>
          {LEVELS.map(id => (
            <button key={id} type="button" role="radio" aria-checked={settings.sensitivity === id} onClick={() => setSensitivity(id)}
              className={`rounded-2xl border px-2 py-2 text-center ${settings.sensitivity === id ? 'border-[#1A73E8] bg-blue-50' : 'border-slate-200'}`}>
              <span className={`block text-sm font-bold ${settings.sensitivity === id ? 'text-[#1A73E8]' : 'text-slate-700'}`}>{t(`sensor.${id}`)}</span>
              <span className="block text-[10px] text-slate-600">{t(`sensor.${id}Hint`)}</span>
              <span className="block text-[10px] font-mono text-slate-600">{t('sensor.from', { g: SENSITIVITY[id] })}</span>
            </button>
          ))}
        </div>
        <p className="text-[11px] text-slate-500">{t('sensor.moreInSettings')}</p>
      </section>
    </div>
  );
}
