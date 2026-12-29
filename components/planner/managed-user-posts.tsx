'use client';

import { useEffect, useRef, useState } from 'react';
import Link from 'next/link.js';

type Target = { provider: string; scheduledAt: string | null; publication: { status: string } | null; rescheduleRevision?: string };
type Post = { id: string; status: string; editBlockedReason?: string | null; targets: Target[] };
type Transfer = { postId: string; provider: string; previous: string; revision: string; value: string };

function moscowInput(value: string) {
  return new Date(Date.parse(value) + 3 * 3600000).toISOString().slice(0, 16);
}
function futureMoscowValue(value: string): string | null {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(value)) return null;
  const date = new Date(`${value}:00+03:00`);
  if (!Number.isFinite(date.getTime()) || date.getTime() <= Date.now() || moscowInput(date.toISOString()) !== value) return null;
  return date.toISOString();
}
// The control edits minutes, while a stored schedule can include seconds.
// A confirmation must not move that schedule unless its displayed minute changed.
function changedFutureSchedule(selection: Transfer | null): string | null {
  if (!selection || selection.value === moscowInput(selection.previous)) return null;
  return futureMoscowValue(selection.value);
}
async function loadPosts(path: string, signal: AbortSignal): Promise<Post[]> {
  const response = await fetch(path, { cache: 'no-store', signal });
  if (!response.ok) throw new Error('LOAD_FAILED');
  const body = await response.json();
  if (!Array.isArray(body.posts)) throw new Error('LOAD_FAILED');
  return body.posts;
}
function transferFailure(status: number) {
  if (status === 409) return 'Расписание или состояние публикации изменилось. Проверь обновлённый список перед переносом.';
  if (status === 503) return 'Перенос сейчас недоступен. Проверь режим стенда и состояние сервиса.';
  if (status === 403 || status === 401) return 'Перенос недоступен. Проверь доступ агента и подключение площадки.';
  if (status === 422) return 'Выбери корректное будущее время и подтверди перенос заново.';
  return 'Результат переноса не подтверждён. Проверь состояние перед повтором.';
}

