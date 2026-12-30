import React, { useEffect, useState } from 'react';
import { api } from '../api';
import { tripRecorder } from '../services/tripRecorder';
import { isNative, openAppSettings, checkPermissions, requestPermissions, testNotification } from '../utils/nativeBridge';
import { resetOnboarding } from './onboardingState';
import { getCacheStats, clearTileCache } from '../utils/tileCache';
import { t, LANGUAGES } from '../i18n';
import { useBack } from '../utils/back';

const APP_VERSION = import.meta.env.VITE_APP_VERSION || '1.6.0';
function Row({ icon, title, subtitle, children, onClick, danger }) {
  const Tag = onClick ? 'button' : 'div';
  return (
    <Tag type={onClick ? 'button' : undefined} onClick={onClick}
      className="w-full flex items-center gap-3 px-4 py-3 text-left border-b border-line last:border-0 active:bg-raised">
      <span aria-hidden="true" className={`material-symbols-outlined text-[20px] ${danger ? 'text-bad' : 'text-muted'}`}>{icon}</span>
      <span className="flex-1 min-w-0">
        <span className={`block text-sm font-medium ${danger ? 'text-bad' : 'text-ink'}`}>{title}</span>
        {subtitle && <span className="block text-xs text-muted">{subtitle}</span>}
      </span>
      {children}
    </Tag>
  );
}

function Toggle({ on, onChange, label, disabled }) {
  return (
    <button type="button" role="switch" aria-checked={on} aria-label={label} disabled={disabled}
      onClick={e => { e.stopPropagation(); onChange(!on); }}
      className={`w-11 h-6 rounded-full p-0.5 shrink-0 transition-colors disabled:opacity-40 ${on ? 'bg-ink' : 'bg-muted/50'}`}>
      <span className={`block w-5 h-5 rounded-full bg-card transition-[transform,background-color] ${on ? 'translate-x-5' : ''}`} />
    </button>
  );
}

