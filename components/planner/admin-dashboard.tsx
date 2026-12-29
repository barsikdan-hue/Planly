'use client';

import Link from 'next/link';
import { useEffect, useState, type ReactNode } from 'react';
import { DASHBOARD_RECEIPT_HEADER, dashboardStatusOnReceipt, deriveAdminDashboardStatus, type AdminDashboardStatus } from '../../lib/contracts/admin-dashboard-status';

const MOSCOW = 'Europe/Moscow';
const numberFormat = new Intl.NumberFormat('ru-RU');
const unknownValue = 'Нет данных';
const snapshotFormat = new Intl.DateTimeFormat('ru-RU', { timeZone: MOSCOW, dateStyle: 'short', timeStyle: 'short' });
const monthFormat = new Intl.DateTimeFormat('ru-RU', { timeZone: 'UTC', month: 'long', year: 'numeric' });
const moscowDayFormat = new Intl.DateTimeFormat('sv-SE', { timeZone: MOSCOW, year: 'numeric', month: '2-digit', day: '2-digit' });
const displayCount = (value: number | null) => value === null ? unknownValue : numberFormat.format(value);
function displayKopeks(value: string | null) {
  if (value === null) return unknownValue;
  const amount = BigInt(value);
  return `${numberFormat.format(amount / BigInt(100))},${String(amount % BigInt(100)).padStart(2, '0')} ₽`;
}

// Validate the subset of the read-only DTO actually rendered. Never treat a
// missing or malformed response as a 0; additive diagnostics may be absent.
function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid dashboard response');
  return value as Record<string, unknown>;
}
function count(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw new Error('Invalid dashboard count');
  return value;
}
function nullableCount(value: unknown) { return value === null ? null : count(value); }
function optionalCount(value: unknown) { return value === undefined ? null : nullableCount(value); }
function day(value: unknown): string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) throw new Error('Invalid dashboard day');
  const parsed = new Date(value + 'T00:00:00Z');
  if (!Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== value) throw new Error('Invalid dashboard day');
  return value;
}
function parseDashboard(raw: unknown) {
  const data = object(raw), users = object(data.users), billing = object(data.billing), publications = object(data.publications);
  if (typeof data.asOf !== 'string' || data.timeZone !== MOSCOW || !Number.isFinite(Date.parse(data.asOf))) throw new Error('Invalid dashboard timestamp');
  const today = moscowDayFormat.format(new Date(data.asOf));
  const monthStartMoscow = day(data.monthStartMoscow);
  if (monthStartMoscow !== today.slice(0, 7) + '-01' || users.scope !== 'CURRENT_DATABASE_UNCLASSIFIED' || publications.scope !== 'CURRENT_DATABASE_UNCLASSIFIED') throw new Error('Invalid dashboard scope');
  const registered = count(users.registered), createdThisMonth = count(users.createdThisMonth);
  const mode = billing.mode;
  if ((mode !== null && mode !== 'TEST' && mode !== 'LIVE') || billing.currency !== 'RUB' || billing.scope !== 'CURRENT_DATABASE_SELECTED_BILLING_MODE' ||
      billing.status !== (mode === null ? 'CONFIG_UNAVAILABLE' : 'LOCAL_LEDGER_ONLY')) throw new Error('Invalid billing source');
  const paid = nullableCount(billing.recordedActivePaidUsers), receipts = nullableCount(billing.confirmedReceiptCount), gross = billing.grossConfirmedKopeks;
  if ((gross !== null && (typeof gross !== 'string' || !/^(?:0|[1-9][0-9]*)$/.test(gross))) || createdThisMonth > registered || (paid !== null && paid > registered) ||
      (mode === null ? paid !== null || receipts !== null || gross !== null : paid === null || receipts === null || gross === null || (receipts === 0) !== (gross === '0'))) throw new Error('Invalid billing count');
  if (typeof publications.dispatchBlocked !== 'boolean' || !Array.isArray(publications.history) || publications.history.length !== 7) throw new Error('Invalid publication source');
  const dispatchBlocked = publications.dispatchBlocked;
  const dueNow = nullableCount(publications.dueNowPendingTargets), overdue = nullableCount(publications.overduePendingTargets), dueWhileBlocked = nullableCount(publications.duePendingWhileBlocked);
  if (dispatchBlocked ? dueNow !== null || overdue !== null || dueWhileBlocked === null : dueNow === null || overdue === null || dueWhileBlocked !== null) throw new Error('Invalid dispatch state');
  const week = publications.history.map((item, index) => {
    const row = object(item);
    const dayMoscow = day(row.dayMoscow);
    const expected = new Date(Date.parse(today + 'T00:00:00Z') - (6 - index) * 86_400_000).toISOString().slice(0, 10);
    if (dayMoscow !== expected || row.historicalFailedTargets !== null) throw new Error('Invalid dashboard history');
    return { dayMoscow, success: count(row.recordedSuccessfulTargets), currentFailed: count(row.currentFailedTargetsByLastAttempt) };
  });
  return {
    asOf: data.asOf, monthStartMoscow, registered, createdThisMonth, mode, paid, receipts, gross,
    dispatchBlocked, dueNow, overdue, dueWhileBlocked, overdueThreshold: count(publications.overdueThresholdMinutes), week,
    failed: count(publications.currentFailedTargets), ambiguous: count(publications.ambiguousTargets), reconnect: count(publications.reconnectTargets),
    anomalies: count(publications.scopeAnomalyTargets), billingHold: count(publications.billingHoldTargets), undated: count(publications.undatedCurrentFailedTargets),
    // These are independent diagnostics, not additive categories. Do not
    // substitute the older exclusive publishingTargets as a health signal.
    unresolvedPublishing: optionalCount(publications.unresolvedPublishingTargets), recordedReceipts: optionalCount(publications.recordedReceiptTargets),
  };
}
type DashboardData = ReturnType<typeof parseDashboard>;
type LoadState = { kind: 'loading' | 'unauthorized' | 'forbidden' | 'error' } | { kind: 'ready'; data: DashboardData; status: AdminDashboardStatus };
const unavailableStatus = deriveAdminDashboardStatus(null, 0);

