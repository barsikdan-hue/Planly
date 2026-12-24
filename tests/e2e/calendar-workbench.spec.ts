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
