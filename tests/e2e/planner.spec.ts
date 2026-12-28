import { test, expect } from './fixtures';

test('tablet opens the navigation and shows a paused connected channel accurately', async ({ page }) => {
  await page.setViewportSize({ width: 900, height: 760 });
  await page.route('**/api/bootstrap', async route => {
    const response = await route.fetch();
    const data = await response.json();
    const telegram = data.socialAccounts.find((account: { provider: string }) => account.provider === 'telegram');
    await route.fulfill({ json: { ...data, socialAccounts: [{ ...telegram, enabled: false }] } });
  });
  await page.goto('/');
  await expect(page.getByText('Telegram · публикация выключена', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Подключить канал', exact: true })).toHaveCount(0);
  const sidebar = page.locator('[data-slot="sidebar"][data-state]');
  await expect(sidebar).toHaveAttribute('data-state', 'collapsed');
  await page.getByRole('button', { name: 'Toggle Sidebar', exact: true }).filter({ visible: true }).click();
  await expect(sidebar).toHaveAttribute('data-state', 'expanded');
  await page.getByRole('button', { name: 'Соцсети', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Социальные сети', exact: true })).toBeVisible();
});

test('calendar navigation and day/week/month controls render real UI', async ({ page }, testInfo) => {
  const writes: string[] = [];
  page.on('request', req => { if (new URL(req.url()).pathname.startsWith('/api/') && req.method() !== 'GET') writes.push(req.method()); });
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'План на неделю', exact: true })).toBeVisible();
  if (testInfo.project.name === 'mobile') {
    await page.getByRole('button', { name: 'Toggle Sidebar', exact: true }).filter({ visible: true }).first().click();
  }
  await page.getByRole('button', { name: 'Календарь', exact: true }).filter({ visible: true }).click();
  await expect(page.getByRole('heading', { name: 'Календарь', exact: true })).toBeVisible();
  await page.getByRole('tab', { name: 'Список', exact: true }).click();
  await expect(page.locator('.agenda section')).toHaveCount(7);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(1);
  await page.getByRole('tab', { name: 'День', exact: true }).click();
  await expect(page.getByRole('tab', { name: 'День', exact: true })).toHaveAttribute('aria-selected', 'true');
  const tabs=page.locator('.calendar-shell [role="tab"]');
  await expect(tabs).toHaveCount(4);
  expect(await tabs.evaluateAll(items=>items.every(tab=>{
    const panel=document.getElementById(tab.getAttribute('aria-controls')!);
    return panel?.getAttribute('aria-labelledby')===tab.id;
  }))).toBe(true);
  const period = page.locator('.calendar-toolbar h2');
  const previous = await period.textContent();
  await page.getByRole('button', { name: 'Следующий период', exact: true }).click();
  await expect(period).not.toHaveText(previous!);
  await page.getByRole('tab', { name: 'Месяц', exact: true }).click();
  await expect(page.locator('.month-day')).toHaveCount(42);
  await page.getByRole('tab', { name: 'Неделя', exact: true }).click();
  await expect(page.locator('.day-column')).toHaveCount(7);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth), 'Outer page horizontal overflow').toBeLessThanOrEqual(1);
  await testInfo.attach('calendar', { body: await page.screenshot(), contentType: 'image/png' });
  expect(writes).toEqual([]);
});

