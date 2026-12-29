import { expect, test } from '@playwright/test';

test('checkout reuses the same operation after a lost response and waits for explicit payment', async ({ page }) => {
  const operations: unknown[] = [];
  await page.route('**/api/billing/invoices', async route => {
    operations.push(route.request().postDataJSON());
    if (operations.length === 1) return route.abort();
    await route.fulfill({ json: { status: 'PENDING', invId: '123', checkout: {
      action: 'https://auth.robokassa.ru/Merchant/Index.aspx', fields: { InvId: '123', OutSum: '1000.00' },
    } } });
  });
  await page.goto('/billing');
  await expect(page.getByText('Предварительный тариф — 1 000 ₽ за 30 дней.', { exact: false })).toBeVisible();
  const prepare = page.getByRole('button', { name: 'Подготовить счёт' });
  await prepare.click();
  await expect(page.getByRole('alert')).toContainText('этого же счёта');
  await expect(prepare).toHaveCount(0);
  await expect(page.getByRole('button')).toHaveCount(1);
  await page.getByRole('button', { name: 'Повторить запрос счёта' }).click();
  const pay = page.getByRole('button', { name: 'Проверить оплату' });
  await expect(pay).toBeVisible();
  await expect(page.locator('form[method="post" i]')).toHaveAttribute('action', 'https://auth.robokassa.ru/Merchant/Index.aspx');
  expect(operations).toHaveLength(2);
  expect(operations[0]).toEqual(operations[1]);
  expect(new URL(page.url()).pathname).toBe('/billing');
});

test('leaving a prepared invoice returns to settings without submitting payment', async ({ page }) => {
  let invoiceRequests = 0;
  let providerRequests = 0;
  await page.route('**/api/billing/**', async route => {
    invoiceRequests += 1;
    await route.fulfill({ json: { status: 'PENDING', invId: '123', checkout: {
      action: 'https://auth.robokassa.ru/Merchant/Index.aspx', fields: { InvId: '123', OutSum: '1000.00' },
    } } });
  });
  await page.route('https://auth.robokassa.ru/**', async route => {
    providerRequests += 1;
    await route.abort();
  });

  await page.goto('/billing');
  await expect(page.getByRole('link', { name: 'Вернуться без оплаты' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Подготовить счёт' }).click();
  await expect(page.getByText('Подготовка счёта не означает оплату и не меняет срок подписки.')).toBeVisible();

  const leave = page.getByRole('link', { name: 'Вернуться без оплаты' });
  await expect(leave).toHaveAttribute('href', '/#settings');
  await leave.click();
  await expect(page).toHaveURL(/\/#settings$/);
  expect(invoiceRequests).toBe(1);
  expect(providerRequests).toBe(0);
});

test('an active subscription renews explicitly, and stale checkout asks for refresh', async ({ page }) => {
  const submitted: unknown[] = [];
  await page.route('**/api/billing/invoices', async route => {
    submitted.push(route.request().postDataJSON());
    await route.fulfill({ status: 409, json: { code: 'BILLING_STATE_CHANGED' } });
  });
  await page.goto('/billing-renew');
  expect(submitted).toEqual([]);
  await expect(page.getByRole('button', { name: 'Подготовить счёт' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Проверить продление' }).click();
  await expect(page.getByRole('alert')).toContainText('Доступ изменился');
  await expect(page.getByRole('button', { name: 'Обновить статус' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Проверить оплату' })).toHaveCount(0);
  expect(submitted).toEqual([expect.objectContaining({
    purpose: 'RENEW', expectedPaidThrough: '2027-01-18T14:04:00.000Z',
  })]);
});

test('email verification clears the fragment before explicit confirmation', async ({ page }) => {
  const token = 'a'.repeat(43);
  const submissions: unknown[] = [];
  await page.route('**/api/auth/verify-email', async route => {
    submissions.push(route.request().postDataJSON());
    await route.fulfill({ json: { verified: true } });
  });

  await page.goto('/verify-email#token=' + token);
  const confirm = page.getByRole('button', { name: 'Подтвердить email' });
  await expect(confirm).toBeVisible();
  expect(new URL(page.url()).hash).toBe('');
  expect(submissions).toEqual([]);

  await confirm.click();
  await expect(page.getByRole('status')).toContainText('Email подтверждён');
  expect(submissions).toEqual([{ token }]);
});

test('registration explains password length before typing', async ({page})=>{
  await page.goto('/register');
  await expect(page.getByText('От 12 до 128 символов')).toBeVisible();
  await expect(page.getByLabel('Пароль',{exact:true})).toHaveAccessibleDescription('От 12 до 128 символов');
});
