'use client';
import {useCallback,useEffect,useMemo,useRef,useState} from 'react';
import {RefreshCw} from 'lucide-react';
import {z} from 'zod';
import {Button} from '@/components/ui/button';
import {SwipePlanner,type SwipeApproval} from './swipe-planner';
import type {LibraryItemDto} from '@/lib/contracts/library';
import type {SharedLibraryItemDto} from '@/lib/contracts/shared-library';
import {isSocialAccountUsable,type Provider,type SocialAccountDto} from '@/lib/contracts/planner';
import type {SlotQuery} from '@/lib/contracts/swipe-planner';
import {readSharedJournal,retrySharedDecision,submitSharedDecision,type SharedDecisionOutcome,type SharedJournalEntry} from '@/lib/client/shared-feed-recovery';
import type {SharedFeedDecisionInput} from '@/lib/contracts/shared-feed';
import type {Media} from '@/lib/planner';

type Owner={id:string;generation:object};
type Props={ownerContext:Owner;isOwnerCurrent:(owner:Owner)=>boolean;accounts:SocialAccountDto[];onPreview:(query:SlotQuery)=>Promise<{scheduledAt:string|null}>;onSaved:()=>Promise<void>;onClose:()=>void;onWrite:()=>void;onOpenPost:(id:string)=>void};
const feedHeading='Готовые посты';
const feedSchema=z.object({planOnlyAvailable:z.boolean().optional(),items:z.array(z.object({id:z.string().uuid(),title:z.string().nullable(),text:z.string(),updatedAt:z.string().datetime({offset:true}),media:z.array(z.object({name:z.string(),mimeType:z.string(),previewUrl:z.string()}))}))});
const vkIssue=(source:SharedLibraryItemDto)=>source.media.some(asset=>asset.mimeType!=='image/jpeg'&&asset.mimeType!=='image/png')?'VK: пока доступны только текст и фотографии JPEG/PNG, не видео.':source.media.length>10||source.text.trim().length>4000||(!source.media.length&&!source.text.trim())?'VK: до 4000 символов и 10 фотографий.':null;
const failure=(error:unknown)=>error instanceof Error?error.message:'Не удалось проверить результат. Повтори исходный запрос.';

