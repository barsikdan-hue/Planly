'use client';
import { useId, useState, useRef, useEffect, type Dispatch, type SetStateAction } from 'react';
import { ImageIcon, Video, Plus, Send, Bookmark, X, Eye, Heart, MessageCircle, Upload, Check, Hash, Copy } from 'lucide-react';
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Checkbox } from '@/components/ui/checkbox';
import { Dialog, DialogContent, DialogTitle, DialogDescription } from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { toast } from 'sonner';
import { Card, SocialIcon, Action, Empty } from './common';
import { networkNames, hasMixedSchedule, moscowParts, type Post, type Network, type Media, type Status, validatePost, validateDatedDraft, isDatedDraft } from '@/lib/planner';
import { orderedPostMedia } from '@/lib/post-media';
import type { EditorUiIntent } from '@/lib/client/editor-recovery';
import { isSocialAccountUsable, toDbProvider, type SocialAccountDto } from '@/lib/contracts/planner';
import { validatePublicationContent } from '@/lib/publication-content';
import { deriveVkVideoTitle } from '@/lib/vk-video-title';
import { composerVkVideo, type VkVideoAction } from '@/lib/client/vk-video-editor';
export type ComposerUploadControl = {
    busy: boolean;
    addFiles: (files: FileList | File[]) => Promise<void>;
};
export type ComposerProps = {
    draft: Post;
    publishMode?: EditorUiIntent['publishMode'];
    onPublishModeChange?: (mode: EditorUiIntent['publishMode']) => void;
    setDraft: Dispatch<SetStateAction<Post>>;
    media: Media[];
    upload: (files: FileList | File[]) => Promise<Media[]>;
    uploadControl?: ComposerUploadControl;
    save: (post: Post, status: Status, vkVideoAction?: VkVideoAction) => void;
    accounts: Record<Network, boolean>;
    previewAccounts?: SocialAccountDto[];
    vkAccount?: SocialAccountDto;
    publishNow: (post: Post, vkVideoAction?: VkVideoAction) => void;
    saving?: boolean;
    quick?: boolean;
    calendar?: boolean;
    expand?: () => void;
    editBlockedReason?: string | null;
    duplicatePost?: (post: Post) => void;
};
export function Composer({ draft, publishMode: controlledMode, onPublishModeChange, setDraft, media, upload, uploadControl, save, publishNow, accounts, previewAccounts, vkAccount, saving = false, quick = false, calendar = false, expand, editBlockedReason, duplicatePost }: ComposerProps) {
    const uid = useId();
    const [preview, setPreview] = useState<Network>('telegram');
    const destination = previewAccounts?.find(account => account.provider === preview);
    const previewLabel = !draft.networks.includes(preview) ? 'Канал не выбран'
        : !accounts[preview] ? 'Канал недоступен'
        : destination?.displayName?.trim() || networkNames[preview];
    const [variant, setVariant] = useState<Network | 'common'>('common');
    const [picker, setPicker] = useState(false);
    type PendingSend = { post: Post; destinationKey: string };
    const [confirming, setConfirming] = useState<PendingSend | null>(null);
    const pendingSend = useRef<PendingSend | null>(null);
    const destinations = draft.networks.map(network => {
        const matches = previewAccounts?.filter(a => a.provider === network && isSocialAccountUsable(a)) ?? [];
        const account = matches.length === 1 ? matches[0] : undefined;
        const id = account?.providerAccountId?.trim() || '';
        return { network, id, revision: account?.connection?.bindingRevision, name: account?.displayName?.trim() || id };
    });
    const unresolved = destinations.filter(d => !d.id);
    const cancelSend = () => { pendingSend.current = null; setConfirming(null); };

    const [pendingUploads, setPendingUploads] = useState(0);
    const busy = uploadControl ? uploadControl.busy : pendingUploads > 0;
    const [localPublishMode, setLocalPublishMode] = useState<'now' | 'scheduled'>(() => draft.status === 'scheduled' ? 'scheduled' : 'now');
    const publishMode = controlledMode ?? localPublishMode;
    const setPublishMode = onPublishModeChange ?? setLocalPublishMode;
    const attached = orderedPostMedia(draft.mediaIds, media);
    // Use the same publication validator as the server for known editor metadata.
    // If selected media has not loaded at all, do not misclassify it as an
    // empty/text-only post. Missing metadata and dimensions remain server-checked.
    const knownMedia = attached.map(item => ({ mimeType: item.type, byteSize: item.size }));
    const vkDestination = previewAccounts?.filter(account => account.provider === 'vk' && isSocialAccountUsable(account)) ?? [];
    const videoAccount = vkDestination.length === 1 ? vkDestination[0] : undefined;
    const vkVideo = composerVkVideo(draft, attached, videoAccount);
    const vkVideoSelected = vkVideo.selected;
    const vkVideoAction = vkVideo.action;
    const vkTitle = deriveVkVideoTitle(draft.title, draft.overrides.vk ?? draft.text.trim());
    const destinationKey = JSON.stringify({ destinations, vkVideoAction, vkTitle });
    const canPreflight = attached.length > 0 || (!draft.mediaIds.length && (!!draft.text.trim() || draft.networks.some(network => !!draft.overrides[network]?.trim())));
    const contentIssues = draft.networks.flatMap(network => {
        if (network === 'vk' && vkVideoSelected) return vkVideo.issue ? [{ network, ...vkVideo.issue }] : [];
        if (!canPreflight) return [];
        const issue = validatePublicationContent(toDbProvider(network), draft.overrides[network] ?? draft.text.trim(), knownMedia);
        return issue ? [{ network, ...issue }] : [];
    });
    const contentBlocked = contentIssues.length > 0;
    const cannotSchedule = busy || saving || contentBlocked || draft.planOnly===true;
    const cannotSend = cannotSchedule || !draft.networks.length || draft.networks.some(network => !accounts[network]);
    const requestSend = () => {
        if (cannotSend) return;
        pendingSend.current = { post: draft, destinationKey };
        setConfirming(pendingSend.current);
    };
    const confirmSend = () => {
        const pending = pendingSend.current;
        cancelSend();
        if (pending?.post === draft && pending.destinationKey === destinationKey && !cannotSend && !unresolved.length) publishNow(draft, vkVideoAction);
    };
    const input = useRef<HTMLInputElement>(null);
    const mounted = useRef(true);
    useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
    const patch = (p: Partial<Post>) => setDraft(current => ({ ...current, ...p }));
    const blockedReason = draft.id ? (editBlockedReason === undefined ? draft.editBlockedReason : editBlockedReason) : null;
    if (blockedReason) return <Card title="Просмотр поста" className="readonly-composer">
        <p className="mini-note" role="status">{blockedReason}</p>
        <h3>Текущий текст в редакторе</h3>
        <p className="detail-text">{draft.text}</p>
        {draft.networks.filter(network => draft.overrides[network] !== undefined).map(network => <div key={network}>
            <h3>{networkNames[network]}</h3><p className="detail-text">{draft.overrides[network]}</p>
        </div>)}
        {attached.length > 0 && <div className="attached-media">{attached.map(item => <div key={item.id}>
            {item.type.startsWith('video/') ? <video src={item.url} controls/> : <img src={item.url} alt={item.name}/>}
        </div>)}</div>}
        <p className="mini-note">Изменения можно перенести в отдельный черновик. Оригинал останется без изменений.</p>
        {duplicatePost && <Action secondary onClick={() => duplicatePost(draft)}><Copy size={16}/>Дублировать в черновик</Action>}
    </Card>;
    const changeText = (text: string) => variant === 'common' ? patch({ text }) : patch({ overrides: { ...draft.overrides, [variant]: text } });
    const addFiles = async (files: FileList | File[]) => {
        if (uploadControl) { await uploadControl.addFiles(files); return; }
        setPendingUploads(current => current + 1); try {
        const added = await upload(files);
        if (mounted.current) setDraft(current => ({ ...current, mediaIds: [...current.mediaIds, ...added.map(m => m.id)] }));
    }
    finally {
        if (mounted.current) setPendingUploads(current => current - 1);
    } };
    const datedDraft = isDatedDraft(draft);
    const canSaveDatedDraft = !draft.planOnly&&(!draft.id||draft.status==='draft');
    const submitDatedDraft = () => {
        if(!canSaveDatedDraft || busy || saving || contentBlocked)return;
        const error=validateDatedDraft(draft);
        if(error){toast.error(error);return;}
        save({...draft,draftCalendarDate:true},'draft');
    };
    const datedDraftAction = canSaveDatedDraft && <><Action secondary onClick={submitDatedDraft} disabled={busy || saving || contentBlocked}><Bookmark size={16}/>Сохранить черновик с датой</Action><p className="mini-note">Будет в календаре, но автоматически не отправится. Для отправки выбери «Запланировать» отдельно.</p></>;
    const submit = (status: Status) => {
        if (status === 'scheduled' && contentBlocked) {
            toast.error(contentIssues[0]?.message ?? 'VK: видео пока не поддерживается.');
            return;
        }
        const error = validatePost(draft, status);
        if (error) { toast.error(error); return; }
        save(draft, status, status === 'scheduled' ? vkVideoAction : undefined);
    };
    const editor = <><label className="sr-only" htmlFor={quick ? 'quick-text' : 'post-text'}>Текст публикации</label><textarea id={quick ? 'quick-text' : 'post-text'} placeholder="О чём расскажем сегодня?" disabled={saving} value={variant === 'common' ? draft.text : (draft.overrides[variant] ?? draft.text)} onChange={e => changeText(e.target.value)} className={quick ? 'quick-text' : 'editor-text'} maxLength={20000}/><div className="editor-toolbar"><div><Button variant="ghost" size="icon" aria-label="Добавить фото" title="Добавить фото" onClick={() => input.current?.click()}><ImageIcon size={19}/></Button><Button variant="ghost" size="icon" aria-label="Добавить видео" title="Добавить видео" onClick={() => input.current?.click()}><Video size={19}/></Button><Button variant="ghost" size="icon" aria-label="Добавить хештег" title="Добавить хештег" onClick={() => changeText(`${variant === 'common' ? draft.text : (draft.overrides[variant] ?? draft.text)}\n#недвижимость #сочи`)}><Hash size={18}/></Button><span className="toolbar-divider"/></div><span className="char-count">{(variant === 'common' ? draft.text : (draft.overrides[variant] ?? draft.text)).length} символов</span></div></>;
    const targets = <>
        <div className="network-choices">{(Object.keys(networkNames) as Network[]).map(n => <label className={`network-choice ${draft.networks.includes(n) ? 'selected' : ''}`} key={n}><Checkbox checked={draft.networks.includes(n)} onCheckedChange={checked => { if (!checked && variant === n)
            setVariant('common'); patch({ networks: checked ? [...new Set([...draft.networks, n])] : draft.networks.filter(x => x !== n) }); }} aria-label={networkNames[n]}/><span aria-hidden="true"><SocialIcon network={n} small/></span>{!quick && n !== 'vk' && networkNames[n]}</label>)}</div>
        {draft.networks.includes('vk') && <p className="mini-note">
            {accounts.vk && vkAccount?.providerAccountId
                ? <>Сообщество VK · {vkAccount.displayName} · ID {vkAccount.providerAccountId.replace(/^-/, '')}</>
                : 'Подключи сообщество VK в разделе «Соцсети», чтобы запланировать отправку.'}
        </p>}
        <p className="mini-note composer-format-note">Публикация: Telegram/MAX — JPG, PNG, MP4; VK — JPG, PNG{videoAccount?.vkVideoWallAvailable === true ? ', один MP4 до 20 МБ' : ' (без видео)'}. WebP/WebM — только хранение.</p>
        {vkVideoAction && <div className="mini-note" data-vk-video-action="VIDEO_AND_WALL"><strong>Название видео VK: {vkTitle}</strong><p>Видео будет загружено в видеозаписи сообщества и опубликовано на стене VK. Это один запрос; дождись подтверждения записи, не отправляй повторно.</p></div>}
        {contentBlocked && <div className="composer-content-warning" role="status" data-publication-preflight="blocked">
            <strong>Этот вариант пока нельзя запланировать или отправить.</strong>
            {!!contentIssues.length && <ul>{contentIssues.map(issue => <li key={issue.network}>{issue.message}</li>)}</ul>}
            <p>Выбранные площадки не изменены. Исправь текст или файлы либо сам измени выбор площадок. Черновик можно сохранить в редакторе.</p>
        </div>}
    </>;
    const splitSchedule = !!draft.id && hasMixedSchedule(draft);
    const keepSplitSchedule = splitSchedule && !draft.scheduleOverride;
    const changeTiming = (field: 'date' | 'time', value: string) => {
        if (keepSplitSchedule || value === draft[field]) return;
        // Calendar date/time are visible even when the shared editor is in Now mode.
        // An actual timing change explicitly selects scheduling; preserve this intent
        // in the existing owner-bound editor state before expanding the full editor.
        if (calendar) setPublishMode('scheduled');
        patch({ [field]: value });
    };
    const timing = <>{splitSchedule && <div className="mini-note" role="status">
        <p>{draft.scheduleOverride ? 'Выбран режим единого времени.' : 'У площадок разное расписание. Сохранение текста и медиа не изменит время публикаций и не повторит неудачную отправку.'}</p>
        <ul>{draft.scheduleBaseline?.filter(target => draft.networks.includes(target.provider)).map(target => <li key={target.provider}>{networkNames[target.provider]}: {target.scheduledAt ? new Date(target.scheduledAt).toLocaleString('ru-RU', { timeZone: 'Europe/Moscow' }) + ' МСК' : 'не запланирована'}</li>)}</ul>
        <Button type="button" variant="outline" disabled={saving} onClick={() => {
            if (draft.scheduleOverride) {
                const original = moscowParts(draft.scheduleBaseline?.find(target => target.scheduledAt)?.scheduledAt);
                patch({ ...(original ?? {}), scheduleOverride: undefined });
            } else patch({ scheduleOverride: true });
        }}>{draft.scheduleOverride ? 'Оставить исходное расписание' : 'Назначить единое время'}</Button>
        {draft.scheduleOverride && <p>При сохранении выбранные площадки, включая незапланированные, получат указанное ниже время.</p>}
    </div>}<div className="date-inputs"><label><span className="sr-only">Дата публикации</span><input aria-label="Дата публикации" type="date" disabled={keepSplitSchedule || saving || draft.planOnly===true} value={draft.date} onChange={e => changeTiming('date', e.target.value)}/></label><label><span className="sr-only">Время публикации МСК</span><input aria-label="Время публикации МСК" type="time" disabled={keepSplitSchedule || saving || draft.planOnly===true} value={draft.time} onChange={e => changeTiming('time', e.target.value)}/></label></div></>;
    const calendarEditor = calendar && <div className="calendar-compose">{draft.planOnly&&<p className="mini-note" role="status">Черновик с датой · без отправки. Для настоящей публикации создай отдельный пост.</p>}
        <label className="field-label" htmlFor="post-text">Текст публикации</label>
        <div className="calendar-text-box">{editor}</div>
        {draft.networks.some(n => draft.overrides[n] !== undefined) && <p className="mini-note">Для площадок есть отдельные тексты. Проверить и изменить их можно в полном редакторе.</p>}
        {attached.length > 0 && <div className="calendar-attachments">{attached.map(m => <div key={m.id}>
            {m.type.startsWith('video/') ? <video src={m.url} controls preload="metadata"/> : <img src={m.url} alt={m.name}/>}
            <button type="button" onClick={() => patch({ mediaIds: draft.mediaIds.filter(id => id !== m.id) })} aria-label={`Убрать ${m.name}`}><X size={15}/></button>
        </div>)}</div>}
        <Button type="button" variant="outline" className="calendar-media-pick" onClick={() => setPicker(true)}><ImageIcon size={16}/>Из медиатеки</Button>
        <fieldset><legend>Площадки</legend>{targets}</fieldset>
        <fieldset><legend>Дата и время · МСК</legend>{timing}</fieldset>
        <div className="calendar-compose-actions">
            <Action onClick={() => submit('scheduled')} disabled={cannotSchedule}><Send size={16}/>Запланировать</Action>
            {datedDraftAction}
            <Action secondary onClick={() => submit('draft')} disabled={busy || saving}><Bookmark size={16}/>{draft.id && (draft.status === 'scheduled' || draft.status === 'held') ? 'Снять с расписания и сохранить черновик' : datedDraft ? 'Убрать дату и сохранить черновик' : 'Сохранить черновик'}</Action>
            <Button type="button" variant="ghost" onClick={requestSend} disabled={cannotSend}>Опубликовать сейчас</Button>
        </div>
        {expand && <Button type="button" variant="ghost" onClick={expand}>Полный редактор</Button>}
    </div>;
    return <><Dialog open={!!confirming} onOpenChange={open => { if (!open) cancelSend(); }}>
        <DialogContent><DialogTitle>Отправить пост сейчас?</DialogTitle>
            <DialogDescription>{contentBlocked ? 'Текущий вариант несовместим с выбранными площадками. Закрой окно и проверь публикацию. Этот запрос не отправлен.' : unresolved.length ? 'Не удалось подтвердить, куда отправится пост: ' + unresolved.map(d => networkNames[d.network]).join(', ') + '. Проверьте подключение в разделе «Мои соцсети». Ничего не отправлено.' : 'Пост будет передан в очередь на публикацию: ' + destinations.map(d => networkNames[d.network] + ': ' + (d.name === d.id ? d.id : d.name + ' (' + d.id + ')')).join('; ') + '.'}{vkVideoAction && !contentBlocked && !unresolved.length && ' Видео «' + vkTitle + '» будет загружено в видеозаписи сообщества и опубликовано на стене VK. Подтверждение записи требуется отдельно от загрузки.'}</DialogDescription>
            <Button type="button" variant="outline" onClick={cancelSend}>Отмена</Button>
            <Button type="button" onClick={confirmSend} disabled={cannotSend || !!unresolved.length || confirming?.post !== draft || confirming?.destinationKey !== destinationKey}>Отправить сейчас</Button>
        </DialogContent></Dialog><input ref={input} type="file" accept="image/jpeg,image/png,image/webp,video/mp4,video/webm" multiple hidden onChange={e => { if (e.target.files)
        void addFiles(e.target.files); e.target.value = ''; }}/>{calendar ? calendarEditor : quick ? <Card title={<><span className="title-icon"><FilePen /></span>Быстрое создание поста</>} action={<Button variant="ghost" className="text-link" onClick={expand}>Открыть редактор</Button>} className="quick-create"><div className="quick-layout"><div className="quick-editor">{editor}{attached.length > 0 && <div className="attachment-chips">{attached.map(m => <span key={m.id}>{m.name}<button aria-label={`Убрать ${m.name}`} onClick={() => patch({ mediaIds: draft.mediaIds.filter(id => id !== m.id) })}><X size={12}/></button></span>)}</div>}</div><div className="quick-controls"><label className="field-label">Куда публикуем</label>{targets}{timing}{datedDraftAction}<Action onClick={() => submit('scheduled')} disabled={cannotSchedule}><Send size={16}/>Запланировать</Action><Action secondary onClick={requestSend} disabled={cannotSend}>Опубликовать сейчас</Action><span className="mini-note">Московское время · публикацию выполнит серверный планировщик</span></div></div></Card> : <div className="composer-layout"><div className="compose-main"><Card title="Текст публикации" action={<span className="subtle-label">Один пост — несколько площадок</span>}><Tabs value={variant} onValueChange={v => setVariant(v as Network | 'common')}><TabsList aria-label="Текст для соцсети" className="text-tabs"><TabsTrigger value="common" aria-controls={uid + "-text"} id={uid + "-text-" + "common"}>Общий текст</TabsTrigger>{draft.networks.map(n => <TabsTrigger key={n} value={n} aria-controls={uid + "-text"} id={uid + "-text-" + n}>{networkNames[n]}</TabsTrigger>)}</TabsList></Tabs><div role="tabpanel" tabIndex={0} id={uid + "-text"} aria-labelledby={uid + "-text-" + variant} className="editor-box">{editor}</div></Card><Card title="Медиа" action={<span className="subtle-label">Фото и видео</span>}><div className="media-drop" onDragOver={e => e.preventDefault()} onDrop={e => { e.preventDefault(); void addFiles(e.dataTransfer.files); }}><Upload size={24}/><p>Перетащи файлы сюда или <button className="inline-link" onClick={() => input.current?.click()}>выбери на компьютере</button></p><small>Для медиатеки: JPG, PNG, WebP, MP4, WebM · до 20 МБ на файл. Форматы публикации указаны у площадок ниже.</small></div>{attached.length > 0 && <div className="attached-media">{attached.map(m => <div key={m.id}>{m.type.startsWith('video/') ? <video src={m.url} muted/> : <img src={m.url} alt={m.name}/>}<button onClick={() => patch({ mediaIds: draft.mediaIds.filter(id => id !== m.id) })} aria-label={`Убрать ${m.name}`}><X size={14}/></button></div>)}</div>}<Button variant="ghost" className="text-link" onClick={() => setPicker(true)}><Plus size={15}/>Из медиатеки</Button></Card><Card title="Публикация"><label className="field-label">Выбери соцсети</label>{targets}<label className="field-label">Когда публикуем</label><Tabs value={publishMode} onValueChange={value => setPublishMode(value as 'now' | 'scheduled')} className="when-line"><TabsList aria-label="Когда публиковать"><TabsTrigger value="now" aria-controls={uid + "-time"} id={uid + "-time-" + "now"}>Сейчас</TabsTrigger><TabsTrigger value="scheduled" aria-controls={uid + "-time"} id={uid + "-time-" + "scheduled"}>Запланировать</TabsTrigger></TabsList></Tabs><div role="tabpanel" tabIndex={0} id={uid + "-time"} aria-labelledby={uid + "-time-" + publishMode}>{publishMode === 'scheduled' ? <>{timing}<p className="mini-note">Московское время · UTC+3. «Запланировать» передаст пост серверному планировщику.</p>{datedDraftAction}</> : <p className="mini-note">Публикация начнётся после подтверждения.</p>}</div><div className="composer-actions"><Action secondary onClick={() => submit('draft')} disabled={busy || saving}><Bookmark size={16}/>{draft.id && (draft.status === 'scheduled' || draft.status === 'held') ? 'Снять с расписания и сохранить черновик' : datedDraft ? 'Убрать дату и сохранить черновик' : 'Сохранить черновик'}</Action>{draft.planOnly&&<p className="mini-note" role="status">Черновик с датой · без отправки. Для настоящей публикации создай отдельный пост.</p>}{publishMode === 'scheduled' ? <Action onClick={() => submit('scheduled')} disabled={cannotSchedule}><Send size={16}/>Запланировать</Action> : <Action onClick={requestSend} disabled={cannotSend}><Send size={16}/>Опубликовать сейчас</Action>}</div></Card></div><aside className="preview-column"><div className="preview-heading"><Eye size={18}/><h2>Предпросмотр</h2><span>В реальном времени</span></div><Tabs value={preview} onValueChange={v => setPreview(v as Network)}><TabsList aria-label="Предпросмотр публикации" className="preview-tabs">{(Object.keys(networkNames) as Network[]).map(n => <TabsTrigger value={n} key={n} aria-controls={uid + "-preview"} id={uid + "-preview-" + n}>{networkNames[n]}</TabsTrigger>)}</TabsList></Tabs><div role="tabpanel" tabIndex={0} id={uid + "-preview"} aria-labelledby={uid + "-preview-" + preview} className={`social-preview ${preview}`}><div className="preview-account"><span className="account-avatar" aria-hidden="true">{previewLabel.slice(0, 1)}</span><div><strong>{previewLabel}</strong><small>{networkNames[preview]}</small></div><SocialIcon network={preview} small/></div><div className="preview-text">{draft.overrides[preview] ?? draft.text ?? ''}{!(draft.overrides[preview] ?? draft.text) && <span className="muted">Здесь появится твой пост…</span>}</div>{attached.map(m => m.type.startsWith('video/') ? <video key={m.id} controls src={m.url} className="preview-media"/> : <img key={m.id} src={m.url} alt={m.name} className="preview-media"/>)}<div className="preview-reactions"><span><Heart size={16}/> —</span><span><MessageCircle size={16}/> —</span><span><Eye size={16}/> —</span><small>{publishMode === 'scheduled' && draft.date && draft.time ? draft.time + ' МСК' : null}</small></div></div>{preview === 'vk' && attached.some(item => item.type.startsWith('video/')) && <p className="mini-note composer-format-note">{vkVideoAction ? 'Название видео: ' + vkTitle + '. Видимость записи на стене подтвердит VK.' : 'Это только предпросмотр: для этого варианта отправка видео в VK недоступна.'}</p>}<div className="preview-note"><Check size={17}/><p>Проверь текст и медиа перед публикацией. Вид поста на площадке может отличаться.</p></div></aside></div>}<Dialog open={picker} onOpenChange={setPicker}><DialogContent><DialogTitle>Выбрать из медиатеки</DialogTitle><DialogDescription>Добавь фото или видео к публикации.</DialogDescription>{media.length ? <div className="media-picker-grid">{media.map(m => <button className={draft.mediaIds.includes(m.id) ? 'active' : ''} key={m.id} onClick={() => patch({ mediaIds: draft.mediaIds.includes(m.id) ? draft.mediaIds.filter(id => id !== m.id) : [...draft.mediaIds, m.id] })}>{m.type.startsWith('video/') ? <video src={m.url} muted/> : <img src={m.url} alt={m.name}/>}<span>{m.name}</span>{draft.mediaIds.includes(m.id) && <Check size={18}/>}</button>)}</div> : <Empty title="Медиатека пока пуста" description="Загрузи первый файл с компьютера."/>}<Action onClick={() => setPicker(false)}>Готово</Action></DialogContent></Dialog></>;
}
function FilePen() { return <Bookmark size={17}/>; }
