'use client';
import { useState, useEffect, useRef, type ReactNode } from 'react';
import { FileText, ChevronLeft, ChevronRight, Plus, CalendarDays, PencilLine, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Tabs, TabsList, TabsTrigger, TabsContent } from '@/components/ui/tabs';
import { Socials, dateLabel } from './common';
import { orderedPostMedia } from '@/lib/post-media';
import { type Media, networkNames, day, addDays, publicationLabel, calendarEntries, hasMixedSchedule, type Post } from '@/lib/planner';
const calendarKey = (post: Post) => post.id + ':' + post.date + ':' + post.time;
const minute = (post: Post) => Number(post.time.slice(0, 2)) * 60 + Number(post.time.slice(3));

// One event occupies 52px on a 56px hour grid. Anchor each group to its
// first event so a chain of nearby posts cannot swallow the entire day.
function timeGroups(posts: Post[]) {
    const groups: Post[][] = [];
    for (const post of posts.sort((a, b) => minute(a) - minute(b))) {
        const last = groups.at(-1);
        if (last && minute(post) - minute(last[0]) < 60) last.push(post);
        else groups.push([post]);
    }
    return groups;
}

function CalendarGroup({ entries, openPost }: { entries: Post[]; openPost: (post: Post) => void }) {
    const dialog = useRef<HTMLDialogElement>(null);
    const first = entries[0];
    const end = entries[entries.length - 1].time;
    const range = first.time === end ? first.time : first.time + '–' + end;
    const label = dateLabel(first.date) + ' · ' + range + ' МСК';
    return <>
        <button type="button" className="calendar-group" aria-haspopup="dialog"
            aria-label={label + ', публикаций: ' + entries.length} onClick={() => dialog.current?.showModal()}>
            <b>{range}</b><span>Посты · {entries.length}</span>
        </button>
        <dialog ref={dialog} className="calendar-cluster" aria-label={label}>
            <header><h2>{label}</h2><button type="button" aria-label="Закрыть список" onClick={() => dialog.current?.close()}>×</button></header>
            {entries.map(post => <button key={calendarKey(post)} type="button" className="cluster-post"
                onClick={() => { dialog.current?.close(); openPost(post); }}>
                <b>{post.time}</b>
                <span>{post.title?.trim() || post.text.split('\n')[0] || 'Без названия'}
                    <small>{post.networks.map(n => networkNames[n]).join(' · ')} · {publicationLabel(post)}</small>
                </span>
                <ChevronRight size={18} aria-hidden="true"/>
            </button>)}
        </dialog>
    </>;
}

