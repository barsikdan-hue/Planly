import type { PostDto, SavePostInput, TargetScheduleSnapshot } from './contracts/planner.ts';

export type ComposerPostInput = SavePostInput & { sourceLibraryItemId?: string; sourceLibraryUpdatedAt?: string; requireFreeSlot?: boolean; swipeReview?: import('./contracts/planner.ts').SwipeReview };

export type Network = 'telegram' | 'max' | 'vk';
export type Status = 'draft' | 'scheduled' | 'published' | 'failed' | 'held';
export type Media = {
  id: string;
  name: string;
  url: string;
  type: string;
  size: number;
};
export type Post = {
  id: string;
  planOnly?: true;
  // Transient explicit save intent only, never persisted or an approval to send.
  draftCalendarDate?: true;
  title?: string | null;
  sourceLibraryItemId?: string | null;
  editBlockedReason?: string | null;
  text: string;
  networks: Network[];
  date: string;
  time: string;
  status: Status;
  // Exact server schedule at editor entry, not the minute-level display.
  scheduleBaseline?: TargetScheduleSnapshot;
  scheduleOverride?: boolean;
  targets: {
    id?: string;
    approvalCancelledAt?: string | null;
    cancelApproval?: import('./contracts/planner.ts').CancelApprovalDto;
    network: Network;
    scheduledAt?: string | null;
    status: Status;
    publicationState?: import('./contracts/planner.ts').PublicationDto['status'];
    remoteUrl?: string | null;
    error?: string | null;
  }[];
  mediaIds: string[];
  overrides: Partial<Record<Network, string>>;
  theme?: number;
};

export const networkNames: Record<Network, string> = {
  telegram: 'Telegram',
  max: 'MAX',
  vk: 'VK',
};
export const statusNames: Record<Status, string> = {
  draft: 'Черновик',
  scheduled: 'Запланировано',
  published: 'Опубликовано',
  failed: 'Ошибка',
  held: 'На паузе',
};

/** Read-only publication facts; the workflow still uses Post.status exclusively. */
export function targetLabel(target: Post['targets'][number]) {
  if (target.publicationState === 'PUBLISHING') return 'Отправляется';
  if (target.publicationState === 'CANCELLED') return 'Отправка отменена';
  if (target.publicationState === 'PUBLISHED' && target.status !== 'published') return 'Результат не подтверждён';
  return statusNames[target.status];
}

// A date-only ordinary draft is observed from the actual Post/target state.
// A stored pending/failed/published receipt may never be relabelled as a safe draft.
export function isDatedDraft(post: Pick<Post,'targets'|'status'|'planOnly'>): boolean {
  return post.status==='draft'&&!post.planOnly&&post.targets.every(target=>target.status==='draft'&&(!target.publicationState||target.publicationState==='CANCELLED'))&&
    post.targets.some(target=>!!moscowParts(target.scheduledAt));
}

export function publicationLabel(post: Pick<Post,'targets' | 'status' | 'planOnly'>) {
  if(post.planOnly)return post.status==='draft'&&!post.targets.some(target=>target.publicationState)?post.targets.some(target=>!!target.scheduledAt)?'Черновик с датой · без отправки':'Черновик · без отправки':'Черновик: требуется проверка';
  if(isDatedDraft(post))return 'Черновик с датой · без отправки';
  const {targets,status} = post;
  const delivered = targets.filter(t => t.status === 'published').length;
  const count = delivered > 0 && delivered < targets.length ? ` · опубликовано ${delivered} из ${targets.length}` : '';
  if (status === 'held' || status === 'failed') return statusNames[status] + count;
  if (targets.some(t => t.publicationState === 'PUBLISHING')) return 'Отправляется' + count;
  if (targets.some(t => t.publicationState === 'PUBLISHED' && t.status !== 'published')) return 'Результат не подтверждён' + count;
  if (count) return `Частично опубликовано · ${delivered} из ${targets.length}`;
  if (targets.length && targets.every(t => t.publicationState === 'CANCELLED')) return 'Отправка отменена';
  return statusNames[status];
}

// The caller supplies only the signed-in workspace's posts. A timestamp alone is not proof of cancellation.
export function notificationPosts(posts: Post[]) {
  return posts.filter(p => p.targets.some(t => t.status === 'failed' &&
    !(t.approvalCancelledAt && t.cancelApproval?.reason === 'ALREADY_CANCELLED')));
}

