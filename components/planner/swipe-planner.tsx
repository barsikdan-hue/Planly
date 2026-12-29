'use client';
import { useEffect, useRef, useState, type KeyboardEvent, type PointerEvent, type ReactNode } from 'react';
import { Archive, CalendarPlus, ChevronLeft, Clock3, SlidersHorizontal } from 'lucide-react';
import { Button } from '@/components/ui/button';
import type { LibraryItemDto } from '@/lib/contracts/library';
import {isSocialAccountUsable, type Provider, type SocialAccountDto} from '@/lib/contracts/planner';
import { slotQuerySchema, type SlotQuery } from '@/lib/contracts/swipe-planner';
import { slotPresets } from '@/lib/planner-slots';
import { moscowDate, networkNames, type Media } from '@/lib/planner';
import { swipeDirection, swipeDecision, swipeRotation, type ReviewInputMethod } from '@/lib/client/swipe-motion';
import { orderedPostMedia } from '@/lib/post-media';

export type SwipeApproval = { mode: 'draft' | 'manual' | 'next'; providers: Provider[]; scheduledAt: string | null; inputMethod?: ReviewInputMethod; expectedVkDestinationId?: string };
export type SwipePlannerProps = {
    presentation?: { heading: string; description: string; rejected: string; empty: string };
    providerOptions?: Provider[];
    bindVkDestination?: boolean;
    planningOnly?: boolean;
    providerIssue?: (provider:Provider,item:LibraryItemDto)=>string|null;
    editable?: boolean;
    slotRevision?: number;
    origin?: 'dashboard' | 'content';
    onAddItem?: () => void;
    items: LibraryItemDto[];
    media: Media[];
    socialAccounts: SocialAccountDto[];
    busy?: boolean;
    pending?: boolean;
    preferences?:ReactNode;
    onPreview: (query: SlotQuery) => Promise<{ scheduledAt: string | null }>;
    onApprove: (item: LibraryItemDto, approval: SwipeApproval) => Promise<{ id: string; scheduledAt?: string | null;status?:'confirmed' } | {status:'terminal'|'stale'} | void>;
    onReject: (item: LibraryItemDto, inputMethod?: ReviewInputMethod) => Promise<unknown>;
    onEdit: (item: LibraryItemDto) => void;
    onClose: () => void;
    onOpenPost?: (id: string) => void;
};
type Preset = keyof typeof slotPresets | 'custom';
type Preview = { key: string; scheduledAt: string | null; revision:number; error?: string };
const weekdayNames = ['Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб', 'Вс'];
const providers: Provider[] = ['telegram', 'max', 'vk'];
const todayMoscow = () => new Date(Date.now() + 3 * 3600000).toISOString().slice(0, 10);
const endDate = (date: string, days: number) => new Date(Date.parse(`${date}T12:00:00Z`) + (days - 1) * 86400000).toISOString().slice(0, 10);
const errorMessage = (error: unknown) => error instanceof Error ? error.message : 'Не удалось сохранить решение. Попробуй снова.';
const interactive = (target: EventTarget | null) => !!(target as Element | null)?.closest?.('button, input, textarea, select, a, video, audio, img, [contenteditable], [data-swipe-ignore]');
const scheduleLabel = (iso: string) => new Date(iso).toLocaleString('ru-RU', { timeZone: 'Europe/Moscow', dateStyle: 'medium', timeStyle: 'short' });