export function ManagedUserPosts({ userId, email, displayName }: { userId: string; email: string; displayName: string }) {
  const path = `/api/admin/users/${encodeURIComponent(userId)}/posts`;
  const [loadedPosts, setPosts] = useState<Post[]>([]);
  const [loadedPath, setLoadedPath] = useState<string | null>(null);
  const loading = loadedPath !== path;
  const posts = loading ? [] : loadedPosts;
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const [pendingSelection, setSelection] = useState<Transfer | null>(null);
  const selection = loading ? null : pendingSelection;
  const lifetime = useRef<AbortController | null>(null);
  const inFlight = useRef<AbortController | null>(null);
  const dialog = useRef<HTMLDialogElement | null>(null);
  const choosing = selection !== null;
  useEffect(() => {
    const controller = new AbortController(); lifetime.current = controller; inFlight.current = null;
    void loadPosts(path, controller.signal).then(value => {
      if (!controller.signal.aborted) {
        setPosts(value); setSelection(null); setError(''); setNotice(''); setBusy(false); setLoadedPath(path);
      }
    }).catch(() => {
      if (!controller.signal.aborted) {
        setPosts([]); setSelection(null); setNotice(''); setBusy(false);
        setError('Не удалось загрузить публикации. Обнови страницу.'); setLoadedPath(path);
      }
    });
    return () => controller.abort();
  }, [path]);
  useEffect(() => {
    if (!choosing) return;
    const element = dialog.current; element?.showModal();
    return () => { if (element?.open) element.close(); };
  }, [choosing]);

  function choose(post: Post, target: Target) {
    if (busy || inFlight.current || post.editBlockedReason || !target.rescheduleRevision || !target.scheduledAt ||
        (target.publication?.status !== 'SCHEDULED' && target.publication?.status !== 'QUEUED')) return;
    setError(''); setNotice('');
    setSelection({ postId: post.id, provider: target.provider, previous: target.scheduledAt,
      revision: target.rescheduleRevision, value: moscowInput(target.scheduledAt) });
  }
  async function confirm() {
    const controller = lifetime.current;
    const chosen = selection;
    if (!controller || controller.signal.aborted || !chosen || inFlight.current) return;
    const scheduledAt = changedFutureSchedule(chosen);
    if (!scheduledAt) return;
    inFlight.current = controller; setBusy(true); setError(''); setNotice('');
    let accepted = false, failure = '';
    try {
      try {
        const response = await fetch(path, { method: 'PATCH', cache: 'no-store', signal: controller.signal,
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ postId: chosen.postId, provider: chosen.provider, scheduledAt, rescheduleRevision: chosen.revision }) });
        if (controller.signal.aborted) return;
        accepted = response.ok;
        if (!accepted) failure = transferFailure(response.status);
      } catch { failure = 'Результат переноса не подтверждён. Проверь текущее расписание перед повтором.'; }
      try {
        if (controller.signal.aborted) return;
        const refreshed = await loadPosts(path, controller.signal);
        if (controller.signal.aborted) return;
        setPosts(refreshed);
        const actual = refreshed.find(post => post.id === chosen.postId)?.targets.find(target => target.provider === chosen.provider);
        if (accepted && actual?.scheduledAt && Date.parse(actual.scheduledAt) === Date.parse(scheduledAt)) setNotice('Дата публикации изменена.');
        else if (accepted) failure = 'Не удалось подтвердить новое время. Проверь текущее расписание.';
      } catch {
        if (!controller.signal.aborted) {
          // Do not allow another action using the pre-mutation snapshot.
          setPosts([]);
          failure = 'Не удалось обновить расписание. Обнови страницу перед повтором.';
        }
      }
    } finally {
      if (inFlight.current === controller) inFlight.current = null;
      if (!controller.signal.aborted) {
        setSelection(null); setBusy(false);
        if (failure) setError(failure);
      }
    }
  }
  const canConfirm = changedFutureSchedule(selection) !== null;
  return <main className="users-shell"><section className="users-card">
    <Link href="/admin/users">← Пользователи</Link><h1>{displayName}</h1><p>{email}</p><p>Время публикации — московское (МСК).</p>
    {!loading && error && <p role="alert">{error}</p>}{!loading && notice && <p role="status">{notice}</p>}
    {loading ? <p role="status">Загрузка публикаций…</p> : !posts.length && !error ? <p>Публикаций пока нет.</p> : null}
    {posts.length > 0 && <table className="users-list"><thead><tr><th>Пост</th><th>Статус</th><th>Площадка и время</th></tr></thead><tbody>{posts.map(post => <tr key={post.id}>
      <td><strong>По расписанию</strong></td>
      <td>{post.targets.every(target => target.publication?.status === 'PUBLISHED') ? 'Опубликован' : post.status}</td>
      <td>{post.targets.map(target => <div key={target.provider} style={{ marginBottom: 8 }}>
        <p>{target.provider.toUpperCase()} {target.scheduledAt ? <time dateTime={target.scheduledAt}>{new Date(target.scheduledAt).toLocaleString('ru-RU', { timeZone: 'Europe/Moscow' })} МСК</time> : '—'}</p>
        <button type="button" disabled={busy || !!post.editBlockedReason || !target.rescheduleRevision || !target.scheduledAt || (target.publication?.status !== 'SCHEDULED' && target.publication?.status !== 'QUEUED')} onClick={() => choose(post, target)}>Изменить время</button>
        {!target.rescheduleRevision && <small>Перенос недоступен: проверь состояние публикации.</small>}
      </div>)}</td>
    </tr>)}</tbody></table>}
    {selection && <dialog ref={dialog} aria-labelledby="admin-reschedule-title" aria-describedby="admin-reschedule-description" onCancel={event => { event.preventDefault(); if (!inFlight.current) setSelection(null); }}>
      <h2 id="admin-reschedule-title">Перенести публикацию?</h2>
      <p id="admin-reschedule-description">Агент: {displayName}. Площадка: {selection.provider.toUpperCase()}. Сейчас: {new Date(selection.previous).toLocaleString('ru-RU', { timeZone: 'Europe/Moscow' })} МСК. Изменится только выбранная публикация.</p>
      <label>Новое время (МСК)<input type="datetime-local" value={selection.value} disabled={busy} onChange={event => setSelection(current => current ? { ...current, value: event.target.value } : current)} /></label>
      {!canConfirm && <p>Выбери другое будущее время.</p>}
      <div className="user-confirm-actions">
        <button type="button" className="user-cancel" autoFocus disabled={busy} onClick={() => { if (!inFlight.current) setSelection(null); }}>Отмена</button>
        <button type="button" disabled={busy || !canConfirm} onClick={() => { void confirm(); }}>Сохранить перенос</button>
      </div>
    </dialog>}
  </section></main>;
}
