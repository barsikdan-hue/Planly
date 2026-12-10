'use client';
import { networkNames, type Media, type Post } from '@/lib/planner';
import { isSocialAccountConnected, isSocialAccountUsable, type SocialAccountDto } from '@/lib/contracts/planner';
import { orderedPostMedia } from '@/lib/post-media';

const statusLabels = { draft: 'Черновик', scheduled: 'Запланировано', published: 'Опубликовано', failed: 'Ошибка', held: 'На паузе' };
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

    return <div className="lentaro-dashboard">
        <header className="dashboard-title">
            <h1>Главная</h1>
            <p>{formatDate(new Date())}</p>
        </header>
        <section className="dashboard-intro" aria-labelledby="dashboard-intro-title">
            <h2 id="dashboard-intro-title">Что опубликуем?</h2>
            <p>Выберите готовый материал или напишите свой пост</p>
            <div className="dashboard-actions">
                <button className="dashboard-primary" onClick={() => navigate('feed')}>Выбрать готовый пост</button>
                <button className="dashboard-link" onClick={createPost}>Написать свой пост</button>
            </div>
        </section>
        <section className="dashboard-panel" aria-labelledby="dashboard-upcoming-title">
            <div className="dashboard-panel-heading">
                <h2 id="dashboard-upcoming-title">Ближайшие публикации</h2>
                <button className="dashboard-link" onClick={() => navigate('calendar')}>Открыть календарь</button>
            </div>
            {upcoming.length ? <ul className="dashboard-posts">{upcoming.map(post => {
                const asset = orderedPostMedia(post.mediaIds, media)[0];
                const title = post.title?.trim() || post.text.split('\n')[0] || 'Без названия';
                const statuses = new Set(post.targets.map(target => target.status));
                return <li key={post.id}>
                    <button className="dashboard-post" onClick={() => openPost(post)}>
                        <span className="dashboard-thumbnail" aria-hidden="true">
                            {asset?.type.startsWith('image/') && <img src={asset.url} alt=""/>}
                            {asset?.type.startsWith('video/') && <video src={asset.url} muted playsInline preload="metadata"/>}
                        </span>
                        <span className="dashboard-post-date">{formatDate(new Date(`${post.date}T12:00:00Z`))}<span>{post.time}</span></span>
                        <strong>{title}</strong>
                        <span>{post.networks.map(network => networkNames[network]).join(' / ')}</span>
                        <span>{statuses.size > 1
                            ? post.targets.map(target => `${networkNames[target.network]}: ${statusLabels[target.status]}`).join(' · ')
                            : statusLabels[post.targets[0]?.status ?? post.status]}</span>
                    </button>
                </li>;
            })}</ul> : <p className="dashboard-empty">Пока нет запланированных публикаций.</p>}
        </section>
        <section className="dashboard-panel dashboard-channels" aria-labelledby="dashboard-channels-title">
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
        </section>
    </div>;
}
