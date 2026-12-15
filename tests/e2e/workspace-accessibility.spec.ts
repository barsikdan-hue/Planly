import { test, expect } from '@playwright/test';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';

const axePath = createRequire(resolve('package.json')).resolve('axe-core/axe.min.js');
const screens = {
  dashboard: 'План на неделю', feed: 'Готовые посты', create: 'Создать пост',
  calendar: 'Календарь', content: 'Мои материалы', media: 'Медиатека',
  analytics: 'Аналитика', connections: 'Социальные сети', settings: 'Настройки',
};

for (const width of [320,390,768,1024,1280,1440,1920]) {
  test('workspace contrast and ARIA at ' + width, async ({page}, testInfo) => {
    test.setTimeout(90_000);
    await page.setViewportSize({width,height:width < 768 ? 844 : 900});
    await page.route('**/*', route => {
      const request = route.request();
      return request.method() === 'GET' && new URL(request.url()).origin === testInfo.project.use.baseURL
        ? route.continue() : route.abort();
    });
    for (const [screen,title] of Object.entries(screens)) {
      await test.step(screen, async () => {
        await page.goto('/#' + screen);
        await expect(page.getByRole('heading', { name:title, level:1, exact:true })).toBeVisible();
        await page.evaluate(() => document.fonts.ready);
        if (!await page.evaluate(() => 'axe' in window)) await page.addScriptTag({path:axePath});
        const issues = await page.evaluate(async () => {
          type Audit = {run: (root:Document, options:object) => Promise<{
            violations: Array<{id:string;nodes:Array<{target:string[];failureSummary:string}>}>
          }>};
          const {axe} = window as Window & typeof globalThis & {axe:Audit};
          const result = await axe.run(document, {
            runOnly:{type:'rule',values:['color-contrast','aria-valid-attr-value']},
            resultTypes:['violations']
          });
          return result.violations.flatMap(rule => rule.nodes.map(node => ({
            rule:rule.id,target:node.target,reason:node.failureSummary
          })));
        });
        expect.soft(issues,screen).toEqual([]);
        expect.soft(await page.evaluate(()=>document.documentElement.scrollWidth-innerWidth),screen).toBeLessThanOrEqual(1);
      });
    }
  });
}
