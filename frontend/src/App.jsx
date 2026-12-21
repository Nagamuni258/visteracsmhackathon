import React, { useState, useEffect, useRef, useCallback } from 'react';
import { api, getDeviceId } from './api';
import { sensorEngine } from './services/sensorEngine';
import { isOwnEvent } from './utils/ownEvent';
import HudScreen from './screens/HudScreen';
import MapScreen from './screens/MapScreen';
import ReportScreen from './screens/ReportScreen';
import SensorScreen from './screens/SensorScreen';
import CivicScreen from './screens/CivicScreen';
import LoginSheet from './components/LoginSheet';
import Onboarding, { needsOnboarding } from './components/Onboarding';
import { t } from './i18n';
import { setErrorScreen } from './utils/errorReporter';
import SettingsSheet, { loadSettings, saveSettings, applySettings } from './components/SettingsSheet';
import {
  getLightLevel, startBackgroundDetection, stopBackgroundDetection,
  isBackgroundDetectionRunning, onBackgroundHazard, syncBackgroundReportKeys
} from './utils/nativeBridge';

export default function App() {
  const [activeTab, setActiveTab] = useState('hud'); // 'hud', 'map', 'report', 'sensor', 'civic'
  const [toastMessage, setToastMessage] = useState(null);
  const [settings, setSettings] = useState(() => { const st = loadSettings(); applySettings(st); return st; });
  const [nightFlashActive, setNightFlashActive] = useState(settings.nightFlash);
  const [emergencyAlertActive, setEmergencyAlertActive] = useState(false);
  const [showSettings, setShowSettings] = useState(false);
  const [newCivicTicket, setNewCivicTicket] = useState(null);
  const [focusedMapPin, setFocusedMapPin] = useState(null);
  const [peerHazardAlert, setPeerHazardAlert] = useState(null);
  const showToast = useCallback((msg) => {
    setToastMessage(msg);
    setTimeout(() => setToastMessage(null), 3500);
  }, []);

  const [authUser, setAuthUser] = useState(api.getUser());
  const [authRequired, setAuthRequired] = useState(false);
  // Show sign-in on launch unless signed in or the user chose "continue as guest"
  const [showOnboarding, setShowOnboarding] = useState(needsOnboarding);
  const wantsLogin = () => { try { return !api.getUser() && localStorage.getItem('roadbump_guest') !== '1'; } catch { return true; } };
  // Sign-in is offered after onboarding, never on top of it
  const [showLogin, setShowLogin] = useState(() => !needsOnboarding() && wantsLogin());
  const [bgDetection, setBgDetection] = useState(false);

  useEffect(() => {
    isBackgroundDetectionRunning().then(setBgDetection);
    return onBackgroundHazard((h) => {
      showToast(`🛰️ Background detection: ${h.type} (${Math.round(h.confidence * 100)}%) reported`);
    });
  }, [showToast]);

  useEffect(() => syncBackgroundReportKeys(), []);

  const toggleBackgroundDetection = async () => {
    try {
      if (bgDetection) {
        await stopBackgroundDetection();
        setBgDetection(false);
        showToast('Background detection stopped');
      } else {
        await startBackgroundDetection();
        setBgDetection(true);
        showToast('🛰️ Background detection on: keeps watching with the screen off (above 10 km/h)');
      }
    } catch (e) {
      showToast(`⚠️ ${e.message || e}`);
    }
  };

  // Ask the server whether sign-in is mandatory (REQUIRE_AUTH=true)
  useEffect(() => {
    api.getAuthConfig()
      .then(cfg => {
        if (!cfg || !cfg.success) return;
        setAuthRequired(!!cfg.required);
        if (!cfg.user && api.getUser()) { api.signOut(); setAuthUser(null); } // token expired / server secret changed
        if (cfg.required && !cfg.user) setShowLogin(true);
      })
      .catch(() => {});
  }, []);

  const nightFlashActiveRef = useRef(nightFlashActive);
  nightFlashActiveRef.current = nightFlashActive;


  const handleReportToCivic = (ticket) => {
    setNewCivicTicket(ticket);
    setActiveTab('civic');
    showToast('🏛️ Converted to Civic Work Order! Switched to Civic Control Center.');
  };

  const handleApproveAndNavigateToMap = (pin) => {
    setFocusedMapPin(pin);
    setActiveTab('map');
    const lat = Number(pin?.latitude || 17.440081).toFixed(4);
    const lng = Number(pin?.longitude || 78.348915).toFixed(4);
    showToast(`📍 Live Pin placed at exact location: [${lat}°, ${lng}°]!`);
  };

  useEffect(() => {
    sensorEngine.init();

    // ⚡ Real-Time Multi-Device Peer Listener (Phone 1 detects -> Phone 2 alerts & maps)
    const unsubscribeEvents = api.subscribeToEvents(async (event) => {
      if (event.type === 'hazard_detected' && event.pin && !(await isOwnEvent(event.source, getDeviceId()))) {
        const pin = event.pin;
        const impact = event.impact || {};

        // 1. Play alert sound
        sensorEngine.playAlertTone('pothole');

        // 2. Set active alert card
        setPeerHazardAlert({
          pin,
          impact,
          timeStr: new Date().toLocaleTimeString()
        });

      }

      if (event.type === 'hazard_status_changed' && event.pin) {
        if (event.pin.status === 'verified') showToast(`✅ Community verified a ${event.pin.type} (${event.pin.confirmations} confirmations)`);
        if (event.pin.status === 'flagged') showToast(`🚩 Community flagged a ${event.pin.type} as disputed`);
      }

      if (event.type === 'hazard_approved' && event.pin) {
        showToast(`✅ A ${event.pin.type} was approved by the city`);
      }
    });

    const onAutoHazard = (e) => {
      showToast(`📍 ${e.detail.type || 'Hazard'} reported (${e.detail.severity || 'unrated'}) — others can now confirm it`);
      if (nightFlashActiveRef.current) {
        setEmergencyAlertActive(true);
        setTimeout(() => setEmergencyAlertActive(false), 2000);
      }
    };
    window.addEventListener('roadbump:autoHazardDetected', onAutoHazard);

    // Screen flash: always in quiet hours (sound is muted), otherwise when Night Flash is on
    const onFlash = async (e) => {
      const quiet = e.detail?.reason === 'quiet-hours';
      if (!quiet && !nightFlashActiveRef.current) return;
      const light = await getLightLevel();
      if (!light.lowLight) return; // bright screen / daylight: a flash would not be noticed
      setEmergencyAlertActive(true);
      setTimeout(() => setEmergencyAlertActive(false), 1500);
    };
    window.addEventListener('roadbump:flash', onFlash);

    const onIgnored = (e) => {
      const d = e.detail || {};
      showToast(d.gpsFix
        ? `Bump felt but not reported: ${Math.round(d.speed)} km/h is below the ${d.gate} km/h auto-report speed. Use TAP to report manually.`
        : 'Bump felt but not reported: waiting for GPS speed. Use TAP to report manually.');
    };
    window.addEventListener('roadbump:detectionIgnored', onIgnored);

    const onQueueFlushed = (e) => showToast(e.detail.sent
      ? `📶 Sent ${e.detail.sent} saved report(s)`
      : `⚠️ ${e.detail.rejected} saved report(s) were not accepted, for example because the photo was already used`);
    const onOffline = () => showToast('📴 Offline — new reports will be saved and synced later');
    window.addEventListener('roadbump:queueFlushed', onQueueFlushed);
    window.addEventListener('offline', onOffline);

    return () => {
      window.removeEventListener('roadbump:autoHazardDetected', onAutoHazard);
      window.removeEventListener('roadbump:flash', onFlash);
      window.removeEventListener('roadbump:detectionIgnored', onIgnored);
      window.removeEventListener('roadbump:queueFlushed', onQueueFlushed);
      window.removeEventListener('offline', onOffline);
      if (unsubscribeEvents) unsubscribeEvents();
    };
  }, [showToast]);

  const updateSettings = (next) => {
    setSettings(next);
    saveSettings(next);
    setNightFlashActive(next.nightFlash);
  };

  const handleFlashToggle = () => {
    const next = !nightFlashActive;
    updateSettings({ ...settings, nightFlash: next });
    showToast(next ? 'Night flash on: the screen flashes near hazards in the dark' : 'Night flash off');
  };

  useEffect(() => { setErrorScreen(activeTab); }, [activeTab]);
  const isAdmin = authUser?.role === 'admin';
  useEffect(() => { if (activeTab === 'civic' && !isAdmin) setActiveTab('hud'); }, [activeTab, isAdmin]);

  if (showOnboarding) {
    return (
      <Onboarding onDone={() => {
        setShowOnboarding(false);
        if (wantsLogin()) setShowLogin(true);
      }} />
    );
  }

  return (
    <div className="flex flex-col min-h-screen bg-[#EEF2F7] text-[#243248] antialiased select-none font-['Poppins']">
      {/* Top Sticky Tactile Clay Header */}
      <header className="fixed top-0 w-full z-50 bg-[#EEF2F7]/95 backdrop-blur-xl header-safe pb-1 shadow-[0_4px_16px_rgba(160,175,195,0.25)] border-b border-white/60">
        <div className="h-16 px-3 flex items-center justify-between gap-2 max-w-lg mx-auto">
          {/* Logo & Brand Tag */}
          <div className="flex items-center gap-2 min-w-0 flex-1">
            <div className="w-12 h-12 rounded-2xl flex items-center justify-center p-1.5 shrink-0 shadow-sm border border-white" style={{ background: 'linear-gradient(45deg, #FBBF24, #F97316)' }}>
              <span aria-hidden="true" className="material-symbols-outlined text-white text-[22px] font-bold">
                minor_crash
              </span>
            </div>
            <div className="flex flex-col min-w-0">
              <div className="flex items-center gap-1.5">
                <span className="text-[17px] font-extrabold tracking-tight text-[#1E293B] leading-none whitespace-nowrap">
                  RoadBump
                </span>
                <span className="hidden min-[480px]:inline text-[10px] font-bold text-[#FF6F61] px-2 py-0.5 rounded-full bg-white clay-pill tracking-wider uppercase shrink-0">
                  {activeTab.toUpperCase()}
                </span>
              </div>
              <div className="flex items-center gap-1.5 mt-1">
                <span className="relative flex h-2 w-2 shrink-0">
                  <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-[#10B981] opacity-75"></span>
                  <span className="relative inline-flex rounded-full h-2 w-2 bg-[#10B981]"></span>
                </span>
                <span className="text-[10px] font-semibold text-[#64748B] truncate tracking-wider font-mono">
                  100Hz • ACTIVE
                </span>
              </div>
            </div>
          </div>

          {/* Header Action Buttons */}
          <div className="flex items-center gap-1.5 shrink-0">
            {/* Flash Torch Toggle */}
            <button
              aria-label="Toggle Night Flash Mode"
              className={`w-12 h-12 flex items-center justify-center rounded-2xl clay-pill transition-all active:scale-95 ${
                nightFlashActive
                  ? 'bg-amber-400 text-amber-950 font-bold'
                  : 'bg-[#EEF2F7] text-[#64748B] hover:text-[#3B82F6]'
              }`}
              onClick={handleFlashToggle}
              type="button"
            >
              <span aria-hidden="true" className="material-symbols-outlined text-[20px]">
                {nightFlashActive ? 'flash_on' : 'flash_off'}
              </span>
            </button>

            {/* Profile Avatar & Tethering Modal Trigger */}
            <button
              onClick={() => (authUser ? setShowSettings(true) : setShowLogin(true))}
              aria-label={authUser ? `Account ${authUser.phoneMasked}` : 'Sign in with phone'}
              className={`w-12 h-12 rounded-2xl clay-pill flex flex-col items-center justify-center shadow-sm active:scale-95 transition-transform ${authUser ? 'bg-emerald-500 text-white' : 'bg-white text-slate-700'}`}
              type="button"
            >
              <span aria-hidden="true" className="material-symbols-outlined text-[16px] leading-none">{authUser ? 'verified_user' : 'login'}</span>
              <span className="text-[10px] font-extrabold leading-none mt-0.5 uppercase">{authUser ? t('header.me') : t('header.login')}</span>
            </button>
            <button
              onClick={() => setShowSettings(true)}
              aria-label="Settings"
              className="w-12 h-12 rounded-2xl bg-gradient-to-tr from-[#3B82F6] to-[#60A5FA] clay-pill flex items-center justify-center shadow-sm text-white active:scale-95 transition-transform"
              type="button"
            >
              <span aria-hidden="true" className="material-symbols-outlined text-white text-[19px]">settings</span>
            </button>
          </div>
        </div>
      </header>

      {showLogin && (
        <LoginSheet
          required={authRequired}
          onToast={showToast}
          onClose={() => {
            try { localStorage.setItem('roadbump_guest', '1'); } catch { /* ignore */ }
            setShowLogin(false);
          }}
          onSignedIn={(user) => {
            try { localStorage.removeItem('roadbump_guest'); } catch { /* ignore */ }
            setAuthUser(user);
            setShowLogin(false);
            showToast(`✅ Signed in as ${user.phoneMasked}`);
          }}
        />
      )}

      {/* Screen Container */}
      <main key={settings.lang} className="flex-1 w-full max-w-lg mx-auto">
        {activeTab === 'hud' && (
          <HudScreen
            onToast={showToast}
            onNavigateMap={(pin) => {
              if (pin) setFocusedMapPin(pin);
              setActiveTab('map');
            }}
          />
        )}
        {activeTab === 'map' && (
          <MapScreen
            onEmergencyReport={() => setActiveTab('report')}
            onToast={showToast}
            focusedPin={focusedMapPin}
          />
        )}
        {activeTab === 'report' && (
          <ReportScreen
            onToast={showToast}
            onNavigateToCivic={handleReportToCivic}
            onApproveAndNavigateToMap={handleApproveAndNavigateToMap}
            onReportSubmitted={() => {}}
          />
        )}
        {activeTab === 'sensor' && <SensorScreen onToast={showToast} />}
        {activeTab === 'civic' && isAdmin && (
          <CivicScreen
            onToast={showToast}
            onOpenUsbModal={() => setShowSettings(true)}
            initialTicket={newCivicTicket}
            onNavigateToMap={handleApproveAndNavigateToMap}
          />
        )}
      </main>

      {/* ⚡ Multi-Phone Live Peer Hazard Alert Notification (Phone 1 -> Phone 2 Sync) */}
      {peerHazardAlert && (
        <div className="fixed below-header-safe left-4 right-4 z-50 max-w-md mx-auto animate-bounceIn">
          <div className="rounded-3xl p-4 bg-gradient-to-br from-red-600 via-orange-600 to-amber-600 text-white shadow-[0_12px_36px_rgba(239,68,68,0.55)] border-2 border-white flex flex-col gap-2.5">
            <div className="flex items-start justify-between gap-2">
              <div className="flex items-center gap-2.5">
                <div className="w-10 h-10 rounded-2xl bg-white/20 backdrop-blur-md flex items-center justify-center border border-white/40 shadow-inner">
                  <span aria-hidden="true" className="material-symbols-outlined text-white text-[24px] animate-pulse">
                    crisis_alert
                  </span>
                </div>
                <div className="flex flex-col">
                  <span className="text-[10px] font-extrabold uppercase tracking-widest text-orange-200">
                    Reported nearby just now
                  </span>
                  <h4 className="text-sm font-extrabold tracking-tight leading-tight">
                    {(peerHazardAlert.pin?.type || 'hazard').replace('-', ' ').toUpperCase()} • {peerHazardAlert.pin?.severity || 'unrated'}
                  </h4>
                </div>
              </div>
              <button
                onClick={() => setPeerHazardAlert(null)}
                className="w-7 h-7 rounded-full bg-black/20 hover:bg-black/30 flex items-center justify-center text-white/80 hover:text-white"
                type="button"
                aria-label="Close peer alert"
              >
                <span aria-hidden="true" className="material-symbols-outlined text-[16px]">close</span>
              </button>
            </div>

            <div className="bg-black/20 backdrop-blur-sm rounded-2xl p-2.5 flex items-center justify-between text-xs font-mono border border-white/20">
              <div className="flex items-center gap-1.5">
                <span className="text-orange-200 text-[10px]">IMPACT:</span>
                <span className="font-bold text-white bg-white/20 px-2 py-0.5 rounded-md">
                  {peerHazardAlert.impact?.gForce || '—'}
                </span>
              </div>
              <div className="flex items-center gap-1.5">
                <span className="text-orange-200 text-[10px]">STATUS:</span>
                <span className="font-bold text-white bg-white/20 px-2 py-0.5 rounded-md">
                  {peerHazardAlert.pin?.status || 'unverified'}
                </span>
              </div>
              <span className="text-[10px] text-white/70">
                {peerHazardAlert.timeStr || 'Live'}
              </span>
            </div>

            <div className="flex items-center gap-2">
              <button
                onClick={() => {
                  const targetPin = peerHazardAlert.pin;
                  setPeerHazardAlert(null);
                  handleApproveAndNavigateToMap(targetPin);
                }}
                type="button"
                className="flex-1 py-2.5 px-3 rounded-2xl bg-white text-orange-600 hover:bg-orange-50 font-extrabold text-xs shadow-md active:scale-95 transition-transform flex items-center justify-center gap-1.5"
              >
                <span aria-hidden="true" className="material-symbols-outlined text-[16px]">explore</span>
                <span>View on map</span>
              </button>
              <button
                onClick={() => setPeerHazardAlert(null)}
                type="button"
                className="py-2.5 px-3 rounded-2xl bg-white/20 hover:bg-white/30 text-white font-bold text-xs active:scale-95 transition-transform"
              >
                Dismiss
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Hazard flash: strobes the whole screen near hazards in the dark / quiet hours */}
      {emergencyAlertActive && (
        <div aria-hidden="true" className="fixed inset-0 z-[250] pointer-events-none bg-amber-300 animate-[rbflash_0.25s_steps(2)_infinite]" />
      )}

      {/* Toast Notification */}
      {toastMessage && (
        <div role="status" aria-live="polite" className="fixed below-header-safe left-4 right-4 z-50 max-w-sm mx-auto animate-slideDown">
          <div className="clay-card rounded-2xl p-3.5 bg-white/95 backdrop-blur-md flex items-center gap-3 shadow-xl border border-white">
            <div className="w-8 h-8 rounded-xl bg-orange-500 text-white flex items-center justify-center shrink-0">
              <span aria-hidden="true" className="material-symbols-outlined text-[18px]">info</span>
            </div>
            <span className="text-xs font-bold text-slate-800 leading-tight">
              {toastMessage}
            </span>
          </div>
        </div>
      )}

      {/* Bottom Clay Navigation Bar (Exact Stitch Prototype Nav) */}
      <nav aria-label="Main" className="fixed bottom-0 w-full z-50 pb-safe bg-[#EEF2F7]/95 backdrop-blur-xl shadow-[0_-8px_24px_rgba(160,175,195,0.35)] border-t border-white/70">
        <div className="flex items-center justify-around h-16 px-2 max-w-lg mx-auto">
          {/* HUD */}
          <button
            onClick={() => setActiveTab('hud')}
            aria-current={activeTab === 'hud' ? 'page' : undefined}
            className={`flex flex-col items-center justify-center gap-1 min-w-[58px] h-12 rounded-2xl transition-all active:scale-95 ${
              activeTab === 'hud'
                ? 'bg-[#EEF2F7] clay-pill text-[#FF6F61] font-extrabold'
                : 'text-[#64748B] hover:text-[#1E293B] font-bold'
            }`}
            type="button"
          >
            <span aria-hidden="true" className="material-symbols-outlined text-[22px]">speed</span>
            <span className="text-[10px] tracking-tight">{t('nav.hud')}</span>
          </button>

          {/* Map */}
          <button
            onClick={() => setActiveTab('map')}
            aria-current={activeTab === 'map' ? 'page' : undefined}
            className={`flex flex-col items-center justify-center gap-1 min-w-[58px] h-12 rounded-2xl transition-all active:scale-95 ${
              activeTab === 'map'
                ? 'bg-[#EEF2F7] clay-pill text-[#FF6F61] font-extrabold'
                : 'text-[#64748B] hover:text-[#1E293B] font-bold'
            }`}
            type="button"
          >
            <span aria-hidden="true" className="material-symbols-outlined text-[22px]">explore</span>
            <span className="text-[10px] tracking-tight">{t('nav.map')}</span>
          </button>

          {/* Report */}
          <button
            onClick={() => setActiveTab('report')}
            aria-current={activeTab === 'report' ? 'page' : undefined}
            className={`flex flex-col items-center justify-center gap-1 min-w-[58px] h-12 rounded-2xl transition-all active:scale-95 ${
              activeTab === 'report'
                ? 'bg-[#EEF2F7] clay-pill text-[#FF6F61] font-extrabold'
                : 'text-[#64748B] hover:text-[#1E293B] font-bold'
            }`}
            type="button"
          >
            <span aria-hidden="true" className="material-symbols-outlined text-[22px]">photo_camera</span>
            <span className="text-[10px] tracking-tight">{t('nav.report')}</span>
          </button>

          {/* Sensor */}
          <button
            onClick={() => setActiveTab('sensor')}
            aria-current={activeTab === 'sensor' ? 'page' : undefined}
            className={`flex flex-col items-center justify-center gap-1 min-w-[58px] h-12 rounded-2xl transition-all active:scale-95 ${
              activeTab === 'sensor'
                ? 'bg-[#EEF2F7] clay-pill text-[#FF6F61] font-extrabold'
                : 'text-[#64748B] hover:text-[#1E293B] font-bold'
            }`}
            type="button"
          >
            <span aria-hidden="true" className="material-symbols-outlined text-[22px]">tune</span>
            <span className="text-[10px] tracking-tight">{t('nav.sensor')}</span>
          </button>

          {isAdmin && (
          <button
            onClick={() => setActiveTab('civic')}
            aria-current={activeTab === 'civic' ? 'page' : undefined}
            className={`flex flex-col items-center justify-center gap-1 min-w-[58px] h-12 rounded-2xl transition-all active:scale-95 ${
              activeTab === 'civic'
                ? 'bg-[#EEF2F7] clay-pill text-[#FF6F61] font-extrabold'
                : 'text-[#64748B] hover:text-[#1E293B] font-bold'
            }`}
            type="button"
          >
            <span aria-hidden="true" className="material-symbols-outlined text-[22px]">policy</span>
            <span className="text-[10px] tracking-tight">{t('nav.civic')}</span>
          </button>
          )}
        </div>
      </nav>

      {showSettings && (
        <SettingsSheet
          onClose={() => setShowSettings(false)}
          onToast={showToast}
          authUser={authUser}
          onSignIn={() => { setShowSettings(false); setShowLogin(true); }}
          onSignedOut={() => { setAuthUser(null); if (authRequired) setShowLogin(true); }}
          settings={settings}
          onSettingsChange={updateSettings}
          bgDetection={bgDetection}
          onToggleBackground={toggleBackgroundDetection}
        />
      )}

    </div>
  );
}
