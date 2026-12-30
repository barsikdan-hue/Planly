'use client';
import {useEffect,useState} from 'react';
import type {AnalyticsCollectionStatus,AnalyticsDto,AnalyticsProvider} from '../../lib/contracts/analytics';
import type {AnalyticsOwnerContext} from '../../lib/client/analytics-state';
import {loadAnalytics} from '../../lib/client/planly-api';
function collectionNotice(provider:AnalyticsProvider,status:AnalyticsCollectionStatus|undefined):string|null {
  if(provider==='max'&&status==='AGENT_CAN_REQUEST')return 'Можно обновить просмотры своих публикаций после проверки текущих прав в MAX.';
  if(provider==='max'&&status==='AGENT_BINDING_REQUIRED')return 'Подтверди подключение MAX и право администратора канала. Сохранённые измерения остаются доступны.';
  if(status==='OWNER_ONLY')return 'Обновление статистики доступно только владельцу Lentaro.';
  if(status==='NOT_CONFIGURED')return provider==='telegram'?'Сбор реакций Telegram не настроен.':provider==='vk'?'Сбор просмотров ВКонтакте не настроен.':'Сбор просмотров MAX не настроен.';
  if(provider==='vk'&&status==='DISABLED')return 'Сбор просмотров ВКонтакте пока выключен. Без подтверждённых наблюдений показываем прочерк, а не ноль.';
  if(provider==='telegram'&&status==='CONFIGURED_UNVERIFIED')return 'Сервер готов принимать реакции. Доставка обновлений от Telegram не подтверждена.';
  if(provider!=='telegram'&&status==='OWNER_CAN_REQUEST')return null;
  return 'Статус сбора не подтверждён.';
}
export function AnalyticsSummary({data,loading,error,provider='max'}:{provider?:AnalyticsProvider;data:AnalyticsDto|null;loading:boolean;error:string|null}) {
  const selected=data?.provider??provider;const notice=data?collectionNotice(selected,data.collectionStatus):null;
  return <section className="analytics-real-summary" aria-live="polite"><p>{(data?.provider??provider)==='telegram'?'Реакции Telegram':(data?.provider??provider)==='vk'?'Просмотры ВКонтакте':'Просмотры MAX'} · накопительно</p>
    {loading&&<p role="status">Загрузка статистики…</p>}{error&&<p role="alert">{error}</p>}
    {data && <>
      <strong>{data.observedCount > 0 && data.total != null ? data.total.toLocaleString('ru-RU') : '—'}</strong>
      {data.eligibleCount === 0 ? <p>Опубликованных постов за этот период нет.</p>
        : data.observedCount === 0 ? <p>По выбранным публикациям нет данных.</p>
        : <p>Учтено {data.observedCount} из {data.eligibleCount} постов</p>}
      {data.observedCount > 0 && <p>Отчёт на {new Date(data.asOf).toLocaleString('ru-RU',{timeZone:'Europe/Moscow',dateStyle:'short',timeStyle:'short'})} МСК</p>}
      {data.rows.some(row=>row.metric.stale) && <p>На этой странице есть данные старше 24 часов.</p>}
    </>}
    {data?.totalOverflow&&<p>Сумма превышает точность счётчика; смотри значения отдельных постов.</p>}
    {notice&&<p>{notice}</p>}
    {selected==='telegram'&&<p>Просмотры постов через бота недоступны.</p>}
  </section>;
}
export function DashboardAnalytics({ownerContext}:{ownerContext:AnalyticsOwnerContext}) {
  const [observation,setObservation]=useState<{ownerId:string;generation:object;max:AnalyticsDto|null;telegram:AnalyticsDto|null;error:string|null}|null>(null);
  const ownerId=ownerContext?.id;const generation=ownerContext?.generation;
  const visible=observation?.ownerId===ownerId&&observation?.generation===generation?observation:null;
  const loading=!!ownerContext&&!visible;
  useEffect(()=>{
    const controller=new AbortController();let current=true;
    if(!ownerId||!generation)return ()=>controller.abort();
    void Promise.allSettled([loadAnalytics({provider:'max',period:7,page:0},controller.signal),loadAnalytics({provider:'telegram',period:7,page:0},controller.signal)]).then(results=>{
      if(!current)return;
      setObservation({ownerId,generation,max:results[0].status==='fulfilled'?results[0].value:null,telegram:results[1].status==='fulfilled'?results[1].value:null,error:results.some(r=>r.status==='rejected')?'Не удалось загрузить часть статистики.':null});
    });
    return ()=>{current=false;controller.abort();};
  },[ownerId,generation]);
  return <div className="analytics-provider-summary"><div><h3>MAX</h3><AnalyticsSummary provider="max" data={visible?.max??null} loading={loading} error={visible?.max ? null : visible?.error??null}/></div><div><h3>Telegram</h3><AnalyticsSummary provider="telegram" data={visible?.telegram??null} loading={loading} error={visible?.telegram ? null : visible?.error??null}/></div></div>;
}
