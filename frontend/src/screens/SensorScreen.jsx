import React, { useEffect, useRef, useState } from 'react';
import { sensorEngine } from '../services/sensorEngine';
import { getModelInfo, loadHazardModel } from '../ml/hazardClassifier';
import { loadSettings, saveSettings } from '../components/SettingsSheet';

// Sensor check: shows what the phone's sensors and the detection model are
// actually doing. Test patterns are simulated and never create reports.

const CLASS_LABEL = { pothole: 'Pothole', 'speed-breaker': 'Speed breaker', 'metal-plate': 'Metal plate', 'flat-road': 'Normal road' };
const SENSITIVITY = [
  { g: 0.6, label: 'Low', hint: 'Only hard hits' },
  { g: 0.35, label: 'Normal', hint: 'Recommended' },
  { g: 0.25, label: 'High', hint: 'Catches small bumps' }
];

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

export default function SensorScreen({ onToast }) {
  const [state, setState] = useState(sensorEngine.state);
  const [model, setModel] = useState(getModelInfo());
  const [settings, setSettings] = useState(loadSettings());
  const canvasRef = useRef(null);

  useEffect(() => {
    sensorEngine.init();
    loadHazardModel().then(() => setModel(getModelInfo()));
    return sensorEngine.subscribe(s => setState({ ...s }));
  }, []);

  // Live waveform of the last 0.5 s (gravity removed)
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
      const buf = sensorEngine.waveformBuffer;
      const w = rect.width, h = rect.height, mid = h / 2, scale = h / 4; // ±2 g fills the box
      ctx.clearRect(0, 0, w, h);
      ctx.strokeStyle = '#CBD5E1'; ctx.lineWidth = 1; ctx.setLineDash([4, 4]);
      [-1, 1].forEach(g => {
        const y = mid - g * scale * sensorEngine.config.thresholdG;
        ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(w, y); ctx.stroke();
      });
      ctx.setLineDash([]);
      ctx.strokeStyle = '#1A73E8'; ctx.lineWidth = 2; ctx.beginPath();
      buf.forEach((v, i) => {
        const x = (i / (buf.length - 1)) * w;
        const y = mid - Math.max(-2, Math.min(2, v)) * scale;
        if (i) ctx.lineTo(x, y); else ctx.moveTo(x, y);
      });
      ctx.stroke();
      id = requestAnimationFrame(draw);
    };
    draw();
    return () => cancelAnimationFrame(id);
  }, []);

  const setSensitivity = g => {
    const next = { ...settings, thresholdG: g };
    setSettings(next);
    saveSettings(next);
    onToast(`Sensitivity set to ${SENSITIVITY.find(s => s.g === g)?.label}`);
  };

  const c = state.lastClassification;
  const probs = c && c.probabilities ? Object.entries(c.probabilities).sort((a, b) => b[1] - a[1]) : null;
  const speed = state.gpsFix ? `${(state.speed || 0).toFixed(0)} km/h` : 'no GPS fix';

  return (
    <div className="screen-top-safe screen-bottom-safe px-4 max-w-md mx-auto flex flex-col gap-4">
      <div className="pt-2">
        <h1 className="text-xl font-extrabold text-slate-900">Sensor check</h1>
        <p className="text-xs text-slate-500">What your phone is detecting right now</p>
      </div>

      <section className="bg-white rounded-3xl shadow-sm overflow-hidden">
        <StatusRow ok={state.hardwareAvailable} label="Motion sensor" value={state.hardwareAvailable ? 'Receiving data' : 'Waiting for movement…'} />
        <StatusRow ok={state.gpsFix && state.accuracy <= 20} warn={state.gpsFix && state.accuracy > 20} label="GPS"
          value={state.gpsFix ? `±${Math.round(state.accuracy)} m • ${speed}` : 'No fix yet'} />
        <StatusRow ok={state.gpsFix && state.speed >= settings.speedGateKmH} warn={state.gpsFix && state.speed < settings.speedGateKmH}
          label="Auto-reporting" value={state.gpsFix && state.speed >= settings.speedGateKmH ? 'Active' : `Paused below ${settings.speedGateKmH} km/h`} />
        <StatusRow ok={!!model} label="Detection model"
          value={model ? (model.dataSource === 'synthetic' ? 'Trained on simulated data' : 'Trained on recorded drives') : 'Loading…'} />
      </section>

      <section className="bg-white rounded-3xl shadow-sm p-4 flex flex-col gap-3">
        <div className="flex items-center justify-between">
          <h2 className="text-sm font-bold text-slate-700">Live vibration</h2>
          <span className="text-xs font-mono text-slate-500">now {state.currentRms.toFixed(2)} g • peak {state.peakRms.toFixed(2)} g</span>
        </div>
        <canvas ref={canvasRef} className="w-full h-28 rounded-xl bg-slate-50" aria-label="Live vibration waveform" />
        <p className="text-[11px] text-slate-500">Dashed lines: the level that starts the detector.</p>
      </section>

      <section className="bg-white rounded-3xl shadow-sm p-4 flex flex-col gap-3">
        <h2 className="text-sm font-bold text-slate-700">Last detection</h2>
        {c ? (
          <>
            <p className="text-base font-extrabold text-slate-900">
              {CLASS_LABEL[c.type] || c.type}
              <span className="text-xs font-semibold text-slate-500"> • {Math.round((c.confidence || 0) * 100)}% sure
                {c.ignored ? ' • not reported' : ''} • {new Date(c.timestamp).toLocaleTimeString()}</span>
            </p>
            {probs && probs.map(([cls, p]) => (
              <div key={cls} className="flex items-center gap-2 text-xs">
                <span className="w-24 text-slate-600">{CLASS_LABEL[cls] || cls}</span>
                <span className="flex-1 h-2 rounded-full bg-slate-100 overflow-hidden">
                  <span className="block h-full bg-[#1A73E8]" style={{ width: `${Math.round(p * 100)}%` }} />
                </span>
                <span className="w-9 text-right font-mono text-slate-500">{Math.round(p * 100)}%</span>
              </div>
            ))}
          </>
        ) : (
          <p className="text-sm text-slate-500">Nothing detected yet. Drive over a bump, or try a test pattern below.</p>
        )}
      </section>

      <section className="bg-white rounded-3xl shadow-sm p-4 flex flex-col gap-3">
        <div>
          <h2 className="text-sm font-bold text-slate-700">Test the detector</h2>
          <p className="text-[11px] text-slate-500">Feeds a simulated signal to the model. Tests are never reported.</p>
        </div>
        <div className="grid grid-cols-2 gap-2">
          {['pothole', 'speed-breaker', 'metal-plate', 'flat-road'].map(t => (
            <button key={t} type="button" onClick={() => sensorEngine.simulatePattern(t)}
              className="h-10 rounded-xl bg-slate-100 text-sm font-bold text-slate-700 active:scale-95">{CLASS_LABEL[t]}</button>
          ))}
        </div>
        <h2 className="text-sm font-bold text-slate-700 pt-1">Test alerts</h2>
        <div className="grid grid-cols-3 gap-2">
          <button type="button" className="h-10 rounded-xl bg-slate-100 text-xs font-bold text-slate-700" onClick={() => sensorEngine.playAlertTone('pothole', 4)}>Sound</button>
          <button type="button" className="h-10 rounded-xl bg-slate-100 text-xs font-bold text-slate-700" onClick={() => sensorEngine.vibrateForSeverity(4)}>Vibration</button>
          <button type="button" className="h-10 rounded-xl bg-slate-100 text-xs font-bold text-slate-700"
            onClick={() => { if (!sensorEngine.speakAlert('pothole', 50)) onToast(sensorEngine.isQuietHours() ? 'Voice is muted during quiet hours' : 'Voice alerts are off in Settings'); }}>Voice</button>
        </div>
      </section>

      <section className="bg-white rounded-3xl shadow-sm p-4 flex flex-col gap-3">
        <h2 className="text-sm font-bold text-slate-700">Sensitivity</h2>
        <div className="grid grid-cols-3 gap-2" role="radiogroup" aria-label="Detection sensitivity">
          {SENSITIVITY.map(s => (
            <button key={s.g} type="button" role="radio" aria-checked={settings.thresholdG === s.g} onClick={() => setSensitivity(s.g)}
              className={`rounded-2xl border px-2 py-2 text-center ${settings.thresholdG === s.g ? 'border-[#1A73E8] bg-blue-50' : 'border-slate-200'}`}>
              <span className={`block text-sm font-bold ${settings.thresholdG === s.g ? 'text-[#1A73E8]' : 'text-slate-700'}`}>{s.label}</span>
              <span className="block text-[10px] text-slate-500">{s.hint}</span>
            </button>
          ))}
        </div>
        <p className="text-[11px] text-slate-500">Auto-report speed and background detection are in Settings.</p>
      </section>
    </div>
  );
}
