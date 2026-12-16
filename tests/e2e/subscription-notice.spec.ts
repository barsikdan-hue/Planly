import { test, expect } from './fixtures';

test('unpaid agent sees the billing link until a paid period is confirmed', async ({page}) => {
  let paid = false;
  await page.route('**/api/access', route => route.fulfill({ json: paid
    ? { expiresAt: new Date(Date.now() + 86400000).toISOString(), canPublish: true }
    : { expiresAt: null, canPublish: false, subscriptionRequired: true }
  }));
  await page.goto('/');
  const link = page.getByRole('link', {name:'Проверить подписку', exact:true});
  await expect(link).toBeVisible();
  await expect(link).toHaveAttribute('href','/billing');
  paid = true;
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(link).toHaveCount(0);
  await expect(page.getByText(/^Доступ до /)).toBeVisible();
});