export function SwipePlanner({ origin = 'content', onAddItem, items, media, socialAccounts, busy = false, pending = false, preferences, onPreview, onApprove, onReject, onEdit, onClose, onOpenPost, presentation, providerOptions=providers, editable=true, slotRevision=0, bindVkDestination=false, planningOnly=false, providerIssue }: SwipePlannerProps) {
    const [now, setNow] = useState(Date.now);
    const [startDate, setStartDate] = useState(todayMoscow);
    const refreshWindow = () => setStartDate(todayMoscow());
    const [mode, setMode] = useState<'manual' | 'next'>('next');
    const [started, setStarted] = useState(!!presentation);
    const [showSchedule, setShowSchedule] = useState(false);
    const [selected, setSelected] = useState<Provider[]>([]);
    const [selectedVkDestinationId,setSelectedVkDestinationId] = useState<string|null>(null);
    const [preset, setPreset] = useState<Preset>('daily10');
    const [days, setDays] = useState(7);
    const [weekdays, setWeekdays] = useState<number[]>([1, 2, 3, 4, 5, 6, 7]);
    const [times, setTimes] = useState<string[]>(['10:00']);
    const [date, setDate] = useState(todayMoscow);
    const [time, setTime] = useState('10:00');
    const [skipped, setSkipped] = useState<string[]>([]);
    const [finished, setFinished] = useState<string[]>([]);
    const [approved, setApproved] = useState(0);
    const [rejected, setRejected] = useState(0);
    const [working, setWorking] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [result, setResult] = useState<{ id: string; scheduledAt?: string | null } | null>(null);
    const [preview, setPreview] = useState<Preview | null>(null);
    const [refresh, setRefresh] = useState(0);
    const mounted = useRef(true);
    const locked = useRef(false);
    const gesture = useRef<{ id: number; x: number; y: number; direction: 'pending' | 'horizontal' } | null>(null);
    const reviewStart = useRef<HTMLDivElement>(null);
    const cardRef = useRef<HTMLElement | null>(null);
    const [heldCard, setHeldCard] = useState<LibraryItemDto | null>(null);
    const [motion, setMotion] = useState<{ phase: 'idle' | 'dragging' | 'submitting' | 'exit'; x: number }>({ phase: 'idle', x: 0 });
    const [archiveResult, setArchiveResult] = useState(false);
    const reducedMotion = () => typeof window !== 'undefined' && !!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    const previewCallback = useRef(onPreview);
    const previewAttempt = useRef<{ key: string; refresh: number; revision:number } | null>(null);
    useEffect(() => { previewCallback.current = onPreview; }, [onPreview]);
    useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
    useEffect(() => { const timer = setInterval(() => setNow(Date.now()), 15000); return () => clearInterval(timer); }, []);
    const blocked = busy || pending || working;
    const ready = items.filter(item => item.status === 'READY' || item.status === 'USED').sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
    const [initialCount] = useState(() => ready.length);
    const nextCard = ready.find(item => !skipped.includes(item.id) && !finished.includes(item.id));
    const current = working && heldCard ? heldCard : nextCard;
    const focusNext = useRef(Boolean(presentation));
    useEffect(() => { if (focusNext.current && cardRef.current) { focusNext.current = false; cardRef.current.focus({ preventScroll: true });
        if (reviewStart.current?.closest('.shared-feed') && reviewStart.current.getBoundingClientRect().top < 0) {
            reviewStart.current.closest('.shared-feed')?.scrollIntoView({block:'start'});
        } } }, [current?.id, started]);
    const vkAccount = socialAccounts.find(account=>account.provider==='vk'&&isSocialAccountUsable(account)&&/^-[1-9]\d{0,31}$/.test(account.providerAccountId??''));
    const issueFor = (provider:Provider) => nextCard ? providerIssue?.(provider,nextCard) ?? null : null;
    const available = providerOptions.filter(provider => socialAccounts.some(account => account.provider === provider && isSocialAccountUsable(account)) && (!bindVkDestination || provider!=='vk' || !!vkAccount) && !issueFor(provider));
    const chosen = selected;
    const vkSelectionStale=bindVkDestination&&chosen.includes('vk')&&(!vkAccount||selectedVkDestinationId!==vkAccount.providerAccountId);
    const accountsReady = !vkSelectionStale && chosen.length > 0 && chosen.every(provider => available.includes(provider));
    const schedule = preset === 'custom' ? { weekdays, times } : slotPresets[preset];
    const rawQuery = { swipeReview: true, providers: chosen, startDate, endDate: endDate(startDate, days), weekdays: schedule.weekdays, times: schedule.times };
    const queryKey = mode === 'next' && (!bindVkDestination||accountsReady) && slotQuerySchema.safeParse(rawQuery).success ? JSON.stringify(rawQuery) : '';
    const hasQuery = !!queryKey;
    useEffect(() => {
        if (!queryKey) { previewAttempt.current = null; return; }
        if (pending || busy) return;
        if (previewAttempt.current?.key === queryKey && previewAttempt.current.refresh === refresh && previewAttempt.current.revision===slotRevision) return;
        const attempt = {key:queryKey,refresh,revision:slotRevision};
        previewAttempt.current = attempt;
        let cancelled = false;
        let settled = false;
        void previewCallback.current(JSON.parse(queryKey) as SlotQuery).then(value => {
            settled = true;
            if (!cancelled && mounted.current) setPreview({ key: queryKey, scheduledAt: value.scheduledAt,revision:slotRevision });
        }).catch(cause => {
            settled = true;
            if (!cancelled && mounted.current) setPreview({ key: queryKey, scheduledAt: null,revision:slotRevision, error: errorMessage(cause) });
        });
        return () => { cancelled = true; if(!settled && previewAttempt.current === attempt) previewAttempt.current = null; };
    }, [queryKey, refresh, pending, busy,slotRevision]);
    const previewReady = !!queryKey && preview?.key === queryKey && preview.revision===slotRevision;
    const manualDate = /^\d{4}-\d{2}-\d{2}$/.test(date) && /^([01]\d|2[0-3]):[0-5]\d$/.test(time) ? moscowDate(date, time) : null;
    const manualValid = manualDate && Number.isFinite(manualDate.getTime()) && new Date(manualDate.getTime() + 3 * 3600000).toISOString().slice(0, 10) === date && manualDate.getTime() >= now+60_000;
    const scheduledAt = mode === 'manual' ? manualValid ? manualDate!.toISOString() : null : previewReady ? preview!.scheduledAt : null;
    const canStart = accountsReady && (mode === 'manual' ? !!manualValid : hasQuery);
    const canApprove = started && !!current && !blocked && accountsReady && !!scheduledAt && Date.parse(scheduledAt) >= now+60_000;
    const decide = async (action: 'approve' | 'reject', inputMethod: ReviewInputMethod = 'button') => {
        if (!started || !current || blocked || locked.current) return;
        if (action === 'approve' && (!canApprove || !scheduledAt || Date.parse(scheduledAt) < Date.now()+60_000)) { setError('Выбери подключённые сети и свободный слот не раньше чем через минуту (МСК).'); return; }
        locked.current = true; setHeldCard(current); setWorking(true); setError(null); gesture.current = null; setMotion({ phase: 'submitting', x: 0 });
        try {
            if (action === 'approve') {
                const saved = await onApprove(current, { mode, providers: [...chosen], scheduledAt, inputMethod, ...(bindVkDestination&&chosen.includes('vk')&&selectedVkDestinationId?{expectedVkDestinationId:selectedVkDestinationId}:{}) });
                if(saved && 'status' in saved && (saved.status==='terminal'||saved.status==='stale'))return;
                if (mounted.current) { setApproved(value => value + 1); if (saved && 'id' in saved) setResult({ ...saved, scheduledAt: saved.scheduledAt ?? scheduledAt }); }
            } else {
                const result=await onReject(current, inputMethod);
                if(result && typeof result==='object' && 'status' in result && (result.status==='terminal'||result.status==='stale'))return;
                if (mounted.current) { setRejected(value => value + 1); setArchiveResult(true); }
            }
            if (!mounted.current) return;
            setMotion({ phase: 'exit', x: action === 'approve' ? 800 : -800 });
            if (!reducedMotion()) await new Promise(resolve => setTimeout(resolve, 180));
            focusNext.current = true;
            if (mounted.current) { setFinished(value => [...value, current.id]); if (mode === 'next') { refreshWindow(); setPreview(null); setRefresh(value => value + 1); } }
        } catch (cause) {
            if (mounted.current && !(presentation&&(cause as {sharedFeedReported?:boolean}|null)?.sharedFeedReported)) { setError(errorMessage(cause)); }
        } finally {
            locked.current = false;
            if (mounted.current) { setWorking(false); setMotion({ phase: 'idle', x: 0 }); }
        }
    };
    const skip = () => { if (!started || !current || blocked || locked.current) return; refreshWindow(); focusNext.current = true; setSkipped(value => [...value, current.id]); setError(null); gesture.current = null; };
    const cancelGesture = () => { gesture.current = null; if (!locked.current) setMotion({ phase: 'idle', x: 0 }); };
    const hasSelection = () => typeof window !== 'undefined' && !!window.getSelection?.()?.toString();
    const pointerDown = (event: PointerEvent<HTMLElement>) => {
        cancelGesture();
        if (blocked || locked.current || event.button !== 0 || event.isPrimary === false || interactive(event.target) || hasSelection()) return;
        gesture.current = { id: event.pointerId, x: event.clientX, y: event.clientY, direction: 'pending' };
    };
    const pointerMove = (event: PointerEvent<HTMLElement>) => {
        const start = gesture.current;
        if (!start || start.id !== event.pointerId || locked.current) return;
        if (hasSelection()) { cancelGesture(); return; }
        const dx = event.clientX - start.x, dy = event.clientY - start.y;
        if (start.direction === 'pending') {
            const direction = swipeDirection(dx, dy);
            if (direction === 'vertical') { cancelGesture(); return; }
            if (direction === 'pending') return;
            start.direction = 'horizontal';
            event.currentTarget?.setPointerCapture?.(event.pointerId);
        }
        setMotion({ phase: 'dragging', x: dx });
    };
    const pointerUp = async (event: PointerEvent<HTMLElement>) => {
        const start = gesture.current;
        cancelGesture();
        if (!start || start.id !== event.pointerId || interactive(event.target) || hasSelection()) return;
        const action = swipeDecision(event.clientX - start.x, event.clientY - start.y);
        if (action) await decide(action, 'gesture');
    };
    const keyDown = async (event: KeyboardEvent<HTMLElement>) => {
        if (event.target !== event.currentTarget || event.repeat || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey || blocked) return;
        if (event.key === ' ') { event.preventDefault(); skip(); return; }
        if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') { event.preventDefault(); await decide(event.key === 'ArrowRight' ? 'approve' : 'reject', 'keyboard'); }
    };
    const remaining = ready.filter(item => !skipped.includes(item.id) && !finished.includes(item.id)).length;
    const schedulePanel = useRef<HTMLDivElement>(null);
    const toggleSchedule = () => {
        if (!presentation) {
            setStarted(false);
            refreshWindow();
            setPreview(null);
            setRefresh(value => value + 1);
            setError(null);
            return;
        }
        setShowSchedule(value => !value);
        requestAnimationFrame(() => {
            const panel = showSchedule ? reviewStart.current : schedulePanel.current;
            if (panel && window.matchMedia('(max-width: 900px)').matches) {
                panel.scrollIntoView({block:'start'});
                panel.focus({preventScroll:true});
            }
        });
    };
    const canExtend = presentation && accountsReady && mode === 'next' && days === 7 &&
        previewReady && !preview?.error && !scheduledAt;
    const timing = !chosen.length ? 'Выбрать соцсети и время'
        : !accountsReady ? 'Проверьте подключение каналов'
        : scheduledAt && Date.parse(scheduledAt) >= now + 60_000 ? scheduleLabel(scheduledAt) + ' МСК'
        : mode === 'manual' ? 'Выберите будущую дату и время'
        : !hasQuery ? 'Уточните расписание'
        : !previewReady ? 'Ищем свободное время…'
        : preview?.error ? 'Не удалось проверить расписание'
        : canExtend ? 'В ближайшие 7 дней нет свободного времени.'
        : 'Нет свободного времени. Измените расписание.';
    return <section className="swipe-planner" aria-label={presentation?.heading ?? 'Разбор заготовок'}>
        {preferences}
        {presentation ? <header className="feed-heading">
            <Button variant="ghost" aria-label="Назад на главную" title="Назад на главную" disabled={working || busy} onClick={onClose}><ChevronLeft/></Button>
            <h1>{presentation.heading}</h1><p className="sr-only">{presentation.description}</p>
            <span role="status">Осталось: {remaining}</span>
        </header> : <>
            <div className="page-heading"><div><div className="eyebrow">LENTARO · КОНТЕНТ И РАСПИСАНИЕ</div><h1>Разбор заготовок</h1><p>Каждую публикацию одобряешь отдельно.</p></div><Button variant="outline" disabled={working || busy} onClick={onClose}>{origin === 'dashboard' ? 'Назад на главную' : 'Назад в библиотеку'}</Button></div>
            <div className="swipe-progress" role="status">Одобрено: {approved} · Отклонено: {rejected} · Пропущено: {skipped.length} · Осталось: {remaining}</div>
        </>}
        {pending && !presentation && <p className="notice" role="alert">Предыдущее создание ещё не подтверждено. Закрой разбор и повтори исходный запрос в уведомлении восстановления.</p>}
        {error && <p className="notice error" role="alert">{error}</p>}
        {archiveResult && !presentation && <p className="notice" role="status">Не нравится · в архиве</p>}
        {result && !presentation && <p className="notice" role="status">{result.scheduledAt ? 'В календаре' : 'В черновиках'}{result.scheduledAt ? ` · ${scheduleLabel(result.scheduledAt)} МСК` : ''}. {onOpenPost && <Button variant="outline" disabled={blocked} onClick={() => onOpenPost(result.id)}>Открыть публикацию</Button>}</p>}
        {current ? <div className={`swipe-layout${presentation ? " shared-swipe-layout" : ""}${presentation && started && !showSchedule ? " shared-swipe-focused" : ""}`}>
            <div ref={schedulePanel} tabIndex={-1} id="swipe-schedule-settings" className="swipe-settings planner-card" hidden={!!presentation && started && !showSchedule}>
                <h2>{presentation ? (planningOnly?'Где и когда запланировать':'Где и когда опубликовать') : started ? 'Расписание разбора' : 'Настрой разбор'}</h2><p className="mini-note">Время публикации указано по Москве.</p>
                <label htmlFor="swipe-mode">Режим одобрения</label><select id="swipe-mode" aria-label="Режим одобрения" className="form-input" value={mode} disabled={blocked} onChange={event => { refreshWindow(); setPreview(null); setMode(event.target.value as 'manual' | 'next'); setError(null); }}><option value="manual">Вручную</option><option value="next">Следующий слот</option></select>
                <div className="network-choices" role="group" aria-label="Соцсети публикации">{providerOptions.map(provider => <Button key={provider} variant={chosen.includes(provider) ? 'default' : 'outline'} aria-pressed={chosen.includes(provider)} disabled={blocked || (!available.includes(provider) && !chosen.includes(provider))} onClick={() => { if (blocked || locked.current) return; refreshWindow(); setPreview(null); setError(null); if(bindVkDestination&&provider==='vk')setSelectedVkDestinationId(chosen.includes('vk')?null:vkAccount?.providerAccountId??null); setSelected(value => value.includes(provider) ? value.filter(p => p !== provider) : [...value, provider]); }}>{networkNames[provider]}</Button>)}</div>
                {chosen.length === 0 && <p className="mini-note">Выбери хотя бы одну подключённую соцсеть.</p>}
                {bindVkDestination&&chosen.includes('vk')&&!vkSelectionStale&&vkAccount&&<p className="mini-note">VK: {vkAccount.displayName}</p>}
                {available.length < 2 && <p className="mini-note">Недоступные сети подключи и включи в настройках.</p>}
                {mode === 'manual' && <div className="date-inputs"><label>Дата публикации<input type="date" aria-label="Дата публикации" value={date} disabled={blocked} onChange={event => setDate(event.target.value)}/></label><label>Время публикации<input type="time" aria-label="Время публикации" value={time} disabled={blocked} onChange={event => setTime(event.target.value)}/></label></div>}
                {mode === 'next' && <>
                    <label htmlFor="swipe-preset">Расписание</label><select id="swipe-preset" className="form-input" aria-label="Расписание" value={preset} disabled={blocked} onChange={event => { refreshWindow(); setPreview(null); setPreset(event.target.value as Preset); setRefresh(value => value + 1); }}><option value="daily10">Ежедневно в 10:00</option><option value="weekdays10">Будни в 10:00</option><option value="daily10and18">Ежедневно в 10:00 и 18:00</option><option value="custom">Своё расписание</option></select>
                    {preset === 'custom' && <><div className="swipe-weekdays" role="group" aria-label="Дни недели">{weekdayNames.map((label, index) => <Button key={label} variant={weekdays.includes(index + 1) ? 'default' : 'outline'} aria-pressed={weekdays.includes(index + 1)} disabled={blocked} onClick={() => { refreshWindow(); setPreview(null); setWeekdays(value => value.includes(index + 1) ? value.filter(day => day !== index + 1) : [...value, index + 1].sort((a, b) => a - b)); }}>{label}</Button>)}</div><div className="swipe-times">{times.map((value, index) => <label key={index}>Время слота {index + 1}<input type="time" aria-label={`Время слота ${index + 1}`} value={value} disabled={blocked} onChange={event => { refreshWindow(); setPreview(null); setTimes(current => current.map((time, i) => i === index ? event.target.value : time)); }}/>{times.length > 1 && <Button variant="ghost" disabled={blocked} aria-label={`Убрать время ${index + 1}`} onClick={() => { refreshWindow(); setPreview(null); setTimes(current => current.filter((_, i) => i !== index)); }}>Убрать</Button>}</label>)}</div><Button variant="outline" disabled={blocked || times.length >= 4} onClick={() => { refreshWindow(); setPreview(null); setTimes(value => [...value, '']); }}>Добавить время</Button></>}
                    <label htmlFor="swipe-horizon">Горизонт планирования</label><select id="swipe-horizon" className="form-input" aria-label="Горизонт планирования" value={days} disabled={blocked} onChange={event => { refreshWindow(); setPreview(null); setDays(Number(event.target.value)); }}><option value="7">7 дней, включая сегодня</option><option value="30">30 дней, включая сегодня</option></select>
                    <p className="mini-note">{!hasQuery ? 'Выбери сеть, дни недели и 1–4 разных времени.' : !previewReady ? 'Ищем свободный слот…' : preview?.error ? preview.error : !scheduledAt ? 'Свободных слотов нет. Измени расписание или выбери время вручную.' : 'Слот проверится ещё раз при одобрении.'}</p>
                    <Button variant="outline" disabled={blocked || !hasQuery} onClick={() => { refreshWindow(); setPreview(null); setRefresh(value => value + 1); }}>Обновить слот</Button>
                </>}
                <p className="swipe-destination" aria-live="polite">{scheduledAt ? `${scheduleLabel(scheduledAt)} МСК` : 'Дата и время пока не выбраны'}{chosen.length > 0 ? ` · ${chosen.map(provider => networkNames[provider]).join(', ')}` : ''}</p>
            </div>
            {started ? <div className="swipe-review" ref={reviewStart} tabIndex={-1}>
                {presentation ? <button className="feed-schedule" type="button" disabled={blocked}
                    aria-expanded={showSchedule} aria-controls="swipe-schedule-settings"
                    title={showSchedule ? "Скрыть настройки" : "Настроить публикацию"} aria-label={showSchedule ? 'Скрыть настройки' : chosen.length ? 'Изменить расписание' : 'Выбрать соцсети и время'}
                    aria-describedby="feed-destination" onClick={toggleSchedule}>
                    <SlidersHorizontal size={18}/>
                    <span id="feed-destination" aria-live="polite">
                        {chosen.length > 0 && <strong>{chosen.map(provider => networkNames[provider]).join(' · ')}</strong>}
                        {timing}
                        {bindVkDestination&&chosen.includes('vk')&&!vkSelectionStale&&vkAccount&&<small>VK: {vkAccount.displayName}</small>}
                    </span>
                    {chosen.length > 0 || showSchedule ? <b>{showSchedule ? 'Скрыть настройки' : 'Изменить'}</b> : null}
                </button> : <Button variant="outline" disabled={blocked} onClick={toggleSchedule}>Изменить расписание</Button>}
                {canExtend && !showSchedule && <Button variant="outline" disabled={blocked}
                    onClick={() => { refreshWindow(); setPreview(null); setDays(30); reviewStart.current?.focus({preventScroll:true}); }}>
                    Найти время в пределах 30 дней
                </Button>}
                {presentation&&planningOnly&&<p className="notice" role="note">Пост сохранится с датой, но автоматически не отправится.</p>}
                {presentation&&<div className="feed-swipe-guide" aria-hidden="true"><span data-active={motion.phase==='dragging'&&motion.x<0}>← В архив</span><span>Смахни по тексту</span><span data-active={motion.phase==='dragging'&&motion.x>0&&canApprove}>В календарь →</span></div>}
                <article key={current.id} ref={cardRef} data-motion={motion.phase} style={{ transform: `translateX(${motion.x}px) rotate(${swipeRotation(motion.x)}deg)` }} className="content-card swipe-card" tabIndex={0} aria-label={`Заготовка: ${current.title || 'Без названия'}`} aria-describedby="swipe-instructions" aria-busy={working} onPointerDown={pointerDown} onPointerUp={pointerUp} onPointerCancel={cancelGesture} onLostPointerCapture={event => { if (event.target === event.currentTarget) cancelGesture(); }} onPointerMove={pointerMove} onKeyDown={keyDown}>
                    {current.mediaIds.length > 0 && <div className="library-media-preview" data-swipe-ignore>{orderedPostMedia(current.mediaIds, media).map(asset => asset.type.startsWith('video/') ? <video key={asset.id} src={asset.url} controls playsInline aria-label={asset.name}/> : <img key={asset.id} src={asset.url} alt={asset.name}/>)}</div>}
                    <div className="content-card-body">{!presentation && <p className="swipe-destination">{scheduledAt ? `${scheduleLabel(scheduledAt)} МСК` : (chosen.length ? 'Нет свободного времени. Измените расписание.' : 'Выберите соцсеть и время, чтобы добавить пост в календарь.')}{chosen.length > 0 && ` · ${chosen.map(provider => networkNames[provider]).join(', ')}`}</p>}{!presentation && <span className="pill library-status-ready">Готово</span>}{(!presentation || current.title) && <h2>{current.title || current.text.split('\n')[0] || 'Без названия'}</h2>}<p className="swipe-text">{current.text || 'Заготовка с медиа'}</p>{editable && <Button variant="outline" disabled={blocked} onClick={() => { if (!blocked && !locked.current) onEdit(current); }}>Открыть редактор</Button>}</div>
                </article>
                {vkSelectionStale&&<p role="alert" className="notice">Сообщество VK изменилось или недоступно. Сними выбор и выбери VK заново.</p>}
                {providerOptions.map(provider=>{const issue=issueFor(provider);return issue?<p key={provider} className="mini-note">{issue}</p>:null;})}
                <p id="swipe-instructions" className={presentation ? 'sr-only' : 'mini-note'}>{presentation?'Свайп по тексту вправо — в календарь, влево — в архив. «Позже» — пропустить сейчас.':'Свайп вправо — одобрить, влево — отклонить.'} Стрелки работают, когда выбрана карточка.</p>
                <div className="swipe-actions">
                    <Button variant="outline" disabled={blocked} onClick={() => decide('reject')}>{presentation ? <><Archive/>В архив</> : 'Не нравится'}</Button>
                    <Button variant="outline" aria-label={presentation ? 'Посмотреть позже' : undefined} disabled={blocked} onClick={skip}>{presentation && <Clock3/>}Позже</Button>
                    <Button disabled={!canApprove} onClick={() => decide('approve')}>{presentation && <CalendarPlus/>}В календарь</Button>
                </div>
                {working && <p role="status" className="mini-note">Сохраняем решение…</p>}
            </div> : <div className="planner-card"><p>Выбери сети и расписание перед первой карточкой. Без календаря доступны «Не нравится» и «Позже».</p><Button disabled={blocked} onClick={() => { if (!blocked) { refreshWindow(); setStarted(true); setError(canStart ? null : 'Для одобрения выбери подключённые сети и корректное расписание.'); focusNext.current = true; } }}>Начать разбор</Button></div>}
        </div> : <div className="planner-card empty-state"><h2>{initialCount === 0 && finished.length === 0 && skipped.length === 0 ? presentation?.empty ?? 'Пока нет готовых заготовок' : 'Разбор завершён'}</h2>{onAddItem && <Button onClick={onAddItem} disabled={working || pending}>{presentation ? 'Написать свой пост' : 'Добавить заготовку'}</Button>}<p>{presentation && !skipped.length ? 'Новые материалы появятся здесь после обновления каталога.' : presentation ? 'Пропущенные материалы появятся при следующем открытии ленты. Твой выбор не меняет библиотеку других агентов.' : 'Пропущенные заготовки появятся в следующем разборе. Отклонённые можно вернуть из архива библиотеки.'}</p></div>}
    </section>;
}


