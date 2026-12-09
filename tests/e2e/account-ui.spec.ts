import { expect, test } from '@playwright/test';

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
