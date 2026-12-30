'use client';
import { useLegal } from './legal-fields';

import Link from 'next/link.js';
import { useRef, useState, type FormEvent } from 'react';

const forms = {
  register: { title: 'Создать аккаунт', action: '/api/auth/register', button: 'Зарегистрироваться', password: 'new-password' },
  reset: { title: 'Восстановить пароль', action: '/api/auth/request-password-reset', button: 'Запросить ссылку', password: null },
  resend: { title: 'Подтвердить почту', action: '/api/auth/request-email-verification', button: 'Запросить ссылку', password: 'current-password' },
} as const;

export function PublicAccountForm({ mode }: { mode: keyof typeof forms }) {
  const form = forms[mode];

  const [email, setEmail] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [password, setPassword] = useState('');
  const [syntheticTicket, setSyntheticTicket] = useState('');
  const [busy, setBusy] = useState(false);
  const legal = useLegal(mode === 'register', busy);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const submitting = useRef(false);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (legal.blocked || submitting.current) return;
    submitting.current = true;
    setBusy(true); setError(''); setNotice('');
    try {
      const response = await fetch(form.action, { method: 'POST', cache: 'no-store', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(mode === 'register' ? { email, password, legal: legal.proof, ...(legal.syntheticOnly ? { syntheticTicket } : {}), ...(displayName.trim() ? { displayName: displayName.trim() } : {}) } : form.password ? { email, password } : { email }) });
      if (response.status === 202) {
        setPassword(''); setDisplayName(''); setSyntheticTicket('');
        if (mode === 'register') legal.reset();
        setNotice(legal.syntheticOnly ? 'Учебная регистрация принята. Подтверждение выполнит локальная проверка; письмо не отправлено.' : 'Если запрос можно выполнить, письмо со ссылкой придёт на указанный адрес.');
      } else if (response.status === 429) setError('Слишком много попыток. Попробуй позже.');
      else if (response.status === 422) setError('Проверь введённые данные.');
      else setError('Действие временно недоступно.');
    } catch { setError('Сервер недоступен. Попробуй позже.'); }
    finally { submitting.current = false; setBusy(false); }
  }

  return <main className="login-shell"><section className="login-card">
    <div className="login-brand">Lentaro</div>
    <h1>{form.title}</h1>
    <form onSubmit={submit}>
      {mode === 'register' && <><label htmlFor="account-name">Имя (необязательно)</label>
        <input id="account-name" autoComplete="given-name" maxLength={40} value={displayName} disabled={busy} onChange={event => setDisplayName(event.target.value)} /></>}
      <label htmlFor="account-email">Email</label>
      <input id="account-email" type="email" autoComplete="email" required maxLength={320} value={email}
        disabled={busy} onChange={event => { if (mode === 'register' && event.target.value !== email) legal.reset(); setEmail(event.target.value); }} />
      {form.password && <>
        <label htmlFor="account-password">Пароль</label>
        <small id="account-password-rule">От 12 до 128 символов</small>
        <input id="account-password" aria-describedby="account-password-rule" type="password" autoComplete={form.password} required minLength={12}
          maxLength={128} value={password} disabled={busy} onChange={event => setPassword(event.target.value)} />
      </>}
      {mode === 'register' && legal.syntheticOnly && <>
        <label htmlFor="synthetic-ticket">Одноразовый код учебной проверки</label>
        <input id="synthetic-ticket" type="password" autoComplete="off" autoCapitalize="none" spellCheck={false} minLength={43} maxLength={43} required value={syntheticTicket} disabled={busy} onChange={event => setSyntheticTicket(event.target.value)} />
      </>}
      {legal.fields}
      {error && <p role="alert" className="login-error">{error}</p>}
      {notice && <p role="status">{notice}</p>}
      <button type="submit" disabled={busy || legal.blocked}>{busy ? 'Отправляем…' : form.button}</button>
    </form>
    <nav className="account-links" aria-label="Вход"><Link href="/login">Войти в Lentaro</Link></nav>
  </section></main>;
}