test('unsaved draft preview and reload recovery without saving or sending', async ({ page }, testInfo) => {
  const writes: string[] = [];
  page.on('request', req => { if (new URL(req.url()).pathname.startsWith('/api/') && req.method() !== 'GET') writes.push(req.method()); });
  await page.goto('/');
  await page.getByRole('button', { name: 'Написать свой пост', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Создать пост', exact: true })).toBeVisible();
  const text = 'HARNESS synthetic draft\nPreview and reload recovery';
  const editor = page.locator('textarea').first();
  await editor.fill(text);
  await expect(page.locator('.preview-text')).toContainText('HARNESS synthetic draft');
  await page.reload();
  await expect(page.locator('textarea').first()).toHaveValue(text);
  await expect(page.locator('.preview-text')).toContainText('Preview and reload recovery');
  await testInfo.attach('recovered-draft', { body: await page.screenshot(), contentType: 'image/png' });
  expect(writes).toEqual([]);
});

test('VK editor displays and submits the same community', async ({ page }) => {
  await page.route('**/api/admin/shared-library', route => route.request().method() === 'GET'
    ? route.fulfill({ json: { sourceIds: [] } })
    : route.fallback());
  await page.route('**/api/bootstrap', async route => {
    const data = await (await route.fetch()).json();
    await route.fulfill({ json: { ...data, socialAccounts: [...data.socialAccounts, {
      id: 'fixture-vk', provider: 'vk', providerAccountId: '-12345',
      displayName: 'Тестовое сообщество', enabled: true, connectionStatus: 'CONNECTED',
    }] } });
  });
  await page.route('**/api/posts', route => route.request().method() === 'POST'
    ? route.fulfill({ status: 201, json: {
      id: 'fixture-post', baseText: 'Синтетический пост для VK', status: 'READY', mediaIds: [],
      createdAt: '2026-10-12T00:00:00.000Z', updatedAt: '2026-10-12T00:00:00.000Z',
      targets: [{ id: 'fixture-target', provider: 'vk', socialAccountId: 'fixture-vk',
        textOverride: null, scheduledAt: '2026-10-12T00:00:00.000Z', publication: null }],
    } })
    : route.fallback());
  await page.goto('/');
  await page.getByRole('button', { name: 'Написать свой пост', exact: true }).click();
  await page.getByRole('textbox', { name: 'Текст публикации' }).fill('Синтетический пост для VK');
  await page.getByRole('checkbox', { name: 'VK', exact: true }).check();
  await expect(page.getByText('Сообщество VK · Тестовое сообщество · ID 12345')).toBeVisible();
  // A new draft selects Telegram by default. This case targets VK alone.
  await page.getByRole('checkbox', { name: 'Telegram', exact: true }).uncheck();
  const postWrites: string[] = [];
  page.on('request', req => {
    if (req.method() === 'POST' && new URL(req.url()).pathname === '/api/posts') postWrites.push(req.url());
  });
  const open = page.getByRole('button', { name: 'Опубликовать сейчас', exact: true });
  const dialog = page.getByRole('dialog', { name: 'Отправить пост сейчас?' });
  await open.click();
  await expect(dialog).toContainText('VK: Тестовое сообщество (-12345)');
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  expect(postWrites).toHaveLength(0);
  await open.click();
  const confirm = dialog.getByRole('button', { name: 'Отправить сейчас', exact: true });
  await confirm.focus();
  const request = page.waitForRequest(req => req.method() === 'POST' && new URL(req.url()).pathname === '/api/posts');
  await confirm.press('Enter');
  expect((await request).postDataJSON()).toMatchObject({ expectedVkDestinationId: '-12345' });
  await expect(page.getByText('Пост передан в очередь. Ждём подтверждения площадки.')).toBeVisible();
  expect(postWrites).toHaveLength(1);
});

for (const available of [false, true]) {
  test(`VK settings reflect agent availability (${available})`, async ({ page }) => {
    await page.route('**/api/bootstrap', async route => {
      const data = await (await route.fetch()).json();
      await route.fulfill({ json: { ...data, socialAccounts: [...data.socialAccounts, {
        id: 'fixture-vk', provider: 'vk', providerAccountId: null, displayName: 'VK',
        enabled: false, connectionStatus: 'DISCONNECTED',
        ...(available ? {} : { vkConnectionUnavailable: true }),
      }] } });
    });
    await page.goto('/#settings');
 await expect(page.locator('.settings-socials > summary')).toContainText('Подключено каналов');
 await expect(page.locator('.account-card').first()).not.toBeVisible();
 await page.locator('.settings-socials > summary').click();
    await expect(page.getByRole('heading', { name: 'VK', exact: true })).toBeVisible();
    const connect = page.getByRole('button', { name: 'Подключить через VK ID', exact: true });
    if (available) {
      await page.getByLabel('Числовой ID сообщества VK').fill('12345');
      await expect(connect).toBeEnabled();
    } else {
      await expect(page.getByText('Подключение VK пока недоступно для твоего аккаунта.')).toBeVisible();
      await expect(connect).toHaveCount(0);
    }
  });
}

test.describe('controlled failure', () => {
test.use({ rejectBootstrapOnce: true });
test('controlled bootstrap 503 exposes error and explicit reload recovers', async ({ page }, testInfo) => {
  let bootstrapRequests = 0;
  page.on('request', request => { if (request.url() === 'http://127.0.0.1:4318/api/bootstrap') bootstrapRequests++; });
  await page.goto('/');
  await expect(page.getByText('Не удалось загрузить серверные данные. Обнови страницу после восстановления соединения.')).toBeVisible();
  await testInfo.attach('controlled-503', { body: await page.screenshot(), contentType: 'image/png' });
  await expect(page.locator('.lentaro-dashboard')).toHaveCount(0);
  await page.getByRole('button', { name: 'Повторить загрузку' }).click();
  await expect(page.getByRole('heading', { name: 'План на неделю', exact: true })).toBeVisible();
  expect(bootstrapRequests).toBe(2);
});
});

test('first visit offers writing and channel setup before picking a post',async({page})=>{
  await page.route('**/api/bootstrap',async route=>{
    const data=await (await route.fetch()).json();
    await route.fulfill({json:{...data,posts:[],socialAccounts:[]}});
  });
  await page.goto('/');
  await expect(page.locator('.dashboard-primary')).toHaveText('Написать свой пост');
  await page.getByRole('button',{name:'Подключить канал',exact:true}).click();
  await expect(page.getByRole('heading',{name:'Социальные сети',exact:true})).toBeVisible();
  await page.goBack();
  await page.getByRole('button',{name:'Написать свой пост',exact:true}).click();
  await expect(page.locator('textarea').first()).toBeVisible();
});