export function moscowDate(date: string, time: string) {
  return new Date(`${date}T${time}:00+03:00`);
}

export function validatePost(p: {
  text: string;
  networks: unknown[];
  date: string;
  time: string;
  mediaIds?: string[];
  overrides?: Partial<Record<Network, string>>;
  id?: string;
  scheduleBaseline?: TargetScheduleSnapshot;
  scheduleOverride?: boolean;
}, status: string, now = Date.now()): string | null {
  const hasOverride = p.networks.some(network => (network === 'telegram' || network === 'max' || network === 'vk') && !!p.overrides?.[network]?.trim());
  if (!p.text.trim() && !p.mediaIds?.length && !hasOverride) return 'Добавь текст публикации или медиа.';
  if (status === 'draft') return null;
  if (!p.networks.length) return 'Выбери хотя бы одну соцсеть.';
  if (status === 'scheduled') {
    const scheduleError = mixedScheduleEditError(p);
    if (scheduleError) return scheduleError;
    const retained = retainedTimes(p);
    if (retained) {
      const selected = p.networks.map(network => retained.get(network as Network) ?? null).filter((value): value is string => value !== null);
      // An existing failed/due sibling is not being scheduled again. The
      // server preserves its exact time and retry state. Only newly selected
      // destinations (and changed timing below) require a future appointment.
      const added = p.networks.filter(network => !p.scheduleBaseline?.some(target => target.provider === network));
      if (!selected.length || selected.some(value => !Number.isFinite(Date.parse(value))) ||
          added.some(network => Date.parse(retained.get(network as Network) ?? '') <= now)) {
        return 'Выбери новое время публикации в будущем (МСК).';
      }
      return null;
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(p.date) || !/^([01]\d|2[0-3]):[0-5]\d$/.test(p.time)) {
      return 'Укажи корректные дату и время.';
    }
    const d = moscowDate(p.date, p.time);
    if (!Number.isFinite(d.getTime()) || d.getTime() <= now) return 'Выбери время в будущем (МСК).';
    if (d.toLocaleDateString('sv-SE', { timeZone: 'Europe/Moscow' }) !== p.date) return 'Укажи существующую дату.';
  }
  return null;
}

export function movePost<T extends { date: string; time: string }>(post: T, date: string, time: string): T {
  return { ...post, date, time };
}

export function day(offset = 0) {
  const d = new Date();
  d.setDate(d.getDate() + offset);
  return d.toLocaleDateString('sv-SE', { timeZone: 'Europe/Moscow' });
}