async function readDashboard(signal: AbortSignal): Promise<LoadState> {
  try {
    const id = globalThis.crypto?.randomUUID?.() ?? null;
    const start = globalThis.performance?.now() ?? NaN;
    const response = await fetch('/api/admin/dashboard', { method: 'GET', cache: 'no-store', credentials: 'same-origin', signal,
      headers: id ? { [DASHBOARD_RECEIPT_HEADER]: id } : undefined });
    if (response.status === 401) return { kind: 'unauthorized' };
    if (response.status === 403) return { kind: 'forbidden' };
    if (response.status !== 200) return { kind: 'error' };
    const raw: unknown = await response.json();
    const data = parseDashboard(raw);
    // Derive only from this successful owner aggregate. Never store raw data
    // or reuse a previous response as a current status after a failed request.
    return { kind: 'ready', data, status: dashboardStatusOnReceipt(raw, id, response.headers.get(DASHBOARD_RECEIPT_HEADER), (globalThis.performance?.now() ?? NaN) - start) };
  } catch { return { kind: 'error' }; }
}

function Kpi({ name, label, value, children, tone = 'default' }: { name: string; label: string; value: string; children: ReactNode; tone?: 'default' | 'attention' }) {
  return <article className={`admin-kpi admin-kpi-${tone}`} data-kpi={name}>
    <h3>{label}</h3><div className="admin-kpi-value">{value}</div><div className="admin-kpi-detail">{children}</div>
  </article>;
}
function BillingBadge({ mode }: { mode: DashboardData['mode'] }) {
  return <span className={`admin-dashboard-badge ${mode === 'TEST' ? 'admin-badge-test' : mode === 'LIVE' ? 'admin-badge-live' : 'admin-badge-muted'}`}>
    {mode === 'TEST' ? 'TEST · не реальные оплаты' : mode === 'LIVE' ? 'LIVE · локальный учёт' : 'Режим оплаты не определён'}
  </span>;
}
function SummaryCards({ data }: { data: DashboardData }) {
  return <section id="admin-kpis" aria-labelledby="admin-kpis-heading" className="admin-dashboard-section">
    <div className="admin-section-title"><h2 id="admin-kpis-heading">Обзор</h2><span>{monthFormat.format(new Date(data.monthStartMoscow + 'T00:00:00Z'))} · МСК</span></div>
    <div className="admin-kpi-grid">
      <Kpi name="users" label="Пользователи" value={displayCount(data.registered)}>
        <p>Новых учётных записей за месяц: <strong>{displayCount(data.createdThisMonth)}</strong></p><p>Сохранившиеся аккаунты в текущей базе, включая заблокированных.</p>
      </Kpi>
      <Kpi name="paid" label="Платные подписки" value={displayCount(data.paid)}>
        <BillingBadge mode={data.mode} /><p>Учтённые действующие оплаченные периоды (пользователи).</p><p>Оплаченный период не гарантирует доступ: блокировка аккаунта и подтверждение почты проверяются отдельно.</p><p>Доля: нет данных — нет сопоставимой базы пользователей по режиму.</p>
      </Kpi>
      <Kpi name="gross" label="Поступления за месяц" value={displayKopeks(data.gross)}>
        <BillingBadge mode={data.mode} /><p>Валовые подтверждённые поступления по данным Lentaro.</p><p>Подтверждённых записей: {displayCount(data.receipts)}. Не чистая выручка и не MRR.</p>
      </Kpi>
      <Kpi name="errors" label="Ошибки публикаций" value={displayCount(data.failed)} tone={data.failed > 0 || data.ambiguous > 0 || data.reconnect > 0 ? 'attention' : 'default'}>
        <p>Текущие неудачные доставки (FAILED).</p><p>Неоднозначный исход: <strong>{displayCount(data.ambiguous)}</strong> · Переподключение: <strong>{displayCount(data.reconnect)}</strong></p>
      </Kpi>
    </div>
    <p className="admin-dashboard-note">Пользователи и публикации: текущая база, без разделения происхождения TEST/LIVE. Оплата: только выбранный режим. Без сверки с платёжной системой.</p>
  </section>;
}
function WeeklyChart({ data }: { data: DashboardData }) {
  const max = Math.max(1, ...data.week.flatMap(row => [row.success, row.currentFailed]));
  return <section className="admin-dashboard-panel" aria-labelledby="admin-history-heading">
    <div className="admin-section-title"><h2 id="admin-history-heading">Публикации за 7 дней</h2><span>МСК</span></div>
    <figure className="admin-week-figure">
      <figcaption className="admin-chart-legend"><span><i className="admin-legend-success" />Записанные успешные результаты</span><span><i className="admin-legend-failed" />Текущие ошибки по дню последней попытки</span></figcaption>
      <ol className="admin-week-chart" aria-label="Семь календарных дней, число целей публикаций">
        {data.week.map(row => <li key={row.dayMoscow} data-dashboard-day={row.dayMoscow}>
          <div className="admin-chart-bars" aria-hidden="true"><div className="admin-chart-success" style={{ height: `${row.success / max * 100}%` }} /><div className="admin-chart-failed" style={{ height: `${row.currentFailed / max * 100}%` }} /></div>
          <div className="admin-chart-values"><span><span className="admin-dashboard-sr">Записанные успешные: </span>{displayCount(row.success)}</span><span><span className="admin-dashboard-sr">Текущие ошибки: </span>{displayCount(row.currentFailed)}</span></div>
          <time dateTime={row.dayMoscow}>{row.dayMoscow.slice(8, 10)}.{row.dayMoscow.slice(5, 7)}</time>
        </li>)}
      </ol>
    </figure>
    <p className="admin-dashboard-note">История всех неудачных попыток: нет данных. Текущие ошибки могут исчезнуть из ряда после успешного повтора. Одна цель = одна площадка. Записанный результат не означает независимую проверку доставки.</p>
    <p className="admin-dashboard-note">Цели с записью успешного исхода (справочно): <strong>{displayCount(data.recordedReceipts)}</strong></p>
    {data.undated > 0 && <p className="admin-dashboard-note">Текущих ошибок без даты попытки: {displayCount(data.undated)} (не входят в график).</p>}
  </section>;
}
function Diagnostics({ data, status }: { data: DashboardData; status: AdminDashboardStatus }) {
  return <section className="admin-dashboard-panel admin-diagnostics" aria-labelledby="admin-attention-heading">
    <div className="admin-section-title"><h2 id="admin-attention-heading">Требует внимания</h2></div>
    <p className={`admin-dispatch-status ${data.dispatchBlocked ? 'admin-dispatch-blocked' : ''}`}>{status.dispatch === 'UNKNOWN' ? 'Текущий статус защиты не подтверждён. Последняя сводка: ' : ''}{data.dispatchBlocked ? 'Отправка заблокирована на снимке' : 'Защитный запрет отправки не активен на снимке'}</p>
    <p className="admin-dashboard-note" data-admin-attention-state={status.attentionState}>{status.attentionState === 'FOUND'
      ? 'В снимке есть записи, которые требуют проверки.'
      : status.attentionState === 'NONE_IN_OBSERVED_SNAPSHOT'
        ? 'В этих категориях по снимку нет замечаний. Это не подтверждает исправность сервиса.'
        : 'Текущая оценка не подтверждена. Показатели ниже относятся к последней полученной сводке.'}</p>
    {status.attention.some(item => item.code === 'TEST_DISPATCH_ALLOWED_REVIEW') && <p className="admin-dashboard-note">В TEST запрет отправки не был активен на снимке: проверь настройки. Это не подтверждает реальную отправку.</p>}
    {status.attention.some(item => item.code === 'UNRESOLVED_PUBLISHING_WHILE_BLOCKED') && <p className="admin-dashboard-note">Незавершённая отправка при блокировке требует сверки. Не запускай повторную отправку вслепую.</p>}
    <dl>
      <div><dt>Текущие ошибки доставки</dt><dd>{displayCount(data.failed)}</dd></div>
      <div><dt>Неоднозначный исход</dt><dd>{displayCount(data.ambiguous)}</dd></div>
      <div><dt>Нужно переподключить сеть</dt><dd>{displayCount(data.reconnect)}</dd></div>
      <div><dt>Ограничено оплатой</dt><dd>{displayCount(data.billingHold)}</dd></div>
      <div><dt>Незавершённая отправка</dt><dd>{displayCount(data.unresolvedPublishing)}</dd></div>
      <div><dt>Аномалии связанных записей</dt><dd>{displayCount(data.anomalies)}</dd></div>
      {data.dispatchBlocked ? <div><dt>Ожидают при блокировке</dt><dd>{displayCount(data.dueWhileBlocked)}</dd></div> : <>
        <div><dt>Наступило время отправки</dt><dd>{displayCount(data.dueNow)}</dd></div>
        <div><dt>Ожидают ≥ {displayCount(data.overdueThreshold)} мин</dt><dd>{displayCount(data.overdue)}</dd></div>
      </>}
    </dl>
    <p className="admin-dashboard-note">Категории могут пересекаться; не складывай показатели. Незавершённая отправка не доказывает зависание: её длительность в сводке не измеряется. Это снимок базы, не проверка работы очереди, сервера или соцсетей.</p>
  </section>;
}

