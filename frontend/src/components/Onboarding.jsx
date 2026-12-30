import React, { useEffect, useState } from 'react';
import { useBack } from '../utils/back';
import { api } from '../api';
import { checkPermissions, requestPermissions, openAppSettings, isNative } from '../utils/nativeBridge';
import { t } from '../i18n';
import { finishOnboarding } from './onboardingState';

const granted = s => s === 'granted';
const blocked = s => s === 'denied';

function Dots({ step, total }) {
  return (
    <div className="flex gap-1.5 justify-center" aria-hidden="true">
      {Array.from({ length: total }, (_, i) => (
        <span key={i} className={`h-1.5 rounded-full transition-colors ${i === step ? 'w-6 bg-ink' : 'w-1.5 bg-muted/50'}`} />
      ))}
    </div>
  );
}

function PermissionCard({ icon, title, why, state, onAllow, optional }) {
  return (
    <div className="card p-4 flex flex-col gap-3 text-left">
      <div className="flex items-start gap-3">
        <span aria-hidden="true" className="material-symbols-outlined text-[28px] text-ink2">{icon}</span>
        <div className="flex-1">
          <p className="text-sm font-medium text-ink">{title} {optional && <span className="font-normal text-muted">{t('onb.optional')}</span>}</p>
          <p className="text-xs text-ink2 mt-0.5">{why}</p>
        </div>
      </div>
      {granted(state) ? (
        <p className="text-sm font-medium text-good flex items-center gap-1.5"><span aria-hidden="true" className="material-symbols-outlined text-[20px]">check_circle</span> {t('onb.allowed')}</p>
      ) : blocked(state) && isNative() ? (
        <button type="button" onClick={openAppSettings} className="h-11 rounded-xl bg-raised text-sm font-medium text-ink2">
          {t('onb.blocked')}
        </button>
      ) : (
        <button type="button" onClick={onAllow} className="h-11 rounded-xl bg-accent text-on-accent text-sm font-medium">{t('onb.allow')}</button>
      )}
    </div>
  );
}

export default function Onboarding({ onDone }) {
  const [step, setStep] = useState(0);
  const [perms, setPerms] = useState({ location: 'prompt', camera: 'prompt', notifications: 'prompt' });
  const [agreed, setAgreed] = useState(false);
  useBack(step > 0, () => setStep(step - 1));

  const refresh = () => checkPermissions().then(setPerms);
  useEffect(() => {
    refresh();
    // Coming back from Android settings
    const onVis = () => document.visibilityState === 'visible' && refresh();
    document.addEventListener('visibilitychange', onVis);
    return () => document.removeEventListener('visibilitychange', onVis);
  }, []);

  const ask = async list => setPerms(await requestPermissions(list));

  const finish = () => {
    finishOnboarding();
    onDone();
  };

  const privacyUrl = (() => { try { return new URL('/privacy', api.getBaseUrl()).toString(); } catch { return null; } })();

  const steps = [
    {
      body: (
        <>
          <div className="sign mx-auto w-28 h-28 flex items-center justify-center"><span aria-hidden="true" className="material-symbols-outlined text-[56px]">minor_crash</span></div>
          <h1 className="text-2xl font-semibold text-ink">{t('onb.welcome')}</h1>
          <p className="text-sm text-ink2">{t('onb.tagline')}</p>
          <ul className="text-left flex flex-col gap-3 card p-4">
            {[
              ['notifications_active', t('onb.f1'), t('onb.f1d')],
              ['sensors', t('onb.f2'), t('onb.f2d')],
              ['groups', t('onb.f3'), t('onb.f3d')]
            ].map(([icon, t, d]) => (
              <li key={t} className="flex gap-3">
                <span aria-hidden="true" className="material-symbols-outlined text-ink2">{icon}</span>
                <span><span className="block text-sm font-medium text-ink">{t}</span><span className="block text-xs text-muted">{d}</span></span>
              </li>
            ))}
          </ul>
        </>
      ),
      next: t('onb.start')
    },
    {
      body: (
        <>
          <h1 className="text-2xl font-semibold text-ink">{t('onb.perms')}</h1>
          <p className="text-sm text-ink2">{t('onb.permsIntro')}</p>
          <PermissionCard icon="location_on" title={t('onb.location')}
            why={t('onb.locationWhy')}
            state={perms.location} onAllow={() => ask(['location'])} />
          <PermissionCard icon="photo_camera" title={t('onb.camera')} optional
            why={t('onb.cameraWhy')}
            state={perms.camera} onAllow={() => ask(['camera'])} />
          {isNative() && (
            <PermissionCard icon="notifications" title={t('onb.notif')} optional
              why={t('onb.notifWhy')}
              state={perms.notifications} onAllow={() => ask(['notifications'])} />
          )}
        </>
      ),
      next: granted(perms.location) ? t('onb.continue') : t('onb.continueNoLoc')
    },
    {
      body: (
        <>
          <h1 className="text-2xl font-semibold text-ink">{t('onb.data')}</h1>
          <div className="card p-4 text-left flex flex-col gap-2 text-sm text-ink2">
            <p>{t('onb.d1')}</p>
            <p>{t('onb.d2')}</p>
            <p>{t('onb.d3')}</p>
            <p>{t('onb.d4')}</p>
            {privacyUrl && <button type="button" onClick={() => window.open(privacyUrl, '_blank')} className="text-left text-ink font-semibold">{t('onb.readPolicy')}</button>}
          </div>
          <label className="flex items-start gap-3 text-left card p-4 cursor-pointer">
            <input type="checkbox" checked={agreed} onChange={e => setAgreed(e.target.checked)} className="mt-0.5 w-5 h-5 rounded bg-card border-muted text-ink" />
            <span className="text-sm text-ink2">{t('onb.agree')}</span>
          </label>
        </>
      ),
      next: t('onb.finish'),
      disabled: !agreed
    }
  ];

  const s = steps[step];
  const last = step === steps.length - 1;

  return (
    <div className="fixed inset-0 z-[400] bg-page" role="dialog" aria-modal="true" aria-label="Welcome to RoadBump">
      {/* Only the middle scrolls, so text never slides under the notch and the buttons stay visible */}
      <div className="h-full max-w-md mx-auto flex flex-col" style={{ paddingTop: 'var(--sat)', paddingBottom: 'calc(var(--sab) + 16px)' }}>
        <div key={step} className="flex-1 min-h-0 overflow-y-auto px-6">
          <div className="min-h-full flex flex-col gap-4 text-center justify-center py-6">{s.body}</div>
        </div>
        <div className="flex flex-col gap-3 pt-4 px-6">
          <Dots step={step} total={steps.length} />
          <button type="button" disabled={s.disabled} onClick={() => (last ? finish() : setStep(step + 1))}
            className="h-14 rounded-xl bg-accent text-on-accent font-semibold text-base disabled:bg-raised disabled:text-muted">
            {s.next}
          </button>
          {step > 0 && (
            <button type="button" onClick={() => setStep(step - 1)} className="h-11 text-sm font-medium text-muted">{t('onb.back')}</button>
          )}
        </div>
      </div>
    </div>
  );
}
