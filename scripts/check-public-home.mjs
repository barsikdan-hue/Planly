import { chromium } from '@playwright/test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { setTimeout as wait } from 'node:timers/promises';
const origin = 'http://127.0.0.1:4397';
const server = spawn(process.execPath, ['node_modules/next/dist/bin/next','start','-H','127.0.0.1','-p','4397'], {
  env: {...process.env, LENTARO_PUBLIC_SUPPORT_EMAIL:'support@example.test'}, stdio:'inherit'
});
let browser;
try {
  for (let i=0;i<60;i++) {
    if (server.exitCode !== null) throw new Error('server unavailable');
    if (await fetch(origin).catch(()=>null)) break;
    await wait(500);
  }
  browser = await chromium.launch();
  for (const width of [390,1366]) {
    const page = await browser.newPage({viewport:{width,height:844}});
    page.setDefaultTimeout(6000);
    const response = await page.goto(origin);
    assert.equal(response.status(),200);
    assert.equal(page.url(), origin + '/');
    assert.match(await page.locator('h1').innerText(),/Посты на неделю/);
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth),width);
    assert.equal(await page.locator('a[href="mailto:support@example.test"]').count(),1);
    await page.getByText('Условия пилота ↓').click();
    await page.waitForURL(origin+'/#pilot');
    await page.getByRole('link',{name:'Войти'}).click();
    await page.waitForURL(origin+'/login');
    console.log(width,'PASS');
    await page.close();
  }
} finally {
  await browser?.close();
  server.kill();
}
