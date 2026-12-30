import React, { useState } from 'react';
import { api } from '../api';
import { t } from '../i18n';
import { useBack } from '../utils/back';

// Phone + OTP sign-in sheet. `required` hides the "continue as guest" option.
export default function LoginSheet({ required = false, onClose, onSignedIn, onToast }) {
  const [step, setStep] = useState('phone'); // 'phone' | 'code'
  const [phone, setPhone] = useState('');
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [devCode, setDevCode] = useState(null);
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

        {step === 'phone' ? (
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