function SystemStatus({ status }: { status: AdminDashboardStatus }) {
  // A fresh-at-receipt sample is historical evidence only. This view has no
  // monitoring transport, polling or timer; it never claims present health.
  const unverified = 'Не подтверждено';
  const dispatch = status.dispatch === 'TEST_GUARD_BLOCKED' ? 'В TEST запрет отправки был активен (по снимку)'
    : status.dispatch === 'GUARD_BLOCKED' ? 'Защитный запрет был активен (по снимку)'
    : status.dispatch === 'GUARD_NOT_BLOCKED' ? 'Защитный запрет не был активен (по снимку)' : unverified;
  return <section id="admin-system-status" className="admin-dashboard-panel admin-system-status" aria-labelledby="admin-system-heading"
    data-admin-system-status="true" data-status-sample={status.sample}>
    <div className="admin-section-title"><h2 id="admin-system-heading">Состояние системы</h2>
      {status.sampledAt && <span>Снимок на <time dateTime={status.sampledAt}>{snapshotFormat.format(new Date(status.sampledAt))} МСК</time></span>}
    </div>
    <dl>
      <div><dt>Ответ сводки</dt><dd>{status.web === 'RESPONDED_AT_SAMPLE' ? 'Получен при снимке' : status.sample === 'STALE' ? 'Снимок устарел для оценки' : unverified}</dd></div>
      <div><dt>База данных</dt><dd>{status.database === 'READ_AT_SAMPLE' ? 'Отвечала при снимке' : unverified}</dd></div>
      <div><dt>Режим отправки</dt><dd>{dispatch}</dd></div>
      <div><dt>Redis</dt><dd>{unverified}</dd></div>
      <div><dt>Обработчик публикаций</dt><dd>{unverified}. Последний полный проход неизвестен.</dd></div>
      <div><dt>Хост / VPS</dt><dd>{unverified}</dd></div>
      <div><dt>Доставка в соцсети</dt><dd>{unverified}. Последняя внешняя проверка неизвестна.</dd></div>
      <div><dt>Оповещения о сбоях</dt><dd>Канал не подключён к сводке</dd></div>
    </dl>
    <p className="admin-dashboard-note">Точный режим защиты и штатная остановка обработчика не подтверждены. Режим оплаты TEST сам по себе не отключает публикации.</p>
    <p className="admin-dashboard-note">150 секунд не универсальный предел: очередь обрабатывается порциями, один полный проход может занять больше времени. Отсутствие сигнала не доказывает аварию. Сводка не проверяет процессы и доставку в соцсети.</p>
    <p className="admin-dashboard-note">Ответ базы при снимке не означает, что сервис работает сейчас. Для нового снимка нажми «Обновить сводку». Автоматической проверки и доставки тревог здесь нет.</p>
  </section>;
}