export default function SettingsSheet({
  onClose, onToast, authUser, onSignIn, onSignedOut,
  settings, onSettingsChange, bgDetection, onToggleBackground
}) {
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [confirmLogs, setConfirmLogs] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [devTaps, setDevTaps] = useState(0);
  const [host, setHost] = useState(api.getBaseUrl());
  useBack(true, onClose);
  useBack(confirmLogs, () => { if (!deleting) setConfirmLogs(false); });
  useBack(confirmDelete, () => { if (!deleting) setConfirmDelete(false); });
  const showDev = devTaps >= 7 || import.meta.env.DEV;
  const [tiles, setTiles] = useState(null);
  useEffect(() => { getCacheStats().then(setTiles); }, []);

  const [canNotify, setCanNotify] = useState(true);
  useEffect(() => {
    const check = () => { if (document.visibilityState === 'visible') checkPermissions().then(p => setCanNotify(p.notifications === 'granted')); };
    check();
    document.addEventListener('visibilitychange', check); // back from Android's settings
    return () => document.removeEventListener('visibilitychange', check);
  }, []);
  const allowNotices = async () => {
    const before = await checkPermissions();
    const ok = (await requestPermissions(['notifications'])).notifications === 'granted';
    setCanNotify(ok);
    if (!ok && before.notifications === 'denied') openAppSettings(); // Android no longer asks
    return ok;
  };
  const toggleNotify = async on => {
    if (on) await allowNotices();
    update({ notify: on });
  };
  const tryNotice = async () => {
    if (!canNotify && !(await allowNotices())) return;
    if (!(await testNotification())) onToast(t('notice.off'));
  };

  const update = patch => onSettingsChange({ ...settings, ...patch });

  const privacyUrl = (() => {
    try { return new URL('/privacy', api.getBaseUrl()).toString(); } catch { return null; }
  })();

  const deleteLogs = async () => {
    setDeleting(true);
    try {
      await tripRecorder.deleteAll();
      onToast(t('logs.deleted'));
    } catch {
      onToast(t('logs.failed'));
    } finally {
      setDeleting(false);
      setConfirmLogs(false);
    }
  };

  const deleteAccount = async () => {
    setDeleting(true);
    try {
      await tripRecorder.deleteAll(); // also logs made before signing in, and the one being recorded
      const res = await api.deleteAccount();
      if (!res.success) throw new Error(res.message || 'Could not delete account');
      api.signOut();
      onSignedOut();
      onToast(t('settings.delDone'));
      onClose();
    } catch (e) {
      onToast(`⚠️ ${e.message}`);
    } finally {
      setDeleting(false);
      setConfirmDelete(false);
    }
  };

  return (
    <div className="fixed inset-0 z-[300] bg-black/40 flex items-end sm:items-center justify-center" role="dialog" aria-modal="true" aria-labelledby="settings-title" onClick={onClose}>
      <div className="w-full max-w-md max-h-[88vh] overflow-y-auto bg-page rounded-t-2xl sm:rounded-2xl pb-safe" onClick={e => e.stopPropagation()}>
        <div className="sticky top-0 bg-page px-5 pt-4 pb-2 flex items-center justify-between z-10">
          <h2 id="settings-title" className="text-lg font-semibold text-ink">{t('settings.title')}</h2>
          <button type="button" aria-label={t('a11y.close')} onClick={onClose} className="w-11 h-11 rounded-xl flex items-center justify-center text-ink2">
            <span aria-hidden="true" className="material-symbols-outlined text-[20px]">close</span>
          </button>
        </div>

        <div className="px-4 pb-4 flex flex-col gap-4">
          <section>
            <h3 className="px-1 pb-2 text-sm font-medium text-muted">{t('settings.account')}</h3>
            <div className="card overflow-hidden">
              {authUser ? (
                <>
                  <Row icon="verified_user" title={authUser.phoneMasked} subtitle={t(authUser.role === 'admin' ? 'settings.admin' : 'settings.signedIn')} />
                  <Row icon="logout" title={t('settings.signOut')} onClick={() => { api.signOut(); onSignedOut(); onToast(t('toast.signedOut')); }} />
                  <Row icon="delete_forever" title={t('settings.delete')} subtitle={t('settings.deleteHint')} danger onClick={() => setConfirmDelete(true)} />
                </>
              ) : (
                <Row icon="login" title={t('settings.signIn')} subtitle={t('settings.signInHint')} onClick={onSignIn} />
              )}
              <Row icon="route" title={t('logs.delete')} subtitle={t('logs.deleteHint')} danger onClick={() => setConfirmLogs(true)} />
            </div>
          </section>

          <section>
            <h3 className="px-1 pb-2 text-sm font-medium text-muted">{t('settings.language')}</h3>
            <div className="card p-2 grid grid-cols-3 gap-2" role="radiogroup" aria-label={t('settings.language')}>
              {LANGUAGES.map(l => (
                <button key={l.id} type="button" role="radio" aria-checked={settings.lang === l.id} lang={l.id}
                  onClick={() => update({ lang: l.id })}
                  className={`h-11 rounded-xl text-sm font-medium ${settings.lang === l.id ? 'bg-ink text-page' : 'bg-raised text-ink2'}`}>
                  {l.label}
                </button>
              ))}
            </div>
          </section>

          <section>
            <h3 className="px-1 pb-2 text-sm font-medium text-muted">{t('theme.title')}</h3>
            <div className="card p-2 grid grid-cols-3 gap-2" role="radiogroup" aria-label={t('theme.title')}>
              {['auto', 'light', 'dark'].map(id => (
                <button key={id} type="button" role="radio" aria-checked={settings.theme === id} onClick={() => update({ theme: id })}
                  className={`min-h-[44px] px-1 rounded-xl text-sm font-medium ${settings.theme === id ? 'bg-ink text-page' : 'bg-raised text-ink2'}`}>
                  {t(`theme.${id}`)}
                </button>
              ))}
            </div>
          </section>

          <section>
            <h3 className="px-1 pb-2 text-sm font-medium text-muted">{t('settings.alerts')}</h3>
            <div className="card overflow-hidden">
              <Row icon="record_voice_over" title={t('settings.voice')} subtitle={t('settings.voiceExample')}>
                <Toggle label={t('settings.voice')} on={settings.voiceAlerts} onChange={v => update({ voiceAlerts: v })} />
              </Row>
              <Row icon="notifications" title={t('notice.title')} subtitle={t(!isNative() ? 'settings.androidOnly' : settings.notify !== false && !canNotify ? 'notice.blocked' : 'notice.hint')}>
                <Toggle label={t('notice.title')} on={isNative() && settings.notify !== false && canNotify} onChange={toggleNotify} disabled={!isNative()} />
              </Row>
              {isNative() && settings.notify !== false && <Row icon="notifications_active" title={t('notice.try')} onClick={tryNotice} />}
              <Row icon="flash_on" title={t('settings.nightFlash')} subtitle={t('settings.nightFlashHint')}>
                <Toggle label={t('settings.nightFlash')} on={settings.nightLight} onChange={v => update({ nightLight: v })} />
              </Row>
              <Row icon="bedtime" title={t('settings.quiet')} subtitle={t('settings.quietPick')}>
                <select aria-label={t('settings.quiet')} value={settings.quiet || '22-5'}
                  onChange={e => update({ quiet: e.target.value })}
                  className="rounded-xl border-line text-sm py-1.5 pl-2 pr-7">
                  <option value="off">{t('settings.quietOff')}</option>
                  <option value="21-6">9 PM – 6 AM</option>
                  <option value="22-5">10 PM – 5 AM</option>
                  <option value="23-6">11 PM – 6 AM</option>
                </select>
              </Row>
            </div>
          </section>

          <section>
            <h3 className="px-1 pb-2 text-sm font-medium text-muted">{t('settings.detection')}</h3>
            <div className="card overflow-hidden">
              <Row icon="speed" title={t('settings.speed')} subtitle={t('settings.speedHint')}>
                <select aria-label={t('settings.speed')} value={settings.speedGateKmH}
                  onChange={e => update({ speedGateKmH: Number(e.target.value) })}
                  className="rounded-xl border-line text-sm py-1.5 pl-2 pr-7">
                  {[10, 15, 20, 30].map(v => <option key={v} value={v}>{v} km/h</option>)}
                </select>
              </Row>
              <Row icon="satellite_alt" title={t('settings.background')}
                subtitle={t(isNative() ? 'settings.backgroundNew' : 'settings.androidOnly')}>
                <Toggle label={t('settings.background')} on={bgDetection} onChange={onToggleBackground} disabled={!isNative()} />
              </Row>
            </div>
          </section>

          <section>
            <h3 className="px-1 pb-2 text-sm font-medium text-muted">{t('settings.offline')}</h3>
            <div className="card overflow-hidden">
              <Row icon="map" title={t('settings.tiles')}
                subtitle={tiles ? t('settings.tilesInfo', { n: tiles.tiles, max: tiles.maxTiles }) : t('settings.checking')} />
              <Row icon="delete_sweep" title={t('settings.clearTiles')} onClick={async () => { await clearTileCache(); setTiles(await getCacheStats()); onToast(t('toast.cleared')); }} />
            </div>
          </section>

          <section>
            <h3 className="px-1 pb-2 text-sm font-medium text-muted">{t('settings.about')}</h3>
            <div className="card overflow-hidden">
              {privacyUrl && <Row icon="policy" title={t('settings.privacy')} onClick={() => window.open(privacyUrl, '_blank')} />}
              <Row icon="bug_report" title={t('settings.crash')} subtitle={t('settings.crashHint')}>
                <Toggle label={t('settings.crash')} on={settings.crashReports !== false} onChange={v => update({ crashReports: v })} />
              </Row>
              {isNative() && <Row icon="settings" title={t('settings.permissions')} subtitle={t('settings.permList')} onClick={openAppSettings} />}
              <Row icon="school" title={t('settings.intro')} onClick={() => { resetOnboarding(); window.location.reload(); }} />
              <Row icon="info" title={t('settings.version')} subtitle={`RoadBump ${APP_VERSION}`} onClick={() => setDevTaps(n => n + 1)} />
            </div>
          </section>

          {showDev && (
            <section>
              <h3 className="px-1 pb-2 text-sm font-medium text-muted">Developer</h3>
              <div className="card p-4 flex flex-col gap-2">
                <label htmlFor="dev-host" className="text-xs font-medium text-ink2">Server URL</label>
                <input id="dev-host" value={host} onChange={e => setHost(e.target.value)} className="rounded-xl border-line text-xs" />
                <div className="flex gap-2">
                  <button type="button" className="flex-1 h-11 rounded-xl bg-accent text-on-accent text-xs font-medium"
                    onClick={() => { api.setCustomHost(host); onToast('Server URL saved'); }}>Save</button>
                  <button type="button" className="h-11 px-3 rounded-xl bg-raised text-xs font-medium text-ink2"
                    onClick={() => { api.setCustomHost(''); setHost(api.getBaseUrl()); onToast('Server URL reset'); }}>Reset</button>
                </div>
              </div>
            </section>
          )}
        </div>
      </div>

      {confirmLogs && (
        <div className="fixed inset-0 z-[310] bg-black/50 flex items-center justify-center p-6" onClick={e => { e.stopPropagation(); setConfirmLogs(false); }}>
          <div className="card p-6 max-w-sm w-full flex flex-col gap-3" role="alertdialog" aria-labelledby="logs-title" onClick={e => e.stopPropagation()}>
            <h3 id="logs-title" className="text-lg font-semibold text-ink">{t('logs.confirm')}</h3>
            <p className="text-sm text-ink2">{t('logs.confirmBody')}</p>
            <div className="flex gap-2 pt-2">
              <button type="button" className="flex-1 h-11 rounded-xl bg-raised font-semibold text-ink2" onClick={() => setConfirmLogs(false)}>{t('map.cancel')}</button>
              <button type="button" disabled={deleting} className="flex-1 h-11 rounded-xl bg-[#BE2020] font-semibold text-white disabled:opacity-60" onClick={deleteLogs}>{t('mine.yes')}</button>
            </div>
          </div>
        </div>
      )}

      {confirmDelete && (
        <div className="fixed inset-0 z-[310] bg-black/50 flex items-center justify-center p-6" onClick={e => { e.stopPropagation(); setConfirmDelete(false); }}>
          <div className="card p-6 max-w-sm w-full flex flex-col gap-3" role="alertdialog" aria-labelledby="del-title" onClick={e => e.stopPropagation()}>
            <h3 id="del-title" className="text-lg font-semibold text-ink">{t('settings.delTitle')}</h3>
            <p className="text-sm text-ink2">
              {t('settings.delBody')}
            </p>
            <div className="flex gap-2 pt-2">
              <button type="button" className="flex-1 h-11 rounded-xl bg-raised font-semibold text-ink2" onClick={() => setConfirmDelete(false)}>{t('map.cancel')}</button>
              <button type="button" disabled={deleting} className="flex-1 h-11 rounded-xl bg-[#BE2020] font-semibold text-white disabled:opacity-60" onClick={deleteAccount}>
                {deleting ? t('settings.deleting') : t('mine.yes')}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
