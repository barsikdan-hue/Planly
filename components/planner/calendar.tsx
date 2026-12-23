'use client';
import { useState, useEffect, useRef } from 'react';
import { FileText, ChevronLeft, ChevronRight, Plus } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Tabs, TabsList, TabsTrigger, TabsContent } from '@/components/ui/tabs';
import { Socials, dateLabel } from './common';
import { orderedPostMedia } from '@/lib/post-media';
import { type Media, networkNames, day, addDays, statusNames, type Post } from '@/lib/planner';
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
            {entries.map(post => <button key={post.id} type="button" className="cluster-post"
                onClick={() => { dialog.current?.close(); openPost(post); }}>
                <b>{post.time}</b>
                <span>{post.title?.trim() || post.text.split('\n')[0] || 'Без названия'}
                    <small>{post.networks.map(n => networkNames[n]).join(' · ')} · {statusNames[post.status]}</small>
                </span>
                <ChevronRight size={18} aria-hidden="true"/>
            </button>)}
        </dialog>
    </>;
}

export function Calendar({ media = [], posts, openPost, createPost, reschedule }: {
    posts: Post[];
    media?: Media[];
    openPost: (p: Post) => void;
    createPost: (date: string, time: string) => void;
    reschedule: (p: Post, date: string, time: string) => void;
}) {
    const [anchor, setAnchor] = useState(day());
    const [mode, setMode] = useState('week');
    const scroll = useRef<HTMLDivElement>(null);
    const dayNumber = new Date(`${anchor}T12:00:00Z`).getUTCDay();
    const start = addDays(anchor, -((dayNumber + 6) % 7));
    const dates = mode === 'day' ? [anchor] : Array.from({ length: 7 }, (_, i) => addDays(start, i));
    const monthStart = anchor.slice(0, 7) + '-01';
    const firstDay = new Date(`${monthStart}T12:00Z`).getUTCDay();
    const monthGridStart = addDays(monthStart, -((firstDay + 6) % 7));
    const monthDates = Array.from({ length: 42 }, (_, i) => addDays(monthGridStart, i));
    const visible = posts.filter(p => p.status !== 'draft');
    useEffect(() => { if (scroll.current)
        scroll.current.scrollTop = 8 * 56; }, [mode]);
    const shift = (direction: number) => { if (mode === 'month') {
        const d = new Date(`${anchor}T12:00Z`);
        d.setUTCDate(1);
        d.setUTCMonth(d.getUTCMonth() + direction);
        setAnchor(d.toISOString().slice(0, 10));
    }
    else
        setAnchor(addDays(anchor, direction * ((mode === 'week' || mode === 'list') ? 7 : 1))); };
    const drop = (e: React.DragEvent, date: string, time?: string) => { e.preventDefault(); const id = e.dataTransfer.getData('text/plain'); const p = posts.find(x => x.id === id); if (p && p.status === 'scheduled' && !p.editBlockedReason)
        reschedule(p, date, time ?? p.time); };
    const event = (p: Post) => <button key={p.id} draggable={p.status === 'scheduled' && !p.editBlockedReason} onDragStart={e => { if (p.editBlockedReason) { e.preventDefault(); return; } e.dataTransfer.setData('text/plain', p.id); }} className={`calendar-event ${p.networks[0]} ${p.status}`} onClick={e => { e.stopPropagation(); openPost(p); }}><div><b>{p.time}</b><Socials networks={p.networks}/></div><strong>{p.text.split('\n')[0]}</strong><small>{statusNames[p.status]}</small></button>;
    return <><div className="page-heading"><div><div className="eyebrow">ПЛАНИРУЙ БЕЗ СУЕТЫ</div><h1>Календарь</h1><p>Открой пост, чтобы проверить текст, обложку и время.</p></div><Button className="action" onClick={() => createPost(anchor, '10:00')}><Plus size={17}/>Новый пост</Button></div><Tabs className="calendar-shell" value={mode} onValueChange={setMode}><div className="calendar-toolbar"><div><Button variant="outline" size="icon" aria-label="Предыдущий период" onClick={() => shift(-1)}><ChevronLeft size={17}/></Button><Button variant="outline" size="icon" aria-label="Следующий период" onClick={() => shift(1)}><ChevronRight size={17}/></Button><h2>{(mode === 'week' || mode === 'list') ? `${dateLabel(start)} — ${dateLabel(addDays(start, 6))}` : mode === 'day' ? dateLabel(anchor) : new Date(`${anchor}T12:00Z`).toLocaleDateString('ru-RU', { month: 'long', year: 'numeric' })}</h2><Button variant="ghost" onClick={() => setAnchor(day())}>Сегодня</Button></div><TabsList aria-label="Вид календаря"><TabsTrigger value="day">День</TabsTrigger><TabsTrigger value="week">Неделя</TabsTrigger><TabsTrigger value="month">Месяц</TabsTrigger><TabsTrigger value="list">Список</TabsTrigger></TabsList></div>
        {['day','week','month','list'].map(view => <TabsContent key={view} value={view}>
        {mode !== view ? null : mode === 'list' ? <div className="agenda">{dates.map(date => {
        const entries = visible.filter(post => post.date === date).sort((a,b) => a.time.localeCompare(b.time));
        return <section key={date}>
            <h3>{dateLabel(date)}</h3>
            {entries.length === 0 && <p>Нет публикаций</p>}
            {entries.map(post => {
                const asset = orderedPostMedia(post.mediaIds, media)[0];
                return <button key={post.id} type="button" onClick={() => openPost(post)}>
                    {!asset && <span className="agenda-text-icon"><FileText size={24}/></span>}
                    {asset?.type.startsWith('image/') && <img loading="lazy" src={asset.url} alt=""/>}
                    {asset?.type.startsWith('video/') && <video preload="metadata" playsInline muted src={asset.url}/>}
                    <span><small>{post.time} МСК · {statusNames[post.status]}</small>
                        <strong>{post.title?.trim() || post.text.split('\n')[0] || 'Без названия'}</strong>
                        {post.networks.map(n => networkNames[n]).join(' · ')}</span>
                    <ChevronRight size={18}/>
                </button>;
            })}
        </section>;
    })}</div> : mode === 'month' ? <div className="month-calendar"><div className="month-weekdays">{['Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб', 'Вс'].map(d => <span key={d}>{d}</span>)}</div><div className="month-grid">{monthDates.map(date => <div className={`month-day ${date.slice(0, 7) !== anchor.slice(0, 7) ? 'other-month' : ''} ${date === day() ? 'is-today' : ''}`} key={date} onDragOver={e => e.preventDefault()} onDrop={e => drop(e, date)}><button className="month-number" onClick={() => createPost(date, '10:00')}>{Number(date.slice(-2))}</button>{visible.filter(p => p.date === date).map(event)}</div>)}</div></div> : <div className={`time-calendar mode-${mode}`}><div className="week-head" style={{ gridTemplateColumns: `54px repeat(${dates.length},minmax(110px,1fr))` }}><span className="timezone">МСК</span>{dates.map(date => <div className={date === day() ? 'is-today' : ''} key={date}><span>{new Date(`${date}T12:00Z`).toLocaleDateString('ru-RU', { weekday: 'short' })}</span><b>{Number(date.slice(-2))}</b></div>)}</div><div className="week-scroll" ref={scroll}><div className="week-grid" style={{ gridTemplateColumns: `54px repeat(${dates.length},minmax(110px,1fr))` }}><div className="hour-labels">{Array.from({ length: 24 }, (_, i) => <span key={i}>{String(i).padStart(2, '0')}:00</span>)}</div>{dates.map(date => <div className={`day-column ${date === day() ? 'is-today' : ''}`} key={date}>{Array.from({ length: 24 }, (_, hour) => <button className="hour-slot" key={hour} aria-label={`Новый пост ${date}, ${hour}:00`} onClick={() => createPost(date, `${String(hour).padStart(2, '0')}:00`)} onDragOver={e => e.preventDefault()} onDrop={e => drop(e, date, `${String(hour).padStart(2, '0')}:00`)}/>)}{timeGroups(visible.filter(p => p.date === date)).map(entries =>
        <div key={entries[0].id} className="positioned-event" style={{ top: minute(entries[0]) * 56 / 60, left: 4, right: 4 }}>
            {entries.length === 1 ? event(entries[0]) : <CalendarGroup entries={entries} openPost={openPost}/>}
        </div>)}</div>)}</div></div></div>}</TabsContent>)}<div className="calendar-footer"><span><i className="legend-dot telegram"/>Telegram</span><span><i className="legend-dot max"/>MAX</span><span><i className="legend-dot vk" style={{backgroundColor:'#0077FF'}}/>VK</span><small>{mode === 'list' ? 'Открой пост и выбери «Редактировать / перенести», чтобы изменить время.' : 'Перетащи отдельный пост или открой его и измени время в редакторе.'}</small></div></Tabs></>;
}
