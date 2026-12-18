import React, { useEffect, useMemo, useState } from 'react';
import { api } from '../api';

// Admin-only municipal console. Everything shown comes from the reports in
// the database; nothing is invented (no ward numbers, crews or SLAs).

const QUEUES = [
  { id: 'review', label: 'Needs review', match: p => !['dispatched', 'resolved', 'rejected'].includes(p.civicStatus) && !['flagged', 'faded', 'resolved'].includes(p.status) },
  { id: 'dispatched', label: 'Dispatched', match: p => p.civicStatus === 'dispatched' },
  { id: 'resolved', label: 'Repaired', match: p => p.civicStatus === 'resolved' || p.status === 'resolved' },
  { id: 'rejected', label: 'Rejected / disputed', match: p => p.civicStatus === 'rejected' || p.status === 'flagged' }
];
const SEVERITY_RANK = { Critical: 4, Severe: 3, Moderate: 2, Minor: 1 };
const SEVERITY_COLOR = { Critical: '#7f1d1d', Severe: '#ef4444', Moderate: '#f59e0b', Minor: '#10b981' };
const TYPE_LABEL = { pothole: 'Pothole', 'speed-breaker': 'Speed breaker', 'metal-plate': 'Metal plate' };
const key = p => String(p?.id || p?._id || '');
const fmtDate = iso => (iso ? new Date(iso).toLocaleString([], { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : '—');
const hasPhoto = p => !!p?.hasPhoto;

// Priority: severity first, then community confirmations, then reports merged
const priority = p => (SEVERITY_RANK[p.severity] || 0) * 100 + (p.confirmations || 0) * 5 + (p.reportCount || 1) - (p.rejections || 0) * 10;

export default function CivicScreen({ onToast, initialTicket, onNavigateToMap }) {
  const [pins, setPins] = useState([]);
  const [loading, setLoading] = useState(true);
  const [queue, setQueue] = useState('review');
  const [selectedId, setSelectedId] = useState(initialTicket ? key(initialTicket) : null);
  const [busy, setBusy] = useState(null);
  const [note, setNote] = useState('');
  const [ai, setAi] = useState({});

  const load = async () => {
    try {
      const list = await api.getPins();
      if (Array.isArray(list)) setPins(list);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    load();
    const t = setInterval(load, 10000);
    const unsub = api.subscribeToEvents(e => {
      if (['hazard_detected', 'hazard_status_changed', 'hazard_approved'].includes(e.type)) load();
    });
    return () => { clearInterval(t); if (unsub) unsub(); };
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
      if (res && res.success === false) throw new Error(res.message || res.error || 'Request failed');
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
    if (res && res.success !== false) onToast('Approved and marked as dispatched');
    return res;
  });
  const setCivic = (status, msg) => run(status, async () => {
    const res = await api.updateCivicStatus(key(selected), status, note.trim() || undefined);
    if (res && res.success !== false) onToast(msg);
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
      await navigator.share({ files: [file], title: 'RoadBump hazards export' });
    } else {
      const url = URL.createObjectURL(file);
      const a = document.createElement('a');
      a.href = url; a.download = file.name; a.click();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
    }
    return { success: true };
  });
  const sendSheets = () => run('sheets', async () => {
    const res = await api.syncToGoogleSheets(key(selected));
    if (res && res.success) onToast('Sent to Google Sheets');
    return res;
  });

  return (
    <div className="screen-top-safe screen-bottom-safe px-4 max-w-lg mx-auto flex flex-col gap-4">
      <div className="flex items-end justify-between pt-2">
        <div>
          <h1 className="text-xl font-extrabold text-slate-900">City console</h1>
          <p className="text-xs text-slate-500">Citizen reports, highest priority first</p>
        </div>
        <button type="button" onClick={exportCsv} disabled={busy === 'csv'}
          className="h-9 px-3 rounded-xl bg-white border border-slate-200 text-xs font-bold text-slate-700 flex items-center gap-1 disabled:opacity-50">
          <span aria-hidden="true" className="material-symbols-outlined text-[18px]">download</span> CSV
        </button>
      </div>

      <div className="grid grid-cols-4 gap-2">
        {QUEUES.map(q => (
          <button key={q.id} type="button" onClick={() => { setQueue(q.id); setSelectedId(null); }}
            className={`rounded-2xl p-2.5 text-left border ${queue === q.id ? 'bg-[#1A73E8] border-[#1A73E8] text-white' : 'bg-white border-slate-200 text-slate-700'}`}>
            <span className="block text-xl font-extrabold leading-none">{counts[q.id] ?? 0}</span>
            <span className={`block text-[10px] font-bold mt-1 leading-tight ${queue === q.id ? 'text-blue-100' : 'text-slate-500'}`}>{q.label}</span>
          </button>
        ))}
      </div>

      {selected ? (
        <section className="bg-white rounded-3xl shadow-sm overflow-hidden">
          {hasPhoto(selected) && <img src={api.getPhotoUrl(key(selected))} alt="Reported hazard" className="w-full aspect-[4/3] object-cover" />}
          <div className="p-4 flex flex-col gap-3">
            <div className="flex items-start gap-3">
              <div className="flex-1 min-w-0">
                <h2 className="text-lg font-extrabold text-slate-900">{TYPE_LABEL[selected.type] || 'Hazard'}</h2>
                <p className="text-xs text-slate-500 truncate">{selected.address || `${(+selected.latitude).toFixed(5)}, ${(+selected.longitude).toFixed(5)}`}</p>
              </div>
              <button type="button" aria-label="Back to list" onClick={() => setSelectedId(null)} className="w-8 h-8 rounded-full bg-slate-100 flex items-center justify-center text-slate-500">
                <span aria-hidden="true" className="material-symbols-outlined text-[18px]">close</span>
              </button>
            </div>

            <dl className="grid grid-cols-2 gap-2 text-xs">
              {[
                ['Severity', <span key="s" className="font-bold" style={{ color: SEVERITY_COLOR[selected.severity] }}>{selected.severity || '—'}</span>],
                ['Map status', selected.status || 'unverified'],
                ['Confirmed / disputed', `${selected.confirmations || 0} / ${selected.rejections || 0}`],
                ['Reports merged', selected.reportCount || 1],
                ['Reported', fmtDate(selected.createdAt)],
                ['Source', selected.source === 'camera_citizen' ? 'Photo report' : /^(vehicle|background)/.test(selected.source || '') ? 'Phone sensors' : (selected.source || '—')],
                ['City status', selected.civicStatus || 'pending'],
                ['Updated', fmtDate(selected.civicUpdatedAt || selected.updatedAt)]
              ].map(([k, v]) => (
                <div key={k} className="bg-slate-50 rounded-xl px-3 py-2">
                  <dt className="text-[10px] font-bold uppercase tracking-wider text-slate-500">{k}</dt>
                  <dd className="text-slate-800 font-semibold">{v}</dd>
                </div>
              ))}
            </dl>
            {selected.description && <p className="text-sm text-slate-700 bg-slate-50 rounded-xl px-3 py-2">“{selected.description}”</p>}

            <div className="flex flex-col gap-1.5">
              <div className="flex items-center justify-between">
                <span className="text-xs font-bold text-slate-600">AI triage</span>
                <button type="button" onClick={triage} disabled={busy === 'ai'} className="text-xs font-bold text-[#1A73E8] disabled:opacity-50">
                  {busy === 'ai' ? 'Analysing…' : ai[key(selected)] ? 'Re-run' : 'Run'}
                </button>
              </div>
              {ai[key(selected)] && <p className="text-xs text-slate-700 whitespace-pre-line bg-blue-50 rounded-xl px-3 py-2">{ai[key(selected)]}</p>}
            </div>

            <label htmlFor="civic-note" className="text-xs font-bold text-slate-600">Note for the crew / record</label>
            <textarea id="civic-note" rows={2} maxLength={500} value={note} onChange={e => setNote(e.target.value)}
              placeholder="e.g. assigned to zone team, cone placed" className="rounded-xl border-slate-200 text-sm" />

            <div className="grid grid-cols-2 gap-2">
              {selected.civicStatus !== 'dispatched' && selected.civicStatus !== 'resolved' && (
                <button type="button" onClick={approve} disabled={!!busy} className="h-11 rounded-xl bg-[#1A73E8] text-white text-sm font-bold disabled:opacity-50">Approve &amp; dispatch</button>
              )}
              {selected.civicStatus !== 'resolved' && (
                <button type="button" onClick={() => setCivic('resolved', 'Marked as repaired; it is removed from drivers’ alerts')} disabled={!!busy} className="h-11 rounded-xl bg-emerald-600 text-white text-sm font-bold disabled:opacity-50">Mark repaired</button>
              )}
              {selected.civicStatus !== 'rejected' && (
                <button type="button" onClick={() => setCivic('rejected', 'Rejected; hidden from drivers’ alerts')} disabled={!!busy} className="h-11 rounded-xl bg-slate-100 text-red-600 text-sm font-bold disabled:opacity-50">Reject</button>
              )}
              {['resolved', 'rejected'].includes(selected.civicStatus) && (
                <button type="button" onClick={() => setCivic('pending', 'Moved back to review')} disabled={!!busy} className="h-11 rounded-xl bg-slate-100 text-slate-700 text-sm font-bold disabled:opacity-50">Reopen</button>
              )}
            </div>
            <div className="flex gap-2 text-xs font-bold">
              <button type="button" className="flex-1 h-9 rounded-xl bg-slate-100 text-slate-700" onClick={() => onNavigateToMap && onNavigateToMap(selected)}>View on map</button>
              <button type="button" className="flex-1 h-9 rounded-xl bg-slate-100 text-slate-700" onClick={() => window.open(api.getReportPdfUrl(key(selected)), '_blank')}>PDF report</button>
              <button type="button" className="flex-1 h-9 rounded-xl bg-slate-100 text-slate-700 disabled:opacity-50" disabled={busy === 'sheets'} onClick={sendSheets}>Sheets</button>
            </div>
          </div>
        </section>
      ) : (
        <section className="flex flex-col gap-2">
          {loading ? (
            <p className="text-sm text-slate-500 p-4">Loading reports…</p>
          ) : list.length === 0 ? (
            <p className="text-sm text-slate-500 bg-white rounded-2xl p-4">Nothing here.</p>
          ) : list.map(p => (
            <button key={key(p)} type="button" onClick={() => setSelectedId(key(p))}
              className="bg-white rounded-2xl p-3 flex items-center gap-3 text-left shadow-sm active:bg-slate-50">
              {hasPhoto(p)
                ? <img src={api.getPhotoUrl(key(p))} alt="" loading="lazy" className="w-14 h-14 rounded-xl object-cover shrink-0" />
                : <span className="w-14 h-14 rounded-xl shrink-0 flex items-center justify-center text-white" style={{ background: SEVERITY_COLOR[p.severity] || '#64748b' }}>
                    <span aria-hidden="true" className="material-symbols-outlined">{p.source === 'camera_citizen' ? 'photo_camera' : 'sensors'}</span>
                  </span>}
              <span className="flex-1 min-w-0">
                <span className="block text-sm font-bold text-slate-800">{TYPE_LABEL[p.type] || 'Hazard'} • <span style={{ color: SEVERITY_COLOR[p.severity] }}>{p.severity}</span></span>
                <span className="block text-[11px] text-slate-500 truncate">{p.address || `${(+p.latitude).toFixed(4)}, ${(+p.longitude).toFixed(4)}`}</span>
                <span className="block text-[11px] text-slate-500">{p.confirmations || 0} confirmed • {p.rejections || 0} disputed • {fmtDate(p.createdAt)}</span>
              </span>
              <span aria-hidden="true" className="material-symbols-outlined text-slate-500">chevron_right</span>
            </button>
          ))}
        </section>
      )}
    </div>
  );
}