export function addDays(date: string, offset: number) {
  const d = new Date(`${date}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + offset);
  return d.toISOString().slice(0, 10);
}

export function blankPost(): Post {
  return {
    id: '',
    sourceLibraryItemId: null,
    text: '',
    networks: ['telegram'],
    date: day(1),
    time: '10:00',
    status: 'draft',
    targets: [],
    mediaIds: [],
    overrides: {},
  };
}

export function moscowParts(iso: string | null | undefined): { date: string; time: string } | null {
  if (!iso) return null;
  const value = new Date(iso);
  if (!Number.isFinite(value.getTime())) return null;
  const parts = new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'Europe/Moscow',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(value);
  const get = (type: Intl.DateTimeFormatPartTypes) => parts.find(part => part.type === type)?.value ?? '';
  return { date: `${get('year')}-${get('month')}-${get('day')}`, time: `${get('hour')}:${get('minute')}` };
}

type ScheduleEditor = {
  id?: string; networks: readonly unknown[]; date: string; time: string;
  scheduleBaseline?: TargetScheduleSnapshot; scheduleOverride?: boolean;
};

export function sameTargetSchedule(left: TargetScheduleSnapshot, right: TargetScheduleSnapshot): boolean {
  const canonical = (value: TargetScheduleSnapshot) => JSON.stringify(value.map(target => ({
    provider: target.provider, scheduledAt: target.scheduledAt ? new Date(target.scheduledAt).toISOString() : null,
  })).sort((a,b) => a.provider.localeCompare(b.provider)));
  return canonical(left) === canonical(right);
}

export function hasMixedSchedule(post: { scheduleBaseline?: TargetScheduleSnapshot }): boolean {
  return new Set(post.scheduleBaseline?.map(target => target.scheduledAt ? new Date(target.scheduledAt).getTime() : null)).size > 1;
}

function baselineTiming(post: ScheduleEditor) {
  return moscowParts(post.scheduleBaseline?.find(target => target.scheduledAt)?.scheduledAt);
}

export function mixedScheduleEditError(post: ScheduleEditor): string | null {
  if (!post.id || !hasMixedSchedule(post) || post.scheduleOverride) return null;
  const baseline = baselineTiming(post);
  if (!baseline || post.date !== baseline.date || post.time !== baseline.time ||
      post.networks.some(network => !post.scheduleBaseline?.some(target => target.provider === network))) {
    return 'У площадок разное расписание. Чтобы изменить время или добавить площадку, сначала выбери «Назначить единое время».';
  }
  return null;
}

function retainedTimes(post: ScheduleEditor): Map<Network, string | null> | null {
  const timing = baselineTiming(post);
  const baseline = post.scheduleBaseline;
  if (!post.id || !baseline || !timing || post.scheduleOverride || post.date !== timing.date || post.time !== timing.time) return null;
  const retained = new Map(baseline.map(target => [target.provider, target.scheduledAt]));
  // A new platform on an otherwise uniform appointment inherits its exact time.
  if (!hasMixedSchedule(post)) {
    const common = baseline.find(target => target.scheduledAt)?.scheduledAt ?? null;
    for (const network of post.networks as Network[]) if (!retained.has(network)) retained.set(network, common);
  }
  return retained;
}

export function fromServerPost(input: PostDto): Post {
  const firstSchedule = input.targets.map(target => target.scheduledAt).find(Boolean) ?? null;
  const schedule = moscowParts(firstSchedule) ?? { date: day(1), time: '10:00' };
  const networks = input.targets.map(target => target.provider);
  const targets = input.targets.map(target => {
    const publication = target.publication;
    const status: Status = publication?.status === 'PUBLISHED' && publication.remoteId ? 'published'
      : publication?.status === 'BILLING_HOLD' ? 'held'
      : publication?.status === 'FAILED' || publication?.status === 'REQUIRES_RECONNECT' ? 'failed'
      : publication?.status === 'CANCELLED' ? 'draft'
      : input.status === 'READY' ? 'scheduled' : 'draft';
    return { id:target.id, approvalCancelledAt:target.approvalCancelledAt, cancelApproval:target.cancelApproval,
      network: target.provider, scheduledAt: target.scheduledAt, status, publicationState: publication?.status, remoteUrl: publication?.remoteUrl, error: publication?.error };
  });
  const status: Status = targets.some(target => target.status === 'held') ? 'held'
    : targets.some(target => target.status === 'failed') ? 'failed'
    : targets.length > 0 && targets.every(target => target.status === 'published') ? 'published'
    : targets.some(target => target.status === 'scheduled') ? 'scheduled' : 'draft';
  const overrides: Partial<Record<Network, string>> = {};
  for (const target of input.targets) {
    if (target.textOverride !== null) overrides[target.provider] = target.textOverride;
  }
  return {
    id: input.id,
    ...(input.planOnly===true?{planOnly:true as const}:{}),
    title: input.title,
    sourceLibraryItemId: null,
    editBlockedReason: input.editBlockedReason ?? null,
    text: input.baseText,
    networks,
    date: schedule.date,
    time: schedule.time,
    status,
    scheduleBaseline: input.targets.map(target => ({ provider: target.provider, scheduledAt: target.scheduledAt ?? null })),
    targets,
    mediaIds: [...input.mediaIds],
    overrides,
  };
}

// This is an ordinary, editable draft with a local calendar appointment,
// not the owner-only immutable test marker or a READY publication. Historical
// dates are valid because there is no dispatch; real scheduling still requires
// a future date and the separate server admission.
export function validateDatedDraft(post:Post):string|null {
  if(post.planOnly || post.id&&post.status!=='draft')return 'Сначала сохрани отдельный черновик. Дата черновика не изменяет существующую отправку.';
  const content=validatePost(post,'draft');if(content)return content;
  if(!post.networks.length)return 'Выбери хотя бы одну площадку для даты в календаре.';
  const mixed=mixedScheduleEditError(post);if(mixed)return mixed;
  const retained=retainedTimes(post);
  if(retained)return post.networks.some(network=>!!moscowParts(retained.get(network)))?null:'Назначь единое время для выбранных площадок.';
  if(!/^\d{4}-\d{2}-\d{2}$/.test(post.date)||!/^([01]\d|2[0-3]):[0-5]\d$/.test(post.time))return 'Укажи корректные дату и время.';
  const d=moscowDate(post.date,post.time);
  if(!Number.isFinite(d.getTime())||d.toLocaleDateString('sv-SE',{timeZone:'Europe/Moscow'})!==post.date)return 'Укажи существующую дату.';
  return null;
}

export function toSavePostInput(post: Post, status: 'draft' | 'scheduled'): ComposerPostInput {
  const withDraftDate = status==='draft'&&post.draftCalendarDate===true;
  const error = status === 'scheduled' ? mixedScheduleEditError(post) : withDraftDate?validateDatedDraft(post):null;
  if (error) throw new Error(error);
  const retained = status === 'scheduled' || withDraftDate ? retainedTimes(post) : post.planOnly===true&&post.id&&post.scheduleBaseline?new Map(post.scheduleBaseline.map(target=>[target.provider,target.scheduledAt])):null;
  const scheduledAt = (status === 'scheduled' || withDraftDate) && !retained ? moscowDate(post.date, post.time).toISOString() : null;
  return {
    ...(post.id && post.scheduleBaseline ? { expectedSchedule: post.scheduleBaseline.map(target => ({ ...target })) } : {}),
    ...(!post.id && post.sourceLibraryItemId ? { sourceLibraryItemId: post.sourceLibraryItemId } : {}),
    ...(post.title !== undefined ? { title: post.title } : {}),
    baseText: post.text,
    status: status === 'scheduled' ? 'READY' : 'DRAFT',
    targets: post.networks.map(provider => ({
      provider,
      textOverride: post.overrides[provider] ?? null,
      scheduledAt: retained ? retained.get(provider) ?? null : scheduledAt,
    })),
    mediaIds: [...post.mediaIds],
  };
}

/** Calendar slots are grouped by their actual Moscow minute, never by the first target. */
export function calendarEntries(posts: Post[]): Post[] {
  return posts.filter(post => post.status !== 'draft'||post.planOnly===true&&post.targets.some(target=>!!target.scheduledAt)||isDatedDraft(post)).flatMap(post => {
    if (!hasMixedSchedule(post)) return [post];
    const groups = new Map<string, Post>();
    for (const target of post.targets) {
      const timing = moscowParts(target.scheduledAt);
      if (!timing) continue;
      const key = timing.date + 'T' + timing.time;
      const existing = groups.get(key);
      if (existing) { existing.targets.push(target); existing.networks.push(target.network); }
      else groups.set(key, { ...post, ...timing, targets: [target], networks: [target.network] });
    }
    return [...groups.values()].map((entry): Post => ({
      ...entry, status: entry.targets.some(target => target.status === 'held') ? 'held'
        : entry.targets.some(target => target.status === 'failed') ? 'failed'
        : entry.targets.every(target => target.status === 'published') ? 'published'
        : entry.targets.some(target => target.status === 'scheduled') ? 'scheduled' : 'draft',
    }));
  });
}

/** Count distinct safe dated drafts in the displayed Moscow-day window, not queue entries. */
export function datedUnsentDraftCount(posts: Post[], dates: string[]): number {
  const safe = posts.filter(post => isDatedDraft(post) || (post.planOnly === true && post.status === 'draft' &&
    post.targets.every(target => !target.publicationState) && post.targets.some(target => !!moscowParts(target.scheduledAt))));
  const window = new Set(dates);
  return new Set(calendarEntries(safe).filter(post => window.has(post.date)).map(post => post.id)).size;
}

export function seedPosts(): Post[] {
  return [];
}


export function toPublishNowInput(post: Pick<Post,'text' | 'networks' | 'mediaIds' | 'overrides'> & Partial<Pick<Post,'id' | 'sourceLibraryItemId' | 'scheduleBaseline'>>, now = Date.now()): ComposerPostInput {
  return {...(post.id && post.scheduleBaseline ? {expectedSchedule:post.scheduleBaseline.map(target=>({...target}))} : {}),...(!post.id && post.sourceLibraryItemId ? {sourceLibraryItemId:post.sourceLibraryItemId} : {}),baseText:post.text,status:'READY',targets:post.networks.map(provider=>({provider,textOverride:post.overrides[provider] ?? null,
    scheduledAt:new Date(now).toISOString()})),mediaIds:[...post.mediaIds]};
}

export function hasPendingPublications(posts: Pick<Post,'targets'>[]): boolean {
  return posts.some(post=>post.targets.some(target=>target.status === 'scheduled'));
}
