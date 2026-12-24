import React, { useEffect, useState } from 'react';
import { api } from '../api';
import { pinId } from '../services/pinStore';
import { distanceMeters } from '../utils/geo';
import { channelsFor, complaintFor, saveComplaint } from '../utils/complaints';
import { t, getLanguage } from '../i18n';
import { Icon, typeName } from './ui';

// A ready-to-send message for a road department or a neighbours' group
export function complaintText(pin) {
  const id = pinId(pin), type = typeName(pin.type).toLowerCase();
  return [
    t('share.body', { type, sev: pin.severity ? t(`sev.${pin.severity}`) : '—', place: pin.address, date: new Date(pin.createdAt).toLocaleDateString(), n: pin.confirmations || 1 }),
    `https://www.google.com/maps/search/?api=1&query=${pin.latitude},${pin.longitude}`,
    pin.hasPhoto && `${t('share.photo')}: ${api.getPhotoUrl(id)}`,
    `${t('share.pdf')}: ${api.getReportPdfUrl(id)}`
  ].filter(Boolean).join('\n');
}

// Helps somebody file the complaint themselves on the official website, app or phone line.
// RoadBump sends nothing in their name.
export default function FileComplaint({ pin, onClose, onToast }) {
  const id = pinId(pin), lang = Math.max(0, ['en', 'hi', 'te'].indexOf(getLanguage()));
  const [channels, setChannels] = useState(null);
  const [failed, setFailed] = useState(false);
  const [filed, setFiled] = useState(() => complaintFor(id));
  const [channel, setChannel] = useState(filed?.channel || null);
  const [number, setNumber] = useState(filed?.number || '');

  useEffect(() => {
    let gone = false;
    api.getComplaintChannels().then(list => !gone && setChannels(channelsFor(list, pin, distanceMeters)), () => !gone && setFailed(true));
    return () => { gone = true; };
  }, [pin]);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(complaintText(pin));
      onToast(t('fc.copied'));
    } catch {
      onToast(t('fc.copyFailed'));
    }
  };
  // The text is copied while the site opens, ready to paste there
  const used = c => { setChannel(c.id); copy(); };
  const save = e => {
    e.preventDefault();
    if (!number.trim()) return;
    if (!saveComplaint(id, channel, number)) return onToast(t('fc.saveFailed'));
    setFiled(complaintFor(id));
    onToast(t('fc.saved'));
  };

  const link = 'h-11 px-3 rounded-xl text-sm font-bold flex items-center gap-1.5';
  return (
    <div className="fixed inset-0 z-[220] bg-black/40 flex items-end justify-center" role="dialog" aria-modal="true" aria-labelledby="fc-title" onClick={onClose}>
      <div className="w-full max-w-md max-h-[88vh] overflow-y-auto bg-[#EEF2F7] rounded-t-3xl p-4 flex flex-col gap-3" style={{ paddingBottom: 'calc(var(--sab) + 16px)' }} onClick={e => e.stopPropagation()}>
        <div className="flex items-start gap-2">
          <div className="flex-1 min-w-0">
            <h2 id="fc-title" className="text-lg font-extrabold text-slate-900">{t('fc.title')}</h2>
            <p className="text-xs text-slate-600">{t('fc.intro')}</p>
          </div>
          <button type="button" aria-label={t('a11y.close')} onClick={onClose} className="w-9 h-9 shrink-0 rounded-full bg-white flex items-center justify-center text-slate-500"><Icon name="close" className="text-[20px]" /></button>
        </div>

        <div className="bg-white rounded-2xl p-3 flex flex-col gap-2">
          <p className="text-xs text-slate-700 whitespace-pre-line break-words max-h-28 overflow-y-auto select-text">{complaintText(pin)}</p>
          <button type="button" onClick={copy} className="self-start h-9 text-sm font-bold text-[#1A73E8] flex items-center gap-1"><Icon name="content_copy" className="text-[18px]" /> {t('fc.copy')}</button>
        </div>

        {!channels && <p className="text-sm text-slate-600 bg-white rounded-2xl p-3">{failed ? t('fc.offline') : t('map.loading')}</p>}
        {(channels || []).map(c => (
          <section key={c.id} className="bg-white rounded-2xl p-3 flex flex-col gap-2">
            <h3 className="text-sm font-extrabold text-slate-900">{c.name[lang]}</h3>
            <p className="text-xs text-slate-600">{c.note[lang]}</p>
            <div className="flex flex-wrap gap-2">
              {c.web && <a href={c.web} target="_blank" rel="noreferrer" onClick={() => used(c)} className={`${link} bg-[#1A73E8] text-white`}><Icon name="open_in_new" className="text-[18px]" /> {t('fc.web')}</a>}
              {c.app && <a href={c.app.url} target="_blank" rel="noreferrer" onClick={() => used(c)} className={`${link} ${c.web ? 'bg-slate-100 text-slate-700' : 'bg-[#1A73E8] text-white'}`}><Icon name="mobile" className="text-[18px]" /> {c.app.name}</a>}
              {c.phone && <a href={`tel:${c.phone}`} onClick={() => setChannel(c.id)} className={`${link} bg-slate-100 text-slate-700`}><Icon name="call" className="text-[18px]" /> {c.phone}</a>}
            </div>
          </section>
        ))}

        <form onSubmit={save} className="bg-white rounded-2xl p-3 flex flex-col gap-2">
          <label htmlFor="fc-number" className="text-sm font-extrabold text-slate-900">{t('fc.number')}</label>
          <p className="text-xs text-slate-600">{filed ? t('fc.filed', { date: new Date(filed.at).toLocaleDateString([], { day: 'numeric', month: 'short', year: 'numeric' }) }) : t('fc.numberHint')}</p>
          <div className="flex gap-2">
            <input id="fc-number" value={number} onChange={e => setNumber(e.target.value)} maxLength={40} autoComplete="off" className="flex-1 min-w-0 h-11 rounded-xl border-slate-200 text-sm" />
            <button type="submit" disabled={!number.trim() || number.trim() === filed?.number} className="h-11 px-4 rounded-xl bg-[#1A73E8] text-white text-sm font-bold disabled:opacity-40">{t('fc.save')}</button>
          </div>
        </form>
        <p className="text-[11px] text-slate-600">{t('fc.independent')}</p>
      </div>
    </div>
  );
}
