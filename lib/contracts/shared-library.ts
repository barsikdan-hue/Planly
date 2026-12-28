import { z } from 'zod';

export type SharedLibraryItemDto = {
  id: string;
  title: string | null;
  text: string;
  updatedAt: string;
  expiresAt?: string;
  media: Array<{ name: string; mimeType: string; previewUrl: string }>;
};
// Use a single canonical timestamp for both the date-picker and server. An
// omitted expiry preserves a previous deadline; null explicitly makes it perpetual.
const catalogExpirySchema=z.string().datetime({precision:3}).refine(value=>{
  const parsed=new Date(value);
  return Number.isFinite(parsed.getTime())&&parsed.toISOString()===value;
},'Invalid UTC deadline').nullable().optional();
export const shareLibraryItemInputSchema = z.object({ shared: z.boolean(), expiresAt:catalogExpirySchema }).strict()
 .refine(value=>value.shared||value.expiresAt===undefined,'Expiry is only valid when sharing');
export const sharedLibraryCopyInputSchema = z.object({
  ids: z.array(z.string().uuid().transform(id => id.toLowerCase())).min(1).max(20)
    .refine(ids => new Set(ids).size === ids.length, 'Duplicate share id'),
}).strict();
export const sharedLibraryOperationKeySchema = z.string().uuid().transform(key => key.toLowerCase());

// A chosen date is inclusive in Moscow (UTC+03). The exclusive deadline is
// 00:00 the following Moscow day. Reject overflowed dates rather than normalize.
export function catalogMoscowDayExpiry(day:string):string|null {
  if(!/^\d{4}-\d{2}-\d{2}$/.test(day))return null;
  const utc=new Date(`${day}T00:00:00.000Z`);
  if(!Number.isFinite(utc.getTime())||utc.toISOString().slice(0,10)!==day)return null;
  return new Date(utc.getTime()+21*3600000).toISOString();
}
export function catalogShareActive(expiresAt:Date|null|undefined,now=new Date()):boolean {
  return expiresAt==null||expiresAt.getTime()>now.getTime();
}
export function catalogPreviewTtl(expiresAt:Date|null|undefined,now=new Date()):number {
  if(expiresAt==null)return 300;
  const remaining=Math.floor((expiresAt.getTime()-now.getTime())/1000);
  return Number.isFinite(remaining)?Math.max(0,Math.min(300,remaining)):0;
}

export function catalogSourceMayRetire(source:{expiresAt:Date|null|undefined;ownerRole:string;sourceStatus:string;hasPostReference:boolean},now=new Date()):boolean {
  return source.expiresAt!=null && Number.isFinite(source.expiresAt.getTime()) && !catalogShareActive(source.expiresAt,now)
    && source.ownerRole==='ADMIN' && source.sourceStatus==='READY' && !source.hasPostReference;
}

export function catalogMoscowPresetDay(preset:'week'|'month'|'year',now=new Date()):string {
  const local=new Date(now.getTime()+3*3600000),y=local.getUTCFullYear(),m=local.getUTCMonth();
  const day=preset==='week'?new Date(local.getTime()+7*86400000):new Date(Date.UTC(y,preset==='month'?m+1:12,0));
  return day.toISOString().slice(0,10);
}
