import {test,expect} from './fixtures';

// The prepared-materials screen reads its role-aware sharing summary. Keep this
// exact GET synthetic; all other methods, paths and external origins remain guarded.
test.beforeEach(async({page})=>{
  await page.route('http://127.0.0.1:4318/api/admin/shared-library',route=>route.request().method()==='GET'?route.fulfill({json:{items:[]}}):route.fallback());
});

test('publication subtab survives real Back, Forward and refresh; legacy content stays prepared',async({page})=>{
  await page.goto('/#content');
  const prepared=page.getByRole('tab',{name:'Заготовки',exact:true}), published=page.getByRole('tab',{name:'Публикации',exact:true});
  await expect(prepared).toHaveAttribute('aria-selected','true');
  await published.click(); await expect(page).toHaveURL(/#content\/publications$/);
  await page.getByRole('button',{name:'Календарь',exact:true}).filter({visible:true}).first().click();
  await expect(page).toHaveURL(/#calendar$/);
  await page.goBack(); await expect(published).toHaveAttribute('aria-selected','true');
  await page.reload(); await expect(published).toHaveAttribute('aria-selected','true');
  await page.goForward(); await expect(page).toHaveURL(/#calendar$/);
  await page.goBack(); await page.goBack();
  await expect(prepared).toHaveAttribute('aria-selected','true');await expect(page).toHaveURL(/#content$/);
});

test('title search finds the displayed name and notifications open this failed post without retry',async({page})=>{
  const named='Сочи в феврале', stamp='2026-10-12T10:00:00Z';
  await page.route('http://127.0.0.1:4318/api/bootstrap',async route=>{
    if(route.request().method()!=='GET')return route.fallback();
    const snapshot=await(await route.fetch()).json();
    const target=(id:string,provider:string)=>({id,socialAccountId:id,provider,textOverride:null,scheduledAt:null,publication:{status:'FAILED',remoteId:null,remoteUrl:null,error:'Ошибка выбранной площадки'}});
    const post={id:'fixture-owned-failure',status:'READY',baseText:'Спрос зимой другой',title:named,targets:[target('tg','telegram'),target('mx','max')],mediaIds:[],createdAt:stamp,updatedAt:stamp};
    await route.fulfill({json:{...snapshot,posts:[post,{...post,id:'other',title:'Другая запись',baseText:'Другой текст',targets:[],status:'DRAFT'}]}});
  });
  await page.goto('/#content');await page.getByRole('tab',{name:'Публикации',exact:true}).click();
  await page.getByRole('textbox',{name:'Поиск контента'}).fill(named);
  const card=page.locator('.content-card');await expect(card).toHaveCount(1);await expect(card.getByRole('button',{name:named,exact:true})).toBeVisible();
  await page.getByRole('button',{name:'Уведомления'}).click();
  await expect(page.getByRole('menuitem',{name:'Ошибка: '+named})).toHaveCount(1);
  await page.getByRole('menuitem',{name:'Ошибка: '+named}).click();
  const sheet=page.getByRole('dialog');await expect(sheet).toBeVisible();await expect(sheet).toContainText('Спрос зимой другой');await expect(sheet).not.toContainText('Другой текст');
});
