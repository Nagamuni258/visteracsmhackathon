import React, { useEffect, useState } from 'react';
import { api } from '../api';
import { location } from '../services/location';
import { pinStore } from '../services/pinStore';
import { t } from '../i18n';
import { useBack } from '../utils/back';
import { Icon, TYPES, TYPE_ICON } from './ui';

const CLOSE_AFTER_S = 12;

// Opened by shaking the phone or from the HUD. Nothing is sent until a type is chosen,
// and the position is the one at the moment of the shake, not of the tap.
export default function QuickReport({ onClose, onToast }) {
  const [at] = useState(location.state);
  const [left, setLeft] = useState(CLOSE_AFTER_S);
  const [busy, setBusy] = useState(false);
  useBack(true, () => { if (!busy) onClose(); });
  const ready = at.fix && at.accuracy <= 50;

  useEffect(() => {
    if (busy) return undefined;
    if (left <= 0) { onClose(); return undefined; }
    const timer = setTimeout(() => setLeft(left - 1), 1000);
    return () => clearTimeout(timer);
  }, [left, busy, onClose]);

  const send = async type => {
    setBusy(true);
    try {
      const res = await api.createPin({
        type, severity: 'Moderate', severityLevel: 2, source: 'quick_report',
        latitude: +at.latitude.toFixed(6), longitude: +at.longitude.toFixed(6),
        speed: +at.speedKmh.toFixed(1), heading: at.course === null ? undefined : Math.round(at.course)
      });
      if (!res.success) onToast(`⚠️ ${res.message}`);
      else {
        if (!res.queued) pinStore.upsert(res.data);
        onToast(res.queued ? t('map.queued') : res.merged ? t('report.merged') : t('report.sent'));
      }
    } catch {
      onToast(t('toast.notSent'));
    }
    onClose();
  };

  return (
    <div className="fixed inset-0 z-[220] bg-black/40 flex items-end justify-center" role="dialog" aria-modal="true" aria-labelledby="quick-title" onClick={onClose}>
      <div className="w-full rise max-w-md bg-card rounded-t-2xl p-5 flex flex-col gap-3" style={{ paddingBottom: 'calc(var(--sab) + 20px)' }} onClick={e => e.stopPropagation()}>
        <h2 id="quick-title" className="text-lg font-semibold text-ink">{t('quick.ask')}</h2>
        <p className="text-sm text-ink2">{ready ? t('quick.body') : t('quick.noGps')}</p>
        <div className="grid grid-cols-3 gap-2">
          {TYPES.map(type => (
            <button key={type} type="button" disabled={!ready || busy} onClick={() => send(type)}
              className="h-24 rounded-xl bg-raised text-ink flex flex-col items-center justify-center gap-1 text-sm font-medium disabled:opacity-40">
              <Icon name={TYPE_ICON[type]} className="text-[32px]" />{t(`type.${type}`)}
            </button>
          ))}
        </div>
        <button type="button" onClick={onClose} className="btn btn-quiet">{t('map.cancel')} ({left})</button>
      </div>
    </div>
  );
}
