'use client';

import Link from 'next/link.js';
import { useEffect, useRef, useState } from 'react';

export function VerifyEmailForm() {
  const [token, setToken] = useState('');
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  const [error, setError] = useState('');
  const sending = useRef(false);
  useEffect(() => {
    const read = () => {
      const value = new URLSearchParams(location.hash.slice(1)).get('token') ?? '';
      if (location.hash) history.replaceState(null, '', '/verify-email');
      if (!sending.current && value) {
        setToken(/^[A-Za-z0-9_-]{43}$/.test(value) ? value : '');
        setDone(false); setError('');
      }
    };
    read(); window.addEventListener('hashchange', read);
    return () => window.removeEventListener('hashchange', read);
  }, []);

  async function confirm() {
    if (!token || sending.current) return;
    sending.current = true; setBusy(true); setError('');
    try {
      const response = await fetch('/api/auth/verify-email', { method: 'POST', cache: 'no-store',
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token }) });
      if (response.ok) { setToken(''); setDone(true); }
      else if (response.status === 410) {
        setToken('');
        setError('Ссылка уже использована или истекла. Запроси новую.');
      } else if (response.status === 429) setError('Слишком много попыток. Попробуй позже.');
      else setError('Подтверждение временно недоступно. Попробуй позже.');
    } catch { setError('Сервер недоступен. Попробуй позже.'); }
    finally { sending.current = false; setBusy(false); }
  }

  return <main className="login-shell"><section className="login-card">
    <div className="login-brand">Lentaro</div>
    <h1>Подтверждение почты</h1>
    {done && <p role="status">Email подтверждён. Теперь можно войти в Lentaro.</p>}
    {token && <form onSubmit={event => { event.preventDefault(); void confirm(); }}>
      <button type="submit" disabled={busy}>{busy ? 'Подтверждаем…' : 'Подтвердить email'}</button>
    </form>}
    {error && <p className="login-error" role="alert">{error}</p>}
    {!token && !done && !error && <p>Открой ссылку из письма или запроси новую.</p>}
    <nav className="account-links" aria-label="Действия с аккаунтом">
      {!done && <Link href="/verify-email/resend">Запросить новую ссылку</Link>}
      <Link href="/login">Войти в Lentaro</Link>
    </nav>
  </section></main>;
}
