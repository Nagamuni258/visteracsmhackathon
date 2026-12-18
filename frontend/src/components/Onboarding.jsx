import React, { useEffect, useState } from 'react';
import { api } from '../api';
import { checkPermissions, requestPermissions, openAppSettings, isNative } from '../utils/nativeBridge';

const KEY = 'roadbump_onboarding';
const VERSION = 1;

export function needsOnboarding() {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) || 'null');
    return !v || v.version < VERSION || !v.consentAt;
  } catch {
    return true;
  }
}

export function resetOnboarding() {
  try { localStorage.removeItem(KEY); } catch { /* ignore */ }
}

const granted = s => s === 'granted';
const blocked = s => s === 'denied';

function Dots({ step, total }) {
  return (
    <div className="flex gap-1.5 justify-center" aria-hidden="true">
      {Array.from({ length: total }, (_, i) => (
        <span key={i} className={`h-1.5 rounded-full transition-all ${i === step ? 'w-6 bg-[#F97316]' : 'w-1.5 bg-slate-300'}`} />
      ))}
    </div>
  );
}

function PermissionCard({ icon, title, why, state, onAllow, optional }) {
  return (
    <div className="bg-white rounded-2xl p-4 flex flex-col gap-3 text-left">
      <div className="flex items-start gap-3">
        <span aria-hidden="true" className="material-symbols-outlined text-[28px] text-[#F97316]">{icon}</span>
        <div className="flex-1">
          <p className="text-sm font-bold text-slate-900">{title} {optional && <span className="font-normal text-slate-500">(optional)</span>}</p>
          <p className="text-xs text-slate-600 mt-0.5">{why}</p>
        </div>
      </div>
      {granted(state) ? (
        <p className="text-sm font-bold text-emerald-600 flex items-center gap-1.5"><span aria-hidden="true" className="material-symbols-outlined text-[20px]">check_circle</span> Allowed</p>
      ) : blocked(state) && isNative() ? (
        <button type="button" onClick={openAppSettings} className="h-11 rounded-xl bg-slate-100 text-sm font-bold text-slate-700">
          Blocked: open Android settings
        </button>
      ) : (
        <button type="button" onClick={onAllow} className="h-11 rounded-xl bg-[#1A73E8] text-white text-sm font-bold">Allow</button>
      )}
    </div>
  );
}

export default function Onboarding({ onDone }) {
  const [step, setStep] = useState(0);
  const [perms, setPerms] = useState({ location: 'prompt', camera: 'prompt', notifications: 'prompt' });
  const [agreed, setAgreed] = useState(false);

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
    try { localStorage.setItem(KEY, JSON.stringify({ version: VERSION, consentAt: new Date().toISOString() })); } catch { /* ignore */ }
    onDone();
  };

  const privacyUrl = (() => { try { return new URL('/privacy', api.getBaseUrl()).toString(); } catch { return null; } })();

  const steps = [
    {
      body: (
        <>
          <div className="w-24 h-24 rounded-[28px] mx-auto flex items-center justify-center shadow-lg" style={{ background: 'linear-gradient(45deg, #FBBF24, #F97316)' }}>
            <span aria-hidden="true" className="material-symbols-outlined text-white text-[56px]">minor_crash</span>
          </div>
          <h1 className="text-2xl font-extrabold text-slate-900">Welcome to RoadBump</h1>
          <p className="text-sm text-slate-600">Drivers warning drivers about potholes, speed breakers and loose metal plates.</p>
          <ul className="text-left flex flex-col gap-3 bg-white rounded-2xl p-4">
            {[
              ['notifications_active', 'Get warned before you reach a hazard', 'Voice, vibration and screen alerts within 200 m.'],
              ['sensors', 'Report bumps automatically', 'Your phone feels the jolt while you drive and pins it on the map.'],
              ['groups', 'Confirm what others reported', 'Three confirmations make a hazard verified for everyone.']
            ].map(([icon, t, d]) => (
              <li key={t} className="flex gap-3">
                <span aria-hidden="true" className="material-symbols-outlined text-[#F97316]">{icon}</span>
                <span><span className="block text-sm font-bold text-slate-800">{t}</span><span className="block text-xs text-slate-500">{d}</span></span>
              </li>
            ))}
          </ul>
        </>
      ),
      next: 'Get started'
    },
    {
      body: (
        <>
          <h1 className="text-xl font-extrabold text-slate-900">Permissions</h1>
          <p className="text-sm text-slate-600">RoadBump asks only for what each feature needs. You can change these any time in Android settings.</p>
          <PermissionCard icon="location_on" title="Location"
            why="Needed to warn you about hazards ahead and to put your reports in the right place. Used while the app is open, and in the background only if you turn on background detection."
            state={perms.location} onAllow={() => ask(['location'])} />
          <PermissionCard icon="photo_camera" title="Camera" optional
            why="Only to take a photo when you report a hazard."
            state={perms.camera} onAllow={() => ask(['camera'])} />
          {isNative() && (
            <PermissionCard icon="notifications" title="Notifications" optional
              why="Shows a notification while background detection is running."
              state={perms.notifications} onAllow={() => ask(['notifications'])} />
          )}
        </>
      ),
      next: granted(perms.location) ? 'Continue' : 'Continue without location'
    },
    {
      body: (
        <>
          <h1 className="text-xl font-extrabold text-slate-900">Your data</h1>
          <div className="bg-white rounded-2xl p-4 text-left flex flex-col gap-2 text-sm text-slate-700">
            <p>• Hazard reports (type, location, photo) are <b>public</b> on the map and may be shared with road departments to get them fixed.</p>
            <p>• Your phone number, device ID and movement log are <b>never shown</b> to other users.</p>
            <p>• Motion data stays on your phone; only detected hazards are sent.</p>
            <p>• You can delete your account and data in Settings.</p>
            {privacyUrl && <button type="button" onClick={() => window.open(privacyUrl, '_blank')} className="text-left text-[#1A73E8] font-semibold">Read the full privacy policy</button>}
          </div>
          <label className="flex items-start gap-3 text-left bg-white rounded-2xl p-4 cursor-pointer">
            <input type="checkbox" checked={agreed} onChange={e => setAgreed(e.target.checked)} className="mt-0.5 w-5 h-5 rounded text-[#1A73E8]" />
            <span className="text-sm text-slate-700">I agree to the privacy policy and understand that my reports are public.</span>
          </label>
        </>
      ),
      next: 'Start using RoadBump',
      disabled: !agreed
    }
  ];

  const s = steps[step];
  const last = step === steps.length - 1;

  return (
    <div className="fixed inset-0 z-[400] bg-[#EEF2F7] overflow-y-auto" role="dialog" aria-modal="true" aria-label="Welcome to RoadBump">
      <div className="min-h-full max-w-md mx-auto px-6 flex flex-col" style={{ paddingTop: 'calc(var(--sat) + 24px)', paddingBottom: 'calc(var(--sab) + 16px)' }}>
        <div className="flex-1 flex flex-col gap-4 text-center justify-center py-4">{s.body}</div>
        <div className="flex flex-col gap-3 pt-4">
          <Dots step={step} total={steps.length} />
          <button type="button" disabled={s.disabled} onClick={() => (last ? finish() : setStep(step + 1))}
            className="h-14 rounded-2xl bg-[#F97316] text-white font-extrabold text-base disabled:bg-slate-300 disabled:text-slate-500">
            {s.next}
          </button>
          {step > 0 && (
            <button type="button" onClick={() => setStep(step - 1)} className="h-10 text-sm font-semibold text-slate-500">Back</button>
          )}
        </div>
      </div>
    </div>
  );
}
