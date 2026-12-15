import { test, expect } from './fixtures';

test('weekly overview, keyboard navigation and contextual selection', async ({page}, info) => {
  await page.route('**/api/shared-library', route => route.fulfill({ json: {items:[
    { id:'item-a',title:'Прогулка у моря',text:'Идея поста',media:[],updatedAt:'2026-12-01T10:00:00Z' }
  ]}}));
  await page.route('**/api/admin/shared-library', route => route.fulfill({ json: {sourceIds:[]} }));
  await page.goto('/');
  await expect(page.locator('.week-days li')).toHaveCount(7);
  const dock = page.locator('.mobile-dock');
  if (info.project.name === 'mobile') {
    await expect(dock).toBeVisible();
    await dock.getByRole('button',{name:'Материалы'}).click();
  } else {
    await expect(dock).toBeHidden();
    await page.getByRole('button',{name:'Мои материалы',exact:true}).press('Enter');
  }
  await page.getByRole('button',{name:'Общие',exact:true}).click();
  const select = page.getByRole('checkbox',{name:'Выбрать Прогулка у моря'});
  await expect(select).toBeVisible();
  const bulk = page.getByRole('button',{name:/Добавить выбранные/});
  await expect(bulk).toHaveCount(0);
  await select.press('Space');
  await expect(bulk).toBeEnabled();
  await expect(bulk).toContainText('1');
  await select.uncheck();
  await expect(bulk).toHaveCount(0);
  expect(await page.evaluate(()=>document.documentElement.scrollWidth)).toBeLessThanOrEqual(page.viewportSize()!.width+1);
});

test('seven Moscow dates count once each and agenda opens the correct preview', async ({page}) => {
  const start = Date.parse('2026-12-13T21:15:00Z');
  await page.clock.setFixedTime(new Date(start));
  await page.route('**/api/bootstrap', async route => {
    const data = await (await route.fetch()).json();
    data.posts = [0,0,1,2,3,4,5,6,7].map((day,i) => {
      const stamp = new Date(start + day*86400000 + (i+1)*3600000).toISOString();
      return {id:'post-'+i,title:null,baseText:'Тестовый материал '+i,status:'READY',mediaIds:[],
        createdAt:stamp,updatedAt:stamp,targets:[{id:'target-'+i,socialAccountId:'harness-telegram',
        provider:'telegram',textOverride:null,scheduledAt:stamp,
        publication:{status:'SCHEDULED',remoteId:null,remoteUrl:null,error:null}}]};
    });
    await route.fulfill({ json:data });
  });
  await page.goto('/');
  await expect(page.locator('.week-days .filled')).toHaveCount(7);
  await expect(page.locator('.week-days strong').first()).toHaveText('14');
  await page.getByRole('button',{name:'Открыть календарь'}).click();
  await page.getByRole('tab',{name:'Список'}).click();
  await expect(page.locator('.agenda button')).toHaveCount(8);
  await page.locator('.agenda button').first().press('Enter');
  await expect(page.locator('.publication-preview')).toContainText('Тестовый материал 0');
});
