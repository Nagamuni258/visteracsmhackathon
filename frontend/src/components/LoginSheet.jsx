import React, { useCallback, useEffect, useState } from 'react';
import { api } from '../api';
import { t } from '../i18n';
import { useBack } from '../utils/back';
import { isNative, pickGoogleAccount } from '../utils/nativeBridge';

// Google's own mark, in Google's colours as its brand rules ask
const GoogleMark = () => (
  <svg aria-hidden="true" viewBox="0 0 48 48" className="w-5 h-5 shrink-0">
    <path fill="#EA4335" d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z" />
    <path fill="#4285F4" d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z" />
    <path fill="#FBBC05" d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z" />
    <path fill="#34A853" d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z" />
  </svg>
);

// Sign-in sheet: Google, and a code by SMS where the server can send one.
// `required` hides the "continue as guest" option.
export default function LoginSheet({ required = false, onClose, onSignedIn, onToast }) {
  const [step, setStep] = useState('phone'); // 'phone' | 'code'
  const [phone, setPhone] = useState('');
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [devCode, setDevCode] = useState(null);
  const [ways, setWays] = useState(null); // what the server offers; 'failed' when it did not answer
  const load = useCallback(() => {
    api.getAuthConfig().then(c => setWays(c.success ? { google: c.google || null, phone: c.phone !== false } : 'failed'), () => setWays('failed'));
  }, []);
  useEffect(load, [load]);

  const withGoogle = async () => {
    setBusy(true);
    setError('');
    let idToken;
    try {
      idToken = await pickGoogleAccount(ways.google);
    } catch (e) {
      if (e.code !== 'cancelled') setError(t(e.code === 'no_account' ? 'login.noAccount' : 'login.googleFailed'));
      return setBusy(false);
    }
    try {
      const res = await api.signInWithGoogle(idToken);
      if (!res.success) return setError(t('login.googleFailed'));
      return onSignedIn(res.user);
    } catch {
      return setError(t('toast.notSent'));
    } finally {
      setBusy(false);
    }
  };
  const canGoogle = Boolean(ways?.google) && isNative();
  const changeNumber = () => { setStep('phone'); setCode(''); };
  // Where signing in is required there is nothing behind this sheet
  useBack(true, () => (step === 'code' ? changeNumber() : required ? false : onClose()));

  const sendCode = async () => {
    setBusy(true);
    setError('');
    try {
      const res = await api.requestOtp(phone);
      if (!res.success) return setError(res.message || t('login.failed'));
      setDevCode(res.devCode || null);
      setStep('code');
      onToast && onToast(t('login.sent'));
    } catch {
      setError(t('toast.notSent'));
    } finally {
      setBusy(false);
    }
  };

  const verify = async () => {
    setBusy(true);
    setError('');
    try {
      const res = await api.verifyOtp(phone, code);
      if (!res.success) return setError(res.message || t('login.failed'));
      onSignedIn && onSignedIn(res.user);
    } catch {
      setError(t('toast.notSent'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="fixed inset-0 z-[200] bg-black/40 flex items-end sm:items-center justify-center" role="dialog" aria-modal="true" aria-labelledby="login-title">
      <div className="w-full max-w-md bg-page rounded-t-2xl sm:rounded-2xl p-6 pb-safe">
        <h2 id="login-title" className="text-lg font-semibold text-ink">{t('login.title')}</h2>
        <p className="text-sm text-muted mt-1">
          {t('login.body')}
        </p>

        {!ways && <p role="status" className="mt-5 text-sm text-ink2">{t('login.connecting')}</p>}
        {ways === 'failed' && (
          <div className="mt-5 flex flex-col gap-3">
            <p role="alert" className="text-sm text-ink2">{t('login.offline')}</p>
            <button type="button" className="btn btn-quiet" onClick={() => { setWays(null); load(); }}>{t('login.retry')}</button>
          </div>
        )}
        {ways && ways !== 'failed' && !canGoogle && !ways.phone && <p className="mt-5 text-sm text-ink2">{t(ways.google ? 'login.inApp' : 'login.none')}</p>}
        {canGoogle && step === 'phone' && (
          <button type="button" onClick={withGoogle} disabled={busy} className="mt-5 w-full h-12 px-4 rounded-xl bg-white text-[#1F1F1F] border border-[#747775] text-sm font-medium flex items-center justify-center gap-3 disabled:opacity-50">
            <GoogleMark />{t('login.google')}
          </button>
        )}
        {canGoogle && ways.phone && step === 'phone' && <p className="mt-4 text-center text-xs text-muted">{t('login.or')}</p>}

        {!ways?.phone ? null : step === 'phone' ? (
          <form className="mt-5 flex flex-col gap-3" onSubmit={e => { e.preventDefault(); sendCode(); }}>
            <label className="text-xs font-medium text-ink2" htmlFor="login-phone">{t('login.phone')}</label>
            <input
              id="login-phone"
              type="tel"
              inputMode="tel"
              autoComplete="tel"
              placeholder="+91 98765 43210"
              value={phone}
              onChange={e => setPhone(e.target.value)}
              className="w-full rounded-xl px-4 py-3 bg-card border border-line text-base"
            />
            <button type="submit" disabled={busy || phone.replace(/\D/g, '').length < 10}
              className="btn btn-primary disabled:opacity-50">
              {t(busy ? 'login.sending' : 'login.send')}
            </button>
          </form>
        ) : (
          <form className="mt-5 flex flex-col gap-3" onSubmit={e => { e.preventDefault(); verify(); }}>
            <label className="text-xs font-medium text-ink2" htmlFor="login-code">{t('login.code')}</label>
            <input
              id="login-code"
              inputMode="numeric"
              autoComplete="one-time-code"
              maxLength={6}
              value={code}
              onChange={e => setCode(e.target.value.replace(/\D/g, ''))}
              className="w-full rounded-xl px-4 py-3 bg-card border border-line text-2xl tracking-[0.3em] text-center"
            />
            {devCode && (
              <p className="text-xs text-warn bg-warn-soft rounded-xl px-3 py-2">
                {t('login.demo', { code: devCode })}
              </p>
            )}
            <button type="submit" disabled={busy || code.length !== 6}
              className="btn btn-primary disabled:opacity-50">
              {t(busy ? 'login.checking' : 'login.verify')}
            </button>
            <button type="button" className="h-11 text-sm text-ink2" onClick={changeNumber}>
              {t('login.change')}
            </button>
          </form>
        )}

        {error && <p className="mt-3 text-sm text-bad" role="alert">{error}</p>}

        {!required && (
          <button type="button" className="mt-2 h-12 w-full text-sm font-medium text-ink2" onClick={onClose}>
            {t('login.guest')}
          </button>
        )}
      </div>
    </div>
  );
}
