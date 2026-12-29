'use client';

import Link from 'next/link';
import { useEffect, useState, type FormEvent } from 'react';
import {
  adminAuditActions, adminAuditReasons, adminAuditOutcomes,
  type AdminAuditReason, type AdminAuditOutcome, type AdminAuditEventDto,
} from '../../lib/contracts/admin-audit';

const PAGE_SIZE = 25;
const refPattern = /^[0-9a-f]{64}$/;
const operationPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const timestampPattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const moscowTime = new Intl.DateTimeFormat('ru-RU', { timeZone: 'Europe/Moscow', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
/* A rollback runtime may read events persisted by a newer compatible schema.
   Do not add these actions to the old DB/write/filter contract. The reader
   understands only this exact finite forward vocabulary. */
const readableAuditActions = [
  ...adminAuditActions, 'SUBSCRIPTION_SETTINGS_UPDATE', 'PROMO_CREATE', 'PROMO_UPDATE', 'USER_GRANT_TRIAL', 'POST_RETRY',
] as const;
type ReadAction = typeof readableAuditActions[number];
type ReadEvent = Omit<AdminAuditEventDto, 'action'> & { action: ReadAction };
const actions: Record<ReadAction, string> = {
  USER_BLOCK: 'Блокировка пользователя', USER_RESTORE: 'Снятие блокировки', USER_SET_EXPIRY: 'Изменение срока ручного доступа',
  USER_UNLIMITED: 'Бессрочный ручной доступ', USER_DELETE: 'Удаление аккаунта', USER_RESET_PASSWORD: 'Выдача ссылки для сброса пароля',
  USER_REVOKE_SESSIONS: 'Отзыв сессий', INVITATION_CREATE: 'Создание приглашения', INVITATION_REVOKE: 'Обработка запроса на отзыв приглашения',
  LIBRARY_SHARE: 'Открытие общего доступа к материалу', LIBRARY_UNSHARE: 'Снятие общего доступа к материалу', LIBRARY_EXPIRE: 'Автоистечение материала каталога', POST_RESCHEDULE: 'Перенос публикации',
  SUBSCRIPTION_SETTINGS_UPDATE: 'Настройка пробного доступа и скидок', PROMO_CREATE: 'Создание промокода', PROMO_UPDATE: 'Изменение промокода',
  USER_GRANT_TRIAL: 'Выдача пробного доступа', POST_RETRY: 'Запрос на возврат публикации в очередь',
};
const actionDetails: Partial<Record<ReadAction, string>> = {
  USER_RESTORE: 'Снятие блокировки не гарантирует доступ: оплата, подтверждение почты и срок доступа проверяются отдельно.',
  USER_RESET_PASSWORD: 'Выдача ссылки не означает смену пароля и не подтверждает получение ссылки пользователем.',
  INVITATION_REVOKE: 'Запись может отражать обработку уже истёкшего приглашения или отсутствие изменений, а не фактический отзыв.',
  SUBSCRIPTION_SETTINGS_UPDATE: 'Запись об изменении настроек, не об оплате или текущих условиях доступа.',
  PROMO_CREATE: 'Запись о создании настройки промокода, не о погашении или оплате.',
  PROMO_UPDATE: 'Запись об изменении настройки промокода, не об оплате или текущей доступности.',
  USER_GRANT_TRIAL: 'Запись о пробном доступе не означает оплату или действующий доступ сейчас.',
  POST_RETRY: 'Запрос на возврат в очередь не подтверждает отправку, её успешность или состояние текущей задачи.',
};
const reasons: Record<AdminAuditReason, string> = {
  OWNER_REQUEST: 'Административное решение', SECURITY: 'Безопасность', SUPPORT: 'Поддержка',
  INVITE_MANAGEMENT: 'Управление приглашениями', CATALOG_CHANGE: 'Изменение каталога', CATALOG_EXPIRY: 'Срок актуальности истёк', SCHEDULE_CHANGE: 'Изменение расписания',
};
const outcomes: Record<AdminAuditOutcome, { label: string; detail: string }> = {
  DB_COMMITTED: { label: 'Изменение сохранено в базе', detail: 'Это не подтверждение внешних операций.' },
  NO_CHANGE: { label: 'Без изменений', detail: 'Состояние не было изменено.' },
  CLEANUP_PENDING: { label: 'Очистка ожидала на момент записи', detail: 'На момент записи изменение сохранено в базе. Удаление файлов и очистка очереди не подтверждены. Текущий статус не проверяется.' },
  QUEUE_RECONCILE_PENDING: { label: 'Сверка очереди ожидала на момент записи', detail: 'На момент записи изменение расписания сохранено в базе, но обновление задачи очереди не подтверждено. Это не подтверждение публикации; текущий статус не проверяется.' },
  REJECTED: { label: 'Отклонено', detail: 'Записано наблюдение об отклонённом действии.' },
  FAILED: { label: 'Ошибка', detail: 'Записано наблюдение ошибки; нет основания считать изменение подтверждённым.' },
  UNKNOWN: { label: 'Исход неизвестен', detail: 'На момент записи результат не подтверждён. Текущий статус не проверяется.' },
};

type Filters = { action: string; outcome: string; targetUserRef: string; actorRef: string };
const blankFilters: Filters = { action: '', outcome: '', targetUserRef: '', actorRef: '' };
type Query = { id: number; filters: Filters; cursors: (string | null)[] };
type AuditPage = { events: ReadEvent[]; nextCursor: string | null };
type State = { kind: 'loading' | 'unauthorized' | 'forbidden' | 'invalid' | 'error' } | { kind: 'ready'; page: AuditPage };

// Only the approved event vocabulary, canonical UTC timestamp and pseudonymous
// references may reach the UI. Extra server fields and raw errors are ignored.
// A malformed page is unavailable, not an apparently empty audit journal.
function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid audit response');
  return value as Record<string, unknown>;
}
function matching(value: unknown, pattern: RegExp): string {
  if (typeof value !== 'string' || !pattern.test(value)) throw new Error('Invalid audit field');
  return value;
}
function member<T extends string>(value: unknown, allowed: readonly T[]): T {
  if (typeof value !== 'string' || !(allowed as readonly string[]).includes(value)) throw new Error('Invalid audit vocabulary');
  return value as T;
}
function timestamp(value: unknown) {
  const at = matching(value, timestampPattern);
  const parsed = new Date(at);
  if (!Number.isFinite(parsed.getTime()) || parsed.toISOString() !== at) throw new Error('Invalid audit date');
  return at;
}
function boundary(row: ReadEvent) { return `${row.occurredAt}@${row.operationId}`; }
function parsePage(raw: unknown, cursor: string | null, actionFilter: string): AuditPage {
  const page = record(raw);
  if (!Array.isArray(page.events) || page.events.length > PAGE_SIZE) throw new Error('Invalid audit page');
  const events = page.events.map((item): ReadEvent => {
    const row = record(item);
    const action = member(row.action, actionFilter ? adminAuditActions : readableAuditActions);
    if (actionFilter && action !== actionFilter) throw new Error('Mismatched audit action');
    return {
      operationId: matching(row.operationId, operationPattern), relatedOperationId: row.relatedOperationId === null ? null : matching(row.relatedOperationId, operationPattern),
      actorRef: matching(row.actorRef, refPattern), subjectRef: matching(row.subjectRef, refPattern), targetUserRef: row.targetUserRef === null ? null : matching(row.targetUserRef, refPattern),
      action, reason: member(row.reason, adminAuditReasons), outcome: member(row.outcome, adminAuditOutcomes), occurredAt: timestamp(row.occurredAt),
    };
  });
  let previous = cursor;
  const operationIds = new Set<string>();
  for (const row of events) {
    const current = boundary(row);
    if ((previous !== null && current >= previous) || operationIds.has(row.operationId)) throw new Error('Invalid audit order');
    previous = current;
    operationIds.add(row.operationId);
  }
  if (page.nextCursor === null) return { events, nextCursor: null };
  const last = events.at(-1);
  if (events.length !== PAGE_SIZE || !last || page.nextCursor !== boundary(last)) throw new Error('Invalid audit cursor');
  return { events, nextCursor: boundary(last) };
}
function validFilters(draft: Filters): Filters | null {
  const filters = { ...draft, targetUserRef: draft.targetUserRef.trim(), actorRef: draft.actorRef.trim() };
  if ((filters.action && !(adminAuditActions as readonly string[]).includes(filters.action)) || (filters.outcome && !(adminAuditOutcomes as readonly string[]).includes(filters.outcome)) ||
      (filters.targetUserRef && !refPattern.test(filters.targetUserRef)) || (filters.actorRef && !refPattern.test(filters.actorRef))) return null;
  return filters;
}
async function readAudit(query: Query, signal: AbortSignal): Promise<State> {
  try {
    const params = new URLSearchParams({ limit: String(PAGE_SIZE) });
    for (const [key, value] of Object.entries(query.filters)) if (value) params.set(key, value);
    const cursor = query.cursors.at(-1) ?? null;
    if (cursor !== null) params.set('cursor', cursor);
    const response = await fetch(`/api/admin/audit?${params.toString()}`, { method: 'GET', cache: 'no-store', credentials: 'same-origin', signal });
    if (response.status === 401) return { kind: 'unauthorized' };
    if (response.status === 403) return { kind: 'forbidden' };
    if (response.status === 400) return { kind: 'invalid' };
    if (response.status !== 200) return { kind: 'error' };
    return { kind: 'ready', page: parsePage(await response.json(), cursor, query.filters.action) };
  } catch { return { kind: 'error' }; }
}
const shortRef = (ref: string) => `${ref.slice(0, 12)}…`;
function AuditEvent({ event }: { event: ReadEvent }) {
  const outcome = outcomes[event.outcome];
  return <article className="admin-audit-event" data-audit-event={event.operationId} data-outcome={event.outcome}>
    <div className="admin-audit-event-top"><div><time dateTime={event.occurredAt}>{moscowTime.format(new Date(event.occurredAt))} МСК</time><h2>{actions[event.action]}</h2></div><span className="admin-audit-outcome">{outcome.label}</span></div>
    <p className="admin-audit-reason">Основание: <strong>{reasons[event.reason]}</strong></p><p className="admin-audit-detail">{outcome.detail}</p>
    {actionDetails[event.action] && <p className="admin-audit-detail">{actionDetails[event.action]}</p>}
    <div className="admin-audit-refs"><span>Код администратора <code>{shortRef(event.actorRef)}</code></span><span>Код объекта <code>{shortRef(event.subjectRef)}</code></span>{event.targetUserRef !== null && <span>Код пользователя <code>{shortRef(event.targetUserRef)}</code></span>}</div>
    <details className="admin-audit-codes"><summary>Коды записи</summary><dl>
      <div><dt>Операция</dt><dd><code>{event.operationId}</code></dd></div>
      {event.relatedOperationId !== null && <div><dt>Связанная операция</dt><dd><code>{event.relatedOperationId}</code></dd></div>}
      <div><dt>Код администратора</dt><dd><code>{event.actorRef}</code></dd></div>
      <div><dt>Код объекта</dt><dd><code>{event.subjectRef}</code></dd></div>
      {event.targetUserRef !== null && <div><dt>Код пользователя</dt><dd><code>{event.targetUserRef}</code></dd></div>}
    </dl></details>
  </article>;
}

export function AdminAuditJournal() {
  const [draft, setDraft] = useState<Filters>(blankFilters);
  const [filterError, setFilterError] = useState(false);
  const [query, setQuery] = useState<Query>({ id: 0, filters: blankFilters, cursors: [null] });
  const [result, setResult] = useState<{ id: number; state: State }>({ id: -1, state: { kind: 'loading' } });
  const state: State = result.id === query.id ? result.state : { kind: 'loading' };
  useEffect(() => {
    const controller = new AbortController();
    let active = true;
    const timeout = setTimeout(() => {
      if (!active) return;
      controller.abort();
      setResult({ id: query.id, state: { kind: 'error' } });
    }, 10_000);
    void readAudit(query, controller.signal).then(next => {
      if (active && !controller.signal.aborted) { clearTimeout(timeout); setResult({ id: query.id, state: next }); }
    });
    return () => { active = false; clearTimeout(timeout); controller.abort(); };
  }, [query]);
  function updateDraft(key: keyof Filters, value: string) { setDraft(current => ({ ...current, [key]: value })); setFilterError(false); }
  function apply(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const filters = validFilters(draft);
    if (!filters) { setFilterError(true); return; }
    setFilterError(false);
    setDraft(filters);
    setQuery(current => ({ id: current.id + 1, filters, cursors: [null] }));
  }
  function reset() {
    setDraft(blankFilters); setFilterError(false);
    setQuery(current => ({ id: current.id + 1, filters: blankFilters, cursors: [null] }));
  }
  function refresh() { setQuery(current => ({ ...current, id: current.id + 1, cursors: [null] })); }
  function next() {
    const cursor = state.kind === 'ready' ? state.page.nextCursor : null;
    if (cursor === null) return;
    setQuery(current => current.id !== query.id || current.cursors.includes(cursor) ? current : { ...current, id: current.id + 1, cursors: [...current.cursors, cursor] });
  }
  function previous() {
    setQuery(current => current.id !== query.id || current.cursors.length < 2 ? current : { ...current, id: current.id + 1, cursors: current.cursors.slice(0, -1) });
  }
  const accessDenied = state.kind === 'forbidden' || state.kind === 'unauthorized';
  const loading = state.kind === 'loading';
  const hasFilters = Object.values(query.filters).some(Boolean);
  return <main className="admin-shell admin-audit-journal"><div className="admin-audit-inner">
    <header className="admin-audit-heading"><div><Link href="/admin" className="admin-back">← Обзор</Link><h1>Журнал действий</h1><p>Записанные административные операции и их исходы. Только просмотр.</p></div>
      {!accessDenied && <button type="button" className="admin-audit-secondary" data-audit-control="refresh" disabled={loading} onClick={refresh}>Обновить журнал</button>}
    </header>
    <p className="admin-audit-notice">Время МСК. Коды псевдонимны, не имена или email. Запись об изменении в базе не подтверждает внешнюю доставку, очистку или сверку очереди. Исход отражает момент записи, а не текущую проверку. Журнал не является полной историей всех действий сервиса.</p>
    {!accessDenied && <form className="admin-audit-filter-panel" data-audit-filters="true" onSubmit={apply}>
      <div className="admin-audit-filter-fields">
        <label>Действие<select data-audit-filter="action" value={draft.action} onChange={event => updateDraft('action', event.currentTarget.value)}><option value="">Все действия</option>{adminAuditActions.map(action => <option key={action} value={action}>{actions[action]}</option>)}</select></label>
        <label>Исход<select data-audit-filter="outcome" value={draft.outcome} onChange={event => updateDraft('outcome', event.currentTarget.value)}><option value="">Все исходы</option>{adminAuditOutcomes.map(outcome => <option key={outcome} value={outcome}>{outcomes[outcome].label}</option>)}</select></label>
      </div>
      <details className="admin-audit-advanced"><summary>Фильтр по кодам записи</summary><p>Используй только полный 64-символьный код из записи журнала, не email или пароль.</p><div className="admin-audit-filter-fields">
        <label>Код пользователя<input data-audit-filter="targetUserRef" type="text" value={draft.targetUserRef} maxLength={128} autoComplete="off" spellCheck={false} onChange={event => updateDraft('targetUserRef', event.currentTarget.value)} /></label>
        <label>Код администратора<input data-audit-filter="actorRef" type="text" value={draft.actorRef} maxLength={128} autoComplete="off" spellCheck={false} onChange={event => updateDraft('actorRef', event.currentTarget.value)} /></label>
      </div></details>
      {filterError && <p role="alert" className="admin-audit-filter-error">Неверный фильтр. Выбери действие и исход из списка; для поиска по коду нужен полный 64-символьный код. Прежние применённые фильтры не изменились.</p>}
      <div className="admin-audit-filter-actions"><button type="submit" className="admin-audit-primary">Применить фильтры</button><button type="button" className="admin-audit-secondary" data-audit-control="reset" onClick={reset}>Сбросить</button></div>
    </form>}
    <section aria-label="Записи журнала" aria-busy={loading} className="admin-audit-results">
      {state.kind === 'ready' ? <>
        <p role="status" className="admin-audit-count">Страница {query.cursors.length} · Показано {state.page.events.length} записей (до {PAGE_SIZE} на странице)</p>
        {state.page.events.length > 0 ? <div className="admin-audit-list">{state.page.events.map(event => <AuditEvent key={event.operationId} event={event} />)}</div> : <p className="admin-audit-message">{query.cursors.length > 1 ? 'На этой странице записей нет.' : hasFilters ? 'Нет записей по указанным фильтрам.' : 'Записей пока нет.'}</p>}
      </> : loading ? <p role="status" className="admin-audit-message">Загрузка журнала…</p> : <div role="alert" className="admin-audit-message"><h2>{state.kind === 'unauthorized' ? 'Сессия истекла' : state.kind === 'forbidden' ? 'Журнал доступен только администратору' : state.kind === 'invalid' ? 'Не удалось применить фильтр или открыть страницу' : 'Журнал временно недоступен'}</h2><p>{state.kind === 'unauthorized' ? 'Войди заново.' : state.kind === 'forbidden' ? 'Нет права просмотра записей.' : state.kind === 'invalid' ? 'Сбрось фильтры и повтори просмотр.' : 'Не удалось получить достоверные записи. Попробуй обновить журнал.'}</p>{state.kind === 'unauthorized' && <Link href="/login">Войти</Link>}</div>}
    </section>
    {!accessDenied && <nav aria-label="Страницы журнала" className="admin-audit-pages">
      <button type="button" className="admin-audit-secondary" data-audit-control="previous" disabled={loading || query.cursors.length === 1} onClick={previous}>← Более новые</button>
      <span>Страница {query.cursors.length}</span>
      <button type="button" className="admin-audit-secondary" data-audit-control="next" disabled={state.kind !== 'ready' || state.page.nextCursor === null} onClick={next}>Более старые →</button>
    </nav>}
    <p className="admin-audit-pagination-note">Обновление возвращает к началу с применёнными фильтрами. Число всех записей не подсчитывается.</p>
  </div></main>;
}
