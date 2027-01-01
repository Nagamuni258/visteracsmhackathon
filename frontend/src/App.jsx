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
import { useBack, openTab } from './utils/back';
import { theme } from './utils/theme';
import { t } from './i18n';
import HudScreen from './screens/HudScreen';
import { Icon, useService, typeName, hazardName, TYPE_ICON } from './components/ui';
import { stillThere } from './services/stillThere';
import { needsOnboarding } from './components/onboardingState';
import { loadSettings, saveSettings, applySettings } from './components/settingsStore';
import {
  getLightLevel, blinkLight, startBackgroundDetection, stopBackgroundDetection,
  forgetGoogleAccount, isBackgroundDetectionRunning, onBackgroundHazard, onNotificationTap, syncBackgroundReportKeys, updateNativeSettings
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
  const [dot, text] = !online ? ['bg-warn', updatedAt ? t('conn.saved') : t('conn.connecting')] : loaded ? ['bg-good', t('conn.live')] : ['bg-muted', t('conn.connecting')];
  return <span className="flex items-center gap-1.5 text-xs text-muted"><span className={`w-1.5 h-1.5 rounded-full shrink-0 ${dot}`} /><span className="truncate">{text}</span></span>;
}

export default function App() {
  const [visited, setVisited] = useState(['hud']); // the open tab is the last one
  const tab = visited[visited.length - 1];
  const setTab = useCallback(next => setVisited(v => openTab(v, next)), []);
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
  const openMap = useCallback(pin => { if (pin) setFocusedPin({ ...pin }); setTab('map'); }, [setTab]);
  const closeSheet = useCallback(() => setSheet(null), []);
  useBack(visited.length > 1, () => setVisited(v => v.slice(0, -1)), true);
  useBack(!!old && !peer, () => stillThere.close());
  useBack(!!peer, () => setPeer(null));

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
  const toggleTheme = () => updateSettings({ ...settings, theme: theme.state.dark ? 'light' : 'dark' });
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
    <div className="flex flex-col min-h-screen bg-page text-ink antialiased select-none">
      <header className="fixed top-0 w-full z-50 bg-page header-safe border-b border-line">
        <div className="h-14 pl-4 pr-2 flex items-center gap-1 max-w-lg mx-auto">
          <span className="w-8 h-8 rounded-lg bg-accent text-on-accent flex items-center justify-center shrink-0"><Icon name="minor_crash" /></span>
          <div className="min-w-0 flex-1 pl-2">
            <span className="block text-base font-semibold leading-5 whitespace-nowrap">RoadBump</span>
            <ConnectionBadge key={settings.lang} />
          </div>
          <button type="button" onClick={toggleNightFlash} aria-label={t('settings.nightFlash')} aria-pressed={settings.nightLight}
            className={`w-11 h-11 flex items-center justify-center rounded-xl transition-colors ${settings.nightLight ? 'bg-raised text-ink' : 'text-muted'}`}>
            <Icon name={settings.nightLight ? 'flash_on' : 'flash_off'} />
          </button>
          <button type="button" onClick={() => setSheet(user ? 'settings' : 'login')} aria-label={user ? user.phoneMasked : t('settings.signIn')}
            className="h-11 px-3 rounded-xl text-sm font-medium text-ink2 flex items-center gap-1.5">
            {user && <Icon name="verified_user" className="text-good" />}{t(user ? 'header.me' : 'header.login')}
          </button>
          <button type="button" onClick={() => setSheet('settings')} aria-label={t('settings.title')} className="w-11 h-11 rounded-xl flex items-center justify-center text-ink2">
            <Icon name="settings" />
          </button>
        </div>
      </header>

      <main key={settings.lang} className="flex-1 w-full max-w-lg mx-auto">
        <Suspense fallback={null}>
          {tab === 'hud' && <HudScreen onToast={showToast} onNavigateMap={openMap} onQuickReport={() => setSheet('quick')} onToggleTheme={toggleTheme} />}
          {tab === 'map' && <MapScreen onToast={showToast} focusedPin={focusedPin} onReport={() => setTab('report')} />}
          {tab === 'report' && <ReportScreen onToast={showToast} onViewOnMap={openMap} />}
          {tab === 'sensor' && <SensorScreen onToast={showToast} settings={settings} onSettingsChange={updateSettings} />}
          {tab === 'civic' && isAdmin && <CivicScreen onToast={showToast} onNavigateToMap={openMap} />}
        </Suspense>
      </main>

      {peer && (
        <div role="alert" className="rise sign fixed below-header-safe left-4 right-4 z-50 max-w-md mx-auto p-4 flex flex-col gap-3">
          <div className="flex items-center gap-3">
            <Icon name={TYPE_ICON[peer.pin.type] || 'warning'} className="text-[32px]" />
            <div className="flex-1 min-w-0">
              <p className="text-sm">{t('peer.title', { d: formatDistance(peer.distance) })}</p>
              <p className="text-lg font-semibold">{hazardName(peer.pin)}{peer.pin.severity ? `, ${t(`sev.${peer.pin.severity}`)}` : ''}</p>
            </div>
          </div>
          <div className="grid grid-cols-2 gap-2">
            <button type="button" onClick={() => { openMap(peer.pin); setPeer(null); }} className="btn sign-btn">{t('hud.viewMap')}</button>
            <button type="button" onClick={() => setPeer(null)} className="btn">{t('peer.dismiss')}</button>
          </div>
        </div>
      )}
      {old && !peer && (
        <div role="alertdialog" aria-labelledby="old-title" className="rise card fixed below-header-safe left-4 right-4 z-50 max-w-md mx-auto p-4 flex flex-col gap-3">
          <div className="flex items-start gap-2">
            <div className="flex-1 min-w-0">
              <p id="old-title" className="text-base font-semibold text-ink">{t('stale.ask', { type: typeName(old.type).toLowerCase() })}</p>
              <p className="text-xs text-ink2">{t('stale.why')}</p>
            </div>
            <button type="button" aria-label={t('a11y.close')} onClick={() => stillThere.close()} className="w-11 h-11 shrink-0 flex items-center justify-center text-muted"><Icon name="close" className="text-[20px]" /></button>
          </div>
          <div className="grid grid-cols-2 gap-2">
            <button type="button" onClick={() => answerOld('confirm')} className="btn btn-primary">{t('map.stillThere')}</button>
            <button type="button" onClick={() => answerOld('reject')} className="btn btn-quiet">{t('map.notThere')}</button>
          </div>
        </div>
      )}
      {flashing && <div aria-hidden="true" className="fixed inset-0 z-[250] pointer-events-none bg-[#FFC700] animate-[rbflash_0.5s_steps(2)_infinite]" />}
      {toast && (
        <div role="status" aria-live="polite" className="rise fixed below-header-safe left-4 right-4 z-[320] max-w-sm mx-auto rounded-xl px-4 py-3 bg-[#171715] text-[#F0F0EC] border border-[#3A3A38] text-sm font-medium">{toast.replace(/^⚠️ /, '')}</div>
      )}

      <nav aria-label="Main" className="fixed bottom-0 w-full z-50 pb-safe bg-page border-t border-line">
        <div className="flex items-stretch h-16 px-2 max-w-lg mx-auto">
          {TABS.filter(([id]) => id !== 'civic' || isAdmin).map(([id, icon]) => (
            <button key={id} type="button" onClick={() => setTab(id)} aria-current={tab === id ? 'page' : undefined}
              className={`flex-1 min-w-0 flex flex-col items-center justify-center gap-1 text-xs ${tab === id ? 'text-ink font-semibold' : 'text-muted'}`}>
              <span className={`h-7 w-14 rounded-lg flex items-center justify-center transition-colors ${tab === id ? 'bg-accent text-on-accent' : ''}`}><Icon name={icon} /></span>
              <span className="truncate max-w-full">{t(`nav.${id}`)}</span>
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
            onSignedOut={() => { forgetGoogleAccount(); setUser(null); if (tab === 'civic') setTab('hud'); setSheet(authRequired ? 'login' : null); }}
            settings={settings} onSettingsChange={updateSettings} bgDetection={background} onToggleBackground={toggleBackground} />
        )}
      </Suspense>
    </div>
  );
}
