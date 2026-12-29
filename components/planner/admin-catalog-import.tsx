'use client';

import Link from 'next/link';
import { useEffect, useRef, useState } from 'react';
import { applyCatalog, loadBrowserCatalog, reviewCatalog, type BrowserCatalog } from '../../lib/client/catalog-browser-import.ts';
import { createOwnerCatalogTransport } from '../../lib/client/catalog-browser-transport.ts';

type Row={id:string;title:string;state:string};
const labels:Record<string,string>={NEW:'Новый материал',RESUME:'Продолжить прежнюю операцию',ALREADY:'Уже в каталоге, проверено',MEDIA_PENDING:'Проверяем загрузку изображения',SOURCE_PENDING:'Сохраняем заготовку',SHARE_PENDING:'Добавляем в общий каталог',VERIFIED:'Добавлен, прочитан повторно'};
const date=(expiry:string|null)=>expiry===null?'Без срока (факты всё равно уточняем)':new Date(Date.parse(expiry)-1).toLocaleDateString('ru-RU',{timeZone:'Europe/Moscow'})+' (МСК)';
function errorText(error:unknown){
 const code=error instanceof Error&&/^CATALOG_[A-Z0-9_]+$/.test(error.message)?error.message:'CATALOG_HOLD';
 if(code==='CATALOG_STOPPED')return 'Остановлено. Подтверждённое сохранено. Выбери ту же папку, проверь и продолжи.';
 if(code.includes('EXPIRY'))return 'Срок одного из материалов истёк. Пакет остановлен, не продлевай дату автоматически.';
 if(code.includes('HASH')||code.includes('EXTRA')||code.includes('FORMAT')||code.includes('MANIFEST')||code.includes('PATH')||code.includes('ASSET')||code.includes('PNG')||code.includes('CAPTION'))return 'Папка не прошла проверку. Выбери точный проверенный пакет с манифестом и файлами. ('+code+')';
 if(code.includes('LOCK'))return 'Импорт уже идёт в другой вкладке или браузер не поддерживает безопасную блокировку.';
 if(code.includes('JOURNAL'))return 'Не удалось сохранить журнал импорта. Записи не повторяем до проверки. Не очищай данные браузера.';
 return 'Проверка остановилась. Сохрани этот журнал браузера и проверь прежний результат перед продолжением. ('+code+')';
}
export function AdminCatalogImport({ownerId}:{ownerId:string}){
 const input=useRef<HTMLInputElement>(null),mounted=useRef(false),running=useRef(false),stopRequested=useRef(false);
 const [files,setFiles]=useState<File[]>([]),[pkg,setPkg]=useState<BrowserCatalog|null>(null),[rows,setRows]=useState<Row[]>([]);
 const [busy,setBusy]=useState(false),[applying,setApplying]=useState(false),[confirmed,setConfirmed]=useState(false),[reviewed,setReviewed]=useState(false);
 const [expectedSHA,setExpectedSHA]=useState('');
 const [error,setError]=useState(''),[notice,setNotice]=useState(''),[stopping,setStopping]=useState(false);
 useEffect(()=>{mounted.current=true;input.current?.setAttribute('webkitdirectory','');return()=>{mounted.current=false;stopRequested.current=true;};},[]);
 function choose(selected:File[]){
  if(running.current)return;setFiles(selected);setExpectedSHA('');setPkg(null);setRows([]);setReviewed(false);setConfirmed(false);setError('');setNotice('');
 }
 async function review(){
  if(running.current||!files.length)return;
  running.current=true;setBusy(true);setError('');setNotice('');setConfirmed(false);setReviewed(false);
  try{
   const next=await loadBrowserCatalog(files.map(file=>({relativePath:file.webkitRelativePath,file})));
   const api=createOwnerCatalogTransport(ownerId,window.location.origin);
   const result=await reviewCatalog(next,ownerId,window.localStorage,api);
   if(mounted.current){setPkg(next);setRows(result);setReviewed(true);}
  }catch(failure){if(mounted.current)setError(errorText(failure));}
  finally{running.current=false;if(mounted.current)setBusy(false);}
 }
 async function start(){
  if(running.current||!pkg||!reviewed||!confirmed||expectedSHA.trim().toLowerCase()!==pkg.manifestSHA)return;
  running.current=true;stopRequested.current=false;setStopping(false);setBusy(true);setApplying(true);setError('');setNotice('');setConfirmed(false);setReviewed(false);
  try{
   if(!navigator.locks)throw new Error('CATALOG_BROWSER_LOCK_HOLD');
   const selected=pkg;
   await navigator.locks.request('lentaro:catalog-import:'+ownerId,{mode:'exclusive',ifAvailable:true},async lock=>{
    if(!lock)throw new Error('CATALOG_BROWSER_LOCK_HOLD');
    const fresh=await loadBrowserCatalog(files.map(file=>({relativePath:file.webkitRelativePath,file})));
    if(fresh.manifestSHA!==selected.manifestSHA)throw new Error('CATALOG_PREPARED_HASH_HOLD');
    const api=createOwnerCatalogTransport(ownerId,window.location.origin);
    const result=await applyCatalog(fresh,ownerId,window.localStorage,api,Date.now,
     (id,state)=>{if(mounted.current)setRows(current=>current.map(row=>row.id===id?{...row,state}:row));},
     ()=>mounted.current&&!stopRequested.current);
    if(mounted.current)setNotice('Проверено материалов в общем каталоге: '+result.completed+' из '+selected.items.length+'. Уже существующие не дублировались. Отправки в соцсети не было.');
   });
  }catch(failure){if(mounted.current)setError(errorText(failure));}
  finally{running.current=false;if(mounted.current){setBusy(false);setApplying(false);setStopping(false);}}
 }
 return <main className="admin-ops"><header className="admin-ops-heading"><div><Link href="/admin">← Обзор</Link><h1>Импорт каталога</h1><p>Загрузи проверенные тексты и изображения в общие заготовки.</p></div></header>
  <p className="admin-ops-warning">Только проверочный accept. До 12 материалов за пакет. Это не публикация и не расписание. Работай в одном браузере и не запускай второй импорт.</p>
  <section className="admin-ops-card"><h2>1. Выбрать папку выпуска</h2><p>Выбери папку с catalog-import.json, текстами и PNG. Сначала мы сверим файлы, сроки и существующие материалы без записи. Ссылки на источники не открываются автоматически.</p>
   <div className="admin-ops-toolbar"><label>Папка каталога<input type="file" ref={input} multiple disabled={busy} aria-label="Папка каталога" onChange={event=>choose(Array.from(event.target.files??[]))}/></label>
    <button type="button" disabled={busy||!files.length} onClick={()=>void review()}>Проверить пакет</button></div>
   {files.length>0&&<small>Выбрано файлов: {files.length}. При возобновлении выбирай ту же папку, не очищай журнал браузера.</small>}
  </section>
  {pkg&&<section className="admin-ops-card"><h2>2. Сверить материалы</h2>
   <p>Период: {pkg.period}. Материалов: {pkg.items.length}. Отпечаток пакета: <code style={{overflowWrap:'anywhere'}}>{pkg.manifestSHA}</code>.</p>
   <div className="admin-ops-table-wrap"><table><thead><tr><th>Название</th><th>Актуально до</th><th>Проверка</th></tr></thead><tbody>
    {rows.map(row=><tr key={row.id}><td>{row.title}</td><td>{date(pkg.items.find(x=>x.id===row.id)!.expiresAt)}</td><td>{labels[row.state]??'Требует проверки'}</td></tr>)}
   </tbody></table></div>
   {reviewed&&<><label>SHA-256 из независимой проверки пакета <input type="text" aria-label="SHA-256 проверенного пакета" value={expectedSHA} onChange={event=>{setExpectedSHA(event.target.value);setConfirmed(false);}} maxLength={64} disabled={busy}/></label><label className="admin-ops-check"><input type="checkbox" checked={confirmed} disabled={busy} onChange={event=>setConfirmed(event.target.checked)}/> Проверил актуальность и состав пакета. Разрешаю добавить только эти материалы в общий каталог accept.</label>
    <button type="button" disabled={!confirmed||busy||expectedSHA.trim().toLowerCase()!==pkg.manifestSHA} onClick={()=>void start()}>Начать импорт</button></>}
   {applying&&<button type="button" className="admin-ops-secondary" disabled={stopping} onClick={()=>{stopRequested.current=true;setStopping(true);}}>Остановить после текущего действия</button>}
  </section>}
  {busy&&<p role="status">{stopping?'Останавливаемся после текущего действия…':applying?'Импорт и повторная проверка…':'Проверяем пакет и существующий каталог…'}</p>}
  {error&&<p role="alert" className="admin-ops-warning">{error}</p>}
  {notice&&<p role="status" className="admin-ops-notice">{notice}</p>}
  <p className="admin-ops-meta">Материалы не удаляются и не перезаписываются автоматически. При неизвестной загрузке продолжение возможно только после подтверждения прежнего результата. Журнал хранится в этом браузере, не переносится между устройствами.</p>
  <Link href="/#content">Посмотреть заготовки в Lentaro →</Link>
 </main>;
}
