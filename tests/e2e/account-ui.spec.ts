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
  const prepare = page.getByRole('button', { name: 'Подготовить счёт' });
  await prepare.click();
  await expect(page.getByRole('alert')).toContainText('этого же счёта');
  await prepare.click();
  const pay = page.getByRole('button', { name: 'Перейти к оплате' });
  await expect(pay).toBeVisible();
  await expect(page.locator('form[method="post" i]')).toHaveAttribute('action', 'https://auth.robokassa.ru/Merchant/Index.aspx');
  expect(operations).toHaveLength(2);
  expect(operations[0]).toEqual(operations[1]);
  expect(new URL(page.url()).pathname).toBe('/billing');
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
