import React, { useEffect, useState } from 'react';
import { sensorEngine } from '../services/sensorEngine';
import { t } from '../i18n';

// Collect real, labelled vibration windows to retrain the classifier.
// Each bump that crosses the detector level is captured (never test patterns);
// the user says what it actually was, and the set is exported as CSV rows
// `label,s0,...,s79` for `node ml/train_classifier.mjs --real file.csv`.
const KEY = 'roadbump_training_v2'; // v1 windows were shorter and do not fit the current model
const LABELS = ['pothole', 'speed-breaker', 'metal-plate', 'flat-road'];

const load = () => { try { return JSON.parse(localStorage.getItem(KEY) || '[]'); } catch { return []; } };
const save = (rows) => { try { localStorage.setItem(KEY, JSON.stringify(rows.slice(-2000))); } catch { /* full */ } };

function Spark({ w }) {
  const pts = w.map((v, i) => `${(i / (w.length - 1)) * 100},${20 - Math.max(-2, Math.min(2, v)) * 9}`).join(' ');
  return (
    <svg viewBox="0 0 100 40" className="w-24 h-10 shrink-0 rounded bg-raised" aria-hidden="true">
      <polyline points={pts} fill="none" stroke="currentColor" strokeWidth="1.5" />
    </svg>
  );
}

export default function TrainingRecorder({ onToast }) {
  const [captures, setCaptures] = useState(sensorEngine.captures || []);
  const [labelled, setLabelled] = useState(load);

  useEffect(() => {
    const onCap = () => setCaptures([...(sensorEngine.captures || [])]);
    window.addEventListener('roadbump:captured', onCap);
    return () => window.removeEventListener('roadbump:captured', onCap);
  }, []);

  const done = new Set(labelled.map(r => r.id));
  const pending = captures.filter(c => !done.has(c.id)).slice(0, 5);

  const label = (cap, lbl) => {
    const next = [...labelled, { id: cap.id, label: lbl, window: cap.window, predicted: cap.predicted, t: cap.t }];
    setLabelled(next);
    save(next);
  };

  const counts = Object.fromEntries(LABELS.map(l => [l, labelled.filter(r => r.label === l).length]));

  const exportCsv = async () => {
    const csv = labelled.map(r => [r.label, ...r.window].join(',')).join('\n') + '\n';
    const file = new File([csv], `roadbump-training-${new Date().toISOString().slice(0, 10)}.csv`, { type: 'text/csv' });
    try {
      if (navigator.canShare && navigator.canShare({ files: [file] })) {
        await navigator.share({ files: [file], title: t('train.title') });
      } else {
        const url = URL.createObjectURL(file);
        const a = document.createElement('a');
        a.href = url; a.download = file.name; a.click();
        setTimeout(() => URL.revokeObjectURL(url), 5000);
      }
    } catch { /* share cancelled */ }
  };

  const clearAll = () => {
    setLabelled([]);
    save([]);
    onToast && onToast(t('train.cleared'));
  };

  return (
    <section className="card p-4 flex flex-col gap-3">
      <div>
        <h2 className="text-base font-semibold">{t('train.title')}</h2>
        <p className="text-xs text-muted">{t('train.hint')}</p>
      </div>

      {pending.length === 0 ? (
        <p className="text-sm text-muted">{t('train.none')}</p>
      ) : pending.map(cap => (
        <div key={cap.id} className="flex flex-col gap-2 border border-line rounded-2xl p-3">
          <div className="flex items-center gap-3">
            <Spark w={cap.window} />
            <div className="text-xs text-ink2">
              <p className="font-semibold">{new Date(cap.t).toLocaleTimeString()}{cap.speedKmh != null ? ` • ${cap.speedKmh} km/h` : ''}</p>
              {cap.predicted && <p>{t('train.modelSays', { type: t(`type.${cap.predicted}`) })}</p>}
            </div>
          </div>
          <div className="grid grid-cols-2 gap-1.5">
            {LABELS.map(l => (
              <button key={l} type="button" onClick={() => label(cap, l)}
                className="h-11 rounded-xl bg-raised text-xs font-medium text-ink2 active:scale-[0.98]">
                {t(`type.${l}`)}
              </button>
            ))}
          </div>
        </div>
      ))}

      <p className="text-xs text-ink2">
        {t('train.count', { n: labelled.length })}: {LABELS.map(l => `${t(`type.${l}`)} ${counts[l]}`).join(' • ')}
      </p>
      <div className="flex gap-2">
        <button type="button" disabled={!labelled.length} onClick={exportCsv}
          className="flex-1 h-11 rounded-xl bg-accent text-on-accent text-sm font-medium disabled:opacity-40">{t('train.export')}</button>
        <button type="button" disabled={!labelled.length} onClick={clearAll}
          className="h-11 px-3 rounded-xl bg-raised text-sm font-medium text-ink2 disabled:opacity-40">{t('train.clear')}</button>
      </div>
    </section>
  );
}
