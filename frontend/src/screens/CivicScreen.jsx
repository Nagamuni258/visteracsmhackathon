import React, { useEffect, useMemo, useState } from 'react';
import { api } from '../api';
import { pinStore } from '../services/pinStore';
import Comments from '../components/Comments';
import { t } from '../i18n';

// Admin-only municipal console. Everything shown comes from the reports in
// the database; nothing is invented (no ward numbers, crews or SLAs).

const QUEUES = [
  { id: 'review', label: 'civic.q.review', match: p => !['dispatched', 'resolved', 'rejected'].includes(p.civicStatus) && !['flagged', 'faded', 'resolved'].includes(p.status) },
  { id: 'dispatched', label: 'civic.q.dispatched', match: p => p.civicStatus === 'dispatched' },
  { id: 'resolved', label: 'civic.q.resolved', match: p => p.civicStatus === 'resolved' || p.status === 'resolved' },
  { id: 'rejected', label: 'civic.q.rejected', match: p => p.civicStatus === 'rejected' || p.status === 'flagged' },
  { id: 'content', label: 'civic.q.content', match: p => p.contentFlags > 0 || p.commentFlags > 0 }
];
const SEVERITY_RANK = { Critical: 4, Severe: 3, Moderate: 2, Minor: 1 };
const SEVERITY_COLOR = { Critical: '#7f1d1d', Severe: '#ef4444', Moderate: '#f59e0b', Minor: '#10b981' };
const typeLabel = k => (['pothole', 'speed-breaker', 'metal-plate'].includes(k) ? t(`type.${k}`) : t('type.hazard'));
const sevLabel = s => (s ? t(`sev.${s}`) : '—');
const key = p => String(p?.id || p?._id || '');
const fmtDate = iso => (iso ? new Date(iso).toLocaleString([], { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : '—');
const hasPhoto = p => !!p?.hasPhoto;

// Priority: severity first, then community confirmations, then reports merged
const priority = p => (SEVERITY_RANK[p.severity] || 0) * 100 + (p.confirmations || 0) * 5 + (p.reportCount || 1) - (p.rejections || 0) * 10;

// Admins also see photos that are hidden from everyone else, so the request carries the sign-in
function AdminPhoto({ id }) {
  const [src, setSrc] = useState(null);
  useEffect(() => {
    let url = null, gone = false;
    api.getPhotoBlob(id).then(blob => {
      if (!blob || gone) return;
      url = URL.createObjectURL(blob);
      setSrc(url);
    }).catch(() => {});
    return () => { gone = true; if (url) URL.revokeObjectURL(url); };
  }, [id]);
  return src ? <img src={src} alt="" className="w-full aspect-[4/3] object-cover" /> : null;
}

export default function CivicScreen({ onToast, onNavigateToMap }) {
  const [pins, setPins] = useState([]);
  const [loading, setLoading] = useState(true);
  const [queue, setQueue] = useState('review');
  const [selectedId, setSelectedId] = useState(null);
  const [busy, setBusy] = useState(null);
  const [note, setNote] = useState('');
  const [ai, setAi] = useState({});

  const load = async () => {
    try {
      setPins(await api.getPins()); // the whole city, not just the area around this phone
    } catch {
      onToast(t('toast.notSent'));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    load();
    return pinStore.onEvent(e => setPins(prev => {
      const id = e.type === 'hazard_deleted' ? String(e.id) : key(e.pin);
      const rest = prev.filter(p => key(p) !== id);
      return e.pin ? [{ ...prev.find(p => key(p) === id), ...e.pin }, ...rest] : rest;
    }));
  }, []);

  const counts = useMemo(() => Object.fromEntries(QUEUES.map(q => [q.id, pins.filter(q.match).length])), [pins]);
  const list = useMemo(() => {
    const q = QUEUES.find(x => x.id === queue);
    return pins.filter(q.match).sort((a, b) => priority(b) - priority(a));
  }, [pins, queue]);
  const selected = pins.find(p => key(p) === selectedId) || null;

  useEffect(() => { setNote(selected?.civicNote || ''); }, [selectedId]);

  const replacePin = updated => setPins(prev => prev.map(p => (key(p) === key(updated) ? { ...p, ...updated } : p)));

  const run = async (label, fn) => {
    setBusy(label);
    try {
      const res = await fn();
      if (res && res.success === false) throw new Error(res.message || res.error || t('civic.failed'));
      if (res && res.data) replacePin(res.data);
      return res;
    } catch (e) {
      onToast(`⚠️ ${e.message}`);
      return null;
    } finally {
      setBusy(null);
    }
  };

  const approve = () => run('approve', async () => {
    const res = await api.approvePin(key(selected));
    if (res && res.success !== false && note.trim()) await api.updateCivicStatus(key(selected), 'dispatched', note.trim());
    if (res && res.success !== false) onToast(t('civic.toastApproved'));
    return res;
  });
  const setCivic = (status, msg) => run(status, async () => {
    const res = await api.updateCivicStatus(key(selected), status, note.trim() || undefined);
    if (res && res.success !== false) onToast(msg);
    return res;
  });
  const review = (action, msg) => run(action, async () => {
    const res = await api.reviewContent(key(selected), action);
    if (res.success) onToast(t(msg));
    return res;
  });
  const triage = () => run('ai', async () => {
    const res = await api.aiAnalyzePin(key(selected));
    if (res && res.success) setAi(prev => ({ ...prev, [key(selected)]: res.analysis }));
    return res;
  });
  const exportCsv = () => run('csv', async () => {
    const blob = await api.exportCsvBlob();
    const file = new File([blob], `roadbump-hazards-${new Date().toISOString().slice(0, 10)}.csv`, { type: 'text/csv' });
    if (navigator.canShare && navigator.canShare({ files: [file] })) {
      await navigator.share({ files: [file], title: t('civic.exportTitle') });
    } else {
      const url = URL.createObjectURL(file);
      const a = document.createElement('a');
      a.href = url; a.download = file.name; a.click();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
    }
    return { success: true };
  });
  const sendCity = () => run('city', async () => {
    const res = await api.sendToCity(key(selected));
    if (res.code === 'not_configured') throw new Error(t('city.none'));
    if (res.success) onToast(t(`city.toast.${res.data.cityUpload?.status || 'waiting'}`));
    return res;
  });
  const sendSheets = () => run('sheets', async () => {
    const res = await api.syncToGoogleSheets(key(selected));
    if (res && res.success) onToast(t('civic.toastSheets'));
    return res;
  });

  return (
    <div className="screen-top-safe screen-bottom-safe px-4 max-w-lg mx-auto flex flex-col gap-4">
      <div className="flex items-end justify-between pt-2">
        <div>
          <h1 className="text-xl font-extrabold text-slate-900">{t('civic.title')}</h1>
          <p className="text-xs text-slate-500">{t('civic.subtitle')}</p>
        </div>
        <button type="button" onClick={exportCsv} disabled={busy === 'csv'}
          className="h-9 px-3 rounded-xl bg-white border border-slate-200 text-xs font-bold text-slate-700 flex items-center gap-1 disabled:opacity-50">
          <span aria-hidden="true" className="material-symbols-outlined text-[18px]">download</span> CSV
        </button>
      </div>

      <div className="flex gap-1.5 overflow-x-auto no-scrollbar -mx-4 px-4">
        {QUEUES.map(q => (
          <button key={q.id} type="button" onClick={() => { setQueue(q.id); setSelectedId(null); }}
            className={`rounded-2xl p-2.5 text-left border min-w-[88px] flex-1 shrink-0 ${queue === q.id ? 'bg-[#1A73E8] border-[#1A73E8] text-white' : 'bg-white border-slate-200 text-slate-700'}`}>
            <span className="block text-xl font-extrabold leading-none">{counts[q.id] ?? 0}</span>
            <span className={`block text-[10px] font-bold mt-1 leading-tight ${queue === q.id ? 'text-blue-100' : 'text-slate-500'}`}>{t(q.label)}</span>
          </button>
        ))}
      </div>

      {selected ? (
        <section className="bg-white rounded-3xl shadow-sm overflow-hidden">
          {(hasPhoto(selected) || selected.contentHidden) && <AdminPhoto key={key(selected)} id={key(selected)} />}
          <div className="p-4 flex flex-col gap-3">
            <div className="flex items-start gap-3">
              <div className="flex-1 min-w-0">
                <h2 className="text-lg font-extrabold text-slate-900">{typeLabel(selected.type)}</h2>
                <p className="text-xs text-slate-500 truncate">{selected.address || `${(+selected.latitude).toFixed(5)}, ${(+selected.longitude).toFixed(5)}`}</p>
              </div>
              <button type="button" aria-label={t('civic.back')} onClick={() => setSelectedId(null)} className="w-8 h-8 rounded-full bg-slate-100 flex items-center justify-center text-slate-500">
                <span aria-hidden="true" className="material-symbols-outlined text-[18px]">close</span>
              </button>
            </div>

            <dl className="grid grid-cols-2 gap-2 text-xs">
              {[
                [t('civic.severity'), <span key="s" className="font-bold" style={{ color: SEVERITY_COLOR[selected.severity] }}>{sevLabel(selected.severity)}</span>],
                [t('civic.mapStatus'), t(`status.${selected.status || 'unverified'}`)],
                [t('civic.votes'), `${selected.confirmations || 0} / ${selected.rejections || 0}`],
                [t('civic.merged'), selected.reportCount || 1],
                [t('civic.reported'), fmtDate(selected.createdAt)],
                [t('civic.source'), selected.source === 'camera_citizen' ? t('civic.srcPhoto') : /^(vehicle|background)/.test(selected.source || '') ? t('civic.srcSensor') : (selected.source || '—')],
                [t('civic.cityStatus'), t(`civic.st.${selected.civicStatus || 'pending'}`)],
                [t('civic.updated'), fmtDate(selected.civicUpdatedAt || selected.updatedAt)]
              ].map(([k, v]) => (
                <div key={k} className="bg-slate-50 rounded-xl px-3 py-2">
                  <dt className="text-[10px] font-bold uppercase tracking-wider text-slate-500">{k}</dt>
                  <dd className="text-slate-800 font-semibold">{v}</dd>
                </div>
              ))}
            </dl>
            {selected.contentFlags > 0 && (
              <div className="bg-amber-50 border border-amber-200 rounded-2xl p-3 flex flex-col gap-2">
                <p className="text-xs font-bold text-amber-900">{t('civic.flags', { n: selected.contentFlags })}</p>
                <div className="grid grid-cols-2 gap-2">
                  <button type="button" disabled={!!busy} onClick={() => review('keep', 'civic.toastKept')} className="h-11 rounded-xl bg-white border border-slate-200 text-slate-700 text-xs font-bold disabled:opacity-50">{t('civic.keep')}</button>
                  <button type="button" disabled={!!busy} onClick={() => review('remove', 'civic.toastRemoved')} className="h-11 rounded-xl bg-red-600 text-white text-xs font-bold disabled:opacity-50">{t('civic.remove')}</button>
                </div>
              </div>
            )}
            {selected.description && <p className="text-sm text-slate-700 bg-slate-50 rounded-xl px-3 py-2">“{selected.description}”</p>}

            <div className="flex flex-col gap-1.5">
              <div className="flex items-center justify-between">
                <span className="text-xs font-bold text-slate-600">{t('civic.ai')}</span>
                <button type="button" onClick={triage} disabled={busy === 'ai'} className="text-xs font-bold text-[#1A73E8] disabled:opacity-50">
                  {busy === 'ai' ? t('civic.analysing') : ai[key(selected)] ? t('civic.rerun') : t('civic.run')}
                </button>
              </div>
              {ai[key(selected)] && <p className="text-xs text-slate-700 whitespace-pre-line bg-blue-50 rounded-xl px-3 py-2">{ai[key(selected)]}</p>}
            </div>

            <Comments key={key(selected)} pin={selected} onToast={onToast} admin />

            <label htmlFor="civic-note" className="text-xs font-bold text-slate-600">{t('civic.note')}</label>
            <textarea id="civic-note" rows={2} maxLength={500} value={note} onChange={e => setNote(e.target.value)}
              placeholder={t('civic.notePlaceholder')} className="rounded-xl border-slate-200 text-sm" />

            <div className="grid grid-cols-2 gap-2">
              {selected.civicStatus !== 'dispatched' && selected.civicStatus !== 'resolved' && (
                <button type="button" onClick={approve} disabled={!!busy} className="h-11 rounded-xl bg-[#1A73E8] text-white text-sm font-bold disabled:opacity-50">{t('civic.approve')}</button>
              )}
              {selected.civicStatus !== 'resolved' && (
                <button type="button" onClick={() => setCivic('resolved', t('civic.toastRepaired'))} disabled={!!busy} className="h-11 rounded-xl bg-emerald-600 text-white text-sm font-bold disabled:opacity-50">{t('civic.repaired')}</button>
              )}
              {selected.civicStatus !== 'rejected' && (
                <button type="button" onClick={() => setCivic('rejected', t('civic.toastRejected'))} disabled={!!busy} className="h-11 rounded-xl bg-slate-100 text-red-600 text-sm font-bold disabled:opacity-50">{t('civic.reject')}</button>
              )}
              {['resolved', 'rejected'].includes(selected.civicStatus) && (
                <button type="button" onClick={() => setCivic('pending', t('civic.toastReopened'))} disabled={!!busy} className="h-11 rounded-xl bg-slate-100 text-slate-700 text-sm font-bold disabled:opacity-50">{t('civic.reopen')}</button>
              )}
            </div>
            {['verified', 'approved'].includes(selected.status) && (
              <div className="bg-slate-50 rounded-xl px-3 py-2 flex items-center gap-2 text-xs">
                <span className="flex-1 min-w-0 text-slate-700">
                  <span className="block font-bold">{t(`city.${selected.cityUpload?.status || 'not'}`)}</span>
                  {selected.cityUpload && <span className="block break-words">{[selected.cityUpload.at && fmtDate(selected.cityUpload.at), selected.cityUpload.reference, selected.cityUpload.error, selected.cityUpload.status === 'waiting' && selected.cityUpload.nextAt && t('city.next', { time: fmtDate(selected.cityUpload.nextAt) })].filter(Boolean).join(' • ')}</span>}
                </span>
                {selected.cityUpload?.status !== 'sent' && <button type="button" onClick={sendCity} disabled={!!busy} className="h-9 px-3 shrink-0 rounded-xl bg-[#1A73E8] text-white font-bold disabled:opacity-50">{t('city.send')}</button>}
              </div>
            )}
            <div className="flex gap-2 text-xs font-bold">
              <button type="button" className="flex-1 h-9 rounded-xl bg-slate-100 text-slate-700" onClick={() => onNavigateToMap && onNavigateToMap(selected)}>{t('civic.viewMap')}</button>
              <button type="button" className="flex-1 h-9 rounded-xl bg-slate-100 text-slate-700" onClick={() => window.open(api.getReportPdfUrl(key(selected)), '_blank')}>{t('civic.pdf')}</button>
              <button type="button" className="flex-1 h-9 rounded-xl bg-slate-100 text-slate-700 disabled:opacity-50" disabled={busy === 'sheets'} onClick={sendSheets}>{t('civic.sheets')}</button>
            </div>
          </div>
        </section>
      ) : (
        <section className="flex flex-col gap-2">
          {loading ? (
            <p className="text-sm text-slate-500 p-4">{t('civic.loading')}</p>
          ) : list.length === 0 ? (
            <p className="text-sm text-slate-500 bg-white rounded-2xl p-4">{t('civic.empty')}</p>
          ) : list.map(p => (
            <button key={key(p)} type="button" onClick={() => setSelectedId(key(p))}
              className="bg-white rounded-2xl p-3 flex items-center gap-3 text-left shadow-sm active:bg-slate-50">
              {hasPhoto(p)
                ? <img src={api.getPhotoUrl(key(p))} alt="" loading="lazy" className="w-14 h-14 rounded-xl object-cover shrink-0" />
                : <span className="w-14 h-14 rounded-xl shrink-0 flex items-center justify-center text-white" style={{ background: SEVERITY_COLOR[p.severity] || '#64748b' }}>
                    <span aria-hidden="true" className="material-symbols-outlined">{p.source === 'camera_citizen' ? 'photo_camera' : 'sensors'}</span>
                  </span>}
              <span className="flex-1 min-w-0">
                <span className="block text-sm font-bold text-slate-800">{typeLabel(p.type)} • <span style={{ color: SEVERITY_COLOR[p.severity] }}>{sevLabel(p.severity)}</span></span>
                <span className="block text-[11px] text-slate-500 truncate">{p.address || `${(+p.latitude).toFixed(4)}, ${(+p.longitude).toFixed(4)}`}</span>
                <span className="block text-[11px] text-slate-500">{t('civic.rowVotes', { c: p.confirmations || 0, d: p.rejections || 0 })} • {fmtDate(p.createdAt)}</span>
              </span>
              <span aria-hidden="true" className="material-symbols-outlined text-slate-500">chevron_right</span>
            </button>
          ))}
        </section>
      )}
    </div>
  );
}
