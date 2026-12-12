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