export function Calendar({ media = [], posts, openPost, createPost, reschedule, selected, pane = 'auto', setPane, editorKey, children }: {
    posts: Post[];
    selected?: Post;
    pane?: 'auto' | 'open' | 'closed';
    setPane?: (pane: 'auto' | 'open' | 'closed') => void;
    editorKey?: string;
    children?: ReactNode;
    media?: Media[];
    openPost: (p: Post) => void;
    createPost: (date: string, time: string) => void;
    reschedule: (p: Post, date: string, time: string) => void;
}) {
    const [anchor, setAnchor] = useState(day());
    // PlannerApp mounts Calendar only after the client bootstrap has completed.
    const [mode, setMode] = useState(typeof window !== 'undefined' && window.matchMedia?.('(max-width: 767px)').matches ? 'list' : 'week');
    const scroll = useRef<HTMLDivElement>(null);
    const panel = useRef<HTMLElement>(null);
    const newButton = useRef<HTMLButtonElement>(null);
    const previousFocus = useRef<HTMLElement | null>(null);
    useEffect(() => {
        if (pane === 'open' && panel.current) panel.current.focus({ preventScroll: window.matchMedia('(min-width:1200px)').matches });
    }, [pane, editorKey]);
    const startPost = (date: string, time: string) => {
        if (typeof document !== 'undefined' && document.activeElement instanceof HTMLElement) previousFocus.current = document.activeElement;
        createPost(date, time);
    };
    const closePanel = () => {
        setPane?.('closed');
        const origin = previousFocus.current;
        (origin?.isConnected && !panel.current?.contains(origin) ? origin : newButton.current)?.focus();
    };
    const selectedDate = pane !== 'closed' && selected?.date ? selected.date : anchor;
    const dayNumber = new Date(`${anchor}T12:00:00Z`).getUTCDay();
    const start = addDays(anchor, -((dayNumber + 6) % 7));
    const dates = mode === 'day' ? [anchor] : Array.from({ length: 7 }, (_, i) => addDays(start, i));
    const monthStart = anchor.slice(0, 7) + '-01';
    const firstDay = new Date(`${monthStart}T12:00Z`).getUTCDay();
    const monthGridStart = addDays(monthStart, -((firstDay + 6) % 7));
    const monthDates = Array.from({ length: 42 }, (_, i) => addDays(monthGridStart, i));
    const visible = calendarEntries(posts);
    const openOriginalPost = (entry: Post) => { const post = posts.find(value => value.id === entry.id); if (post) openPost(post); };
    useEffect(() => { if (scroll.current)
        scroll.current.scrollTop = 9 * 56; }, [mode]);
    const shift = (direction: number) => { if (mode === 'month') {
        const d = new Date(`${anchor}T12:00Z`);
        d.setUTCDate(1);
        d.setUTCMonth(d.getUTCMonth() + direction);
        setAnchor(d.toISOString().slice(0, 10));
    }
    else
        setAnchor(addDays(anchor, direction * ((mode === 'week' || mode === 'list') ? 7 : 1))); };
    const drop = (e: React.DragEvent, date: string, time?: string) => { e.preventDefault(); const id = e.dataTransfer.getData('text/plain'); const p = posts.find(x => x.id === id); if (p && p.status === 'scheduled' && !p.editBlockedReason && !hasMixedSchedule(p))
        reschedule(p, date, time ?? p.time); };
    const event = (p: Post, tall = false) => {
        const asset = tall ? orderedPostMedia(p.mediaIds ?? [], media)[0] : null;
        const title = p.title?.trim() || p.text.split('\n')[0] || 'Без названия';
        return <button key={calendarKey(p)} type="button" draggable={p.status === 'scheduled' && !p.editBlockedReason && !hasMixedSchedule(p)}
            onDragStart={e => { if (p.editBlockedReason || hasMixedSchedule(p)) { e.preventDefault(); return; } e.dataTransfer.setData('text/plain', p.id); }}
            className={`calendar-event ${p.networks[0]} ${p.status}${asset ? ' has-cover' : ''}`}
            aria-label={`${p.time} МСК · ${title} · ${p.networks.map(n => networkNames[n]).join(', ')} · ${publicationLabel(p)}`}
            onClick={e => { e.stopPropagation(); openOriginalPost(p); }}>
            <div><Socials networks={p.networks}/><b>{p.time}</b></div><strong>{title}</strong>
            {asset?.type.startsWith('image/') && <img alt="" loading="lazy" src={asset.url}/>}
            {asset?.type.startsWith('video/') && <video aria-hidden="true" muted playsInline preload="metadata" src={asset.url}/>}
            <small>{publicationLabel(p)}</small>
        </button>;
    };
    const agenda = (agendaDates: string[]) => <div className="agenda">{agendaDates.map(date => {
        const entries = visible.filter(post => post.date === date).sort((a,b) => a.time.localeCompare(b.time));
        return <section key={date}>
            <h3>{dateLabel(date)}</h3>
            {entries.length === 0 && <p>Нет публикаций</p>}
            {entries.map(post => {
                const asset = orderedPostMedia(post.mediaIds, media)[0];
                return <button key={calendarKey(post)} type="button" onClick={() => openOriginalPost(post)}>
                    {!asset && <span className="agenda-text-icon"><FileText size={24}/></span>}
                    {asset?.type.startsWith('image/') && <img loading="lazy" src={asset.url} alt=""/>}
                    {asset?.type.startsWith('video/') && <video preload="metadata" playsInline muted src={asset.url}/>}
                    <span><small className={post.status === 'draft' ? 'draft-label' : undefined}>{post.time} МСК · {publicationLabel(post)}</small>
                        <strong>{post.title?.trim() || post.text.split('\n')[0] || 'Без названия'}</strong>
                        {post.networks.map(n => networkNames[n]).join(' · ')}</span>
                    <ChevronRight size={18}/>
                </button>;
            })}
        </section>;
    })}</div>;
    return <><header className="calendar-heading"><div><span className="calendar-kicker">РАСПИСАНИЕ ПУБЛИКАЦИЙ</span><h1>Календарь</h1></div>
        <span className="calendar-today"><CalendarDays size={17}/>{new Date(`${day()}T12:00Z`).toLocaleDateString('ru-RU', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Europe/Moscow' })}</span>
        {pane === 'closed' && <Button variant="outline" className="calendar-resume" onClick={() => setPane?.('open')}>Открыть редактор</Button>}
        <Button ref={newButton} className="action" onClick={() => startPost(anchor, '10:00')}><Plus size={17}/>Новый пост</Button></header>
        <div className={`calendar-layout pane-${pane}`}><Tabs className="calendar-shell" value={mode} onValueChange={setMode}><div className="calendar-toolbar"><div>
        <Button variant="outline" size="icon" aria-label="Предыдущий период" onClick={() => shift(-1)}><ChevronLeft size={17}/></Button>
        <h2>{(mode === 'week' || mode === 'list') ? `${dateLabel(start)} — ${dateLabel(addDays(start, 6))}` : mode === 'day' ? dateLabel(anchor) : new Date(`${anchor}T12:00Z`).toLocaleDateString('ru-RU', { month: 'long', year: 'numeric' })}</h2>
        <Button variant="outline" size="icon" aria-label="Следующий период" onClick={() => shift(1)}><ChevronRight size={17}/></Button>
        <Button variant="ghost" onClick={() => setAnchor(day())}>Сегодня</Button></div><TabsList aria-label="Вид календаря"><TabsTrigger value="day">День</TabsTrigger><TabsTrigger value="week">Неделя</TabsTrigger><TabsTrigger value="month">Месяц</TabsTrigger><TabsTrigger value="list">Список</TabsTrigger></TabsList></div>
        {['day','week','month','list'].map(view => <TabsContent key={view} value={view}>
        {mode !== view ? null : mode === 'list' ? agenda(dates) : mode === 'month' ? <div className="month-calendar"><div className="month-weekdays">{['Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб', 'Вс'].map(d => <span key={d}>{d}</span>)}</div><div className="month-grid">{monthDates.map(date => {
            const items = visible.filter(post => post.date === date);
            const states = [...new Set(items.map(post => post.status))];
            return <div className={`month-day ${date.slice(0, 7) !== anchor.slice(0, 7) ? 'other-month' : ''} ${date === day() ? 'is-today' : ''}`} key={date} onDragOver={e => e.preventDefault()} onDrop={e => drop(e, date)}><button className="month-number" onClick={() => startPost(date, '10:00')}>{Number(date.slice(-2))}</button>
                <button type="button" className="month-pick" aria-pressed={anchor === date}
                    aria-label={dateLabel(date) + ' · записей: ' + items.length}
                    onClick={() => setAnchor(date)}>
                    {Number(date.slice(-2))}
                    <span aria-hidden="true">{states.map(status => <i key={status} className={status}/>)}</span>
                </button>
                {items.map(p => event(p))}
            </div>;
        })}</div>
        <div className="month-details">
            <div className="month-key"><span><i className="draft"/>Черновик без отправки</span>
                <span><i className="scheduled"/>В очереди</span><span><i className="published"/>Опубликовано</span>
                <span><i className="failed"/>Ошибка или пауза</span></div>
            <button type="button" className="month-add" onClick={() => startPost(anchor, '10:00')}>+ Создать пост на {dateLabel(anchor)}</button>
            {agenda([anchor])}
        </div></div> : <div className={`time-calendar mode-${mode}`} style={{ '--columns': dates.length } as React.CSSProperties}>
        <div className="week-head"><span className="timezone">МСК</span>{dates.map(date =>
            <div key={date} className={date === selectedDate ? 'selected-day' : ''} aria-current={date === day() ? 'date' : undefined}>
                <span>{new Date(`${date}T12:00Z`).toLocaleDateString('ru-RU', { weekday: 'short' })}</span><b>{dateLabel(date)}{pane !== 'closed' && selected?.date === date && <small className="calendar-selected-clock">{selected.time}</small>}</b>
            </div>)}</div>
        <div className="week-scroll" ref={scroll}><div className="week-grid"><div className="hour-labels">{Array.from({ length: 24 }, (_, i) =>
            <span key={i}>{String(i).padStart(2, '0')}:00</span>)}</div>{dates.map(date =>
            <div className={`day-column ${date === selectedDate ? 'selected-day' : ''}`} key={date}>
                {Array.from({ length: 24 }, (_, hour) => {
                    const time = String(hour).padStart(2, '0') + ':00';
                    const picked = pane !== 'closed' && selected?.date === date && selected.time?.slice(0, 2) === time.slice(0, 2);
                    return <button type="button" className="hour-slot" key={hour} aria-label={`Новый пост ${date}, ${hour}:00`}
                        onClick={() => startPost(date, time)} onDragOver={e => e.preventDefault()} onDrop={e => drop(e, date, time)}>
                        {picked && <span className="picked-time" style={{ top: `${Math.min(Number(selected.time.slice(3)), 44) / 60 * 100}%` }}>{selected.time}</span>}
                    </button>;
                })}
                {timeGroups(visible.filter(p => p.date === date)).map((entries, i, groups) => {
                    const from = minute(entries[0]), until = groups[i + 1] ? minute(groups[i + 1][0]) : 24 * 60;
                    return <div key={calendarKey(entries[0])} className="positioned-event" style={{ top: from * 56 / 60, left: 3, right: 3 }}>
                        {entries.length === 1 ? event(entries[0], until - from >= 112) : <CalendarGroup entries={entries} openPost={openOriginalPost}/>}
                    </div>;
                })}
            </div>)}</div></div></div>}</TabsContent>)}<div className="calendar-footer"><span><i className="legend-dot telegram"/>Telegram</span><span><i className="legend-dot max"/>MAX</span><span><i className="legend-dot vk" style={{backgroundColor:'#0077FF'}}/>VK</span><small>{mode === 'list' ? 'Открой пост и выбери «Редактировать / перенести», чтобы изменить время.' : 'Перетащи отдельный пост или открой его и измени время в редакторе.'}</small></div></Tabs>
        {children && pane !== 'closed' && <aside className="calendar-panel" aria-label="Редактор календаря" ref={panel} tabIndex={-1}>
            <div className="calendar-panel-head"><span><PencilLine size={15}/>{selected?.id ? 'Редактирование' : 'Черновик'}</span>
                <button type="button" onClick={closePanel} aria-label="Закрыть редактор календаря"><X size={18}/></button></div>
            <h2>{selected?.title?.trim() || (selected?.id ? 'Редактировать пост' : 'Новый пост')}</h2>{children}
        </aside>}</div></>;
}
