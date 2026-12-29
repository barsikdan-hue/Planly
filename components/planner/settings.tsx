'use client';
import { useState } from 'react';
import { ShieldCheck, Clock, User, BookOpen, ArrowUpRight } from 'lucide-react';
import { Switch } from '@/components/ui/switch';
import { AlertDialog, AlertDialogContent, AlertDialogTitle, AlertDialogDescription, AlertDialogFooter, AlertDialogCancel, AlertDialogAction } from '@/components/ui/alert-dialog';
import { Card, SocialIcon, Action } from './common';
import { networkNames, type Network } from '@/lib/planner';
import { isSocialAccountConnected, type SocialAccountDto } from '@/lib/contracts/planner';
import { toast } from 'sonner';
// Convert only a complete public address. Never pass an invite or post URL to the API.
function telegramAddress(value: string) {
    const input = value.trim();
    if (/^-[1-9]\d{0,15}$/.test(input)) return input;
    const handle = /^@?([a-z][a-z0-9_]{4,31})$/i.exec(input)
        ?? /^(?:https?:\/\/)?t\.me\/([a-z][a-z0-9_]{4,31})\/?$/i.exec(input);
    return handle ? '@' + handle[1] : '';
}

export function SocialAccounts({ accounts, toggle, connect, disconnect, release, accountBusy = {}, embedded = false, showAdmin = false }: {
    embedded?: boolean;
    showAdmin?: boolean;
    accounts: SocialAccountDto[];
    toggle: (id: string, value: boolean) => void | Promise<void>;
    connect: (id: string, destinationId: string, consent?: 'video') => Promise<void>;
    disconnect?: (id: string) => Promise<void>;
    release?: (id:string)=>Promise<void>;
    accountBusy?: Record<string,boolean>;
}) {
    const [destination, setDestination] = useState<Record<string, string>>({});
    const [connecting, setConnecting] = useState<Record<string, boolean>>({});
    const [releaseId,setReleaseId]=useState<string|null>(null);
    const connected = accounts.filter(isSocialAccountConnected).length;
    const Heading = embedded ? 'h2' : 'h1';
    const AccountHeading = embedded ? 'h3' : 'h2';
    const run = async (id: string, operation: () => Promise<void>) => {
        setConnecting(values => ({ ...values, [id]: true }));
        try { await operation(); } finally { setConnecting(values => ({ ...values, [id]: false })); }
    };
    return <><div className="page-heading"><div><Heading>Социальные сети</Heading><p>Подключи канал и включи для него публикации.</p></div><span className="pill neutral">{connected} из {accounts.length} подключены</span></div>
        <a className="inline-flex min-h-11 max-w-full items-center gap-2 rounded-xl bg-blue-50 px-3 py-2 text-sm font-semibold text-blue-800 hover:bg-blue-100"
           href="/help/social-networks" target="_blank" rel="noopener noreferrer">
          <BookOpen size={18} className="shrink-0" aria-hidden="true" />
          Пошаговая инструкция с картинками
          <ArrowUpRight size={16} className="shrink-0" aria-hidden="true" />
          <span className="sr-only">Откроется в новой вкладке</span>
        </a>
        <details className="network-help"><summary>Как подключить соцсеть?</summary>
          <p><strong>Telegram и MAX.</strong> Добавь бота в администраторы канала с правом писать посты. Подтверди канал через Mini App, если эта кнопка доступна. Вернись в тот же браузер и включи публикации.</p>
          <p><strong>VK.</strong> Укажи номер сообщества и разреши публикацию текстов и фото через VK ID.</p>
        </details>
        <div className="accounts-grid">{accounts.map(account => {
            const n = account.provider as Network;
            const connection=account.connection;
            const isConnected = account.connectionStatus === 'CONNECTED';
            const busy = connection ? !!accountBusy[account.id] : !!connecting[account.id];
            const value = destination[account.id] ?? (n === 'vk' ? account.providerAccountId?.replace(/^-/, '') ?? '' : '');
            const telegram = n === 'telegram';
            const address = telegram ? telegramAddress(value) : value.trim();
            const invalid = telegram && !!value.trim() && !address;
            if (n === 'vk' && account.vkConnectionUnavailable) return <Card key={account.id} className="account-card">
                <SocialIcon network={n}/><AccountHeading>VK</AccountHeading>
                <p className="mini-note">Подключение VK пока недоступно для твоего аккаунта.</p>
            </Card>;
            return <Card key={account.id} className="account-card">
                <div className="row-between"><SocialIcon network={n}/><AccountHeading>{networkNames[n]}</AccountHeading><span className={`pill ${connection ? connection.state==='enabled'?'success':'neutral' : isConnected ? 'success' : 'neutral'}`}>{connection ? {unverified:'Не подтверждено',pending:'Ожидает подтверждения','verified-disabled':'Подтверждено · выключено',enabled:'Включено',stale:'Нужна повторная проверка'}[connection.state] : isConnected ? 'Подключено' : 'Не подключено'}</span></div>
                <div className="account-profile"><div><strong>{account.displayName}</strong><small>{account.providerAccountId ?? 'Аккаунт ещё не подтверждён'}</small></div></div>
                <div className="account-switch"><label htmlFor={`account-${account.id}`}>Использовать для публикаций</label><Switch id={`account-${account.id}`} checked={connection ? connection.state==='enabled' : account.enabled} disabled={busy || (connection ? !connection.actions.includes(account.enabled?'pause':'enable') : !isConnected)} onCheckedChange={value => {void toggle(account.id,connection && account.enabled ? false : value);}}/></div>
                {connection && <div className="mini-note" role="status">{
                    !connection.ready && connection.reason === 'SETUP_REQUIRED' ? <>
                        <p>Подключение {networkNames[n]} временно недоступно.</p>
                        <details className="connection-help">
                            <summary>{showAdmin ? 'Что проверить администратору?' : 'Как получить помощь?'}</summary>
                            {showAdmin
                                ? <p>Проверь настройки бота и адрес Mini App для {networkNames[n]}. После исправления обнови страницу.</p>
                                : <p>Администратору нужно настроить Mini App и бота. Сообщи тому, кто тебя пригласил, что в Lentaro недоступно подключение {networkNames[n]}. Пароли и ключи отправлять не нужно.</p>}
                        </details>
                        <p>Пока можно сохранить пост как черновик или выбрать другую подключённую соцсеть.</p>
                    </> : !connection.ready ? <p>Для подключения нужен активный доступ к Lentaro.</p> :
                    <p>{connection.accountHint} — {connection.state==='enabled' || connection.state==='verified-disabled' ? 'код подключения' : 'сверь этот код в Mini App'}.</p>
                }{connection.state==='pending' && <p>Продолжи подтверждение в исходном браузере Lentaro. Запуск Mini App ещё не даёт права публикации.</p>}{connection.state==='stale' && <p>Права или состояние изменились. Подтверди подключение заново.</p>}{connection.checkedAt && <p>Проверено: {new Date(connection.checkedAt).toLocaleString('ru-RU')}. Права повторно проверяются при включении и отправке.</p>}</div>}
                {(!connection || connection.actions.includes('begin') || !connection.ready) && <div><label className="field-label" htmlFor={`destination-${account.id}`}>{n === 'vk' ? 'Числовой ID сообщества VK' : `Канал или группа ${networkNames[n]}`}</label>
                    {telegram && <p>Сначала добавь бота Lentaro в группу или канал и назначь его администратором. В канале разреши ему публиковать сообщения. Введи имя с @ или без него, ссылку t.me/имя или отрицательный ID закрытого чата.</p>}
                    <input id={`destination-${account.id}`} aria-invalid={invalid || undefined} aria-describedby={invalid ? `hint-${account.id}` : undefined} className="form-input" placeholder={n === 'vk' ? 'Например, 123456' : n === 'telegram' ? '@your_chat или t.me/your_chat' : 'Числовой chat_id MAX'} value={value} onChange={event => setDestination(values => ({ ...values, [account.id]: event.target.value }))} disabled={busy || !!connection && !connection.actions.includes('begin')}/>
                    {invalid && <p role="alert" id={`hint-${account.id}`}>Укажи адрес группы, например @your_chat или t.me/your_chat. Для закрытого чата нужен отрицательный ID. Приглашения и ссылки на посты не подходят.</p>}
                    {telegram && address && address !== value.trim() && <p>Проверим в Telegram <strong>{address}</strong></p>}
                    <Action secondary disabled={busy || !address || !!connection && !connection.actions.includes('begin')} onClick={() => { if(connection)void connect(account.id,address);else void run(account.id, () => connect(account.id, address)); }}>{busy ? 'Подождите…' : connection ? 'Подтвердить через Mini App' : n === 'vk' ? (isConnected ? 'Переподключить через VK ID' : 'Подключить через VK ID') : 'Проверить и подключить'}</Action>
                    {n === 'vk' && account.vkVideoConsentPilot && isConnected && account.enabled && account.providerAccountId && <>
                        <Action secondary disabled={busy || `-${address}` !== account.providerAccountId} onClick={() => { void run(account.id, () => connect(account.id, address, 'video')); }}>Запросить доступ к видео через VK ID</Action>
                        <p className="mini-note">Это необязательно для текста и фото. Сначала дождитесь завершения или отмены всех незавершённых публикаций VK. VK отдельно попросит разрешение на видео; публикация видео пока не включена.</p>
                    </>}
                    {n === 'vk' && account.connectionStatus !== 'DISCONNECTED' && disconnect && <Action secondary disabled={busy} onClick={() => { void run(account.id, () => disconnect(account.id)); }}>Отключить VK</Action>}
                    {n === 'vk' && <p className="mini-note">Нужны разрешения на публикацию и фото. Видео VK пока не поддерживается.</p>}
                </div>}
                {connection && <><p className="mini-note">Пауза сохраняет резервирование канала и не отменяет уже начатую отправку.</p>{connection.actions.includes('pause') && connection.state!=='enabled' && <Action secondary disabled={busy} onClick={()=>{void toggle(account.id,false);}}>Приостановить публикации</Action>}{connection.actions.includes('release') && release && <Action secondary disabled={busy} onClick={()=>setReleaseId(account.id)}>Снять резервирование</Action>}</>}
            </Card>;
        })}</div>
        <Card title={<><ShieldCheck size={19}/> Безопасное подключение</>} className="connection-info"><p>Lentaro не запрашивает пароль VK. Разрешения подтверждаются на странице VK ID. Отключение VK удаляет его подключение из Lentaro.</p></Card>
        <AlertDialog open={!!releaseId} onOpenChange={open=>{if(!open)setReleaseId(null);}}><AlertDialogContent><AlertDialogTitle>Снять резервирование канала?</AlertDialogTitle><AlertDialogDescription>Черновики, медиа и история сохранятся. Подключение будет выключено, резервирование канала снято, если нет нерешённых публикаций. Автоматической передачи канала другому аккаунту не будет.</AlertDialogDescription><AlertDialogFooter><AlertDialogCancel>Оставить подключение</AlertDialogCancel><AlertDialogAction disabled={!releaseId || !!accountBusy[releaseId]} onClick={()=>{const id=releaseId;setReleaseId(null);if(id && release)void release(id);}}>Снять резервирование</AlertDialogAction></AlertDialogFooter></AlertDialogContent></AlertDialog></>;
}
export function Settings({ name, saveName, accounts, toggle, connect, disconnect, release, accountBusy, logout, signingOut, showBilling, showAdmin }: {
    name: string;
    saveName: (name: string) => void | Promise<void>;
    accounts: SocialAccountDto[];
    toggle: (id: string, value: boolean) => void | Promise<void>;
    connect: (id: string, destinationId: string, consent?: 'video') => Promise<void>;
    disconnect?: (id: string) => Promise<void>;
    release?: (id:string)=>Promise<void>;
    accountBusy?: Record<string,boolean>;
    logout?: () => Promise<void>;
    signingOut?: boolean;
    showBilling?: boolean;
    showAdmin?: boolean;
}) {
    const [value, setValue] = useState(name);
    const [saving, setSaving] = useState(false);
    const changed = value.trim() !== name;
    const save = async () => {
        if (saving || signingOut || !changed) return;
        if (!value.trim()) return toast.error('Укажи имя.');
        setSaving(true);
        try {
            await saveName(value.trim());
            setValue(value.trim());
        } finally { setSaving(false); }
    };
    return <>
        <div className="page-heading">
            <h1>Настройки</h1>
            {logout && <Action className="profile-logout" secondary disabled={signingOut || saving} onClick={() => { void logout(); }}>{signingOut ? 'Выходим…' : 'Выйти'}</Action>}
        </div>
        <div className="settings-layout">
            <Card title={<><User size={18}/> Личный профиль</>}>
                <label className="field-label" htmlFor="profile-name">Как к тебе обращаться</label>
                <input className="form-input" id="profile-name" value={value} disabled={saving || signingOut}
                    onChange={e => setValue(e.target.value)} maxLength={40} placeholder="Твоё имя"
                    onKeyDown={e => {
                        if (e.nativeEvent.isComposing) return;
                        if (e.key === 'Enter') void save();
                        if (e.key === 'Escape') setValue(name);
                    }}/>
                <p className="mini-note">Это имя видно в меню профиля.</p>
                {showBilling && <a className="profile-billing" href="/billing">Подписка и срок доступа <span aria-hidden="true">→</span></a>}
                {changed && <div className="profile-actions">
                    <Action disabled={saving || signingOut} onClick={() => void save()}>{saving ? 'Сохраняем…' : 'Сохранить'}</Action>
                    <Action secondary disabled={saving || signingOut} onClick={() => setValue(name)}>Отменить</Action>
                </div>}
            </Card>
            <Card title={<><Clock size={18}/> Публикации</>}>
                <div className="setting-row"><span>Часовой пояс</span><b>Москва · UTC+3</b></div>
                <div className="setting-row"><span>Язык интерфейса</span><b>Русский</b></div><div className="setting-row"><span>Формат времени</span><b>24 часа</b></div>

            </Card>
        </div>
        <details className="pilot-guide">
            <summary>Как подготовить первую публикацию</summary>
            <ol>
                <li>Открой <a href="#connections">Соцсети</a> и выбери площадку. Подтверди подключение, вернись в этот браузер и проверь название канала или сообщества. Включи публикации для него.</li>
                <li>Для Telegram и MAX открой <a href="#feed">Готовые посты</a>. Проверь текст, картинку, площадки и время по Москве. Нажми «В календарь» или смахни вправо, чтобы одобрить пост. Смахни влево для архива или нажми «Позже», чтобы отложить решение.</li>
                <li>Открой <a href="#calendar">Календарь</a> и выбери пост. До отправки можно изменить текст и время или снять пост с расписания. Повтори выбор для остальных дней недели. После отправки проверь результат отдельно для каждой сети.</li>
            </ol>
            <p><b>Если подключён только VK.</b> В ленте «Готовые посты» выбор добавляет в календарь только Telegram или MAX. Для VK открой <a href="#content">Мои материалы</a> → «Заготовки» → «Общие». Если заготовка доступна и у тебя есть право записи, нажми «Добавить себе». В разделе «Мои» выбери копию и нажми «В календарь»: откроется редактор, отправки пока нет. Сними выбор с Telegram, выбери своё сообщество VK и проверь текст и вложения. Для VK подходят текст и фотографии JPEG/PNG, не видео. Только затем выбирай время.</p>
            {showBilling && <p><a href="/billing">Подписка</a> показывает срок доступа и историю оплат. В тестовом режиме не вводи реальные платёжные данные. Если деньги списались, а доступ не появился, сохрани номер счёта и не плати повторно.</p>}
            <p><strong>Если статус отправки неясен,</strong> проверь сам канал и не отправляй пост повторно до выяснения результата.</p>
            <p>Если нужна помощь, сообщи администратору площадку, время по Москве и текст ошибки. Не передавай пароль, коды входа, ссылки подтверждения или ключи бота.</p>
        </details>
        <details className="settings-socials">
            <summary>Социальные сети <span>Подключено каналов · {accounts.filter(isSocialAccountConnected).length} из {accounts.length}</span></summary>
            <SocialAccounts embedded showAdmin={showAdmin} accounts={accounts} toggle={toggle} connect={connect} disconnect={disconnect} release={release} accountBusy={accountBusy}/></details></>; }
