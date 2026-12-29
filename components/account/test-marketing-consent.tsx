'use client';

import Link from 'next/link.js';
import { useEffect, useRef, useState } from 'react';
import type { TestMarketingStatus } from '../../lib/server/auth/test-marketing-choice';

const endpoint = '/api/auth/marketing-consent';
const labels: Record<TestMarketingStatus, string> = {
  UNRECORDED: 'Учебной маркетинговой отметки нет', DECLINED: 'Учебное маркетинговое согласие не дано',
  TEST_RECORDED: 'Учебная маркетинговая отметка записана', WITHDRAWN: 'Учебная маркетинговая отметка отозвана',
};
type State = { kind: 'loading' | 'unauthorized' | 'forbidden' | 'error' } | { kind: 'ready'; status: TestMarketingStatus };
function parseStatus(raw: unknown): TestMarketingStatus | null {
  if (!raw || typeof raw !== 'object') return null;
  const data = raw as Record<string, unknown>;
  return data.mode === 'TEST' && typeof data.status === 'string' && Object.hasOwn(labels, data.status) ? data.status as TestMarketingStatus : null;
}
async function readStatus(signal: AbortSignal): Promise<State> {
  try {
    const response = await fetch(endpoint, { method: 'GET', cache: 'no-store', credentials: 'same-origin', signal });
    if (response.status === 401) return { kind: 'unauthorized' };
    if (response.status === 403) return { kind: 'forbidden' };
    if (response.status !== 200) return { kind: 'error' };
    const status = parseStatus(await response.json());
    return status ? { kind: 'ready', status } : { kind: 'error' };
  } catch { return { kind: 'error' }; }
}

export function TestMarketingConsent() {
  const [requestId, setRequestId] = useState(0);
  const [result, setResult] = useState<{ requestId: number; state: State }>({ requestId: -1, state: { kind: 'loading' } });
  const [busy, setBusy] = useState(false);
  const [uncertain, setUncertain] = useState(false);
  const pending = useRef<AbortController | null>(null);
  const state: State = result.requestId === requestId ? result.state : { kind: 'loading' };
  useEffect(() => () => { pending.current?.abort(); pending.current = null; }, []);
  useEffect(() => {
    const controller = new AbortController();
    let active = true;
    const timeout = setTimeout(() => { if (active) { controller.abort(); setResult({ requestId, state: { kind: 'error' } }); } }, 10_000);
    void readStatus(controller.signal).then(next => {
      if (active && !controller.signal.aborted) { clearTimeout(timeout); setResult({ requestId, state: next }); }
    });
    return () => { active = false; clearTimeout(timeout); controller.abort(); };
  }, [requestId]);

  async function withdraw() {
    if (pending.current || state.kind !== 'ready' || state.status !== 'TEST_RECORDED') return;
    const controller = new AbortController(); pending.current = controller;
    setBusy(true); setUncertain(false);
    const timeout = setTimeout(() => controller.abort(), 10_000);
    try {
      const response = await fetch(endpoint, { method: 'POST', cache: 'no-store', credentials: 'same-origin', signal: controller.signal,
        headers: { 'Content-Type': 'application/json' }, body: '{}' });
      const confirmed = response.status === 200 && parseStatus(await response.json()) === 'WITHDRAWN';
      if (pending.current === controller) setUncertain(!confirmed);
    } catch { if (pending.current === controller) setUncertain(true); }
    finally {
      clearTimeout(timeout);
      if (pending.current === controller) {
        pending.current = null; setBusy(false);
        // Read back after either response. No blind retry or inferred success.
        setRequestId(value => value + 1);
      }
    }
  }
  return <main className="login-shell"><section className="login-card">
    <div className="login-brand">Lentaro</div><h1>Управление учебной маркетинговой отметкой</h1>
    <p>Только TEST. Реальные рассылки не выполняются. Отзыв не меняет оплату, доступ, условия или отметку ознакомления с политикой.</p>
    {busy ? <p role="status">Проверяем отзыв…</p> : state.kind === 'ready' ? <>
      <p role="status">{labels[state.status]}</p>
      {state.status === 'TEST_RECORDED' && <button type="button" onClick={() => { void withdraw(); }}>Отозвать учебную отметку</button>}
    </> : state.kind === 'loading' ? <p role="status">Проверяем учебную отметку…</p> : <p role="alert" className="login-error">{state.kind === 'unauthorized' ? 'Войди в свой учебный аккаунт.' : state.kind === 'forbidden' ? 'Этот раздел доступен только для собственного учебного аккаунта.' : 'Не удалось получить состояние учебной отметки.'}</p>}
    {uncertain && !(state.kind === 'ready' && state.status === 'WITHDRAWN') && <p role="alert" className="login-error">Результат запроса не подтверждён. Сначала проверь текущее состояние, не повторяй действие вслепую.</p>}
    <button type="button" disabled={busy || state.kind === 'loading'} onClick={() => setRequestId(value => value + 1)}>Обновить состояние</button>
    <p><Link href="/legal">Условия и политика</Link></p>{state.kind === 'unauthorized' && <p><Link href="/login">Войти</Link></p>}
  </section></main>;
}
