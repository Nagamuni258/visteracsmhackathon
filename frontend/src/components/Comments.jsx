import React, { useCallback, useEffect, useState } from 'react';
import { useBack } from '../utils/back';
import { api } from '../api';
import { pinId } from '../services/pinStore';
import { t } from '../i18n';
import { Icon } from './ui';

const MAX = 300;
const when = iso => {
  const min = Math.floor((Date.now() - new Date(iso)) / 60000);
  if (min < 1) return t('cm.now');
  if (min < 60) return t('cm.min', { n: min });
  if (min < 1440) return t('cm.hours', { n: Math.floor(min / 60) });
  return new Date(iso).toLocaleDateString([], { day: 'numeric', month: 'short' });
};

// Comments on one hazard. With `admin`, complaints are decided here.
export default function Comments({ pin, onToast, admin = false }) {
  const id = pinId(pin), count = pin.commentCount || 0;
  const [open, setOpen] = useState(admin);
  const [list, setList] = useState(null);
  const [failed, setFailed] = useState(false);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [menu, setMenu] = useState(null); // comment whose actions are shown
  useBack(open && !admin, () => setOpen(false));
  useBack(!!menu, () => setMenu(null));

  const load = useCallback(async () => {
    try {
      setList(await api.getComments(id));
      setFailed(false);
    } catch {
      setFailed(true);
    }
  }, [id]);
  // Also when somebody else writes: the live feed changes the count
  useEffect(() => { if (open) load(); }, [open, load, count, pin.commentFlags]);

  const run = async (action, message) => {
    setBusy(true);
    try {
      const res = await action();
      if (!res.success) return onToast(res.code === 'no_contact' ? t('cm.noContact') : `⚠️ ${res.message}`);
      if (message) onToast(t(message));
      setMenu(null);
      await load();
      return true;
    } catch {
      return onToast(t('toast.notSent')); // the text stays in the box
    } finally {
      setBusy(false);
    }
  };
  const send = async e => {
    e.preventDefault();
    if (text.trim() && await run(() => api.addComment(id, text.trim()))) setText('');
  };

  const action = 'h-11 px-3 rounded-lg text-xs font-medium disabled:opacity-50';
  return (
    <section className="flex flex-col gap-2 border-t border-line pt-2" aria-label={t('cm.title')}>
      <button type="button" onClick={() => setOpen(!open)} aria-expanded={open} className="h-11 flex items-center gap-1.5 text-sm font-medium text-ink whitespace-nowrap">
        <Icon name="chat" className="text-[20px] text-ink" /> {t('cm.title')} ({list ? list.length : count})
        <Icon name={open ? 'keyboard_arrow_up' : 'keyboard_arrow_down'} className="text-[20px] text-muted ml-auto" />
      </button>
      {open && (
        <>
          <ul className="flex flex-col gap-1.5 max-h-44 overflow-y-auto">
            {list === null && <li className="text-xs text-ink2">{failed ? t('cm.offline') : t('map.loading')}</li>}
            {list && !list.length && <li className="text-xs text-ink2">{t('cm.empty')}</li>}
            {(list || []).map(c => (
              <li key={c.id} className={`rounded-xl px-3 py-2 ${c.official ? 'bg-good-soft' : c.mine ? 'bg-raised' : 'bg-raised'}`}>
                <div className="flex items-center gap-2 text-xs font-medium text-ink2">
                  <span className={c.official ? 'text-good' : ''}>{c.official ? t('cm.city') : c.mine ? t('cm.you') : t('cm.driver')} • {when(c.createdAt)}</span>
                  {admin && c.flags > 0 && <span className="text-bad">{t('cm.flags', { n: c.flags })}{c.hidden ? ` • ${t('cm.hidden')}` : ''}</span>}
                  <button type="button" aria-label={t('cm.actions')} aria-expanded={menu === c.id} onClick={() => setMenu(menu === c.id ? null : c.id)}
                    className="ml-auto -my-1 -mr-1.5 w-11 h-11 flex items-center justify-center text-muted"><Icon name="more_vert" className="text-[20px]" /></button>
                </div>
                <p className="text-sm text-ink break-words select-text">{c.text}</p>
                {menu === c.id && (
                  <div className="flex flex-wrap gap-1.5 pt-1.5">
                    {c.mine && <button type="button" disabled={busy} className={`${action} bg-[#BE2020] text-white`} onClick={() => run(() => api.deleteComment(c.id), 'cm.deleted')}>{t('cm.delete')}</button>}
                    {admin && !c.mine && <button type="button" disabled={busy} className={`${action} bg-[#BE2020] text-white`} onClick={() => run(() => api.reviewComment(c.id, 'remove'), 'cm.deleted')}>{t('cm.delete')}</button>}
                    {admin && c.flags > 0 && <button type="button" disabled={busy} className={`${action} bg-card border border-line text-ink2`} onClick={() => run(() => api.reviewComment(c.id, 'keep'), 'cm.kept')}>{t('cm.keep')}</button>}
                    {!admin && !c.mine && (
                      <>
                        <button type="button" disabled={busy} className={`${action} bg-[#BE2020] text-white`} onClick={() => run(() => api.flagComment(c.id), 'flag.thanks')}>{t('cm.report')}</button>
                        <button type="button" disabled={busy} className={`${action} bg-card border border-line text-ink2`} onClick={() => run(() => api.flagComment(c.id, true), 'cm.blocked')}>{t('cm.block')}</button>
                      </>
                    )}
                  </div>
                )}
              </li>
            ))}
          </ul>
          <form onSubmit={send} className="flex gap-2">
            <input value={text} onChange={e => setText(e.target.value)} maxLength={MAX} aria-label={t('cm.write')} placeholder={t('cm.write')} enterKeyHint="send"
              className="flex-1 min-w-0 h-11 rounded-xl border-line text-sm" />
            <button type="submit" disabled={busy || !text.trim()} aria-label={t('cm.send')} className="w-11 h-11 shrink-0 rounded-xl bg-accent text-on-accent flex items-center justify-center disabled:opacity-40"><Icon name="send" className="text-[20px]" /></button>
          </form>
          <p className="text-xs text-ink2">{t('cm.rules')}</p>
        </>
      )}
    </section>
  );
}
