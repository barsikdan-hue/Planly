'use client';
import { useEffect, useState } from 'react';
import { FileText } from 'lucide-react';
import { networkNames, targetLabel, publicationLabel, calendarEntries, hasMixedSchedule, type Media, type Post } from '@/lib/planner';
import { isSocialAccountConnected, isSocialAccountUsable, type SocialAccountDto } from '@/lib/contracts/planner';
import { orderedPostMedia } from '@/lib/post-media';

const formatDate = (date: Date) => date.toLocaleDateString('ru-RU', { day: 'numeric', month: 'long', timeZone: 'Europe/Moscow' });

export function Dashboard({ posts, media, accounts, navigate, openPost, createPost }: {
    posts: Post[];
    media: Media[];
    accounts: SocialAccountDto[];
    navigate: (view: string) => void;
    openPost: (post: Post) => void;
    createPost: () => void;
}) {
    const upcoming = posts.filter(post => post.status === 'scheduled')
        .sort((a, b) => `${a.date}${a.time}`.localeCompare(`${b.date}${b.time}`)).slice(0, 3);
    const connected = accounts.filter(isSocialAccountConnected);

    const firstVisit = connected.length === 0 && posts.length === 0;
    const [now, setNow] = useState(() => Date.now());
    useEffect(() => {
        const timer = setInterval(() => setNow(Date.now()), 60000);
        return () => clearInterval(timer);
    }, []);
    const entries = calendarEntries(posts);
    const planned = new Set(entries.filter(post => ['scheduled', 'published'].includes(post.status)).map(post => post.date));
    const days = Array.from({ length: 7 }, (_, index) => {
        const date = new Date(now + index * 86400000);
        const key = date.toLocaleDateString('sv-SE', { timeZone: 'Europe/Moscow' });
        return { date, key, filled: planned.has(key) };
    });
    const drafts = new Set(entries.filter(post => post.status === 'draft' && post.planOnly &&
        days.some(day => day.key === post.date)).map(post => post.id));
    const covered = days.filter(day => day.filled).length;

    return <div className="lentaro-dashboard">
        <header className="dashboard-title">
            <h1>План на неделю</h1>
        </header>
        <section className="dashboard-intro week-hero" aria-labelledby="dashboard-intro-title">
            <span>Ближайшие 7 дней · {formatDate(days[0].date)} — {formatDate(days[6].date)} · МСК</span>
            <h2 id="dashboard-intro-title">{covered === 7 ? 'Все 7 дней заполнены' : covered ? 'Дней с публикациями — ' + covered + ' из 7' : 'Что опубликуем?'}</h2>
            <p>{firstVisit ? 'Сохрани первый пост в черновиках. Для публикации подключи канал.' : covered === 7 ? 'Можно подобрать посты на следующие дни' : covered === 0 ? 'Выбери первый пост на ближайшие дни' : covered < 4 ? 'Выбери материалы для свободных дней' : 'Без публикаций — ' + days.filter(day => !day.filled).map(day => formatDate(day.date)).join(', ')}</p>
            <div className="dashboard-actions">
                {firstVisit ? <>
                    <button className="dashboard-primary" onClick={createPost}>Написать свой пост</button>
                    <button className="dashboard-link" onClick={() => navigate('connections')}>Подключить канал</button>
                </> : <>
                <button className="dashboard-primary" onClick={() => navigate('feed')}>Выбрать готовый пост</button>
                <button className="dashboard-link" onClick={createPost}>Написать свой пост</button>
                </>}
            </div>
            <ol className="week-days">{days.map(day => <li key={day.key} className={day.filled ? 'filled' : ''}>
                {day.date.toLocaleDateString('ru-RU', { weekday: 'short', timeZone: 'Europe/Moscow' })}
                <strong>{Number(day.key.slice(-2))}</strong>
                <span aria-hidden="true">{day.filled ? '✓' : '—'}</span>
                <span className="sr-only">{day.filled ? 'Есть публикация' : 'Нет публикаций'}</span>
            </li>)}</ol>
        </section>
        <section className="dashboard-panel" aria-labelledby="dashboard-upcoming-title">
            <div className="dashboard-panel-heading">
                <h2 id="dashboard-upcoming-title">Ближайшие публикации</h2>
                <button className="dashboard-link" onClick={() => navigate('calendar')}>Открыть календарь</button>
            </div>
            {drafts.size > 0 && <p className="draft-notice">Черновики с датой без отправки за эти 7 дней: {drafts.size}. Они видны в календаре и не будут отправлены автоматически.</p>}
            {upcoming.length ? <ul className="dashboard-posts">{upcoming.map(post => {
                const asset = orderedPostMedia(post.mediaIds, media)[0];
                const title = post.title?.trim() || post.text.split('\n')[0] || 'Без названия';
                const statuses = new Set(post.targets.map(targetLabel));
                return <li key={post.id}>
                    <button className="dashboard-post" onClick={() => openPost(post)}>
                        <span className="dashboard-thumbnail" aria-hidden="true">
                            {!asset && <FileText size={24}/>}
                            {asset?.type.startsWith('image/') && <img src={asset.url} alt=""/>}
                            {asset?.type.startsWith('video/') && <video src={asset.url} muted playsInline preload="metadata"/>}
                        </span>
                        <span className="dashboard-post-date">{hasMixedSchedule(post) ? 'Разное расписание' : <>{formatDate(new Date(`${post.date}T12:00:00Z`))}<span>{post.time}</span></>}</span>
                        <strong>{title}</strong>
                        <span>{post.networks.map(network => networkNames[network]).join(' / ')}</span>
                        <span>{statuses.size > 1
                            ? post.targets.map(target => `${networkNames[target.network]}: ${targetLabel(target)}`).join(' · ')
                            : publicationLabel(post)}</span>
                    </button>
                </li>;
            })}</ul> : <p className="dashboard-empty">Пока нет запланированных публикаций.</p>}
        </section>
        {!firstVisit && <section className="dashboard-panel dashboard-channels" aria-labelledby="dashboard-channels-title">
            <div>
                <h2 id="dashboard-channels-title">Подключённые каналы</h2>
                {connected.length
                    ? <ul>{connected.map(account => {
                        const active = isSocialAccountUsable(account);
                        return <li key={account.id}><span className={active ? undefined : 'dashboard-channel-inactive'} aria-hidden="true"/>
                            {networkNames[account.provider]}{!active && ' · публикация выключена'}
                        </li>;
                    })}</ul>
                    : <p>Каналы пока не подключены.</p>}
            </div>
            <button className="dashboard-link" onClick={() => navigate('connections')}>{connected.length ? 'Настроить' : 'Подключить канал'}</button>
        </section>}
    </div>;
}
