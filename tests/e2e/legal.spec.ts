import { requireDisposableFixture } from '../helpers/disposable-fixture.mjs';
import { test, expect } from '@playwright/test';
import { spawn } from 'node:child_process';
import { randomUUID, randomBytes } from 'node:crypto';
import { createInterface } from 'node:readline';
import { getPool, closeDb } from '../../db/index.ts';

test.use({ trace: 'off', screenshot: 'off', video: 'off' });
test('registration requires TEST terms and policy but records independent optional consents', async ({page}) => {
  await requireDisposableFixture();
  const db = new URL(process.env.DATABASE_URL!);
  expect(db.hostname).toBe('127.0.0.1');
  expect(db.pathname).toBe('/planly_test');
  const email = randomUUID()+'@example.test';
  const base = 'https://legal.example.test';
  const server = spawn(process.execPath, ['node_modules/next/dist/bin/next','start','-H','127.0.0.1','-p','0'], {
    env: { ...process.env, NODE_ENV:'production', LENTARO_LEGAL_FIXTURE:'true', LENTARO_BILLING_MODE:'TEST',
      LENTARO_ACCOUNT_ENROLLMENT_ENABLED:'true', LENTARO_BILLING_ENFORCEMENT_ENABLED:'true',
      PLANLY_PUBLIC_ORIGIN:base, ACCOUNT_MAIL_ENCRYPTION_KEY:randomBytes(32).toString('base64'), ACCOUNT_MAIL_KEY_VERSION:'fixture' },
    stdio:['ignore','pipe','inherit'],
  });
  try {
    for await (const line of createInterface({input:server.stdout})) {
      const backend=line.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
      if (!backend) continue;
      await page.route('**/*',async route=>{
        const url=new URL(route.request().url());
        if (url.origin!==base) return route.abort();
        const response=await route.fetch({url:backend+url.pathname+url.search,maxRedirects:0});
        await route.fulfill({response});
      });
      await page.goto(base+'/legal');
      await expect(page.getByText(/Учебные условия/)).toBeVisible();
      await page.goto(base+'/register');
      const submit=page.getByRole('button',{name:'Зарегистрироваться'});
      await expect(submit).toBeDisabled();
      await page.getByText(/Условия · test-terms/).click();
      await expect(page.getByText(/Учебные условия/)).toBeVisible();
      const pd=page.getByLabel('Согласен на учебную обработку синтетических данных аккаунта по отдельному TEST-согласию');
      const marketing=page.getByLabel('Согласен получать учебные информационные и рекламные сообщения на указанный TEST-email');
      await page.locator('input[type=email]').fill('another-'+email);
      await expect(pd).not.toBeChecked();await expect(marketing).not.toBeChecked();
      await pd.check();await marketing.check();
      // Changing the proposed address must not carry the previous identity's choice.
      await page.locator('input[type=email]').fill(email);
      await expect(pd).not.toBeChecked();await expect(marketing).not.toBeChecked();
      await page.getByLabel('Имя (необязательно)', { exact:true }).fill('Synthetic optional name');
      await page.locator('input[type=password]').fill('synthetic-password');
      await page.getByLabel('Принимаю условия').check();
      await expect(submit).toBeDisabled();
      await page.getByLabel('С политикой ознакомился').check();
      await expect(pd).not.toBeChecked();await expect(marketing).not.toBeChecked();
      await expect(submit).toBeEnabled();
      const reply=page.waitForResponse(r=>r.url()===base+'/api/auth/register');
      await submit.click();
      expect((await reply).status()).toBe(202);
      const result=await getPool().query('select legal_receipt, display_name from users where email=$1',[email]);
      expect(result.rows[0].legal_receipt.source).toBe('registration');
      expect(result.rows[0].display_name).toBe('Synthetic optional name');
      expect(result.rows[0].legal_receipt.pdConsent.accepted).toBe(false);
      expect(result.rows[0].legal_receipt.marketingConsent.accepted).toBe(false);
      expect(result.rows[0].legal_receipt.marketingConsent.scope).toBe('TEST_NON_OPERATIVE');
      return;
    }
    throw Error('Compiled fixture unavailable');
  } finally {
    server.kill();
    await getPool().query('delete from users where email=$1',[email]);
    await closeDb();
  }
});
