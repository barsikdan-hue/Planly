'use client';
import {useEffect,useRef,useState} from 'react';
import type {AnalyticsDto,AnalyticsProvider,AnalyticsRow,RefreshSummary} from '../../lib/contracts/analytics';
import {loadAnalytics,refreshAnalytics} from '../../lib/client/planly-api';
import {isAnalyticsSelectionCurrent,type AnalyticsOwnerContext,type AnalyticsSelection} from '../../lib/client/analytics-state';
import {safeAnalyticsUrl} from '../../lib/analytics';
import {AnalyticsSummary} from './analytics-summary';

const collectionErrors={ACCESS_DENIED:'нет доступа к публикации',NOT_FOUND_OR_INACCESSIBLE:'публикация не найдена или недоступна',RATE_LIMITED:'площадка временно ограничила запросы',UNAVAILABLE:'площадка временно недоступна',INVALID_RESPONSE:'площадка не подтвердила данные'};
const date=(value:string)=>new Date(value).toLocaleString('ru-RU',{timeZone:'Europe/Moscow',dateStyle:'short',timeStyle:'short'});
function ResultRow({row,provider,asOf}:{row:AnalyticsRow;provider:AnalyticsProvider;asOf:string}) {
  const href=safeAnalyticsUrl(row.providerUrl,provider);
  return <tr><td>{href?<a href={href} target="_blank" rel="noopener noreferrer">{row.text||'Публикация'}</a>:row.text||'Публикация'}<small>{date(row.publishedAt)} · возраст: {Math.max(0,Math.floor((Date.parse(asOf)-Date.parse(row.publishedAt))/3600000))} ч</small>{row.primaryMessageOnly&&<small>реакции на основное сообщение</small>}</td>
    <td>{row.metric.value===null?'нет данных':row.metric.value.toLocaleString('ru-RU')}<small>{row.metric.observedAt?`Наблюдение: ${date(row.metric.observedAt)}`:row.metric.coverage==='UNSUPPORTED'?(provider==='max'?'Метрика доступна только для каналов':'Метрика недоступна на этой площадке'):row.metric.coverage==='IDENTITY_UNPROVEN'?'Не подтверждён адрес этой публикации':'Наблюдений ещё нет'}</small>{row.metric.stale&&<small>Данные старше 24 часов</small>}{row.metric.collectionError&&<small>Обновление недоступно: {collectionErrors[row.metric.collectionError]}. {row.metric.value !== null ? 'Последнее значение сохранено.' : 'Измерений пока нет.'}</small>}</td></tr>;
}
type ViewState = AnalyticsSelection & {data:AnalyticsDto|null;loading:boolean;busy:boolean;error:string|null;nextPage:number|null};
function refreshMessage(result:RefreshSummary):string|null {
  if(result.agentError==='RATE_LIMITED')return 'Подожди минуту перед повторным обновлением MAX.';
  if(result.agentError==='CONTROL_UNVERIFIED')return 'Не удалось подтвердить текущие права в MAX. Показаны сохранённые данные.';
  if(result.agentError==='BINDING_CHANGED')return 'Подключение MAX или публикация изменились. Обновление остановлено.';
  if(result.agentError==='DEADLINE')return 'MAX не успел ответить. Показаны измеренные данные; повтори позже.';
  return result.busy?'Статистика уже обновляется. Повтори позже.':null;
}
function updatedView(previous:ViewState|null,captured:AnalyticsSelection,patch:Partial<ViewState>):ViewState {
  return {...captured,data:null,loading:false,busy:false,error:null,nextPage:null,...(previous?.revision===captured.revision?previous:{}),...patch};
}
export function Analytics({ownerContext,collectionViewerId=null}:{ownerContext:AnalyticsOwnerContext;collectionViewerId?:string|null}) {
  const [provider,setProvider]=useState<AnalyticsProvider>('max');const [period,setPeriod]=useState<7|30>(7);const [page,setPage]=useState(0);
  const [view,setView]=useState<ViewState|null>(null);
  const ownerId=ownerContext?.id;const generation=ownerContext?.generation;
  const canCollect=!!ownerId&&collectionViewerId===ownerId;
  const visible=view?.ownerId===ownerId&&view?.generation===generation&&view?.provider===provider&&view?.period===period&&view?.page===page?view:null;
  const data=visible?.data??null;const agentCanRefresh=!!ownerId&&provider==='max'&&data?.provider==='max'&&data.collectionStatus==='AGENT_CAN_REQUEST';const canRefresh=agentCanRefresh||canCollect&&data?.collectionStatus==='OWNER_CAN_REQUEST'&&(provider==='max'||provider==='vk'&&data.collectionEnabled===true);const loading=!!ownerContext&&(visible?.loading??true);const busy=visible?.busy??false;const error=visible?.error??null;const nextPage=visible?.nextPage??null;
  const [retry,setRetry]=useState(0);
  const revision=useRef(0);const selection=useRef<AnalyticsSelection|null>(null);const autoOwner=useRef<object|null>(null);const controllerRef=useRef<AbortController|null>(null);
  useEffect(()=>{
    const controller=new AbortController();controllerRef.current=controller;
    if(!ownerId||!generation){selection.current=null;return ()=>controller.abort();}
    const captured:AnalyticsSelection={ownerId,generation,provider,period,page,revision:++revision.current};selection.current=captured;
    const current=()=>isAnalyticsSelectionCurrent(captured,selection.current);
    const update=(patch:Partial<ViewState>)=>{if(current())setView(previous=>updatedView(previous,captured,patch));};
    void (async()=>{
      let loaded=false;
      try {
        const result=await loadAnalytics({provider,period,page},controller.signal);if(!current())return;loaded=true;update({data:result,loading:false});
        if(canCollect&&provider==='max'&&result.collectionStatus==='OWNER_CAN_REQUEST'&&autoOwner.current!==generation){
          autoOwner.current=generation;update({busy:true});
          const refreshed=await refreshAnalytics({provider,period,page:0},controller.signal);if(!current())return;update({nextPage:refreshed.nextPage,error:refreshed.busy?'Статистика уже обновляется. Повтори позже.':null});
          const updated=await loadAnalytics({provider,period,page},controller.signal);update({data:updated});
        }
      }catch{update({error:loaded ? 'Обновление не удалось. Показан предыдущий отчёт.' : 'Не удалось обновить статистику. Сейчас нет данных для показа. Повтори загрузку.'});}
      finally{update({loading:false,busy:false});}
    })();
    return ()=>{if(selection.current===captured)selection.current=null;controller.abort();};
  },[ownerId,generation,provider,period,page,retry,canCollect]);
  async function refresh(collectionPage:number){
    const captured=selection.current;
    if(!canRefresh||!captured||busy||captured.ownerId!==ownerId||captured.generation!==generation||captured.provider!==provider||captured.period!==period||captured.page!==page)return;
    const update=(patch:Partial<ViewState>)=>{if(isAnalyticsSelectionCurrent(captured,selection.current))setView(previous=>updatedView(previous,captured,patch));};
    update({busy:true,error:null});
    try{const result=await refreshAnalytics({provider,period,page:collectionPage},controllerRef.current?.signal,agentCanRefresh?captured.ownerId:undefined);if(!isAnalyticsSelectionCurrent(captured,selection.current))return;update({...(result.agentError?{}:{nextPage:result.nextPage}),error:refreshMessage(result)});const updated=await loadAnalytics({provider,period,page},controllerRef.current?.signal);update({data:updated});}
    catch{update({error:'Обновление не удалось. Показан предыдущий отчёт.'});}
    finally{update({busy:false});}
  }
  return <><div className="page-heading"><div><div className="eyebrow">ОТ КОНТЕНТА К РЕЗУЛЬТАТУ</div><h1>Аналитика</h1><p>Сравнивай посты внутри одной площадки.</p></div></div>
    <div className="analytics-controls"><div role="group" aria-label="Площадка">{(['max','telegram','vk'] as const).map(value=><button key={value} aria-pressed={provider===value} onClick={()=>{setProvider(value);setPage(0);}}>{value==='max'?'MAX':value==='vk'?'ВКонтакте':'Telegram'}</button>)}</div><div role="group" aria-label="Период публикаций">{([7,30] as const).map(value=><button key={value} aria-pressed={period===value} onClick={()=>{setPeriod(value);setPage(0);}}>{value===7?'7 дней':'30 дней'}</button>)}</div></div>
    <p className="notice">Посты, опубликованные за {period} дней по Москве. Показаны последние известные значения за всё время жизни поста, а не прирост за период.</p>
    <p>MAX: просмотры постов в каналах. Telegram: реакции на посты. ВКонтакте: просмотры постов. Если сбор выключен, статистика не собирается.</p>
    {!canCollect&&!agentCanRefresh&&ownerContext&&<p className="notice">В этом кабинете новые показатели не собираются. Если есть сохранённые значения, они видны здесь. Если измерений нет, вместо нуля показан прочерк. Число 0 означает, что результат измерили.</p>}
    <AnalyticsSummary provider={provider} data={data} loading={loading} error={error}/>
    {error && !data && !loading && <div className="analytics-controls"><button onClick={()=>setRetry(value=>value+1)}>Повторить загрузку</button></div>}
    {canRefresh&&data&&<div className="analytics-controls"><button disabled={busy||loading||!ownerContext} onClick={()=>{void refresh(0);}}>Обновить просмотры</button>{nextPage!==null&&<button disabled={busy||loading} onClick={()=>{void refresh(nextPage);}}>Обновить следующие 20 постов</button>}{busy&&<span role="status">Обновляем до 20 постов…</span>}</div>}

    {data&&data.rows.length>0&&<div className="analytics-table-wrap"><table className="analytics-results"><caption>По накопительным {provider==='telegram'?'реакциям Telegram':provider==='vk'?'просмотрам ВКонтакте':'просмотрам MAX'}. Сравнивай с учётом возраста поста.</caption><thead><tr><th scope="col">Пост</th><th scope="col">{provider==='telegram'?'Реакции':'Просмотры'}</th></tr></thead><tbody>{data.rows.filter(r=>r.metric.value!==null).map(row=><ResultRow key={row.publicationId} row={row} provider={provider} asOf={data.asOf}/>)}</tbody>{data.rows.some(r=>r.metric.value===null)&&<tbody><tr><th colSpan={2}>Без подтверждённых данных — вне рейтинга</th></tr>{data.rows.filter(r=>r.metric.value===null).map(row=><ResultRow key={row.publicationId} row={row} provider={provider} asOf={data.asOf}/>)}</tbody>}</table></div>}
    {data&&(page>0 || data.eligibleCount>data.pageSize)&&<div className="analytics-controls"><button disabled={page===0||loading} onClick={()=>setPage(page-1)}>Назад</button><span>Страница {page+1}</span><button disabled={(page+1)*20>=data.eligibleCount||loading} onClick={()=>setPage(page+1)}>Далее</button></div>}
  </>;
}