// Only link to verified existing pages or real sections on this dashboard.
// A future feature is a noninteractive tile, not a pretend admin action.
const directions = [
  { id: 'users', title: 'Пользователи', description: 'Список агентов, доступ и карточка пользователя.', status: 'Доступно', href: '/admin/users', action: 'Открыть агентов' },
  { id: 'billing', title: 'Подписки и платежи', description: 'Сроки и учтённые оплаты по агентам. Общий реестр и сверка пока недоступны.', status: 'Частично', href: '/admin/users', action: 'Посмотреть по агентам' },
  { id: 'publications', title: 'Публикации', description: 'Расписание и публикации отдельного агента. Общая очередь и ручной повтор недоступны.', status: 'Частично', href: '/admin/users', action: 'Выбрать агента' },
  { id: 'analytics', title: 'Аналитика', description: 'Сводка и недельный снимок. Конверсия: нет данных. Удержание: нет данных. История активности недоступна.', status: 'Сводка', href: '#admin-kpis', action: 'К показателям' },
  { id: 'promos', title: 'Промокоды и пробный период', description: 'Условия скидок и триалов ещё не утверждены.', status: 'Не утверждено' },
  { id: 'features', title: 'Управление функциями', description: 'Статус защитной паузы виден в сводке. Переключателей режима здесь нет.', status: 'Только просмотр', href: '#admin-publications', action: 'К статусу отправки' },
  { id: 'notifications', title: 'Уведомления', description: 'Алерты о сбоях и настройки уведомлений пока не доступны.', status: 'Не подключено' },
  { id: 'system', title: 'Состояние системы', description: 'Последний подтверждённый ответ сводки и БД. Redis, обработчик, сервер и соцсети не проверяются.', status: 'Частично', href: '#admin-system-status', action: 'К состоянию' },
  { id: 'audit', title: 'Журнал действий', description: 'Записанные административные операции и их исходы. Только просмотр.', status: 'Только просмотр', href: '/admin/audit', action: 'Открыть журнал' },
] as const;
function Directions({ snapshotAvailable }: { snapshotAvailable: boolean }) {
  return <section className="admin-dashboard-section" aria-labelledby="admin-directions-heading">
    <div className="admin-section-title"><h2 id="admin-directions-heading">Управление сервисом</h2><span>9 направлений</span></div>
    <div className="admin-direction-grid">{directions.map((item, index) => {
      const available = 'href' in item && (!item.href.startsWith('#') || snapshotAvailable);
      return <article className={`admin-direction ${available ? '' : 'admin-direction-unavailable'}`} key={item.id} data-admin-direction={item.id}>
        <div className="admin-direction-top"><span className="admin-direction-number" aria-hidden="true">{String(index + 1).padStart(2, '0')}</span><span className="admin-dashboard-badge admin-badge-muted">{available ? item.status : 'href' in item ? 'Сводка недоступна' : item.status}</span></div>
        <h3>{item.title}</h3><p>{item.description}</p>
        {available && 'href' in item ? item.href.startsWith('#') ? <a href={item.href}>{item.action} <span aria-hidden="true">↑</span></a> : <Link href={item.href}>{item.action} <span aria-hidden="true">→</span></Link> : null}
      </article>;
    })}</div>
  </section>;
}