export function SharedFeed({ownerContext,isOwnerCurrent,accounts,onPreview,onSaved,onClose,onWrite,onOpenPost}:Props){
 const [initialJournal]=useState(()=>{try{return {pending:typeof window==='undefined'?[]:readSharedJournal(window.localStorage,ownerContext.id).pending,error:null};}catch(cause){return {pending:[],error:failure(cause)};}});
 const [items,setItems]=useState<SharedLibraryItemDto[]>([]),[loading,setLoading]=useState(true),[working,setWorking]=useState(false),[pending,setPending]=useState<SharedJournalEntry[]>(initialJournal.pending),[error,setError]=useState<string|null>(null),[journalError,setJournalError]=useState<string|null>(initialJournal.error),[notice,setNotice]=useState<string|null>(null),[refresh,setRefresh]=useState(0);
 const [noticePostId,setNoticePostId]=useState<string|null>(null);
 const [planOnlyAvailable,setPlanOnlyAvailable]=useState(false),[noticePlanOnly,setNoticePlanOnly]=useState(false);
 const [readError,setReadError]=useState<{message:string;expired:boolean}|null>(null);
 const mounted=useRef(false),locked=useRef(false);
 const [slotRevision,setSlotRevision]=useState(0);
 const current=useCallback(()=>mounted.current&&isOwnerCurrent(ownerContext),[isOwnerCurrent,ownerContext]);
 const readJournal=useCallback(()=>{
  if(!current())return;
  try{setPending(readSharedJournal(window.localStorage,ownerContext.id).pending);setJournalError(null);}catch(cause){setJournalError(failure(cause));}
 },[current,ownerContext.id]);
 useEffect(()=>{mounted.current=true;const changed=(event:StorageEvent)=>{if(event.storageArea===window.localStorage)readJournal();};window.addEventListener('storage',changed);return()=>{mounted.current=false;window.removeEventListener('storage',changed);};},[readJournal]);
 useEffect(()=>{
  const controller=new AbortController();
  void fetch('/api/shared-feed',{cache:'no-store',signal:controller.signal}).then(async response=>{
   if(!response.ok)throw Object.assign(Error(response.status===401?'Сессия истекла. Войди снова.':'Не удалось загрузить готовые материалы.'),{status:response.status});
   const result=feedSchema.parse(await response.json());if(current()&&!controller.signal.aborted){setItems(result.items);setPlanOnlyAvailable(result.planOnlyAvailable===true);setReadError(null);}
  }).catch(cause=>{if(current()&&!controller.signal.aborted)setReadError({message:failure(cause),expired:cause?.status===401});}).finally(()=>{if(current()&&!controller.signal.aborted)setLoading(false);});
  return()=>controller.abort();
 },[current,refresh]);
 const cards=useMemo<LibraryItemDto[]>(()=>items.map(item=>({id:item.id,title:item.title,text:item.text,status:'READY',mediaIds:item.media.map((_,i)=>`${item.id}:${i}`),sourcePostId:null,createdAt:item.updatedAt,updatedAt:item.updatedAt})),[items]);
 const media=useMemo<Media[]>(()=>items.flatMap(item=>item.media.map((asset,i)=>({id:`${item.id}:${i}`,name:asset.name,url:asset.previewUrl,type:asset.mimeType,size:0}))),[items]);
 const finish=async(outcome:SharedDecisionOutcome,recovered=false)=>{
  if(!current())return {status:'stale'} as const;
  readJournal();
  if(outcome.status==='stale')return {status:'stale'} as const;
  if(outcome.status==='terminal'){setNoticePostId(null);setNotice('Результат предыдущего выбора удалён. Повторная копия не создана.');setRefresh(value=>value+1);return {status:'terminal'} as const;}
  setItems(values=>values.filter(value=>value.id!==outcome.receipt.shareId));
  if(recovered&&outcome.receipt.decision==='LIKE')setSlotRevision(value=>value+1);
  setNoticePostId(outcome.receipt.postId);
  const plannedOnly=outcome.receipt.decision==='LIKE'&&outcome.receipt.planOnly===true;
  setNoticePlanOnly(plannedOnly);
  setNotice(outcome.receipt.decision==='DISLIKE'?(outcome.receipt.personalItemId?'Не нравится · сохранено в архив заготовок.':'Материал в личном архиве.'):plannedOnly?'Черновик с датой сохранён в личном календаре. Автоматической отправки не будет.':'Выбор подтверждён. Публикация в личном календаре.');
  try{await onSaved();}catch{if(current())setError('Выбор сохранён. Обнови страницу, чтобы перечитать календарь.');}
  if(!current())return {status:'stale'} as const;
  return outcome.receipt.postId?{id:outcome.receipt.postId,scheduledAt:outcome.receipt.scheduledAt,status:'confirmed' as const}:undefined;
 };
 const decide=async(item:LibraryItemDto,approval?:SwipeApproval)=>{
  if(!current())return {status:'stale'} as const;
  if(readError || loading)throw Error('Обнови список материалов перед выбором.');
  if(locked.current)throw Error('Проверяем предыдущий выбор.');
  const source=items.find(value=>value.id===item.id);if(!source)throw Error('Материал изменился. Обнови ленту.');
  let input:SharedFeedDecisionInput;
  if(approval){
   if(!approval.scheduledAt||!approval.providers.length)throw Error('Выбери подключённые соцсети и время публикации.');
   if(approval.providers.includes('vk')){
    const vk=accounts.find(a=>a.provider==='vk'&&isSocialAccountUsable(a));
    if(!vk||!approval.expectedVkDestinationId||approval.expectedVkDestinationId!==vk.providerAccountId)throw Error('Сообщество VK изменилось. Сними выбор и выбери VK заново.');
    const issue=vkIssue(source);if(issue)throw Error(issue);
   }
   input={expectedActorId:ownerContext.id,operationId:crypto.randomUUID(),shareId:source.id,sourceRevision:source.updatedAt,decision:'LIKE',approval:{providers:approval.providers,scheduledAt:approval.scheduledAt,inputMethod:approval.inputMethod??'button',...(planOnlyAvailable?{planOnly:true as const}:{}),...(approval.providers.includes('vk')?{expectedVkDestinationId:approval.expectedVkDestinationId}:{})}};
  }else input={expectedActorId:ownerContext.id,operationId:crypto.randomUUID(),shareId:source.id,sourceRevision:source.updatedAt,decision:'DISLIKE'};
  locked.current=true;setWorking(true);setError(null);setNotice(null);setNoticePostId(null);
  try{return await finish(await submitSharedDecision(window.localStorage,ownerContext.id,input,current));}
  catch(cause){
   if(current()){
    const status=(cause as {status?:number}).status;
    // The shared feed owns remote error/recovery notices; never display the same failure twice.
    setError(failure(cause));
    if(status===404||status===409){setLoading(true);setRefresh(value=>value+1);}
   }
   throw Object.assign(new Error(failure(cause)),{sharedFeedReported:true});
  }
  finally{locked.current=false;if(current()){setWorking(false);readJournal();}}
 };
 const recover=async(entry:SharedJournalEntry)=>{
  if(!current()||locked.current)return;
  locked.current=true;setWorking(true);setError(null);
  try{await finish(await retrySharedDecision(window.localStorage,ownerContext.id,entry.input.operationId,current),true);}
  catch(cause){if(current())setError(failure(cause));}
  finally{locked.current=false;if(current()){setWorking(false);readJournal();}}
 };
 const showPlanner=!readError?.expired&&(cards.length>0||(!loading&&!readError));
 return <div className="shared-feed">
  {!showPlanner&&<header className="feed-heading"><h1>{feedHeading}</h1></header>}
  {readError&&<p className="notice error" role="alert">{readError.message} {readError.expired?<a href="/login">Войти</a>:cards.length>0?'Показан последний загруженный список. Обнови его перед выбором.':null}</p>}
  {error&&!pending.length&&<p className="notice error" role="alert">{error}</p>}
  {journalError&&<p className="notice error" role="alert">{journalError}</p>}
  {notice&&<div className="notice" role="status"><span>{notice}</span>{noticePostId&&<Button variant="outline" disabled={working||pending.length>0} onClick={()=>onOpenPost(noticePostId)}>{noticePlanOnly?'Открыть черновик':'Открыть публикацию'}</Button>}</div>}
  {pending.map(entry=><div className="notice" key={entry.input.operationId}><p role="alert">{error??'Предыдущий выбор пока не подтверждён. Проверка использует сохранённый запрос.'}</p><Button disabled={working||!!journalError} onClick={()=>{void recover(entry);}}>Проверить результат выбора</Button></div>)}
  <Button className="feed-refresh" title="Обновить ленту" aria-label="Обновить ленту" variant="ghost" disabled={working||loading||!!readError?.expired} onClick={()=>{setLoading(true);setError(null);setRefresh(value=>value+1);readJournal();}}><RefreshCw size={17}/></Button>
  {loading&&!cards.length&&<p role="status">Открываем готовый контент…</p>}
  {showPlanner&&<SwipePlanner onAddItem={onWrite} slotRevision={slotRevision} origin="dashboard" items={cards} media={media} socialAccounts={accounts} providerOptions={['telegram','max','vk']} bindVkDestination planningOnly={planOnlyAvailable} providerIssue={(provider:Provider,card)=>{const source=items.find(value=>value.id===card.id);return provider==='vk'&&source?vkIssue(source):null;}} editable={false} busy={working||loading||!!journalError||!!readError} pending={pending.length>0} presentation={{heading:feedHeading,description:cards.length ? 'Проверь дату и соцсети перед добавлением в календарь.' : 'Можно написать свой пост.',rejected:'Материал в личном архиве',empty:'Пока нет новых материалов редакции'}} onPreview={onPreview} onApprove={decide} onReject={item=>decide(item)} onEdit={()=>{}} onClose={onClose} onOpenPost={onOpenPost}/>}
 </div>;
}
