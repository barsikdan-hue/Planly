import { requireDisposableFixture } from '../helpers/disposable-fixture.mjs';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { test as base, expect } from '@playwright/test';

// Vite serves PlannerApp at unknown paths. Use the existing CI build for
// this spec alone. Port zero allocates a free loopback port per test.
const test = base.extend<{ guideOrigin: string }>({
  guideOrigin: async ({}, provide) => {
    await requireDisposableFixture();
    const server = spawn(process.execPath, [
      'node_modules/next/dist/bin/next', 'start', '-H', '127.0.0.1', '-p', '0',
    ], { env: { ...process.env, NODE_ENV: 'production' }, stdio: ['ignore', 'pipe', 'inherit'] });
    try {
      for await (const line of createInterface({ input: server.stdout })) {
        const origin = line.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
        if (!origin) continue;
        await provide(origin);
        return;
      }
      throw new Error('Next.js exited before announcing its loopback URL');
    } finally {
      server.kill();
    }
  },
});
test('connection help covers all three IDs without leaving the guide',async({page,guideOrigin})=>{
  const response = await page.goto(guideOrigin + '/help/social-networks');
  expect(response?.status()).toBe(200);
  await expect(page).toHaveURL(guideOrigin + '/help/social-networks');
  await page.locator('a[href="#telegram"]').first().click();
  await page.getByRole('link',{name:'Как узнать ID закрытого чата'}).click();
  await page.getByText('Где взять ID закрытого чата',{exact:true}).click();
  await page.getByLabel('Ссылка на сообщение Telegram').fill('https://t.me/c/42/7');
  await expect(page.locator('#private-telegram-result')).toContainText('-1000000000042');
  await page.getByLabel('Ссылка на сообщение Telegram').fill('https://t.me/+invite');
  await expect(page.locator('#private-telegram-result')).toContainText('Подходит ссылка');
  await expect(page.locator('#max')).toContainText('В групповом чате');
  await expect(page.locator('#max')).toContainText('администратору Lentaro');
  await expect(page.locator('#vk')).toContainText('wall-123456_78');
  for(const item of await page.locator('details').all()){
    if(!await item.evaluate(el=>el.hasAttribute('open')))await item.locator('summary').click();
    await expect(item.locator('p').first()).toBeVisible();
  }
  await expect(page.locator('footer a').first()).toHaveAttribute('href','/#connections');
});
