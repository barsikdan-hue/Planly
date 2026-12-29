'use client';

import { useEffect, useRef, useState } from 'react';

export const moscowTime = new Intl.DateTimeFormat('ru-RU', { timeZone:'Europe/Moscow', year:'numeric', month:'2-digit', day:'2-digit', hour:'2-digit', minute:'2-digit' });
export function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid response');
  return value as Record<string, unknown>;
}
export function string(value: unknown, max=512): string {
  if (typeof value !== 'string' || value.length===0 || value.length>max || /[\u0000-\u001f]/.test(value)) throw new Error('Invalid field');
  return value;
}
export function member<T extends string>(value: unknown, allowed: readonly T[]): T {
  if (typeof value!=='string' || !(allowed as readonly string[]).includes(value)) throw new Error('Invalid vocabulary');
  return value as T;
}
export function integer(value: unknown, min=0, max=Number.MAX_SAFE_INTEGER): number {
  if (typeof value!=='number' || !Number.isSafeInteger(value) || value<min || value>max) throw new Error('Invalid number');
  return value;
}
export function bool(value: unknown): boolean {
  if (typeof value!=='boolean') throw new Error('Invalid boolean');
  return value;
}
export function date(value: unknown): string {
  const at=string(value,32);
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(at) || !Number.isFinite(Date.parse(at)) || new Date(at).toISOString()!==at) throw new Error('Invalid date');
  return at;
}
export function nullableDate(value: unknown): string|null {return value===null?null:date(value);}
export function list<T>(value: unknown, parse: (value:unknown)=>T, max=1000): T[] {
  if (!Array.isArray(value) || value.length>max) throw new Error('Invalid list');
  return value.map(parse);
}
export function unique<T>(items: T[], key:(item:T)=>string):T[] {
  if(new Set(items.map(key)).size!==items.length)throw new Error('Duplicate records');
  return items;
}
export function cursor(value:unknown):string|null {return value===null?null:string(value,1024);}
export function amount(value:unknown):string {
  const text=string(value,32);
  if(!/^(0|[1-9]\d*)$/.test(text))throw new Error('Invalid amount');
  return text;
}
export function rub(kopeks:string|number):string {
  const n=BigInt(kopeks);
  return new Intl.NumberFormat('ru-RU').format(n/BigInt(100))+','+(n%BigInt(100)).toString().padStart(2,'0')+' ₽';
}
export function when(value:string|null):string {return value?moscowTime.format(new Date(value))+' МСК':'—';}

export type Load<T> = {kind:'loading'|'unauthorized'|'forbidden'|'error'}|{kind:'ready',value:T};
export function useRead<T>(url:string,parse:(raw:unknown)=>T) {
  const [revision,setRevision]=useState(0);
  const key=url+'#'+revision;
  const [result,setResult]=useState<{key:string,state:Load<T>}>({key:'',state:{kind:'loading'}});
  useEffect(()=>{
    const controller=new AbortController();
    const timeout=setTimeout(()=>{if(!controller.signal.aborted){controller.abort();setResult({key,state:{kind:'error'}});}},10000);
    void (async()=>{
      try{
        const response=await fetch(url,{method:'GET',cache:'no-store',credentials:'same-origin',signal:controller.signal});
        const state:Load<T>=response.status===401?{kind:'unauthorized'}:response.status===403?{kind:'forbidden'}:!response.ok?{kind:'error'}:{kind:'ready',value:parse(await response.json())};
        if(!controller.signal.aborted)setResult({key,state});
      }catch{if(!controller.signal.aborted)setResult({key,state:{kind:'error'}});}
      finally{clearTimeout(timeout);}
    })();
    return()=>{clearTimeout(timeout);controller.abort();};
  },[key]); // module-level parser is invariant for URL
  return {state:result.key===key?result.state:{kind:'loading'} as Load<T>,refresh:()=>setRevision(n=>n+1)};
}

export function useMutation() {
  const locked=useRef(false);
  const lifetime=useRef<AbortController|null>(null);
  const [busy,setBusy]=useState(false);
  useEffect(()=>{
    const controller=new AbortController();lifetime.current=controller;
    return()=>{controller.abort();lifetime.current=null;};
  },[]);
  async function run<T>(url:string,method:'PATCH'|'POST',body:unknown,parse:(v:unknown)=>T):Promise<{kind:'ready',value:T}|{kind:'error'|'ignored'}>{
    const lifetimeController=lifetime.current;
    if(locked.current||!lifetimeController||lifetimeController.signal.aborted)return {kind:'ignored'};
    locked.current=true;setBusy(true);
    const controller=new AbortController();
    const abort=()=>controller.abort();
    lifetimeController.signal.addEventListener('abort',abort,{once:true});
    const timeout=setTimeout(abort,10000);
    try{
      const response=await fetch(url,{method,cache:'no-store',credentials:'same-origin',signal:controller.signal,headers:{'Content-Type':'application/json','X-Planly-Admin-Subscription':'1'},body:JSON.stringify(body)});
      if(!response.ok||controller.signal.aborted)return {kind:'error'};
      const value=parse(await response.json());
      return controller.signal.aborted?{kind:'error'}:{kind:'ready',value};
    }catch{return {kind:'error'};}
    finally{
      clearTimeout(timeout);lifetimeController.signal.removeEventListener('abort',abort);locked.current=false;
      if(!lifetimeController.signal.aborted)setBusy(false);
    }
  }
  return {busy,run};
}