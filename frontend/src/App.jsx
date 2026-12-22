import React, { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react';
import { api, getDeviceId } from './api';
import { sensorEngine } from './services/sensorEngine';
import { location } from './services/location';
import { pinStore, pinId } from './services/pinStore';
import { alerts } from './services/alerts';
import { isOwnEvent } from './utils/ownEvent';
import { isMyReport, watchedIds } from './utils/myReports';
import { distanceMeters, formatDistance } from './utils/geo';
import { setErrorScreen } from './utils/errorReporter';
import { t } from './i18n';
import HudScreen from './screens/HudScreen';
import { Icon, useService, typeName, hazardName } from './components/ui';
import { stillThere } from './services/stillThere';
import { needsOnboarding } from './components/onboardingState';
import { loadSettings, saveSettings, applySettings } from './components/settingsStore';
import {
  getLightLevel, blinkLight, startBackgroundDetection, stopBackgroundDetection,
  isBackgroundDetectionRunning, onBackgroundHazard, onNotificationTap, syncBackgroundReportKeys, updateNativeSettings
} from './utils/nativeBridge';

// Everything that is not on the first screen loads when it is opened
const MapScreen = lazy(() => import('./screens/MapScreen'));
const ReportScreen = lazy(() => import('./screens/ReportScreen'));
const SensorScreen = lazy(() => import('./screens/SensorScreen'));
const CivicScreen = lazy(() => import('./screens/CivicScreen'));
const SettingsSheet = lazy(() => import('./components/SettingsSheet'));
const LoginSheet = lazy(() => import('./components/LoginSheet'));
const Onboarding = lazy(() => import('./components/Onboarding'));
const QuickReport = lazy(() => import('./components/QuickReport'));

const TABS = [['hud', 'speed'], ['map', 'explore'], ['report', 'photo_camera'], ['sensor', 'tune'], ['civic', 'policy']];
const NEARBY_M = 500;
const isGuest = () => { try { return localStorage.getItem('roadbump_guest') === '1'; } catch { return false; } };
const setGuest = on => { try { if (on) localStorage.setItem('roadbump_guest', '1'); else localStorage.removeItem('roadbump_guest'); } catch { /* storage unavailable */ } };

function ConnectionBadge() {
  const { online, loaded, updatedAt } = useService(pinStore);
  const [dot, text] = !online ? ['bg-amber-500', updatedAt ? t('conn.saved') : t('conn.connecting')] : loaded ? ['bg-emerald-500', t('conn.live')] : ['bg-slate-400', t('conn.connecting')];
  return <span className="flex items-center gap-1.5 text-[10px] font-semibold text-slate-600"><span className={`w-2 h-2 rounded-full shrink-0 ${dot}`} /><span className="truncate">{text}</span></span>;
}

export default function App() {
  const [tab, setTab] = useState('hud');
  const [toast, setToast] = useState(null);
  const [settings, setSettings] = useState(() => { const s = loadSettings(); applySettings(s); return s; });
  const [sheet, setSheet] = useState(null); // 'settings' | 'login' | 'quick'
  const [flashing, setFlashing] = useState(false);
  const [focusedPin, setFocusedPin] = useState(null);
  const [peer, setPeer] = useState(null);
  const [user, setUser] = useState(() => api.getUser());
  const [authRequired, setAuthRequired] = useState(false);
  const [onboarding, setOnboarding] = useState(needsOnboarding);
  const [background, setBackground] = useState(false);
  const toastTimer = useRef(null);
  const settingsRef = useRef(settings);
  const isAdmin = user?.role === 'admin';
  const { pin: old } = useService(stillThere);

  const showToast = useCallback(message => {
    clearTimeout(toastTimer.current); // a new message gets its full time
    setToast(message);
    toastTimer.current = setTimeout(() => setToast(null), 3500);
  }, []);
  const openMap = useCallback(pin => { if (pin) setFocusedPin({ ...pin }); setTab('map'); }, []);
  const closeSheet = useCallback(() => setSheet(null), []);

  // Services start after the introduction, so permissions are explained before they are asked
  useEffect(() => {
    if (onboarding) return undefined;
    sensorEngine.init();
    alerts.start();
    stillThere.start();
    if (!api.getUser() && !isGuest()) setSheet('login'); // offered once, never on top of the introduction
    api.getAuthConfig().then(cfg => {
      if (!cfg?.success) return;
      setAuthRequired(!!cfg.required);
      if (!cfg.user && api.getUser()) { api.signOut(); setUser(null); } // the sign-in expired
      if (cfg.required && !cfg.user) setSheet('login');
    }).catch(() => {});
    // Installing an update or a restart of the phone stops it: carry on if it was switched on
    isBackgroundDetectionRunning().then(async on => {
      if (!on && settingsRef.current.background) on = await startBackgroundDetection(settingsRef.current).then(() => true, () => false);
      setBackground(on);
    });
    const tellNative = () => updateNativeSettings(settingsRef.current);
    tellNative();
    window.addEventListener('roadbump:watchChanged', tellNative);
    const stops = [
      () => window.removeEventListener('roadbump:watchChanged', tellNative),
      onNotificationTap(async id => {
        const pin = pinStore.state.pins.find(p => pinId(p) === id) || await api.getPin(id).catch(() => null);
        if (!pin) return showToast(t('toast.hazardGone'));
        setSheet(null);
        return openMap(pin);
      }),
      syncBackgroundReportKeys(),
      onBackgroundHazard(h => showToast(t('toast.background', { type: typeName(h.type) }))),
      pinStore.onEvent(async e => {
        const { pin } = e, here = location.state;
        if (e.type === 'hazard_comments_changed') {
          if (e.added && settingsRef.current.notify !== false && watchedIds().includes(pinId(pin)) && !(await isOwnEvent(e.source, getDeviceId()))) showToast(t('toast.comment', { type: typeName(pin.type) }));
          return;
        }
        if (!pin || !here.fix) return;
        const distance = distanceMeters(here.latitude, here.longitude, pin.latitude, pin.longitude);
        if (distance > NEARBY_M) return; // other neighbourhoods are not this driver's business
        if (e.type === 'hazard_detected' && !isMyReport(pin.id) && !(await isOwnEvent(e.source, getDeviceId()))) {
          sensorEngine.playAlertTone(pin.type, pin.severityLevel || 2);
          setPeer({ pin, distance });
        } else if (e.type === 'hazard_status_changed' && pin.status === 'verified' && pin.confirmations === 3) {
          showToast(t('toast.verified', { type: typeName(pin.type) }));
        }
      })
    ];
    return () => stops.forEach(stop => stop());
  }, [onboarding, showToast, openMap]);

  useEffect(() => {
    if (!peer) return undefined;
    const timer = setTimeout(() => setPeer(null), 12000);
    return () => clearTimeout(timer);
  }, [peer]);

  useEffect(() => {
    let flashTimer;
    const flash = ms => { setFlashing(true); clearTimeout(flashTimer); flashTimer = setTimeout(() => setFlashing(false), ms); };
    const on = {
      'roadbump:autoHazardDetected': e => {
        showToast(t(e.detail.queued ? 'toast.autoQueued' : 'toast.autoSent', { type: typeName(e.detail.type) }));
        if (!e.detail.queued && e.detail.pin) pinStore.upsert(e.detail.pin);
      },
      // During quiet hours the flash replaces the sound; otherwise only with Night flash on, in the dark
      'roadbump:flash': async e => {
        if (!['quiet-hours', 'test'].includes(e.detail?.reason) && !settingsRef.current.nightLight) return;
        if (e.detail?.reason !== 'test' && !(await getLightLevel()).lowLight) return;
        flash(1500);
        if (e.detail?.reason !== 'quiet-hours' || settingsRef.current.nightLight) blinkLight();
      },
      'roadbump:detectionIgnored': e => showToast(e.detail.gpsFix ? t('toast.tooSlow', { kmh: e.detail.gate }) : t('toast.noGpsBump')),
      'roadbump:quickReport': () => setSheet(s => s || 'quick'),
      'roadbump:queueFlushed': e => {
        showToast(e.detail.sent ? t('toast.queueSent', { n: e.detail.sent }) : t('toast.queueRejected', { n: e.detail.rejected }));
        if (e.detail.sent) pinStore.refresh();
      },
      offline: () => showToast(t('toast.offline'))
    };
    Object.entries(on).forEach(([name, fn]) => window.addEventListener(name, fn));
    return () => { clearTimeout(flashTimer); Object.entries(on).forEach(([name, fn]) => window.removeEventListener(name, fn)); };
  }, [showToast]);

  useEffect(() => { setErrorScreen(tab); }, [tab]);
  useEffect(() => { if (!onboarding) updateNativeSettings(settingsRef.current); }, [user, onboarding]);

  const updateSettings = next => {
    settingsRef.current = next;
    setSettings(next);
    saveSettings(next);
    updateNativeSettings(next);
  };
  const toggleNightFlash = () => {
    updateSettings({ ...settings, nightLight: !settings.nightLight });
    showToast(t(settings.nightLight ? 'toast.flashOff' : 'toast.flashOn'));
  };
  const answerOld = async vote => {
    stillThere.close();
    try {
      const res = await api.submitFeedback(pinId(old), vote, location.state);
      if (res.success) pinStore.upsert(res.data);
      showToast(res.success ? t(vote === 'confirm' ? 'vote.thanksYes' : 'vote.thanksNo') : res.code === 'too_far' ? t('vote.tooFar') : res.code === 'already_voted' ? t('vote.already') : `⚠️ ${res.message}`);
    } catch {
      showToast(t('toast.notSent'));
    }
  };
  const toggleBackground = async () => {
    try {
      if (background) await stopBackgroundDetection(); else await startBackgroundDetection(settings);
      setBackground(!background);
      updateSettings({ ...settingsRef.current, background: !background });
      showToast(t(background ? 'toast.bgOff' : 'toast.bgOn'));
    } catch (e) {
      showToast(`⚠️ ${e.message || e}`);
    }
  };

  if (onboarding) return <Suspense fallback={null}><Onboarding onDone={() => setOnboarding(false)} /></Suspense>;

  return (
    <div className="flex flex-col min-h-screen bg-[#EEF2F7] text-[#243248] antialiased select-none">
      <header className="fixed top-0 w-full z-50 bg-[#EEF2F7] header-safe pb-1 shadow-[0_4px_16px_rgba(160,175,195,0.25)] border-b border-white/60">
        <div className="h-16 px-3 flex items-center justify-between gap-2 max-w-lg mx-auto">
          <div className="flex items-center gap-2 min-w-0 flex-1">
            <div className="w-12 h-12 rounded-2xl flex items-center justify-center shrink-0 border border-white" style={{ background: 'linear-gradient(45deg, #FBBF24, #F97316)' }}>
              <Icon name="minor_crash" className="text-white text-[24px]" />
            </div>
            <div className="min-w-0 flex flex-col gap-1">
              <span className="text-[17px] font-extrabold tracking-tight text-[#1E293B] leading-none whitespace-nowrap">RoadBump</span>
              <ConnectionBadge key={settings.lang} />
            </div>
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            <button type="button" onClick={toggleNightFlash} aria-label={t('settings.nightFlash')} aria-pressed={settings.nightLight}
              className={`w-12 h-12 flex items-center justify-center rounded-2xl clay-pill active:scale-95 transition-transform ${settings.nightLight ? 'bg-amber-400 text-amber-950' : 'bg-[#EEF2F7] text-slate-600'}`}>
              <Icon name={settings.nightLight ? 'flash_on' : 'flash_off'} className="text-[20px]" />
            </button>
            <button type="button" onClick={() => setSheet(user ? 'settings' : 'login')} aria-label={user ? user.phoneMasked : t('settings.signIn')}
              className={`w-12 h-12 rounded-2xl clay-pill flex flex-col items-center justify-center active:scale-95 transition-transform ${user ? 'bg-emerald-600 text-white' : 'bg-white text-slate-700'}`}>
              <Icon name={user ? 'verified_user' : 'login'} className="text-[16px] leading-none" />
              <span className="text-[10px] font-extrabold leading-none mt-0.5">{t(user ? 'header.me' : 'header.login')}</span>
            </button>
            <button type="button" onClick={() => setSheet('settings')} aria-label={t('settings.title')}
              className="w-12 h-12 rounded-2xl bg-[#2563EB] clay-pill flex items-center justify-center text-white active:scale-95 transition-transform">
              <Icon name="settings" className="text-[20px]" />
            </button>
          </div>
        </div>
      </header>

      <main key={settings.lang} className="flex-1 w-full max-w-lg mx-auto">
        <Suspense fallback={null}>
          {tab === 'hud' && <HudScreen onToast={showToast} onNavigateMap={openMap} onQuickReport={() => setSheet('quick')} />}
          {tab === 'map' && <MapScreen onToast={showToast} focusedPin={focusedPin} onReport={() => setTab('report')} />}
          {tab === 'report' && <ReportScreen onToast={showToast} onViewOnMap={openMap} />}
          {tab === 'sensor' && <SensorScreen onToast={showToast} settings={settings} onSettingsChange={updateSettings} />}
          {tab === 'civic' && isAdmin && <CivicScreen onToast={showToast} onNavigateToMap={openMap} />}
        </Suspense>
      </main>

      {peer && (
        <div role="alert" className="fixed below-header-safe left-4 right-4 z-50 max-w-md mx-auto rounded-3xl p-4 bg-[#C2410C] text-white shadow-xl border-2 border-white flex flex-col gap-3">
          <div className="flex items-center gap-3">
            <Icon name="crisis_alert" className="text-[28px]" />
            <div className="flex-1 min-w-0">
              <p className="text-xs font-bold text-orange-100">{t('peer.title', { d: formatDistance(peer.distance) })}</p>
              <p className="text-base font-extrabold">{hazardName(peer.pin)}{peer.pin.severity ? ` • ${t(`sev.${peer.pin.severity}`)}` : ''}</p>
            </div>
          </div>
          <div className="flex gap-2">
            <button type="button" onClick={() => { openMap(peer.pin); setPeer(null); }} className="flex-1 h-11 rounded-2xl bg-white text-[#C2410C] font-extrabold text-sm">{t('hud.viewMap')}</button>
            <button type="button" onClick={() => setPeer(null)} className="h-11 px-4 rounded-2xl bg-white/20 font-bold text-sm">{t('peer.dismiss')}</button>
          </div>
        </div>
      )}
      {old && !peer && (
        <div role="alertdialog" aria-labelledby="old-title" className="fixed below-header-safe left-4 right-4 z-50 max-w-md mx-auto rounded-3xl p-4 bg-white shadow-xl border border-slate-200 flex flex-col gap-3">
          <div className="flex items-start gap-2">
            <div className="flex-1 min-w-0">
              <p id="old-title" className="text-base font-extrabold text-slate-900">{t('stale.ask', { type: typeName(old.type).toLowerCase() })}</p>
              <p className="text-xs text-slate-600">{t('stale.why')}</p>
            </div>
            <button type="button" aria-label={t('a11y.close')} onClick={() => stillThere.close()} className="w-9 h-9 shrink-0 flex items-center justify-center text-slate-500"><Icon name="close" className="text-[20px]" /></button>
          </div>
          <div className="grid grid-cols-2 gap-2">
            <button type="button" onClick={() => answerOld('confirm')} className="h-12 rounded-2xl bg-[#1A73E8] text-white font-extrabold text-sm">{t('map.stillThere')}</button>
            <button type="button" onClick={() => answerOld('reject')} className="h-12 rounded-2xl bg-slate-100 text-slate-700 font-extrabold text-sm">{t('map.notThere')}</button>
          </div>
        </div>
      )}
      {flashing && <div aria-hidden="true" className="fixed inset-0 z-[250] pointer-events-none bg-amber-300 animate-[rbflash_0.5s_steps(2)_infinite]" />}
      {toast && (
        <div role="status" aria-live="polite" className="fixed below-header-safe left-4 right-4 z-[320] max-w-sm mx-auto rounded-2xl p-3.5 bg-white flex items-center gap-3 shadow-xl border border-slate-100">
          <span className="w-8 h-8 rounded-xl bg-orange-500 text-white flex items-center justify-center shrink-0"><Icon name="info" className="text-[18px]" /></span>
          <span className="text-xs font-bold text-slate-800 leading-tight">{toast}</span>
        </div>
      )}

      <nav aria-label="Main" className="fixed bottom-0 w-full z-50 pb-safe bg-[#EEF2F7] shadow-[0_-8px_24px_rgba(160,175,195,0.35)] border-t border-white/70">
        <div className="flex items-center justify-around h-16 px-2 max-w-lg mx-auto">
          {TABS.filter(([id]) => id !== 'civic' || isAdmin).map(([id, icon]) => (
            <button key={id} type="button" onClick={() => setTab(id)} aria-current={tab === id ? 'page' : undefined}
              className={`flex flex-col items-center justify-center gap-1 min-w-[58px] h-12 rounded-2xl active:scale-95 transition-transform ${tab === id ? 'clay-pill text-[#C2410C] font-extrabold' : 'text-slate-600 font-bold'}`}>
              <Icon name={icon} className="text-[22px]" />
              <span className="text-[10px] tracking-tight">{t(`nav.${id}`)}</span>
            </button>
          ))}
        </div>
      </nav>

      <Suspense fallback={null}>
        {sheet === 'quick' && <QuickReport onClose={closeSheet} onToast={showToast} />}
        {sheet === 'login' && (
          <LoginSheet required={authRequired} onToast={showToast} onClose={() => { setGuest(true); closeSheet(); }}
            onSignedIn={u => { setGuest(false); setUser(u); closeSheet(); showToast(t('toast.signedIn', { phone: u.phoneMasked })); }} />
        )}
        {sheet === 'settings' && (
          <SettingsSheet onClose={closeSheet} onToast={showToast} authUser={user} onSignIn={() => setSheet('login')}
            onSignedOut={() => { setUser(null); if (tab === 'civic') setTab('hud'); setSheet(authRequired ? 'login' : null); }}
            settings={settings} onSettingsChange={updateSettings} bgDetection={background} onToggleBackground={toggleBackground} />
        )}
      </Suspense>
    </div>
  );
}
