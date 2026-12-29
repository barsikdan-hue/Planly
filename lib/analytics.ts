import type { AnalyticsError, MetricObservation } from './contracts/analytics.ts';

export const record = (v: unknown): Record<string, unknown> | null => v !== null && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : null;
export const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
export const numericDestination = (v: string): boolean => /^-?[1-9]\d{0,15}$/.test(v) && Number.isSafeInteger(Number(v));
export const validMaxMessageId = (v: string): boolean => v.length <= 256 && /^(?:mid\.)?[a-zA-Z0-9_-]+$/.test(v);

export function publicationWindow(period: 7 | 30, now: Date): { from: Date; through: Date } {
  const moscow = new Date(now.getTime() + 3 * 3600000);
  return { from: new Date(Date.UTC(moscow.getUTCFullYear(), moscow.getUTCMonth(), moscow.getUTCDate() - period + 1) - 3 * 3600000), through: now };
}
export function parseTelegramPrimaryId(remoteId: string): string | null {
  const ids = remoteId.split(',');
  return ids.length <= 10 && ids.every(id => /^[1-9]\d{0,15}$/.test(id) && Number.isSafeInteger(Number(id))) && new Set(ids).size === ids.length ? ids[0] : null;
}
export function legacyTelegramDestination(url: string | null, primaryId: string): string | null {
  if (!url) return null;
  try {
    const u = new URL(url);
    const match = /^\/c\/([1-9]\d*)\/([1-9]\d*)$/.exec(u.pathname);
    if (u.protocol !== 'https:' || u.hostname !== 't.me' || u.port || u.username || u.password || u.search || u.hash || !match || match[2] !== primaryId) return null;
    const destination = `-100${match[1]}`;
    return numericDestination(destination) ? destination : null;
  } catch { return null; }
}
export function summarizeObserved(values: readonly (number | null)[]): { observedCount: number; total: number | null; totalOverflow: boolean } {
  const available = values.filter((v): v is number => v !== null && isCount(v));
  const sum = available.reduce((a,b) => a + BigInt(b), BigInt(0));
  const totalOverflow = sum > BigInt(Number.MAX_SAFE_INTEGER);
  return {observedCount:available.length, total:available.length && !totalOverflow ? Number(sum) : null, totalOverflow};
}
export type MaxMetricRead = {coverage: MetricObservation['coverage']; value: number | null; error: AnalyticsError | null};
export function parseMaxViews(message: unknown, expected: {destinationId:string;remoteId:string}): MaxMetricRead {
  const data = record(message);
  const invalid: MaxMetricRead = {coverage:'NO_DATA',value:null,error:'INVALID_RESPONSE'};
  const chatId = record(data?.recipient)?.chat_id;
  if (!validMaxMessageId(expected.remoteId) || !numericDestination(expected.destinationId) || !Number.isSafeInteger(chatId) || String(chatId) !== expected.destinationId || record(data?.body)?.mid !== expected.remoteId) return invalid;
  if (data?.stat === undefined || data.stat === null) return {coverage:'NO_DATA',value:null,error:null};
  const views = record(data.stat)?.views;
  return isCount(views) ? {coverage:'AVAILABLE',value:views,error:null} : invalid;
}
export type VkWallIdentity = { destinationId: string; remoteId: string };
export function parseVkWallIdentity(remoteId: string): VkWallIdentity | null {
  const match=/^(-[1-9]\d{0,15})_([1-9]\d{0,15})$/.exec(remoteId);
  if(!match || !numericDestination(match[1]) || !Number.isSafeInteger(Number(match[2]))) return null;
  return {destinationId:match[1],remoteId};
}
export function safeAnalyticsUrl(url:string|null,provider:'telegram'|'max'|'vk'):string|null {
  if(!url)return null;
  try{const u=new URL(url);return u.protocol==='https:'&&!u.username&&!u.password&&!u.port&&!u.search&&!u.hash&&(provider==='telegram'?u.hostname==='t.me':provider==='max'?u.hostname==='max.ru':u.hostname==='vk.com'&&u.pathname.startsWith('/wall')&&!!parseVkWallIdentity(u.pathname.slice(5)))?u.href:null;}catch{return null;}
}
