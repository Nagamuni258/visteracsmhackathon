import React, { useState } from 'react';
import { api } from '../api';

// Phone + OTP sign-in sheet. `required` hides the "continue as guest" option.
export default function LoginSheet({ required = false, onClose, onSignedIn, onToast }) {
  const [step, setStep] = useState('phone'); // 'phone' | 'code'
  const [phone, setPhone] = useState('');
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [devCode, setDevCode] = useState(null);

  const sendCode = async () => {
    setBusy(true);
    setError('');
    try {
      const res = await api.requestOtp(phone);
      if (!res.success) return setError(res.message || 'Could not send code');
      setDevCode(res.devCode || null);
      setStep('code');
      onToast && onToast(`📲 ${res.message}`);
    } catch {
      setError('Server unreachable. Check your connection.');
    } finally {
      setBusy(false);
    }
  };

  const verify = async () => {
    setBusy(true);
    setError('');
    try {
      const res = await api.verifyOtp(phone, code);
      if (!res.success) return setError(res.message || 'Wrong code');
      onSignedIn && onSignedIn(res.user);
    } catch {
      setError('Server unreachable. Check your connection.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="fixed inset-0 z-[200] bg-black/40 flex items-end sm:items-center justify-center" role="dialog" aria-modal="true" aria-labelledby="login-title">
      <div className="w-full max-w-md bg-[#EEF2F7] rounded-t-3xl sm:rounded-3xl p-6 pb-safe shadow-2xl">
        <h2 id="login-title" className="text-lg font-extrabold text-[#1E293B]">Sign in with your phone</h2>
        <p className="text-sm text-slate-500 mt-1">
          Verified reporters keep the map free of spam. Your number is never shown to anyone.
        </p>

        {step === 'phone' ? (
          <form className="mt-5 flex flex-col gap-3" onSubmit={e => { e.preventDefault(); sendCode(); }}>
            <label className="text-xs font-bold text-slate-600" htmlFor="login-phone">Mobile number</label>
            <input
              id="login-phone"
              type="tel"
              inputMode="tel"
              autoComplete="tel"
              placeholder="+91 98765 43210"
              value={phone}
              onChange={e => setPhone(e.target.value)}
              className="w-full rounded-2xl px-4 py-3 bg-white border border-slate-200 text-base"
            />
            <button type="submit" disabled={busy || phone.replace(/\D/g, '').length < 10}
              className="rounded-2xl py-3 font-bold text-white bg-gradient-to-tr from-amber-400 to-orange-500 disabled:opacity-50">
              {busy ? 'Sending…' : 'Send code'}
            </button>
          </form>
        ) : (
          <form className="mt-5 flex flex-col gap-3" onSubmit={e => { e.preventDefault(); verify(); }}>
            <label className="text-xs font-bold text-slate-600" htmlFor="login-code">6-digit code</label>
            <input
              id="login-code"
              inputMode="numeric"
              autoComplete="one-time-code"
              maxLength={6}
              value={code}
              onChange={e => setCode(e.target.value.replace(/\D/g, ''))}
              className="w-full rounded-2xl px-4 py-3 bg-white border border-slate-200 text-2xl tracking-[0.5em] text-center"
            />
            {devCode && (
              <p className="text-xs text-amber-700 bg-amber-50 rounded-xl px-3 py-2">
                Demo mode (no SMS provider set): your code is <strong>{devCode}</strong>
              </p>
            )}
            <button type="submit" disabled={busy || code.length !== 6}
              className="rounded-2xl py-3 font-bold text-white bg-gradient-to-tr from-amber-400 to-orange-500 disabled:opacity-50">
              {busy ? 'Checking…' : 'Verify'}
            </button>
            <button type="button" className="text-sm text-slate-500" onClick={() => { setStep('phone'); setCode(''); }}>
              Change number
            </button>
          </form>
        )}

        {error && <p className="mt-3 text-sm text-red-600" role="alert">{error}</p>}

        {!required && (
          <button type="button" className="mt-4 w-full text-sm font-semibold text-slate-500" onClick={onClose}>
            Continue as guest
          </button>
        )}
      </div>
    </div>
  );
}
