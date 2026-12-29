import { requireDisposableFixture } from '../helpers/disposable-fixture.mjs';
import { test as baseTest, expect } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { eq, inArray } from 'drizzle-orm';
import { getDb, closeDb } from '../../db/index.ts';
import { users, sessions } from '../../db/schema.ts';
import { hashOwnerPassword } from '../../lib/server/auth/password.ts';

type ManagementRuntime = { backend: string; base: string; ownerEmail: string; ownerPassword: string };
const test = baseTest.extend<object, { managementRuntime: ManagementRuntime }>({
  managementRuntime: [async ({ browser }, provide) => {
    await requireDisposableFixture();
    expect(browser.version().length > 0).toBe(true);
    const database = new URL(process.env.DATABASE_URL ?? '');
    expect(['localhost', '127.0.0.1'].includes(database.hostname) && database.pathname === '/planly_test').toBe(true);
    const port = await new Promise<number>((resolve, reject) => {
      const socket = createServer(); socket.on('error', reject);
      socket.listen(0, '127.0.0.1', () => { const address = socket.address(); if (!address || typeof address === 'string') { socket.close(); reject(new Error('Loopback port unavailable')); return; } socket.close(() => resolve(address.port)); });
    });
    const backend = `http://127.0.0.1:${port}`, base = `http://localhost:${port}`;
    const ownerEmail = `dashboard-owner-${randomUUID()}@example.test`, ownerPassword = randomUUID() + randomUUID();
    const ownerPasswordHash = await hashOwnerPassword(ownerPassword);
    const server = spawn(process.execPath, ['node_modules/next/dist/bin/next', 'start', '--hostname', '127.0.0.1', '--port', String(port)], { env: { ...process.env, NODE_ENV: 'production', OWNER_EMAIL: ownerEmail, OWNER_PASSWORD_HASH: ownerPasswordHash }, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let startup = '';
    const record = (data: Buffer) => { startup = (startup + data.toString()).slice(-2000); };
    server.stdout.on('data', record); server.stderr.on('data', record);
    try {
      const deadline = Date.now() + 10000; let ready = false;
      while (Date.now() < deadline && server.exitCode === null) { try { ready = (await fetch(`${backend}/api/health`, { signal: AbortSignal.timeout(1000) })).ok; } catch {} if (ready) break; await delay(100); }
      if (!ready) throw new Error(`Compiled fixture startup failed: ${startup.includes('EADDRINUSE') ? 'port collision' : startup.includes('production build') ? 'build unavailable' : 'unclassified startup failure'}`);
      server.stdout.off('data', record); server.stderr.off('data', record); server.stdout.resume(); server.stderr.resume();
      await provide({ backend, base, ownerEmail, ownerPassword });
    } finally { if (server.exitCode === null && server.signalCode === null) { const exited = once(server, 'exit'); server.kill(); await exited; } }
  }, { scope: 'worker' }],
});

// Never persist session tokens/password forms as automatic failure artifacts.
process.env.PLAYWRIGHT_NO_COPY_PROMPT = '1';
test.use({ trace: 'off', screenshot: 'off', video: 'off' });

test('ADMIN confirms block and restore without gaining USER content or reviving old sessions', async ({ page, context, managementRuntime }) => {
  const { base, backend } = managementRuntime;
  const suffix = randomUUID(), ids = ['admin', 'a', 'b'].map(name => `management-browser-${name}-${suffix}`);
  const password = 'browser-management-password', db = getDb();
  const cookies: string[] = [];
  const api = (path: string, cookie = '', method = 'GET', body?: unknown) => fetch(`${backend}${path}`, { method, redirect: 'manual', signal: AbortSignal.timeout(10000), headers: { cookie, 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const login = async (id: string) => {
    const response = await api('/api/auth/login', '', 'POST', { email: `${id}@example.test`, password });
    expect(response.status).toBe(200);
    const cookie = (response.headers.get('set-cookie') || '').split(';')[0]; cookies.push(cookie); return cookie;
  };
  try {
    await db.insert(users).values(await Promise.all(ids.map(async (id, index) => ({ id, email: `${id}@example.test`, displayName: index === 0 ? 'Test administrator' : `Test colleague ${index}`, role: index === 0 ? 'ADMIN' as const : 'USER' as const, accessState: 'ACTIVE' as const, authInitialized: true, passwordHash: await hashOwnerPassword(password) }))));
    const oldA = await login(ids[1]), b = await login(ids[2]);
    await page.goto(`${base}/login`);
    expect(await page.evaluate(async credentials => (await fetch('/api/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(credentials) })).status, { email: `${ids[0]}@example.test`, password })).toBe(200);
    await page.goto(`${base}/`);
    await page.locator('.profile-button').click();
    await page.getByRole('menuitem', { name: 'Настройки профиля', exact: true }).click();
    await expect(page.getByText('О Lentaro', { exact: true })).toHaveCount(0);
    if (test.info().project.name === 'mobile') await page.getByRole('button', { name: 'Toggle Sidebar', exact: true }).filter({ visible: true }).click();
    // This nonce-created active ADMIN is intentionally not the configured
    // owner. The summary is exact-owner-only, while role-authorized tabs remain.
    expect(`${ids[0]}@example.test` === managementRuntime.ownerEmail).toBe(false);
    const dashboard = page.waitForResponse(response => new URL(response.url()).pathname === '/api/admin/dashboard' && response.request().method() === 'GET');
    await page.getByRole('link', { name: 'Админ-панель', exact: true }).click();
    await expect(page).toHaveURL(`${base}/admin`);
    await expect(page.getByRole('heading', { name: 'Панель администратора', level: 1, exact: true })).toBeVisible();
    expect((await dashboard).status()).toBe(403);
    await expect(page.getByRole('heading', { name: 'Сводка доступна только владельцу', level: 2, exact: true })).toBeVisible();
    await expect(page.locator('[data-kpi]')).toHaveCount(0);
    const adminTabs = page.getByRole('navigation', { name: 'Разделы администратора' });
    await expect(adminTabs.getByRole('link', { name: 'Обзор', exact: true })).toHaveAttribute('aria-current', 'page');
    await adminTabs.getByRole('link', { name: 'Помощь агентам' }).click();
    await expect(page.getByRole('heading', { name: 'Помощь агентам', exact: true })).toBeVisible();
    await expect(adminTabs.getByRole('link', { name: 'Помощь агентам' })).toHaveAttribute('aria-current', 'page');
    await page.getByText('Агент не может войти', { exact: true }).click();
    await expect(page.getByRole('link', { name: 'Открыть список агентов' })).toBeVisible();
    await adminTabs.getByRole('link', { name: 'Агенты' }).click();
    await expect(page).toHaveURL(`${base}/admin/users`);
    await expect(page.getByRole('heading', { name: 'Пользователи', exact: true })).toBeVisible();
    const aRow = page.getByRole('row').filter({ hasText: `${ids[1]}@example.test` });
    const bRow = page.getByRole('row').filter({ hasText: `${ids[2]}@example.test` });
    await expect(aRow).toContainText('Test colleague 1'); await expect(aRow).toContainText('Активен');
    await expect(bRow).toContainText('Активен');
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    if (test.info().project.name === 'mobile') {
      await page.setViewportSize({ width: 320, height: 844 });
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    }
    await aRow.getByRole('button', { name: 'Заблокировать', exact: true }).click();
    const dialog = page.getByRole('alertdialog');
    await expect(dialog).toContainText(`${ids[1]}@example.test`);
    await dialog.getByRole('button', { name: 'Отмена', exact: true }).click();
    await expect(dialog).toHaveCount(0); expect((await api('/api/profile', oldA)).status).toBe(200);
    await aRow.getByRole('button', { name: 'Заблокировать', exact: true }).click();
    const block = page.waitForResponse(response => new URL(response.url()).pathname === `/api/admin/users/${ids[1]}` && response.request().method() === 'POST');
    await page.getByRole('alertdialog').getByRole('button', { name: 'Подтвердить', exact: true }).click();
    expect((await block).status()).toBe(200);
    await expect(aRow).toContainText('Заблокирован');
    await expect(page.getByRole('status')).toBeVisible();
    expect((await api('/api/profile', oldA)).status).toBe(401);
    expect((await api('/api/auth/login', '', 'POST', { email: `${ids[1]}@example.test`, password })).status).toBe(401);
    expect((await api('/api/profile', b)).status).toBe(200);
    await page.reload(); await expect(aRow).toContainText('Заблокирован');
    await aRow.getByRole('button', { name: 'Снять блокировку', exact: true }).click();
    const restore = page.waitForResponse(response => new URL(response.url()).pathname === `/api/admin/users/${ids[1]}` && response.request().method() === 'POST');
    await page.getByRole('alertdialog').getByRole('button', { name: 'Подтвердить', exact: true }).click();
    expect((await restore).status()).toBe(200); await expect(aRow).toContainText('Активен');
    expect((await api('/api/profile', oldA)).status).toBe(401);
    const newA = await login(ids[1]); expect((await api('/api/profile', newA)).status).toBe(200);
    expect((await api('/api/admin/users', newA)).status).toBe(403);
    expect((await api('/admin/users', newA)).status).toBe(307);
    // The server exposes only access-management fields to this administrator.
    const list = await page.evaluate(async () => (await (await fetch('/api/admin/users')).json()).users as Record<string, unknown>[]);
    expect(list.every(row => Object.keys(row).sort().join(',') === 'accessExpiresAt,accessState,createdAt,displayName,effectiveAccess,email,id')).toBe(true);
    // Exercise the new access/reset/deletion UI against the compiled real server.
    await aRow.getByLabel(`Срок доступа ${ids[1]}@example.test (МСК)`, { exact: true }).fill('2030-01-02T10:00');
    const deadlineResponse = page.waitForResponse(response => new URL(response.url()).pathname === `/api/admin/users/${ids[1]}` && response.request().method() === 'POST');
    await aRow.getByRole('button', { name: 'Сохранить срок', exact: true }).click();
    expect((await deadlineResponse).status()).toBe(200);
    await expect(aRow).toContainText('Ручной срок доступа: до');
    expect((await (await api('/api/access', newA)).json()).expiresAt).toBe('2030-01-02T07:00:00.000Z');
    const unlimitedResponse = page.waitForResponse(response => new URL(response.url()).pathname === `/api/admin/users/${ids[1]}` && response.request().method() === 'POST');
    await aRow.getByRole('button', { name: 'Снять ограничение по дате', exact: true }).click();
    expect((await unlimitedResponse).status()).toBe(200);
    await expect(aRow.getByRole('status')).toContainText('Ручной срок доступа обновлён');
    expect((await (await api('/api/access', newA)).json()).expiresAt).toBe(null);
    await bRow.getByRole('button', { name: 'Сбросить пароль', exact: true }).click();
    const resetLink = bRow.getByLabel('Одноразовая ссылка сброса', { exact: true });
    await expect(resetLink).toBeVisible();
    const resetContext = await context.browser()!.newContext();
    try {
      const resetPage = await resetContext.newPage();
      await resetPage.goto(await resetLink.inputValue());
      await expect(resetPage).toHaveURL(`${base}/reset-password`);
      await resetPage.getByLabel('Новый пароль', { exact: true }).fill('browser-reset-new-password');
      await resetPage.getByLabel('Повторите пароль', { exact: true }).fill('browser-reset-new-password');
      await resetPage.getByRole('button', { name: 'Изменить пароль', exact: true }).click();
      await expect(resetPage.getByRole('status')).toContainText('Пароль изменён');
      expect((await api('/api/profile', b)).status).toBe(401);
      expect(await resetPage.evaluate(async () => (await fetch('/api/profile')).status)).toBe(401);
    } finally { await resetContext.close(); }
    await bRow.getByRole('button', { name: 'Удалить агента', exact: true }).click();
    const deleteDialog = bRow.getByRole('alertdialog');
    await deleteDialog.getByLabel('Email для подтверждения удаления', { exact: true }).fill('incorrect@example.test');
    await expect(deleteDialog.getByRole('button', { name: 'Подтвердить удаление', exact: true })).toBeDisabled();
    await deleteDialog.getByLabel('Email для подтверждения удаления', { exact: true }).fill(`${ids[2]}@example.test`);
    await deleteDialog.getByRole('button', { name: 'Подтвердить удаление', exact: true }).click();
    await expect(bRow).toHaveCount(0);
    // Expire this nonce-owned administrator's actual server session and reload.
    await db.update(sessions).set({ expiresAt: new Date(0) }).where(eq(sessions.userId, ids[0]));
    await page.reload(); await expect(page).toHaveURL(`${base}/login`);
    // Establish a USER through the real login UI after expiry, then reload.
    await page.getByLabel('Email', { exact: true }).fill(`${ids[1]}@example.test`);
    await page.getByLabel('Пароль', { exact: true }).fill(password);
    await page.getByRole('button', { name: 'Войти', exact: true }).click(); await expect(page).toHaveURL(`${base}/`);
    await page.reload();
    expect(await page.evaluate(async expected => (await (await fetch('/api/profile')).json()).email === expected, `${ids[1]}@example.test`)).toBe(true);
    await page.goto(`${base}/admin`); await expect(page).toHaveURL(`${base}/`);
    await page.goto(`${base}/admin/users`); await expect(page).toHaveURL(`${base}/`);
    await page.goto(`${base}/admin/help`); await expect(page).toHaveURL(`${base}/`);
    await page.locator('.profile-button').click(); await page.getByRole('menuitem', { name: 'Настройки профиля', exact: true }).click();
    await expect(page.getByRole('link', { name: 'Админ-панель', exact: true })).toHaveCount(0);
    await page.getByRole('button', { name: 'Выйти', exact: true }).click(); await expect(page).toHaveURL(`${base}/login`);
  } finally {
    await context.unrouteAll({ behavior: 'wait' }); await page.close();
    for (const cookie of cookies) await api('/api/auth/logout', cookie, 'POST').catch(() => {});
    await db.delete(users).where(inArray(users.id, ids)); await closeDb();
  }
});

// Exercise the exact configured owner on a nonce-scoped disposable server.
// Real compiled GET first; injected transient failures only for the UI recovery
// contract. Production credentials/URLs and external provider calls are absent.
test('configured owner sees real dashboard metrics and recovers without stale or false-zero values', async ({ page, context, managementRuntime }) => {
  test.setTimeout(60_000);
  const { base, ownerEmail, ownerPassword } = managementRuntime;
  const db = getDb();
  const metric = (name: string) => page.locator(`[data-kpi="${name}"] .admin-kpi-value`);
  const refresh = page.getByRole('button', { name: 'Обновить сводку', exact: true });
  const fetchDashboard = () => page.waitForResponse(r => new URL(r.url()).pathname === '/api/admin/dashboard' && r.request().method() === 'GET');
  try {
    await page.goto(`${base}/login`);
    expect(await page.evaluate(async credentials => (await fetch('/api/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(credentials) })).status, { email: ownerEmail, password: ownerPassword })).toBe(200);
    const got = fetchDashboard();
    const gotLedger = page.waitForResponse(r => new URL(r.url()).pathname === '/api/admin/operations/billing' && new URL(r.url()).searchParams.get('mode') === 'LIVE' && r.request().method() === 'GET');
    await page.goto(`${base}/admin`); const response = await got;
    const ledgerResponse = await gotLedger; expect(ledgerResponse.status()).toBe(200);
    const ledger = await ledgerResponse.json();
    expect(ledger.mode).toBe('LIVE'); expect(ledger.providerReconciled).toBe(false);
    expect(response.status()).toBe(200);
    const data = await response.json();
    const fmt = new Intl.NumberFormat('ru-RU');
    const count = (n: number | null) => n === null ? 'Нет данных' : fmt.format(n);
    const kopeks = (ledger.summary?.grossConfirmedKopeks ?? null) as string | null;
    const amount = kopeks === null ? 'Нет данных' : `${fmt.format(BigInt(kopeks) / BigInt(100))},${String(BigInt(kopeks) % BigInt(100)).padStart(2, '0')} ₽`;
    await expect(metric('users')).toHaveText(count(data.users.registered));
    await expect(metric('paid')).toHaveText(count(ledger.summary?.recordedActivePaidUsers ?? null));
    await expect(metric('gross')).toHaveText(amount);
    await expect(metric('errors')).toHaveText(count(data.publications.currentFailedTargets));
    await expect(page.locator('[data-dashboard-day]')).toHaveCount(7);
    for (const [i, day] of data.publications.history.entries()) await expect(page.locator('[data-dashboard-day]').nth(i)).toHaveAttribute('data-dashboard-day', day.dayMoscow);
    await expect(page.locator('[data-admin-direction]')).toHaveCount(9);
    await expect(page.locator('[data-admin-direction="users"] a')).toHaveAttribute('href', '/admin/users');
    await expect(page.locator('[data-admin-direction="billing"] a')).toHaveAttribute('href', '/admin/payments');
    await expect(page.locator('[data-admin-direction="publications"] a')).toHaveAttribute('href', '/admin/publications');
    await expect(page.locator('[data-admin-direction="analytics"] a')).toHaveAttribute('href', '/admin/analytics');
    await expect(page.locator('[data-admin-direction="features"]')).toHaveCount(0);
    await expect(page.locator('[data-admin-direction="system"] a')).toHaveAttribute('href', '/admin/system');
    await expect(page.locator('[data-admin-direction="promos"] a')).toHaveAttribute('href', '/admin/subscriptions');
    await expect(page.locator('[data-admin-direction="notifications"] a')).toHaveAttribute('href', '/admin/notifications');
    await expect(page.locator('[data-admin-direction="invitations"] a')).toHaveAttribute('href', '/admin/invitations');
    await expect(page.locator('[data-admin-system-status] a')).toHaveAttribute('href', '/admin/system');
    await expect(page.locator('[data-admin-system-status]')).toContainText('Состояние обработчика и VPS не подтверждается этим снимком.');
    if (test.info().project.name === 'mobile') await page.setViewportSize({ width: 320, height: 844 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    // A real owner session remains active; only the selected GET is failed.
    let fail = true;
    await page.route('**/api/admin/dashboard', async route => { if (fail) await route.fulfill({ status: 503, json: { error: 'synthetic unavailable' } }); else await route.continue(); });
    await refresh.click(); await expect(page.getByRole('heading', { name: 'Сводка временно недоступна' })).toBeVisible();
    await expect(page.locator('[data-kpi]')).toHaveCount(0);
    await expect(page.locator('[data-dashboard-day]')).toHaveCount(0);
    await expect(page.locator('[data-status-sample]')).toHaveAttribute('data-status-sample', 'UNKNOWN');
    await expect(page.locator('[data-admin-direction="analytics"] a')).toHaveAttribute('href', '/admin/analytics');
    fail = false; const recovered = fetchDashboard(); await refresh.click(); expect((await recovered).status()).toBe(200);
    await expect(page.locator('[data-kpi]')).toHaveCount(4);
    await page.unroute('**/api/admin/dashboard');
    // The new admin routes use real owner GETs on the isolated compiled app.
    // No provider calls, trial grants, payment actions or dispatch are made here.
    const realOperations = [
      {href:'/admin/payments', endpoint:'/api/admin/operations/billing', heading:'Подписки и платежи', ready:'Снимок:'},
      {href:'/admin/analytics', endpoint:'/api/admin/operations/billing', heading:'Аналитика', ready:'Снимок:'},
      {href:'/admin/publications', endpoint:'/api/admin/operations/publications', heading:'Публикации', ready:'Снимок:'},
      {href:'/admin/notifications', endpoint:'/api/admin/operations/publications', heading:'Уведомления', ready:'Снимок:'},
      {href:'/admin/system', endpoint:'/api/admin/operations/status', heading:'Состояние системы', ready:'Снимок базы:'},
    ];
    for (const operation of realOperations) {
      const loaded = page.waitForResponse(r=>new URL(r.url()).pathname===operation.endpoint&&r.request().method()==='GET');
      await page.goto(base+operation.href); expect((await loaded).status()).toBe(200);
      await expect(page.getByRole('heading',{name:operation.heading,exact:true})).toBeVisible();
      await expect(page.locator('.admin-ops')).toContainText(operation.ready);
      await expect(page.locator('.admin-ops').getByRole('alert')).toHaveCount(0);
      expect(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth)).toBe(true);
    }
    await page.goto(base+'/admin'); await expect(page.locator('[data-kpi]')).toHaveCount(4);
    // Real audit access and navigation; use an isolated deterministic fixture for
    // pagination, filter, malformed payload and denied UI states.
    const auditResponse = page.waitForResponse(r => new URL(r.url()).pathname === '/api/admin/audit' && r.request().method() === 'GET');
    await page.getByRole('link', { name: /Открыть журнал/ }).click();
    expect((await auditResponse).status()).toBe(200);
    await expect(page.getByRole('heading', { name: 'Журнал действий', exact: true })).toBeVisible();
    const ref = 'a'.repeat(64), target = 'b'.repeat(64);
    const events = Array.from({ length: 26 }, (_, i) => ({ operationId: randomUUID(), relatedOperationId: null, actorRef: ref, subjectRef: 'c'.repeat(64), targetUserRef: target, action: 'LIBRARY_EXPIRE', reason: 'CATALOG_EXPIRY', outcome: 'DB_COMMITTED', occurredAt: new Date(Date.UTC(2026, 11, 28, 12, 0, 0) - i * 1000).toISOString() }));
    const cursor = `${events[24].occurredAt}@${events[24].operationId}`;
    let mode: 'ready' | 'malformed' | 'denied' = 'ready'; const requests: URL[] = [];
    await page.route('**/api/admin/audit?*', async route => {
      const url = new URL(route.request().url()); requests.push(url);
      if (mode === 'denied') return route.fulfill({ status: 401, json: { error: 'unauthorized' } });
      if (mode === 'malformed') return route.fulfill({ status: 200, json: { events: [{ invalid: true }], nextCursor: null } });
      const filtered = url.searchParams.has('action') || url.searchParams.has('actorRef') || url.searchParams.has('targetUserRef') || url.searchParams.has('outcome');
      return route.fulfill({ status: 200, json: filtered ? { events: [events[25]], nextCursor: null } : url.searchParams.get('cursor') === cursor ? { events: [events[25]], nextCursor: null } : { events: events.slice(0, 25), nextCursor: cursor } });
    });
    await page.getByRole('button', { name: 'Обновить журнал' }).click();
    await expect(page.locator('[data-audit-event]')).toHaveCount(25);
    const next = page.locator('[data-audit-control="next"]'), previous = page.locator('[data-audit-control="previous"]');
    await expect(previous).toBeDisabled(); await next.click();
    await expect(page.locator('[data-audit-event]')).toHaveCount(1);
    expect(requests.at(-1)?.searchParams.get('cursor')).toBe(cursor); await expect(next).toBeDisabled();
    await previous.click(); await expect(page.locator('[data-audit-event]')).toHaveCount(25);
    await page.locator('.admin-audit-codes summary').first().click();
    await expect(page.locator('.admin-audit-codes').first()).toHaveAttribute('open', '');
    await expect(page.locator('.admin-audit-codes').first()).toContainText(ref);
    await page.locator('.admin-audit-advanced summary').click();
    const actor = page.locator('[data-audit-filter="actorRef"]'); await actor.fill('not-a-code');
    const before = requests.length; await page.getByRole('button', { name: 'Применить фильтры' }).click();
    await expect(page.locator('[data-audit-filters]').getByRole('alert')).toContainText('Неверный фильтр'); expect(requests.length).toBe(before);
    await actor.fill(ref); await page.locator('[data-audit-filter="targetUserRef"]').fill(target);
    await page.locator('[data-audit-filter="action"]').selectOption('LIBRARY_EXPIRE');
    await page.locator('[data-audit-filter="outcome"]').selectOption('DB_COMMITTED');
    await page.getByRole('button', { name: 'Применить фильтры' }).click();
    await expect(page.locator('[data-audit-event]')).toHaveCount(1);
    expect(requests.at(-1)?.searchParams.get('actorRef')).toBe(ref);
    expect(requests.at(-1)?.searchParams.get('targetUserRef')).toBe(target);
    expect(requests.at(-1)?.searchParams.get('action')).toBe('LIBRARY_EXPIRE');
    expect(requests.at(-1)?.searchParams.get('outcome')).toBe('DB_COMMITTED');
    await page.getByRole('button', { name: 'Сбросить', exact: true }).click(); await expect(page.locator('[data-audit-event]')).toHaveCount(25);
    expect(requests.at(-1)?.searchParams.has('actorRef')).toBe(false);
    mode = 'malformed'; await page.getByRole('button', { name: 'Обновить журнал' }).click();
    await expect(page.getByRole('heading', { name: 'Журнал временно недоступен' })).toBeVisible(); await expect(page.locator('[data-audit-event]')).toHaveCount(0);
    mode = 'ready'; await page.getByRole('button', { name: 'Обновить журнал' }).click(); await expect(page.locator('[data-audit-event]')).toHaveCount(25);
    mode = 'denied'; await page.getByRole('button', { name: 'Обновить журнал' }).click();
    await expect(page.getByRole('heading', { name: 'Сессия истекла' })).toBeVisible(); await expect(page.locator('[data-audit-filters]')).toHaveCount(0); await expect(page.locator('[data-audit-event]')).toHaveCount(0);
    await page.getByRole('link', { name: '← Обзор', exact: true }).click(); await expect(page).toHaveURL(`${base}/admin`);
    await expect(page.locator('[data-kpi]')).toHaveCount(4);
  } finally {
    await context.unrouteAll({ behavior: 'wait' }); await page.close();
    // Only the nonce owner inside the admitted disposable test database.
    await db.delete(users).where(eq(users.email, ownerEmail)); await closeDb();
  }
});