export function AdminDashboard() {
  const [requestId, setRequestId] = useState(0);
  const [result, setResult] = useState<{ requestId: number; state: LoadState }>({ requestId: -1, state: { kind: 'loading' } });
  const state: LoadState = result.requestId === requestId ? result.state : { kind: 'loading' };
  useEffect(() => {
    const controller = new AbortController();
    let active = true;
    const timeout = setTimeout(() => {
      if (!active) return;
      controller.abort();
      setResult({ requestId, state: { kind: 'error' } });
    }, 10_000);
    void readDashboard(controller.signal).then(next => {
      if (active && !controller.signal.aborted) { clearTimeout(timeout); setResult({ requestId, state: next }); }
    });
    return () => { active = false; clearTimeout(timeout); controller.abort(); };
  }, [requestId]);

  const available = state.kind === 'ready';
  return <main className="admin-shell admin-dashboard"><div className="admin-dashboard-inner">
    <header className="admin-dashboard-header"><div><span className="admin-dashboard-eyebrow">ВЛАДЕЛЕЦ LENTARO</span><h1>Панель администратора</h1><p>Обзор сервиса и работа с агентами.</p></div>
      <div className="admin-dashboard-header-actions">{state.kind !== 'forbidden' && state.kind !== 'unauthorized' && <Link href="/admin/invitations">Пригласить коллегу</Link>}<button type="button" data-admin-refresh="true" onClick={() => setRequestId(value => value + 1)} disabled={state.kind === 'loading'}>Обновить сводку</button></div>
    </header>
    {state.kind === 'ready' ? <>
      <p className="admin-dashboard-timestamp" role="status">Снимок на <time dateTime={state.data.asOf}>{snapshotFormat.format(new Date(state.data.asOf))} МСК</time>. Не обновляется автоматически.</p>
      <SummaryCards data={state.data} />
      <div id="admin-publications" className="admin-dashboard-insights"><WeeklyChart data={state.data} /><Diagnostics data={state.data} status={state.status} /></div>
      <SystemStatus status={state.status} />
    </> : <section className="admin-dashboard-panel admin-dashboard-message" aria-busy={state.kind === 'loading'}>
      {state.kind === 'loading' ? <p role="status">Загрузка сводки…</p> : <div role="alert"><h2>{state.kind === 'unauthorized' ? 'Сессия истекла' : state.kind === 'forbidden' ? 'Сводка доступна только владельцу' : 'Сводка временно недоступна'}</h2><p>{state.kind === 'unauthorized' ? 'Войди заново.' : state.kind === 'forbidden' ? 'Нет доступа к показателям.' : 'Нет достоверных данных. Попробуй обновить сводку.'}</p>{state.kind === 'unauthorized' && <Link href="/login">Войти</Link>}</div>}
    </section>}
    {state.kind === 'error' && <SystemStatus status={unavailableStatus} />}
    {state.kind !== 'forbidden' && state.kind !== 'unauthorized' && <Directions snapshotAvailable={available} />}
    <p className="admin-dashboard-help"><Link href="/admin/help">Помощь при проблемах со входом, соцсетями и публикациями</Link></p>
  </div></main>;
}
