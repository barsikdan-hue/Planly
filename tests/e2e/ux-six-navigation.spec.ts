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

test('global Enter repeats the unchanged query after Prepared and restores both tabs via history',async({page})=>{
  const query='Осень в Сочи';const stamp='2026-10-12T10:00:00Z';
  await page.route('http://127.0.0.1:4318/api/bootstrap',async route=>{
    if(route.request().method()!=='GET')return route.fallback();
    const snapshot=await(await route.fetch()).json();
    const post={id:'global-search-hit',title:query,baseText:'Один из двух постов',status:'DRAFT',targets:[],mediaIds:[],createdAt:stamp,updatedAt:stamp};
    await route.fulfill({json:{...snapshot,posts:[post,{...post,id:'global-search-miss',title:'Другой заголовок'}]}});
  });
  await page.goto('/#calendar');
  const global=page.getByRole('textbox',{name:'Поиск по постам, медиа, хештегам'}),prepared=page.getByRole('tab',{name:'Заготовки',exact:true});
  const publications=page.getByRole('tab',{name:'Публикации',exact:true}),results=page.locator('.content-card');
  const expectHit=async()=>{
    await expect(page).toHaveURL(/#content\/publications$/);await expect(publications).toHaveAttribute('aria-selected','true');
    await expect(page.getByRole('textbox',{name:'Поиск контента'})).toHaveValue(query);
    await expect(results).toHaveCount(1);await expect(results).toContainText(query);
  };
  await global.fill(query);await global.press('Enter');await expectHit();
  await prepared.click();await expect(page).toHaveURL(/#content$/);await expect(prepared).toHaveAttribute('aria-selected','true');
  await expect(global).toHaveValue(query);await global.press('Enter');await expectHit(); // no fill/onChange
  await page.goBack();await expect(prepared).toHaveAttribute('aria-selected','true');
  await page.goForward();await expectHit();
});

test('confirmed immediate submission opens Publications on synthetic queue receipt, not Prepared',async({page})=>{
  const writes:string[]=[];const text='Локальный проверочный пост';
  const stamp='2026-10-12T10:00:00Z';let queued:object|null=null;
  await page.route('http://127.0.0.1:4318/api/bootstrap',async route=>{
    if(route.request().method()!=='GET')return route.fallback();
    const snapshot=await(await route.fetch()).json();
    await route.fulfill({json:{...snapshot,posts:queued?[queued]:[],socialAccounts:snapshot.socialAccounts.map((a:{provider:string})=>a.provider==='telegram'?{...a,providerAccountId:'-10000000001',displayName:'Тестовый канал'}:a)}});
  });
  // Fulfil the only allowed POST in memory. Never forward a send to the fixture server or social network.
  await page.route('http://127.0.0.1:4318/api/posts',async route=>{
    if(route.request().method()!=='POST')return route.fallback();
    const input=route.request().postDataJSON();writes.push(input.baseText);
    expect(input.baseText).toBe(text);expect(input.targets.map((t:{provider:string})=>t.provider)).toEqual(['telegram']);
    queued={...input,id:'local-queue-receipt',title:null,createdAt:stamp,updatedAt:stamp,targets:input.targets.map((t:object)=>({...t,id:'local-target',socialAccountId:'harness-telegram',publication:{status:'QUEUED',remoteId:null,remoteUrl:null,error:null}}))};
    return route.fulfill({status:201,json:queued});
  });
  await page.goto('/');await page.getByRole('button',{name:'Написать свой пост',exact:true}).click();
  await page.getByRole('textbox',{name:'Текст публикации'}).fill(text);
  await page.getByRole('button',{name:'Опубликовать сейчас',exact:true}).click();
  const confirm=page.getByRole('button',{name:'Отправить сейчас',exact:true});await expect(confirm).toBeVisible();expect(writes).toEqual([]);
  await confirm.click();await expect(page).toHaveURL(/#content\/publications$/);
  await expect(page.getByRole('tab',{name:'Публикации',exact:true})).toHaveAttribute('aria-selected','true');
  await expect(page.locator('.content-card').getByRole('button',{name:text,exact:true})).toBeVisible();expect(writes).toEqual([text]);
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

test('Materials keeps Prepared, Publications and Media tabs through route navigation', async ({ page }) => {
    const viewport = page.viewportSize()!;
    await page.goto('/#content');
    const tabs = page.getByRole('tablist', { name: 'Библиотека', exact: true });
    const prepared = tabs.getByRole('tab', { name: 'Заготовки', exact: true });
    const publications = tabs.getByRole('tab', { name: 'Публикации', exact: true });
    const media = tabs.getByRole('tab', { name: 'Медиа', exact: true });
    const assertSelected = async (id: 'prepared' | 'publications' | 'media', hash: RegExp) => {
      await expect(page).toHaveURL(hash);
      await expect(tabs).toBeVisible();
      await expect(tabs.getByRole('tab')).toHaveCount(3);
      for (const [tab, key] of [[prepared, 'prepared'], [publications, 'publications'], [media, 'media']] as const) {
        const panel = page.locator('#' + key + '-panel');
        await expect(tab).toBeVisible();
        await expect(tab).toHaveAttribute('aria-selected', String(key === id));
        await expect(tab).toHaveAttribute('tabindex', key === id ? '0' : '-1');
        await expect(tab).toHaveAttribute('aria-controls', key + '-panel');
        await expect(panel).toHaveAttribute('aria-labelledby', key + '-tab');
        if (key === id) await expect(panel).toBeVisible();
        else await expect(panel).toBeHidden();
        const bounds = await tab.boundingBox();
        expect(bounds).not.toBeNull();
        expect(bounds!.x).toBeGreaterThanOrEqual(0);
        expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(viewport.width + 1);
      }
    };
    await assertSelected('prepared', /#content$/);
    await publications.click(); await assertSelected('publications', /#content\/publications$/);
    await media.click(); await assertSelected('media', /#media$/);
    await expect(page.getByRole('heading', { name: 'Медиатека', level: 1 })).toBeVisible();
    await page.goBack(); await assertSelected('publications', /#content\/publications$/);
    await page.goForward(); await assertSelected('media', /#media$/);
    await page.reload(); await assertSelected('media', /#media$/);
    await prepared.click(); await assertSelected('prepared', /#content$/);
    // Exact deep link and keyboard navigation across the different workspaces.
    await page.goto('/#media'); await assertSelected('media', /#media$/);
    await media.focus();
    await media.press('Home'); await assertSelected('prepared', /#content$/);
    await expect(prepared).toBeFocused();
    await prepared.press('ArrowRight'); await assertSelected('publications', /#content\/publications$/);
    await expect(publications).toBeFocused();
    await publications.press('End'); await assertSelected('media', /#media$/);
    await expect(media).toBeFocused();
    await media.press('ArrowLeft'); await assertSelected('publications', /#content\/publications$/);
    await expect(publications).toBeFocused();
});
