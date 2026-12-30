import {findNextSlot,slotMinuteKey} from '../../lib/planner-slots';
import {slotQuerySchema} from '../../lib/contracts/swipe-planner';
import {test as base,expect,type Page} from '@playwright/test';
import {mkdir,readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {sharedFeedDecisionInputSchema,sharedFeedDecisionReceiptSchema,type SharedFeedDecisionInput,type SharedFeedDecisionResult} from '../../lib/contracts/shared-feed';
import type {SharedLibraryItemDto} from '../../lib/contracts/shared-library';
import type {PostDto} from '../../lib/contracts/planner';
import type {LibraryItemDto} from '../../lib/contracts/library';
import type {MediaAssetWithPreview} from '../../lib/client/planly-api';

const origin='http://127.0.0.1:4318',stamp='2026-10-19T00:00:00.000Z';
const shareIds=['11111111-1111-4111-8111-111111111111','22222222-2222-4222-8222-222222222222','33333333-3333-4333-8333-333333333333'];
const tail='Последняя строка общего материала — прочитана полностью';
const fullText=[...Array.from({length:36},(_,i)=>`Строка ${i+1}: синтетический материал для проверки полного текста.`),'ДлинноеСлово'.repeat(90),tail].join('\n');
const makeItems=():SharedLibraryItemDto[]=>shareIds.map((id,i)=>({id,title:`Общий материал ${i+1}`,text:i===0?fullText:`Синтетический общий текст ${i+1}`,updatedAt:stamp,media:[]}));
type Recorded={owner:string;body:string;input:SharedFeedDecisionInput};
type Fixture={vkOnly?:boolean;planOnlyAvailable?:boolean;failReadOnce?:401|503;holdFeedRead?:Promise<void>;rejectMedia?:boolean;analyticsReads?:number;analyticsCollectionOwner?:boolean;storageFailures?:number;deniedKeys?:string[];plannerNow?:Date;owner:string;items:SharedLibraryItemDto[];requests:Recorded[];posts:Map<string,PostDto[]>;privateMedia:Map<string,MediaAssetWithPreview[]>;privateItems:Map<string,LibraryItemDto[]>;privateImageReads:number;libraryReads:number;results:Map<string,SharedFeedDecisionResult>;loss:boolean;deleted:boolean;stale:boolean;hold:Promise<void>|null;slot:string|null;pollSentinel:boolean;feedReads:number};
const test=base.extend<{feed:Fixture}>({feed:[async({context,page},use)=>{
 const tomorrow=new Date(Date.now()+86400000);tomorrow.setUTCHours(7,0,0,0);
 const f:Fixture={owner:'feed-a',items:makeItems(),requests:[],posts:new Map([['feed-a',[]],['feed-b',[]]]),privateMedia:new Map([['feed-a',[]],['feed-b',[]]]),privateItems:new Map([['feed-a',[]],['feed-b',[]]]),privateImageReads:0,libraryReads:0,results:new Map(),loss:false,deleted:false,stale:false,hold:null,slot:tomorrow.toISOString(),pollSentinel:false,feedReads:0};
 const unexpected:string[]=[],errors:string[]=[],consoleErrors:{url:string;text:string}[]=[],expectedResources=new Set<string>();
 const watch=(p:Page)=>{p.on('pageerror',e=>errors.push(e.message));p.on('console',m=>{if(m.type()==='error')consoleErrors.push({url:m.location().url,text:m.text()});});};watch(page);context.on('page',watch);
 const ownedResults=()=>[...f.results.entries()].filter(([key])=>key.startsWith(f.owner+':')).map(([,result])=>result);
 const ownItems=()=>f.items.filter(item=>!ownedResults().some(result=>result.receipt.shareId===item.id&&result.receipt.sourceRevision===item.updatedAt));
 const profile=()=>({id:f.owner,email:`${f.owner}@example.invalid`,displayName:f.owner==='feed-a'?'Агент А':'Агент Б'});
 const accounts=()=>(f.vkOnly?['vk']:['telegram','max']).map((provider,i)=>({id:`${f.owner}-${provider}`,provider,providerAccountId:provider==='vk'?'-242095689':`-${f.owner}-${i}`,displayName:provider==='telegram'?'Telegram':provider==='vk'?'VK':'MAX',enabled:true,connectionStatus:'CONNECTED',connection:{mode:'verified-user',ready:true,reason:null,state:'enabled',accountHint:provider,bindingRevision:1,checkedAt:stamp,actions:[]}}));
 const sentinel=():PostDto=>({id:'poll-sentinel',title:'Служебный fixture',baseText:'Синтетический пост для запуска проверки владельца',status:'READY',mediaIds:[],createdAt:stamp,updatedAt:stamp,targets:[{id:'sentinel-target',socialAccountId:`${f.owner}-telegram`,provider:'telegram',textOverride:null,scheduledAt:tomorrow.toISOString(),publication:{status:'SCHEDULED',remoteId:null,remoteUrl:null,error:null}}]});
 await context.routeWebSocket('**/*',socket=>{unexpected.push('WebSocket');socket.close();});
 await context.route('**/*',async route=>{
  const request=route.request(),url=new URL(request.url()),path=url.pathname;
  const reply=(body:unknown,status=200)=>{if(status>=400)expectedResources.add(`${request.url()}|${status}`);return route.fulfill({status,contentType:'application/json',body:JSON.stringify(body)});};
  if(url.origin!==origin){unexpected.push(`EXTERNAL ${url.origin}`);return route.abort('blockedbyclient');}
  if(request.method()==='GET'&&url.search===''&&(path==='/fixture-shared.png'||path===`/fixture-private-${f.owner}.png`)){
   if(path.startsWith('/fixture-private-')){expect(f.privateMedia.get(f.owner)!.length).toBeGreaterThan(0);f.privateImageReads++;}
   return route.fulfill({status:200,contentType:'image/png',body:await readFile(new URL('./assets/swipe-photo.png',import.meta.url))});
  }
  if(f.analyticsReads!==undefined && path==='/api/analytics' && request.method()==='GET'){
   const provider=url.searchParams.get('provider');
   const collectionStatus=f.analyticsCollectionOwner===true&&f.owner==='feed-a'?(provider==='max'?'OWNER_CAN_REQUEST':provider==='telegram'?'CONFIGURED_UNVERIFIED':'DISABLED'):'OWNER_ONLY';
   const empty={provider,period:7,page:0,pageSize:20,eligibleCount:0,observedCount:0,total:null,totalOverflow:false,rows:[],asOf:stamp,collectionStatus};
   if(provider==='telegram')return reply(empty);
   if(++f.analyticsReads===1)return reply({error:'offline'},503);
   return reply({...empty,eligibleCount:2,observedCount:1,total:0});
  }
  if(f.analyticsReads!==undefined && path==='/api/analytics/refresh' && request.method()==='POST')return reply({error:'offline'},503);
  if(f.storageFailures!==undefined && path==='/api/media' && request.method()==='POST'){
   f.storageFailures++;
   return reply({code:'MEDIA_STORAGE_UNAVAILABLE',error:'Хранилище временно недоступно. Проверь медиатеку перед повторной загрузкой.'},503);
  }
  if(f.deniedKeys && path==='/api/posts' && request.method()==='POST'){
   const body=request.postDataJSON();
   f.deniedKeys.push(request.headers()['idempotency-key']);
   if(body.status==='READY')return reply({code:'POST_DESTINATION_DENIED',error:'Проверь подключение и права канала. Можно сохранить текст как черновик.'},403);
   expect(body.status).toBe('DRAFT');
   expect(body.baseText).toBe('Проверка черновика после отказа');
   const saved={...sentinel(),id:'draft-after-denial',status:'DRAFT' as const,baseText:body.baseText,title:null,targets:[]};
   f.posts.get(f.owner)!.push(saved);
   return reply(saved,201);
  }
  if(!path.startsWith('/api/')&&request.method()==='GET')return route.continue();
  if(request.method()==='GET'&&url.search===''){
   if(path==='/api/bootstrap')return reply({profile:profile(),posts:[...(f.posts.get(f.owner)??[]),...(f.pollSentinel?[sentinel()]:[])],media:f.privateMedia.get(f.owner)??[],socialAccounts:accounts(),libraryItems:f.privateItems.get(f.owner)??[]});
   if(path==='/api/profile')return reply(profile());
   if(path==='/api/access')return reply({expiresAt:null,canPublish:true});
   if(path==='/api/library-items'){f.libraryReads++;return reply(f.privateItems.get(f.owner)??[]);}
   if(path==='/api/media')return reply(f.privateMedia.get(f.owner)??[]);
   if(path==='/api/shared-feed'){f.feedReads++;if(f.holdFeedRead)await f.holdFeedRead;if(f.failReadOnce){const status=f.failReadOnce;f.failReadOnce=undefined;return reply({error:'fixture only'},status);}return reply({items:ownItems(),...(f.planOnlyAvailable?{planOnlyAvailable:true}:{})});}
   if(path==='/api/library/batch-consent/preview')return reply({eligible:false});
   if(path==='/api/admin/shared-library')return reply({sourceIds:[]});
  }
  if(request.method()==='GET'&&path==='/api/planner-slots'&&url.searchParams.get('swipeReview')==='true'){
   expect([...url.searchParams.keys()].sort()).toEqual(['endDate','providers','startDate','swipeReview','times','weekdays'].sort());
   if(f.plannerNow){
    const params=url.searchParams;
    const providers=params.get('providers')!.split(',');
    const occupied=f.posts.get(f.owner)!.flatMap(post=>post.targets
      .filter(target=>providers.includes(target.provider)&&target.scheduledAt)
      .map(target=>slotMinuteKey(target.scheduledAt!)));
    const query=slotQuerySchema.parse({swipeReview:true,providers,startDate:params.get('startDate'),
      endDate:params.get('endDate'),weekdays:params.get('weekdays')!.split(',').map(Number),times:params.get('times')!.split(',')});
    return reply({scheduledAt:findNextSlot(query,new Set(occupied),new Date(f.plannerNow.getTime()+59_999))});
   }
   return reply({scheduledAt:f.slot});
  }
  if(request.method()==='GET'&&path==='/api/analytics'&&['telegram','max'].includes(url.searchParams.get('provider')??'')&&url.searchParams.get('period')==='7'&&url.searchParams.get('page')==='0')return reply({provider:url.searchParams.get('provider'),period:'7',page:0,pageSize:20,eligibleCount:0,observedCount:0,total:null,totalOverflow:false,rows:[],asOf:stamp});
  if(request.method()==='POST'&&path==='/api/shared-feed/decisions'&&url.search===''){
   const input=sharedFeedDecisionInputSchema.parse(request.postDataJSON()),owner=f.owner,key=owner+':'+input.operationId;
   expect(request.headers()['content-type']).toBe('application/json');
   expect(await page.evaluate(({owner,id})=>JSON.parse(localStorage.getItem(`lentaro:shared-decision:v1:${encodeURIComponent(owner)}:${id}`)??'null')?.input,{owner:input.expectedActorId,id:input.operationId})).toEqual(input);
   f.requests.push({owner,body:request.postData()!,input});
   if(input.expectedActorId!==owner)return reply({code:'SHARED_FEED_ACTOR_CHANGED',error:'Synthetic authenticated actor changed'},409);
   const previous=f.results.get(key);
   if(previous){
    expect(f.requests.find(r=>r.owner===owner&&r.input.operationId===input.operationId)!.input).toEqual(input);
    if(f.deleted)return reply({code:'SHARED_FEED_RESULT_DELETED',error:'Deleted synthetic personal result'},410);
    return reply({...previous,replayed:true});
   }
   if(f.rejectMedia){f.rejectMedia=false;return reply({code:'TELEGRAM_MEDIA_FORMAT'},422);}
   if(f.stale){f.stale=false;const item=f.items.find(item=>item.id===input.shareId)!;item.updatedAt='2026-10-19T00:00:01.000Z';return reply({code:'SHARED_FEED_SOURCE_STALE',error:'Synthetic source revision changed'},409);}
   const source=f.items.find(item=>item.id===input.shareId);expect(source).toBeDefined();expect(input.sourceRevision).toBe(source!.updatedAt);
   expect(ownedResults().some(value=>value.receipt.shareId===input.shareId&&value.receipt.sourceRevision===input.sourceRevision)).toBe(false);
   const identity={operationId:input.operationId,shareId:input.shareId,sourceRevision:input.sourceRevision};
   const receipt=sharedFeedDecisionReceiptSchema.parse(input.decision==='LIKE'?{...identity,decision:'LIKE',personalItemId:`personal-${owner}-${input.shareId}`,postId:`post-${owner}-${input.shareId}`,scheduledAt:input.approval.scheduledAt,...(input.approval.planOnly?{planOnly:true}:{})}:{...identity,decision:'DISLIKE',personalItemId:`archive-${owner}-${input.shareId}`,postId:null,scheduledAt:null});
   if(input.decision==='DISLIKE')f.privateItems.get(owner)!.push({id:receipt.personalItemId!,title:source!.title,text:source!.text,mediaIds:[],status:'ARCHIVED',sourcePostId:null,createdAt:stamp,updatedAt:stamp});
   if(input.decision==='LIKE'){
    expect(Date.parse(input.approval.scheduledAt)).toBeGreaterThan(Date.now()+59_000);
    const copiedMedia=source!.media.map((asset,index):MediaAssetWithPreview=>({id:`private-${owner}-${input.shareId}-${index}`,originalName:asset.name,mimeType:asset.mimeType,previewUrl:`/fixture-private-${owner}.png`,byteSize:100,width:160,height:90,durationMs:null,source:'UPLOAD',createdAt:stamp}));
    f.privateMedia.get(owner)!.push(...copiedMedia);
    const mediaIds=copiedMedia.map(asset=>asset.id);
    f.privateItems.get(owner)!.push({id:receipt.personalItemId!,title:source!.title,text:source!.text,mediaIds,status:'USED',sourcePostId:receipt.postId!,createdAt:stamp,updatedAt:stamp});
    f.posts.get(owner)!.push({id:receipt.postId!,title:source!.title,baseText:source!.text,status:input.approval.planOnly?'DRAFT':'READY',...(input.approval.planOnly?{planOnly:true as const,editBlockedReason:'Черновик с датой. Он не отправится автоматически. Для настоящей публикации создай отдельный пост.'}:{}),mediaIds,createdAt:stamp,updatedAt:stamp,targets:input.approval.providers.map(provider=>({id:`target-${owner}-${input.shareId}-${provider}`,socialAccountId:`${owner}-${provider}`,provider,textOverride:null,scheduledAt:input.approval.scheduledAt,publication:input.approval.planOnly?null:{status:'SCHEDULED',remoteId:null,remoteUrl:null,error:null}}))});
   }
   const result={receipt,replayed:false};f.results.set(key,result);
   await f.hold;
   if(f.loss){f.loss=false;expectedResources.add(`${request.url()}|ERR_CONNECTION_FAILED`);return route.abort('connectionfailed');}
   return reply(result,201);
  }
  if (request.method() === 'PATCH' && path.startsWith('/api/posts/') && url.search === '') {
   const post = f.posts.get(f.owner)?.find(item => path === '/api/posts/' + encodeURIComponent(item.id));
   expect(post?.status).toBe('READY');
   const body = request.postDataJSON();
   expect(body).toEqual({title:post!.title,baseText:post!.baseText,status:'DRAFT',mediaIds:post!.mediaIds,
    expectedSchedule:post!.targets.map(target=>({provider:target.provider,scheduledAt:target.scheduledAt})),
    targets:post!.targets.map(target=>({provider:target.provider,textOverride:target.textOverride,scheduledAt:null}))});
   post!.status = 'DRAFT';
   for (const target of post!.targets) {
    target.scheduledAt = null;
    target.publication = {status:'CANCELLED',remoteId:null,remoteUrl:null,error:null};
   }
   const source = f.privateItems.get(f.owner)?.find(item => item.sourcePostId === post!.id);
   expect(source?.status).toBe('USED');
   source!.status = 'READY';
   return reply(post);
  }
  unexpected.push(`${request.method()} ${url.pathname}${url.search}`);return route.abort('blockedbyclient');
 });
 await use(f);
 const unexplained=consoleErrors.filter(value=>![...expectedResources].some(expected=>{const [url,code]=expected.split('|');return value.url===url&&(code==='ERR_CONNECTION_FAILED'?value.text==='Failed to load resource: net::ERR_CONNECTION_FAILED':value.text.startsWith(`Failed to load resource: the server responded with a status of ${code} (`));}));
 expect(unexpected,'No external requests, copy endpoint, old post-create or unexpected API').toEqual([]);
 expect(errors,'No browser runtime exceptions').toEqual([]);expect(unexplained,'No unexplained console errors').toEqual([]);
 },{auto:true}]});
test.use({trace:'off',screenshot:'off',video:'off'});

async function openFeed(page:Page){await page.goto('/');await expect(page.locator('.profile-button')).toBeVisible();await page.evaluate(()=>{window.location.hash='feed';});await expect(page.getByRole('region',{name:'Готовые посты',exact:true})).toBeVisible();}
async function begin(page:Page){const feed=page.getByRole('region',{name:'Готовые посты',exact:true}),telegram=feed.locator('.network-choices button').filter({hasText:/^Telegram$/});if(await telegram.getAttribute('aria-pressed')!=='true'){const settings=feed.getByRole('button',{name:/^(Изменить расписание|Выбрать соцсети и время)$/});if(await settings.isVisible())await settings.click();await expect(telegram).toBeEnabled();await telegram.click();await feed.getByRole('button',{name:'Скрыть настройки',exact:true}).click();}const start=feed.getByRole('button',{name:'Начать разбор',exact:true});if(await start.isVisible())await start.click();await expect(feed.locator('.swipe-card')).toBeVisible();}
async function journal(page:Page,owner='feed-a'){return page.evaluate(owner=>Object.keys(localStorage).filter(key=>key.startsWith(`lentaro:shared-decision:v1:${owner}:`)).map(key=>JSON.parse(localStorage.getItem(key)!)),owner);}
async function noOverflow(page:Page){expect(await page.evaluate(()=>document.documentElement.scrollWidth-innerWidth)).toBeLessThanOrEqual(1);await expect(page.locator('nextjs-portal,vite-error-overlay')).toHaveCount(0);}
async function captureEvidence(page:Page,name:string){const directory=process.env.PLANLY_SHARED_FEED_EVIDENCE_DIR;if(!directory)return;await mkdir(directory,{recursive:true});await page.screenshot({path:join(directory,name+'.png'),fullPage:true});}

test('a VK-only connected owner can approve a shared material with exact community consent',async({page,feed})=>{
 feed.vkOnly=true;feed.items[0].text='Короткий материал для сообщества.';
 await openFeed(page);await page.getByRole('button',{name:'Выбрать соцсети и время',exact:true}).click();
 const vk=page.getByRole('button',{name:'VK',exact:true});await expect(vk).toBeEnabled();await vk.click();
 await page.getByRole('button',{name:'Скрыть настройки',exact:true}).click();
 await expect(page.getByRole('button',{name:'В календарь',exact:true})).toBeEnabled();await page.getByRole('button',{name:'В календарь',exact:true}).click();
 await expect(page.getByText('Выбор подтверждён. Публикация в личном календаре.',{exact:true})).toBeVisible();
 expect(feed.requests).toHaveLength(1);expect(feed.requests[0].input).toMatchObject({decision:'LIKE',approval:{providers:['vk'],expectedVkDestinationId:'-242095689'}});
 expect(feed.posts.get('feed-a')![0].targets).toMatchObject([{provider:'vk',scheduledAt:feed.slot}]);
});

test('dashboard counts ordinary and plan-only dated drafts without counting queued posts',async({page,feed})=>{
 const scheduledAt=feed.slot!;
 const make=(id:string,planOnly?:true):PostDto=>({id,title:null,baseText:'Synthetic dated draft '+id,status:'DRAFT',mediaIds:[],createdAt:stamp,updatedAt:stamp,...(planOnly?{planOnly}:{}),targets:[{id:id+'-target',socialAccountId:feed.owner+'-telegram',provider:'telegram',textOverride:null,scheduledAt,publication:null}]});
 feed.posts.get(feed.owner)!.push(make('ordinary'),make('plan-only',true));
 await page.goto('/#dashboard');
 await expect(page.getByRole('heading',{name:'План на неделю',exact:true})).toBeVisible();
 await expect(page.locator('.draft-notice')).toContainText('Черновики с датой без отправки за эти 7 дней: 2');
 await expect(page.getByRole('heading',{name:'Что опубликуем?',exact:true})).toBeVisible();
 await page.reload();
 await expect(page.locator('.draft-notice')).toContainText('Черновики с датой без отправки за эти 7 дней: 2');
 expect(feed.requests).toHaveLength(0);await noOverflow(page);
});

async function openOnlyMonthPost(page:Page) {
 const event = page.locator('.month-day .calendar-event');
 await expect(event).toHaveCount(1);
 const pick = page.locator('.month-day').filter({has:page.locator('.calendar-event')}).locator('.month-pick');
 // Assert the final layout of each configured viewport, even while the sidebar is transitioning.
 if (page.viewportSize()!.width <= 850) {
  await expect(pick).toBeVisible();
  await pick.click();
  await page.locator('.month-details .agenda button').click();
 } else {
  await expect(event).toBeVisible();
  await event.click();
 }
}

test('explicit plan-only capability saves a dated unsent draft and reports one accurate success',async({page,feed})=>{
 feed.planOnlyAvailable=true;await openFeed(page);await begin(page);
 await expect(page.getByText('Пост сохранится с датой, но автоматически не отправится.',{exact:true})).toBeVisible();
 await page.getByRole('button',{name:'В календарь',exact:true}).click();
 await expect(page.getByText('Черновик с датой сохранён в личном календаре. Автоматической отправки не будет.',{exact:true})).toHaveCount(1);
 await expect(page.getByRole('button',{name:'Открыть черновик',exact:true})).toBeEnabled();
 expect(feed.requests).toHaveLength(1);expect(feed.requests[0].input).toMatchObject({decision:'LIKE',approval:{planOnly:true,providers:['telegram']}});
 expect(feed.posts.get('feed-a')![0]).toMatchObject({status:'DRAFT',planOnly:true,targets:[{scheduledAt:feed.slot,publication:null}]});
 expect((await journal(page))[0]).toMatchObject({state:'confirmed',receipt:{planOnly:true}});
 await page.evaluate(()=>{window.location.hash='calendar';});await expect(page.getByRole('heading',{name:'Календарь',exact:true})).toBeVisible();
 await page.getByRole('tab',{name:'Месяц',exact:true}).click();
 const entry=page.locator('.calendar-event').filter({hasText:'Черновик с датой · без отправки'});await expect(entry).toHaveCount(1);await expect(entry).toHaveAttribute('draggable','false');
 await page.setViewportSize({width:320,height:844});
 const month=page.locator('.month-calendar');
 const pick=month.locator('.month-day').filter({has:entry}).locator('.month-pick');
 await expect(pick).toBeVisible();
 expect(await month.evaluate(el=>el.scrollWidth<=el.clientWidth)).toBe(true);
 await pick.click();
 await expect(month.locator('.month-details .agenda .draft-label')).toContainText('Черновик с датой · без отправки');
 expect(feed.requests).toHaveLength(1);await noOverflow(page);
});

test('a failed refresh keeps cached material visible but prevents using an unverified list',async({page,feed})=>{
 await page.goto('/#feed');await begin(page);
 await expect(page.locator('.swipe-card')).toContainText('Общий материал 1');
 feed.failReadOnce=503;await page.getByRole('button',{name:'Обновить ленту'}).click();
 await expect(page.getByRole('alert').filter({hasText:'Показан последний загруженный список'})).toBeVisible();
 await expect(page.locator('.swipe-card')).toContainText('Общий материал 1');
 await expect(page.getByRole('button',{name:'В календарь',exact:true})).toBeDisabled();
 await expect(page.getByRole('button',{name:'В архив',exact:true})).toBeDisabled();
 await page.getByRole('button',{name:'Обновить ленту'}).click();
 await expect(page.getByRole('button',{name:'В архив',exact:true})).toBeEnabled();expect(feed.requests).toEqual([]);
});

test('feed has one title while loading, showing cards or hiding expired data',async({page,feed})=>{
 let release!:()=>void;feed.holdFeedRead=new Promise<void>(resolve=>{release=resolve;});
 const heading=page.getByRole('heading',{name:'Готовые посты',level:1,exact:true});
 await page.goto('/#feed');
 try{
  await expect(page.getByText('Открываем готовый контент…',{exact:true})).toBeVisible();
  await expect(heading).toBeVisible();
  await expect(page.getByText('Пока нет новых материалов редакции',{exact:true})).toHaveCount(0);
 }finally{release();}
 await begin(page);await expect(heading).toBeVisible();
 feed.failReadOnce=401;await page.getByRole('button',{name:'Обновить ленту'}).click();
 const alert=page.getByRole('alert').filter({hasText:'Сессия истекла'});
 await expect(alert.getByRole('link',{name:'Войти'})).toHaveAttribute('href','/login');
 await expect(heading).toBeVisible();await expect(page.locator('.swipe-card')).toHaveCount(0);
 await expect(page.getByText('Пока нет новых материалов редакции',{exact:true})).toHaveCount(0);
 await expect(page.getByRole('button',{name:'Обновить ленту'})).toBeDisabled();
 expect(feed.requests).toEqual([]);
});

test('failed first catalogue read is not an empty catalogue; retry only reads',async({page,feed})=>{
 feed.failReadOnce=503;feed.items=[];
 const heading=page.getByRole('heading',{name:'Готовые посты',level:1,exact:true});
 await page.goto('/#feed');
 await expect(page.getByRole('alert').filter({hasText:'Не удалось загрузить готовые материалы.'})).toBeVisible();await expect(heading).toBeVisible();
 await expect(page.getByText('Пока нет новых материалов редакции',{exact:true})).toHaveCount(0);
 await page.getByRole('button',{name:'Обновить ленту'}).click();
 await expect(page.getByText('Пока нет новых материалов редакции',{exact:true})).toBeVisible();await expect(heading).toBeVisible();
 await expect(page.getByRole('alert').filter({hasText:'Не удалось загрузить готовые материалы.'})).toHaveCount(0);
 expect(feed.feedReads).toBe(2);expect(feed.requests).toEqual([]);
});

test('feed deep link opens ready shared content after profile hydration',async({page,feed})=>{
 await page.goto('/');await expect(page.locator('.profile-button')).toContainText('Агент А');await page.getByRole('button',{name:'Выбрать готовый пост',exact:true}).click();await expect(page.getByRole('heading',{name:'Готовые посты',exact:true})).toBeVisible();await begin(page);await expect(page.locator('.swipe-card')).toContainText('Общий материал 1');expect(feed.requests).toHaveLength(0);
});

test('direct shared LIKE waits for acknowledgement and creates exactly one personal calendar post without copy POST',async({page,feed})=>{
 let release!:()=>void;feed.hold=new Promise<void>(resolve=>release=resolve);await openFeed(page);await begin(page);
 await expect(page.locator('.swipe-card')).toContainText('Общий материал 1');await page.getByRole('button',{name:'В календарь',exact:true}).click();
 await expect.poll(()=>feed.requests.length).toBe(1);await expect(page.locator('.swipe-card')).toContainText('Общий материал 1');
 await expect(page.getByText('Выбор подтверждён. Публикация в личном календаре.',{exact:true})).toHaveCount(0);
 expect((await journal(page))[0].state).toBe('pending');release();
 await expect(page.getByText('Выбор подтверждён. Публикация в личном календаре.',{exact:true})).toBeVisible();
 expect(feed.requests[0].input.decision).toBe('LIKE');expect(feed.posts.get('feed-a')).toHaveLength(1);expect((await journal(page))[0].state).toBe('confirmed');
 await page.evaluate(()=>{window.location.hash='calendar';});await expect(page.getByRole('heading',{name:'Календарь',exact:true})).toBeVisible();
 await page.getByRole('tab',{name:'Месяц',exact:true}).click();await expect(page.locator('.calendar-event')).toHaveCount(1);expect(feed.requests).toHaveLength(1);await noOverflow(page);
});

test('DISLIKE archives only for A; B sees the unchanged original and creates an independent result',async({page,feed})=>{
 const original=structuredClone(feed.items);await openFeed(page);await begin(page);await page.getByRole('button',{name:'В архив',exact:true}).click();
 await expect(page.getByText('Не нравится · сохранено в архив заготовок.',{exact:true})).toBeVisible();expect(feed.posts.get('feed-a')).toEqual([]);expect(feed.items).toEqual(original);
 const aJournal=await journal(page);expect(aJournal[0].receipt).toMatchObject({decision:'DISLIKE',personalItemId:`archive-feed-a-${shareIds[0]}`,postId:null});
 expect(feed.privateItems.get('feed-a')![0].status).toBe('ARCHIVED');
 feed.owner='feed-b';await openFeed(page);await begin(page);await expect(page.locator('.swipe-card')).toContainText('Общий материал 1');await page.getByRole('button',{name:'В календарь',exact:true}).click();
 await expect(page.getByText('Выбор подтверждён. Публикация в личном календаре.',{exact:true})).toBeVisible();expect(feed.posts.get('feed-b')).toHaveLength(1);expect(feed.posts.get('feed-a')).toHaveLength(0);expect(await journal(page)).toEqual(aJournal);expect(feed.items).toEqual(original);
 feed.owner='feed-a';await openFeed(page);await begin(page);await expect(page.locator('.swipe-card')).toContainText('Общий материал 2');expect(feed.requests).toHaveLength(2);
});

test('lost acknowledgement reload manually replays byte-identical original intent without a second personal post',async({page,feed})=>{
 feed.loss=true;await openFeed(page);await begin(page);await page.getByRole('button',{name:'В календарь',exact:true}).click();
 await expect(page.getByRole('button',{name:'Проверить результат выбора',exact:true})).toBeVisible();const original=feed.requests[0];expect((await journal(page))[0].state).toBe('pending');
 await openFeed(page);await expect(page.getByRole('button',{name:'Проверить результат выбора',exact:true})).toBeVisible();expect(feed.requests).toHaveLength(1);
 await page.getByRole('button',{name:'Проверить результат выбора',exact:true}).click();await expect(page.getByText('Выбор подтверждён. Публикация в личном календаре.',{exact:true})).toBeVisible();
 expect(feed.requests).toHaveLength(2);expect(feed.requests[1]).toEqual(original);expect(feed.posts.get('feed-a')).toHaveLength(1);expect((await journal(page))[0].state).toBe('confirmed');
});

test('stale A tab cannot submit a fresh choice as newly authenticated B before owner polling',async({page,feed})=>{
 await openFeed(page);await begin(page);await expect(page.locator('.profile-button')).toContainText('Агент А');expect(feed.pollSentinel).toBe(false);expect(feed.posts.get('feed-a')).toHaveLength(0);
 feed.owner='feed-b';await page.getByRole('button',{name:'В календарь',exact:true}).click();
 await expect(page.getByRole('button',{name:'Проверить результат выбора',exact:true})).toBeVisible();expect(feed.requests).toHaveLength(1);expect(feed.requests[0]).toMatchObject({owner:'feed-b',input:{expectedActorId:'feed-a'}});
 expect(feed.posts.get('feed-b')).toHaveLength(0);expect(feed.posts.get('feed-a')).toHaveLength(0);expect(feed.results.size).toBe(0);
 expect((await journal(page))[0].state).toBe('pending');expect(await journal(page,'feed-b')).toEqual([]);await expect(page.getByText('Выбор подтверждён. Публикация в личном календаре.',{exact:true})).toHaveCount(0);
});

test('lost A acknowledgement cannot be replayed under B or falsely acknowledged before owner polling',async({page,feed})=>{
 feed.loss=true;await openFeed(page);await begin(page);await page.getByRole('button',{name:'В календарь',exact:true}).click();await expect(page.getByRole('button',{name:'Проверить результат выбора',exact:true})).toBeVisible();
 const original=feed.requests[0],savedJournal=await journal(page);expect(feed.posts.get('feed-a')).toHaveLength(1);expect(feed.pollSentinel).toBe(false);
 feed.owner='feed-b';await page.getByRole('button',{name:'Проверить результат выбора',exact:true}).click();await expect.poll(()=>feed.requests.length).toBe(2);await expect(page.getByRole('button',{name:'Проверить результат выбора',exact:true})).toBeEnabled();
 expect(feed.requests[1].body).toBe(original.body);expect(feed.requests[1]).toMatchObject({owner:'feed-b',input:{expectedActorId:'feed-a'}});expect(feed.posts.get('feed-b')).toHaveLength(0);expect(feed.posts.get('feed-a')).toHaveLength(1);expect(feed.results.size).toBe(1);expect([...feed.results.keys()].every(key=>key.startsWith('feed-a:'))).toBe(true);
 expect(await journal(page)).toEqual(savedJournal);expect(await journal(page,'feed-b')).toEqual([]);await expect(page.getByText('Выбор подтверждён. Публикация в личном календаре.',{exact:true})).toHaveCount(0);
});

test('recovered LIKE refreshes the next card slot before its independent approval',async({page,feed})=>{
 feed.loss=true;await openFeed(page);await begin(page);await page.getByRole('button',{name:'В календарь',exact:true}).click();
 await expect(page.getByRole('button',{name:'Проверить результат выбора',exact:true})).toBeVisible();const original=feed.requests[0],firstSlot=feed.slot!;
 feed.slot=new Date(Date.parse(firstSlot)+86400000).toISOString();
 await page.getByRole('button',{name:'Проверить результат выбора',exact:true}).click();await expect(page.getByText('Выбор подтверждён. Публикация в личном календаре.',{exact:true})).toBeVisible();
 expect(feed.requests[1]).toEqual(original);expect(feed.posts.get('feed-a')).toHaveLength(1);
 await expect(page.locator('.swipe-card')).toContainText('Общий материал 2');await expect(page.getByRole('button',{name:'В календарь',exact:true})).toBeEnabled();await page.getByRole('button',{name:'В календарь',exact:true}).click();
 await expect.poll(()=>feed.posts.get('feed-a')!.length).toBe(2);expect(feed.requests).toHaveLength(3);
 expect(feed.requests[2].input).toMatchObject({shareId:shareIds[1],decision:'LIKE',approval:{scheduledAt:feed.slot}});
 expect(feed.posts.get('feed-a')![0].targets[0].scheduledAt).toBe(firstSlot);expect(feed.posts.get('feed-a')![1].targets[0].scheduledAt).toBe(feed.slot);
});

test('new personal image is visible immediately in the saved publication without reload or polling',async({page,feed},info)=>{
 if(info.project.name==='mobile')await page.setViewportSize({width:320,height:844});
 const now=new Date();await page.clock.install({time:now});await page.clock.pauseAt(now);await page.emulateMedia({reducedMotion:'reduce'});
 feed.items[0].media=[{name:'Обложка редакции.png',mimeType:'image/png',previewUrl:'/fixture-shared.png'}];await openFeed(page);await begin(page);
 const sharedImage=page.locator('.swipe-card img');await expect.poll(()=>sharedImage.evaluate(node=>(node as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);expect(feed.privateImageReads).toBe(0);
 if(info.project.name==='desktop')await captureEvidence(page,'shared-feed-desktop');
 await page.getByRole('button',{name:'В календарь',exact:true}).click();await expect(page.getByRole('button',{name:'Открыть публикацию',exact:true})).toBeEnabled();
 expect(feed.privateMedia.get('feed-a')).toHaveLength(1);expect(feed.privateItems.get('feed-a')).toHaveLength(1);expect(feed.posts.get('feed-a')![0].mediaIds).toEqual([feed.privateMedia.get('feed-a')![0].id]);
 await page.getByRole('button',{name:'Открыть публикацию',exact:true}).click();await expect(page.getByRole('heading',{name:'Публикация',exact:true})).toBeVisible();
 await expect(page.getByRole('heading',{name:'Как будет выглядеть пост'})).toBeVisible();
 const personalImage=page.locator('.publication-preview img');await expect(personalImage).toHaveAttribute('src','/fixture-private-feed-a.png');await expect.poll(()=>personalImage.evaluate(node=>(node as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);
 await expect.poll(()=>personalImage.evaluate(node=>getComputedStyle(node).objectFit)).toBe('contain');
 await expect(page.getByRole('group',{name:'Площадка предпросмотра'}).getByRole('button',{name:'Telegram'})).toHaveAttribute('aria-pressed','true');
 expect(feed.privateImageReads).toBeGreaterThan(0);expect(feed.requests).toHaveLength(1);
 if(info.project.name==='mobile')await captureEvidence(page,'shared-feed-private-image-320');
});

test('personal library previews the full image and switches drafts without writes', async ({page, feed}, info) => {
 if (info.project.name === 'mobile') await page.setViewportSize({width:320,height:844});
 feed.privateMedia.get('feed-a')!.push({
  id:'cover', originalName:'Обложка.png', mimeType:'image/png', previewUrl:'/fixture-private-feed-a.png',
  byteSize:100, width:160, height:90, durationMs:null, source:'UPLOAD', createdAt:stamp,
 });
 feed.privateItems.set('feed-a', ['Первая заготовка','Вторая заготовка'].map((title,index) => ({
  id:String(index), title, text:title, mediaIds:index ? [] : ['cover'], status:'READY',
  sourcePostId:null, createdAt:stamp, updatedAt:stamp,
 })));
 await page.goto('/#content');
 const preview = page.locator('.library-selected');
 await expect(preview.getByRole('heading', {name:'Первая заготовка'})).toBeVisible();
 const image = preview.locator('img');
 await expect.poll(() => image.evaluate(node => (node as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);
 await expect(image).toHaveCSS('object-fit', 'contain');
 await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBe(0);
 await captureEvidence(page, 'materials-' + info.project.name);
 await preview.getByRole('button', {name:'Следующая'}).click();
 await expect(preview.getByRole('heading', {name:'Вторая заготовка'})).toBeVisible();
 await expect(page.getByRole('button', {name:/Вторая заготовка/})).toHaveAttribute('aria-pressed','true');
 expect(feed.posts.get('feed-a')).toHaveLength(0);
});

test('terminal 410 retains history across reload and allows a separate shared choice without replaying deleted result',async({page,feed})=>{
 feed.loss=true;await openFeed(page);await begin(page);await page.getByRole('button',{name:'В календарь',exact:true}).click();await expect(page.getByRole('button',{name:'Проверить результат выбора',exact:true})).toBeVisible();
 feed.deleted=true;await page.getByRole('button',{name:'Проверить результат выбора',exact:true}).click();await expect(page.getByText('Результат предыдущего выбора удалён. Повторная копия не создана.',{exact:true})).toBeVisible();
 const old=(await journal(page))[0];expect(old.state).toBe('terminal');await openFeed(page);await expect(page.getByRole('button',{name:'Проверить результат выбора',exact:true})).toHaveCount(0);await begin(page);
 await expect(page.locator('.swipe-card')).toContainText('Общий материал 2');await page.getByRole('button',{name:'В календарь',exact:true}).click();await expect(page.getByText('Выбор подтверждён. Публикация в личном календаре.',{exact:true})).toBeVisible();
 expect(feed.requests).toHaveLength(3);expect(feed.requests[1].body).toBe(feed.requests[0].body);expect(feed.requests[2].input.shareId).toBe(shareIds[1]);expect(feed.requests[2].input.operationId).not.toBe(old.input.operationId);expect((await journal(page)).find(entry=>entry.input.operationId===old.input.operationId)).toEqual(old);
});

test('stale source 409 never reports success or creates a post; refreshed revision needs a new deliberate approval',async({page,feed})=>{
 feed.items=feed.items.slice(0,1);feed.stale=true;await openFeed(page);await begin(page);await page.getByRole('button',{name:'В календарь',exact:true}).click();
 await expect(page.getByRole('alert').first()).toContainText('Материал изменился');expect(feed.posts.get('feed-a')).toHaveLength(0);await expect(page.getByText('Выбор подтверждён. Публикация в личном календаре.',{exact:true})).toHaveCount(0);expect((await journal(page))[0].state).toBe('refused');
 await page.getByRole('button',{name:'Обновить ленту',exact:true}).click();await begin(page);await page.getByRole('button',{name:'В календарь',exact:true}).click();await expect(page.getByText('Выбор подтверждён. Публикация в личном календаре.',{exact:true})).toBeVisible();
 expect(feed.requests).toHaveLength(2);expect(feed.requests[1].input.shareId).toBe(feed.requests[0].input.shareId);expect(feed.requests[1].input.sourceRevision).not.toBe(feed.requests[0].input.sourceRevision);expect(feed.posts.get('feed-a')).toHaveLength(1);
});

test('missing slot disables approval and skip makes no durable decision',async({page,feed})=>{
 feed.slot=null;await openFeed(page);await begin(page);await expect(page.getByRole('button',{name:'В календарь',exact:true})).toBeDisabled();await page.getByRole('button',{name:'Изменить расписание',exact:true}).click();await expect(page.getByLabel('Режим одобрения')).toBeVisible();await page.getByRole('button',{name:'Скрыть настройки',exact:true}).click();await page.getByRole('button',{name:'Посмотреть позже',exact:true}).click();await expect(page.locator('.swipe-card')).toContainText('Общий материал 2');expect(feed.requests).toEqual([]);expect(await journal(page)).toEqual([]);
 await openFeed(page);await begin(page);await expect(page.locator('.swipe-card')).toContainText('Общий материал 1');
});

for(const width of [390,320])test(`full text scroll and keyboard approval preserve exact shared choice at ${width}`,async({page,feed},info)=>{
 await page.setViewportSize({width,height:844});await openFeed(page);await begin(page);const text=page.locator('.swipe-text');await expect(text).toHaveText(fullText);await text.scrollIntoViewIfNeeded();
 await text.evaluate(node=>{node.scrollTop=node.scrollHeight;});await expect.poll(()=>text.evaluate((node,tail)=>{const value=node.firstChild!,start=value.textContent!.lastIndexOf(tail),range=document.createRange();range.setStart(value,start);range.setEnd(value,value.textContent!.length);const last=range.getBoundingClientRect(),box=node.getBoundingClientRect();return last.top>=Math.max(box.top,0)-1&&last.bottom<=Math.min(box.bottom,innerHeight)+1;},tail)).toBe(true);
 expect(feed.requests).toEqual([]);expect(await text.evaluate(node=>node.scrollWidth-node.clientWidth)).toBeLessThanOrEqual(1);await noOverflow(page);
 if(width===320&&info.project.name==='mobile')await captureEvidence(page,'shared-feed-fulltext-320');
 await page.locator('.swipe-card').focus();await page.keyboard.press('ArrowRight');await expect(page.getByText('Выбор подтверждён. Публикация в личном календаре.',{exact:true})).toBeVisible();expect(feed.requests[0].input).toMatchObject({shareId:shareIds[0],decision:'LIKE',approval:{inputMethod:'keyboard',providers:['telegram']}});
});

test('horizontal gesture approves once and late response after owner switch cannot render or confirm A under B',async({page,context,feed},info)=>{
 await page.clock.install();feed.pollSentinel=true;let release!:()=>void;feed.hold=new Promise<void>(resolve=>release=resolve);await openFeed(page);await begin(page);const text=page.locator('.swipe-text');await text.scrollIntoViewIfNeeded();const box=(await text.boundingBox())!,x=box.x+box.width/2,y=box.y+20;
 if(info.project.name==='mobile'){const session=await context.newCDPSession(page);await session.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[{x,y}]});for(const fraction of [.3,.6,1])await session.send('Input.dispatchTouchEvent',{type:'touchMove',touchPoints:[{x:x+105*fraction,y}]});await session.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});await session.detach();}
 else{await page.mouse.move(x,y);await page.mouse.down();await page.mouse.move(x+105,y,{steps:8});await page.mouse.up();}
 await expect.poll(()=>feed.requests.length).toBe(1);expect(feed.requests[0].input).toMatchObject({decision:'LIKE',approval:{inputMethod:'gesture'}});
 feed.owner='feed-b';await page.clock.fastForward(5000);await expect(page.locator('.profile-button')).toContainText('Агент Б');release();
 await expect(page.getByText('Выбор подтверждён. Публикация в личном календаре.',{exact:true})).toHaveCount(0);expect((await journal(page))[0].state).toBe('pending');expect(await journal(page,'feed-b')).toEqual([]);expect(feed.requests).toHaveLength(1);expect(feed.posts.get('feed-b')).toHaveLength(0);
});

test('removal describes external copies and cancellation keeps the calendar entry', async ({page,feed}) => {
 await openFeed(page);
 await begin(page);
 await page.getByRole('button',{name:'В календарь',exact:true}).click();
 await expect(page.getByText('Выбор подтверждён. Публикация в личном календаре.',{exact:true})).toBeVisible();

 await page.evaluate(()=>{window.location.hash='calendar';});
 await page.getByRole('tab',{name:'Месяц',exact:true}).click();
 await openOnlyMonthPost(page);
 await page.getByRole('button',{name:'Удалить пост',exact:true}).click();
 const dialog=page.getByRole('alertdialog');
 await expect(dialog).toContainText('не удалит уже опубликованные посты в Telegram, MAX и VK');
 await dialog.getByRole('button',{name:'Отмена',exact:true}).click();
 await expect(dialog).toHaveCount(0);
 await expect(page.locator('.calendar-event')).toHaveCount(1);
});

for (const state of ['scheduled','held'] as const) test(`${state} catalog post can be returned from the calendar to available drafts`, async ({page,feed}) => {
 await openFeed(page);
 await begin(page);
 await page.getByRole('button',{name:'В календарь',exact:true}).click();
 await expect(page.getByText('Выбор подтверждён. Публикация в личном календаре.',{exact:true})).toBeVisible();

 if(state==='held'){
  const post=feed.posts.get(feed.owner)![0];
  for(const target of post.targets) target.publication!.status='BILLING_HOLD';
  await page.reload();
 }
 await page.evaluate(()=>{window.location.hash='calendar';});
 await page.getByRole('tab',{name:'Месяц',exact:true}).click();
 await openOnlyMonthPost(page);
 await page.getByRole('button',{name:state==='held'?'Пересмотреть и выбрать время':'Редактировать / перенести',exact:true}).click();

 const libraryReads = feed.libraryReads;
 await page.getByRole('button',{name:'Снять с расписания и сохранить черновик',exact:true}).click();
 await expect(page.getByText('Черновик сохранён',{exact:true})).toBeVisible();
 await expect(page.getByRole('tab',{name:'Публикации',exact:true})).toHaveAttribute('aria-selected','true');
 await expect(page.locator('#publications-panel')).toContainText('Черновик');
 await expect.poll(()=>feed.libraryReads).toBeGreaterThan(libraryReads);
 expect(feed.privateItems.get('feed-a')?.[0]?.status).toBe('READY');

 await page.evaluate(()=>{window.location.hash='calendar';});
 await expect(page.getByRole('heading',{name:'Календарь',exact:true})).toBeVisible();
 await expect(page.locator('.calendar-event')).toHaveCount(0);
});

for (const width of [1200,1366,1440,1920]) test(`desktop sidebar shows complete planner labels at ${width}px`, async ({page}) => {
  await page.setViewportSize({width,height:768});
  await page.goto('/');
  await expect(page.locator('.profile-button')).toContainText('Агент А');
  for (const label of ['Готовые посты','Мои материалы']) {
    const name=page.locator('.lentaro-navigation .nav-item > span').filter({hasText:label});
    await expect(name).toBeVisible();
    expect(await name.evaluate(element => element.scrollWidth-element.clientWidth)).toBeLessThanOrEqual(1);
  }
});

test('reading a long post keeps date, network and actions reachable above the bottom navigation',async({page,feed})=>{
 await page.setViewportSize({width:390,height:844});
 feed.items[0].media=[{name:'Обложка редакции.png',mimeType:'image/png',previewUrl:'/fixture-shared.png'}];
 await openFeed(page);
 await begin(page);
 await expect(page.locator('.feed-schedule')).toContainText('Telegram');
 await expect(page.locator('.feed-schedule')).toContainText('МСК');
 await expect(page.locator('.swipe-actions button').last()).toBeEnabled();
 // Reproduce the two-line label seen with Linux font metrics.
 await page.addStyleTag({content:'.mobile-dock button:nth-child(2){white-space:pre-line}'});
 await page.locator('.mobile-dock button').nth(1).evaluate(button=>{
  const label=button.lastChild;
  if(label?.nodeType===Node.TEXT_NODE) label.textContent='Готовые\nпосты';
 });
 for(const scroll of [0,250,600]){
  await page.evaluate(y=>window.scrollTo({top:y,behavior:'instant'}),scroll);
  const dock=await page.locator('.mobile-dock').boundingBox();
  expect(dock).not.toBeNull();
  const bounds=await page.locator('.swipe-actions button').evaluateAll(nodes=>nodes.map(node=>{
   const rect=node.getBoundingClientRect();
   return {bottom:rect.bottom,hit:node.contains(document.elementFromPoint(rect.x+rect.width/2,rect.y+rect.height/2))};
  }));
  expect(bounds).toHaveLength(3);
  for(const button of bounds){
   expect(button.bottom).toBeLessThanOrEqual(dock!.y);
   expect(button.hit).toBe(true);
  }
  await expect(page.locator('.feed-schedule')).toBeInViewport();
 }
 expect(feed.requests).toEqual([]);
});

for(const hour of [9,15]) test('seven consecutive Moscow mornings from '+hour+'h',async({page,feed},info)=>{
 const day=new Date(Date.now()+86400000);
 day.setUTCHours(hour-3,0,0,0);
 feed.plannerNow=day;
 await page.clock.setFixedTime(day);
 feed.items=Array.from({length:7},(_,i)=>({...makeItems()[1],id:'10000000-1111-4111-8111-11111111111'+i,title:'Материал '+(i+1),text:'Текст недели '+(i+1)}));
 const start=Date.now();
 await openFeed(page);await begin(page);
 const approve=page.getByRole('button',{name:'В календарь',exact:true});
 for(let i=0;i<7;i++){
  await expect(page.locator('.swipe-card')).toContainText('Материал '+(i+1));
  if(i===6&&hour===15){
   await expect(page.locator('#feed-destination')).toContainText('В ближайшие 7 дней нет свободного времени.');
   await expect(approve).toBeDisabled();
   await page.getByRole('button',{name:'Найти время в пределах 30 дней'}).click();
   await expect(approve).toBeEnabled();
   expect(feed.requests).toHaveLength(6);
   await expect(page.locator('#feed-destination')).toContainText('10:00 МСК');
  }
  await approve.click();
  await expect.poll(()=>feed.posts.get('feed-a')!.length).toBe(i+1);
 }
 const first=new Date(day);first.setUTCHours(7);
 const dates=Array.from({length:7},(_,i)=>new Date(first.getTime()+86400000*(i+Number(hour>10))).toISOString());
 expect(feed.posts.get('feed-a')!.map(post=>post.targets[0].scheduledAt)).toEqual(dates);
 expect(new Set(feed.requests.map(row=>row.input.shareId)).size).toBe(7);
 expect(feed.requests).toHaveLength(7);
 expect(feed.posts.get('feed-b')).toHaveLength(0);
 console.log('weekly fixture',info.project.name,hour,Date.now()-start,'ms');
});

test('channel denial allows a separate draft without losing the text',async({page,feed})=>{
 feed.deniedKeys=[];
 await page.goto('/');
 await page.getByRole('button',{name:'Написать свой пост',exact:true}).click();
 const preview=page.locator('.social-preview');
 await expect(preview.locator('.preview-account strong')).toHaveText('Telegram');
 await expect(preview).not.toContainText('10:00');
 const text='Проверка черновика после отказа';
 await page.locator('textarea').first().fill(text);
 await page.getByRole('tab',{name:'Запланировать',exact:true}).click();
 await expect(preview).toContainText('МСК');
 await page.getByRole('button',{name:'Запланировать',exact:true}).click();
 await expect(page.getByText('Проверь подключение и права канала. Можно сохранить текст как черновик.',{exact:true})).toBeVisible();
 await expect(page.locator('textarea').first()).toHaveValue(text);
 await page.getByRole('button',{name:'Сохранить черновик',exact:true}).click();
 await expect(page.locator('#publications-panel')).toContainText(text);
 expect(feed.deniedKeys).toHaveLength(2);
 expect(feed.deniedKeys.every(Boolean)).toBe(true);
 expect(new Set(feed.deniedKeys).size).toBe(2);
 expect(feed.posts.get(feed.owner)).toHaveLength(1);
});

test('dense week exposes all 42 posts in readable groups and list',async({page,feed},info)=>{
 const monday=new Date(Date.now()+3*3600000);
 monday.setUTCDate(monday.getUTCDate()-(monday.getUTCDay()+6)%7);
 monday.setUTCHours(7,0,0,0);
 const posts=Array.from({length:42},(_,i):PostDto=>{
   const at=new Date(monday.getTime()+Math.floor(i/6)*86400000+(i%6)*300000).toISOString();
   return {id:'dense-'+i,title:null,baseText:'Проверка №'+String(i).padStart(2,'0'),status:'READY',mediaIds:[],createdAt:stamp,updatedAt:stamp,
    targets:[{id:'slot-'+i,socialAccountId:'feed-a-telegram',provider:'telegram',textOverride:null,scheduledAt:at,
    publication:{status:'SCHEDULED',remoteId:null,remoteUrl:null,error:null}}]};
 });
 feed.posts.set(feed.owner,[...posts].reverse());
 await page.goto('/#calendar');
 await page.getByRole('tab',{name:'Неделя',exact:true}).click();
 const groups=page.locator('.calendar-group');
 await expect(groups).toHaveCount(7);
 expect(await groups.evaluateAll(nodes=>nodes.every(el=>el.clientWidth>=92 && el.scrollWidth<=el.clientWidth))).toBe(true);
 const titles:string[]=[];
 for(let d=0;d<7;d++){
   const group=groups.nth(d);
   if(d===0)await group.press('Enter');
   else if(info.project.name==='mobile')await group.tap();
   else await group.click();
   const panel=page.locator('.calendar-cluster[open]');
   await expect(panel.locator('.cluster-post')).toHaveCount(6);
   titles.push(...await panel.locator('.cluster-post span').evaluateAll(nodes=>nodes.map(el=>el.firstChild!.textContent!)));
   if(d===0)await info.attach('dense-week',{body:await page.screenshot(),contentType:'image/png'});
   if(d===6){
     await panel.locator('.cluster-post').last().click();
     await expect(page.locator('.post-sheet')).toContainText('Проверка №41');
     await page.keyboard.press('Escape');
   }else{
     await page.keyboard.press('Escape');
     await expect(group).toBeFocused();
   }
 }
 expect(titles).toEqual(posts.map(post=>post.baseText));
 await page.getByRole('tab',{name:'Список',exact:true}).click();
 await expect(page.locator('.agenda button')).toHaveCount(42);
 await expect(page.locator('.agenda strong')).toHaveText(titles);
 await expect(page.locator('.calendar-footer')).not.toContainText('Перетащи');
 expect(await page.evaluate(()=>document.documentElement.scrollWidth-innerWidth)).toBeLessThanOrEqual(1);
});

test('empty catalog leads directly to a private editor without decisions',async({page,feed})=>{
 feed.items=[];
 await openFeed(page);
 await expect(page.getByText('Пока нет новых материалов редакции')).toBeVisible();
 await page.getByRole('button',{name:'Написать свой пост',exact:true}).click();
 await expect(page.locator('textarea').first()).toBeVisible();
 expect(feed.requests).toEqual([]);
});

test('invalid file stays local and storage failure preserves the editor',async({page,feed})=>{
 feed.storageFailures=0;
 await page.goto('/');
 await page.getByRole('button',{name:'Написать свой пост',exact:true}).click();
 const editor=page.locator('textarea').first();
 await editor.fill('Текст сохранён в редакторе');
 const file=page.locator('input[type=file]').first();
 await file.setInputFiles({name:'invalid.txt',mimeType:'text/plain',buffer:Buffer.from('test')});
 await expect(page.getByText(/invalid.txt: Поддерживаются JPG/)).toBeVisible();
 expect(feed.storageFailures).toBe(0);
 await file.setInputFiles({name:'photo.png',mimeType:'image/png',buffer:await readFile(new URL('./assets/swipe-photo.png',import.meta.url))});
 await expect(page.getByText(/photo.png: Хранилище временно недоступно/)).toBeVisible();
 expect(feed.storageFailures).toBe(1);
 await expect(editor).toHaveValue('Текст сохранён в редакторе');
});

test('analytics distinguishes failed load, retained zero and empty Telegram',async({page,feed})=>{
 feed.analyticsReads=0;feed.analyticsCollectionOwner=true;
 await page.goto('/analytics-owner-fixture#analytics');
 const summary=page.locator('.analytics-real-summary');
 await expect(summary.getByRole('alert')).toContainText('Повтори загрузку');
 await expect(summary.locator('strong')).toHaveCount(0);
 await page.getByRole('button',{name:'Повторить загрузку'}).click();
 await expect(summary.getByRole('alert')).toContainText('предыдущий отчёт');
 await expect(summary.locator('strong')).toHaveText('0');
 await expect(summary).toContainText('1 из 2');
 await page.getByRole('group',{name:'Площадка'}).getByRole('button',{name:'Telegram'}).click();
 await expect(summary).toContainText('Опубликованных постов за этот период нет');
 await expect(summary).not.toContainText('0 из 0');
 await expect(summary.getByRole('alert')).toHaveCount(0);
 expect(feed.analyticsReads).toBe(2);
});

test('workspace tabs label visible panels and retain draft text across keyboard changes', async ({page,feed})=>{
 expect(feed.requests).toEqual([]);
 for(const [route,names] of [
  ['create',['Текст для соцсети','Когда публиковать','Предпросмотр публикации']],
  ['content',['Библиотека','Статус публикаций']],
  ['media',['Тип медиа']],
  ['calendar',['Вид календаря']],
 ] as const){
  await page.goto('/#'+route);
  if(route==='content') await page.getByRole('tab',{name:'Публикации',exact:true}).click();
  if(route==='create'){
   const vk=page.locator('.network-choice').filter({has:page.getByRole('checkbox',{name:'VK',exact:true})});
   await expect(vk).toHaveText('VK');
   await page.locator('.editor-box textarea').fill('Сохранить при переключении');
  }
  for(const name of names){
   const list=page.getByRole('tablist',{name,exact:true});
   await expect(list).toBeVisible();
   const selected=list.getByRole('tab',{selected:true});
   const valid=()=>list.evaluate(el=>Array.from(el.querySelectorAll('[role=tab]')).every(tab=>{
    const panel=document.getElementById(tab.getAttribute('aria-controls')??'');
    return panel?.getAttribute('role')==='tabpanel' && (tab.getAttribute('aria-selected')!=='true' ||
      (panel.getClientRects().length>0 && panel.getAttribute('aria-labelledby')===tab.id && !!tab.id));
   }));
   await expect.poll(valid).toBe(true);
   if(await list.getByRole('tab').count()>1){
    const first=await selected.getAttribute('id');
    await selected.press('ArrowRight');
    await expect(selected).not.toHaveAttribute('id',first!);
    await expect.poll(valid).toBe(true);
    await selected.press('ArrowLeft');
    await expect(selected).toHaveAttribute('id',first!);
    await expect.poll(valid).toBe(true);
   }
  }
  if(route==='create') await expect(page.locator('.editor-box textarea')).toHaveValue('Сохранить при переключении');
 }
 expect(feed.requests).toEqual([]);
});

test('draft search stays usable alongside archive filters on narrow screens', async ({page,feed})=>{
  expect(feed.requests).toEqual([]);
  await page.goto('/#content');
  const search=page.getByLabel('Поиск заготовок',{exact:true});
  await page.getByLabel('Статус заготовок').selectOption('ARCHIVED');
  for(const width of [320,375,390,412,480,640,767]){
    await page.setViewportSize({width,height:844});
    await expect(search).toBeVisible();
    expect(await search.evaluate(el=>el.clientWidth),String(width)).toBeGreaterThanOrEqual(180);
    await search.fill('Материал '+width);
    await expect(search).toHaveValue('Материал '+width);
    expect(await page.evaluate(()=>document.documentElement.scrollWidth-innerWidth)).toBeLessThanOrEqual(1);
  }
});

test('access notice rechecks expiry in an open tab and clears after renewal on focus',async({page,feed})=>{
 const start=new Date('2030-01-02T09:00:00Z');
 await page.clock.install({time:start});
 const expiresAt='2030-01-02T09:02:00Z';
 let phase='enabled';
 await page.route('**/api/access',route=>route.fulfill({
  headers:{date:start.toUTCString()},
  json:{expiresAt:phase==='renewed'?null:expiresAt,canPublish:phase!=='expired'},
 }));
 await page.goto('/');
 await expect(page.getByText(/^Доступ до /)).toBeVisible();
 phase='expired';
 await page.clock.fastForward(125000);
 await expect(page.getByText(/^Срок доступа истёк/)).toBeVisible();
 phase='renewed';
 await page.evaluate(()=>window.dispatchEvent(new Event('focus')));
 await expect(page.getByText(/^Срок доступа истёк/)).toHaveCount(0);
 expect(feed.requests).toHaveLength(0);
});

test('unsupported media allows skipping and scheduling the next card without a retry',async({page,feed})=>{
 feed.rejectMedia=true;
 await openFeed(page);await begin(page);
 const approve=page.getByRole('button',{name:'В календарь',exact:true});
 await approve.click();
 await expect.poll(()=>feed.requests.length).toBe(1);
 const later=page.getByRole('button',{name:'Посмотреть позже',exact:true});
 await expect(later).toBeEnabled();
 await expect(page.getByText(/Telegram поддерживает JPEG, PNG и MP4/)).toBeVisible();
 await later.click();
 await expect(page.locator('.swipe-card')).toContainText('Общий материал 2');
 await approve.click();
 await expect.poll(()=>feed.posts.get('feed-a')!.length).toBe(1);
 expect(feed.requests.map(r=>r.input.shareId)).toEqual(shareIds.slice(0,2));
});

test('ordinary analytics reads saved zero without offering or requesting collection',async({page,feed})=>{
 feed.analyticsReads=1;
 const refreshes:string[]=[];
 page.on('request',req=>{if(new URL(req.url()).pathname==='/api/analytics/refresh')refreshes.push(req.method());});
 await page.goto('/#analytics');
 const summary=page.locator('.analytics-real-summary');
 await expect(summary.locator('strong')).toHaveText('0');
 await expect(page.getByText('В этом кабинете новые показатели не собираются.',{exact:false})).toBeVisible();
 await expect(page.getByRole('button',{name:'Обновить просмотры'})).toHaveCount(0);
 await page.getByRole('button',{name:'Telegram',exact:true}).click();
 await expect(summary.locator('strong')).toHaveText('—');
 await expect(summary.getByRole('alert')).toHaveCount(0);
 expect(refreshes).toEqual([]);
});
