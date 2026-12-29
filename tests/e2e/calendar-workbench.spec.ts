import { test, expect } from './fixtures';
import { resolve } from 'node:path';

test('calendar workbench uses the actual post, Moscow time and confirmation without sending', async ({page}, info) => {
  const mobile = info.project.name === 'mobile';
  const snap = async (label:string) => {
    const path = info.outputPath(label+'.png'); await page.screenshot({path}); return path;
  };
  await page.clock.setFixedTime(new Date('2026-12-23T09:00:00Z'));
  await page.route('**/fixture-cover.jpg', route => route.fulfill({ path:resolve('docs/editorial/lentaro-m1-2026-10-19/assets/final/L01-r1-portrait.jpg'),contentType:'image/jpeg' }));
  await page.route('**/api/bootstrap', async route => {
    const data = await (await route.fetch()).json();
    data.media = [{ id:'cover', originalName:'Обложка.jpg', mimeType:'image/jpeg', byteSize:500, previewUrl:'/fixture-cover.jpg' }];
    data.socialAccounts[0].providerAccountId = 'test-channel';
    data.posts = ['2026-12-22T08:00:00Z','2026-12-24T11:00:00Z','2026-12-26T13:00:00Z'].map((at,i) => ({
      id:'test-'+i,title:['Планировки у парка','Вопросы к застройщику','Обзор района'][i],baseText:'Материал для проверки '+i,
      status:'READY',mediaIds:i===1?[]:['cover'],createdAt:at,updatedAt:at,targets:[{id:'tg-'+i,provider:'telegram',
      socialAccountId:'harness-telegram',scheduledAt:at,textOverride:null,publication:{status:'SCHEDULED',remoteId:null,remoteUrl:null,error:null}}]}));
    await route.fulfill({json:data});
  });
  const writes:string[] = [];
  page.on('request',req=>{ if(req.method()!=='GET' && new URL(req.url()).pathname.startsWith('/api/'))writes.push(req.method()); });
  await page.goto('/#calendar');
  const board=page.locator('.calendar-shell'), panel=page.getByRole('complementary',{name:'Редактор календаря'});
  await expect(page.getByRole('tab',{name:mobile?'Список':'Неделя',exact:true})).toHaveAttribute('aria-selected','true');
  if(mobile){
    await expect(board.locator('.agenda section')).toHaveCount(7);
    await expect(panel).toBeHidden();
    await info.attach('phone-agenda',{path:await snap('phone-agenda'),contentType:'image/png'});
  }else{
    await expect(board.locator('.day-column')).toHaveCount(7);
    await expect(panel).toBeVisible();
    const [grid,editor]=await Promise.all([board.boundingBox(),panel.boundingBox()]);
    expect(editor!.x).toBeGreaterThanOrEqual(grid!.x + grid!.width);
    await expect(board.locator('.calendar-event.has-cover img')).toHaveCount(2);
  }
  await board.getByRole('button',{name:/Планировки у парка/}).click();
  await page.getByRole('button',{name:'Редактировать / перенести',exact:true}).click();
  await expect(page).toHaveURL(/#calendar$/);
  await expect(panel).toBeVisible();
  await expect(panel.getByLabel('Текст публикации',{exact:true})).toHaveValue('Материал для проверки 0');
  await expect(panel.getByLabel('Время публикации МСК')).toHaveValue('11:00');
  await expect(panel.getByRole('img',{name:'Обложка.jpg'})).toBeVisible();
  await panel.getByLabel('Время публикации МСК').fill('11:30');
  if(!mobile) await expect(board.locator('.picked-time')).toHaveText('11:30');
  const label=mobile?'phone-editor':'desktop-week-editor';
  await info.attach(label,{path:await snap(label),contentType:'image/png'});
  await panel.getByRole('button',{name:'Опубликовать сейчас',exact:true}).click();
  await expect(page.getByRole('dialog',{name:'Отправить пост сейчас?'})).toBeVisible();
  await page.getByRole('button',{name:'Отмена',exact:true}).click();
  await panel.getByRole('button',{name:'Закрыть редактор календаря'}).click();
  await expect(panel).toBeHidden();
  await page.getByRole('button',{name:'Открыть редактор',exact:true}).click();
  await expect(panel.getByLabel('Время публикации МСК')).toHaveValue('11:30');
  expect(await page.evaluate(()=>document.documentElement.scrollWidth-innerWidth)).toBeLessThanOrEqual(1);
  expect(writes).toEqual([]);
});


for (const field of ['date', 'time'] as const) test(`calendar ${field} change keeps scheduled intent in full editor and across reload`, async ({page}, info) => {
  test.skip(info.project.name === 'mobile', 'Auto-open right composer is desktop-only.');
  await page.clock.setFixedTime(new Date('2026-12-23T09:00:00Z'));
  await page.goto('/#calendar');
  const panel=page.getByRole('complementary',{name:'Редактор календаря'});
  const date='2026-12-25', time='18:30';
  await panel.getByLabel('Текст публикации',{exact:true}).fill('Проверка календаря');
  await panel.getByLabel(field==='date'?'Дата публикации':'Время публикации МСК').fill(field==='date'?date:time);
  const expectedDate=field==='date'?date:'2026-12-24', expectedTime=field==='time'?time:'10:00';
  await panel.getByRole('button',{name:'Полный редактор',exact:true}).click();
  const schedule=page.getByRole('tab',{name:'Запланировать',exact:true}), now=page.getByRole('tab',{name:'Сейчас',exact:true});
  const assertSchedule=async()=>{
    await expect(schedule).toHaveAttribute('aria-selected','true');
    await expect(page.getByLabel('Дата публикации')).toHaveValue(expectedDate);
    await expect(page.getByLabel('Время публикации МСК')).toHaveValue(expectedTime);
    await expect(page.getByRole('button',{name:'Опубликовать сейчас',exact:true})).toHaveCount(0);
  };
  await assertSchedule();
  await page.reload(); await assertSchedule();
  await expect(page.getByLabel('Текст публикации',{exact:true})).toHaveValue('Проверка календаря');
  await now.click(); await expect(now).toHaveAttribute('aria-selected','true');
  await page.goto('/#calendar');
  await panel.getByRole('button',{name:'Полный редактор',exact:true}).click();
  await expect(now).toHaveAttribute('aria-selected','true');
  await expect(page.getByLabel('Время публикации МСК')).toHaveCount(0);
});

test('calendar without a timing change keeps the generic default now', async ({page}, info) => {
  test.skip(info.project.name==='mobile', 'Auto-open right composer is desktop-only.');
  await page.goto('/#calendar');
  const panel=page.getByRole('complementary',{name:'Редактор календаря'});
  await panel.getByLabel('Текст публикации',{exact:true}).fill('Обычный новый пост');
  await panel.getByRole('button',{name:'Полный редактор',exact:true}).click();
  await expect(page.getByRole('tab',{name:'Сейчас',exact:true})).toHaveAttribute('aria-selected','true');
  await expect(page.getByLabel('Время публикации МСК')).toHaveCount(0);
});

test('calendar explicit slot selection keeps schedule and Moscow hour on expansion', async ({page}) => {
  await page.clock.setFixedTime(new Date('2026-12-23T09:00:00Z'));
  await page.goto('/#calendar');
  await page.getByRole('tab',{name:'Неделя',exact:true}).click();
  await page.getByRole('button',{name:'Новый пост 2026-12-24, 18:00',exact:true}).click();
  const panel=page.getByRole('complementary',{name:'Редактор календаря'});
  await panel.getByRole('button',{name:'Полный редактор',exact:true}).click();
  await expect(page.getByRole('tab',{name:'Запланировать',exact:true})).toHaveAttribute('aria-selected','true');
  await expect(page.getByLabel('Дата публикации')).toHaveValue('2026-12-24');
  await expect(page.getByLabel('Время публикации МСК')).toHaveValue('18:00');
});

// The phone's auto pane is intentionally hidden. Its actual entry point is
// New post (scheduled), not the desktop-only generic blank composer.
test('calendar new-post path preserves changed schedule and recovered draft on both input profiles', async ({page}, info) => {
  const mobile = info.project.name === 'mobile';
  await page.clock.setFixedTime(new Date('2026-12-23T09:00:00Z'));
  await page.goto('/#calendar');
  const panel = page.getByRole('complementary', {name:'Редактор календаря'});
  const newPost = page.getByRole('button', {name:'Новый пост',exact:true});
  if (mobile) { await expect(panel).toBeHidden(); await newPost.tap(); }
  else await newPost.click();
  await expect(panel).toBeVisible();
  await expect(panel.getByLabel('Дата публикации')).toHaveValue('2026-12-23');
  await expect(panel.getByLabel('Время публикации МСК')).toHaveValue('10:00');
  const text = 'Проверка нового поста из календаря';
  await panel.getByLabel('Текст публикации',{exact:true}).fill(text);
  await panel.getByLabel('Дата публикации').fill('2026-12-26');
  await panel.getByLabel('Время публикации МСК').fill('17:45');
  await panel.getByRole('button',{name:'Закрыть редактор календаря'}).click();
  await expect(panel).toBeHidden();
  const resume = page.locator('.calendar-heading').getByRole('button',{name:'Открыть редактор',exact:true});
  if (mobile) await resume.tap(); else await resume.click();
  const checkFields = async () => {
    await expect(page.getByLabel('Дата публикации')).toHaveValue('2026-12-26');
    await expect(page.getByLabel('Время публикации МСК')).toHaveValue('17:45');
    await expect(page.getByLabel('Текст публикации',{exact:true})).toHaveValue(text);
  };
  await checkFields();
  await panel.getByRole('button',{name:'Полный редактор',exact:true}).click();
  const scheduled = page.getByRole('tab',{name:'Запланировать',exact:true});
  const now = page.getByRole('tab',{name:'Сейчас',exact:true});
  await expect(scheduled).toHaveAttribute('aria-selected','true');
  await checkFields();
  await page.reload();
  await expect(scheduled).toHaveAttribute('aria-selected','true');
  await checkFields();
  if (mobile) await now.tap(); else await now.click();
  await expect(now).toHaveAttribute('aria-selected','true');
  await expect(page.getByLabel('Время публикации МСК')).toHaveCount(0);
  await page.reload();
  await expect(now).toHaveAttribute('aria-selected','true');
  await expect(page.getByLabel('Текст публикации',{exact:true})).toHaveValue(text);
  await expect(page.getByLabel('Время публикации МСК')).toHaveCount(0);
  await page.goto('/#calendar');
  // After reload the calendar pane is auto again. Recovery notice opens
  // the existing editor without replacing the draft via New post.
  const recovery = page.locator('.notice').filter({hasText:'Несохранённый пост восстановлен в этой вкладке.'});
  await expect(recovery).toBeVisible();
  if (mobile) await expect(panel).toBeHidden();
  await recovery.getByRole('button',{name:'Открыть редактор',exact:true}).click();
  await expect(now).toHaveAttribute('aria-selected','true');
  await expect(page.getByLabel('Текст публикации',{exact:true})).toHaveValue(text);
  await expect(page.getByLabel('Время публикации МСК')).toHaveCount(0);
  expect(await page.evaluate(()=>document.documentElement.scrollWidth-innerWidth)).toBeLessThanOrEqual(1);
});