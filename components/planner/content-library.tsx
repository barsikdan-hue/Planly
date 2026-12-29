'use client';
import { useEffect, useRef, useState, type ReactNode, type Dispatch, type SetStateAction } from 'react';
import { Plus, Search, Upload, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { AlertDialog, AlertDialogContent, AlertDialogTitle, AlertDialogDescription, AlertDialogFooter, AlertDialogCancel } from '@/components/ui/alert-dialog';
import { Card, Empty } from './common';
import { orderedPostMedia } from '@/lib/post-media';
import type { Media, Post } from '@/lib/planner';
import type { CreateLibraryItemInput, LibraryItemDto } from '@/lib/contracts/library';
import type { LibraryEditorFields } from '@/lib/client/library-editor-recovery';
import { CatalogExpiryControl, SharedLibrary, useLibrarySharing } from './shared-library';

type EditableContent = CreateLibraryItemInput & { status?: 'READY' | 'ARCHIVED' };
type Editor = { id?: string; title: string; text: string; mediaIds: string[]; status: 'READY' | 'ARCHIVED' };
export type LibraryEditorControl = {
    editor: LibraryEditorFields | null; busy: boolean; error: string | null; notice: string | null; blockedReason: string | null;
    onChange: Dispatch<SetStateAction<LibraryEditorFields | null>>;
    onError: (message: string | null) => void;
    save: (fields: LibraryEditorFields) => Promise<void>;
    upload: (files: FileList | File[]) => Promise<void>;
    cancel: () => void;
};
const statuses = { READY: 'Готово', USED: 'Использовано', ARCHIVED: 'В архиве' };
const titleFor = (item: LibraryItemDto) => item.title || item.text.split('\n')[0] || 'Без названия';
const itemContent = (item: LibraryItemDto): EditableContent => ({ title: item.title, text: item.text, mediaIds: [...item.mediaIds], status: item.status === 'ARCHIVED' ? 'ARCHIVED' : 'READY' });
const message = (error: unknown) => error instanceof Error ? error.message : 'Не удалось обновить библиотеку. Попробуй снова.';

function MediaPreview({ item }: { item: Media }) {
    return item.type.startsWith('video/') ? <video src={item.url} controls aria-label={item.name}/> : <img src={item.url} alt={item.name}/>;
}

export function ContentLibrary({ items, media, posts, activeTab, onTabChange, upload, saveItem, deleteItem, createPublication, openPublication, startReview, startScheduling, editorControl, children, ownerId, onSharedCopied, batchControl, openMedia }: {
    ownerId?: string;
    batchControl?: ReactNode;
    openMedia?: () => void;
    onSharedCopied?: (items: LibraryItemDto[]) => Promise<void>;
    items: LibraryItemDto[];
    media: Media[];
    posts: Pick<Post, 'id'>[];
    activeTab?: 'prepared' | 'publications';
    onTabChange?: (tab: 'prepared' | 'publications') => void;
    upload: (files: FileList | File[]) => Promise<Media[]>;
    saveItem: (input: EditableContent, id?: string) => Promise<void | LibraryItemDto>;
    deleteItem: (id: string) => Promise<void>;
    createPublication: (item: LibraryItemDto) => void;
    openPublication: (id: string) => void;
    startReview?: () => void;
    startScheduling?: () => void;
    editorControl?: LibraryEditorControl;
    children: ReactNode;
}) {
    const [localTab, setLocalTab] = useState<'prepared' | 'publications'>('prepared');
    const [scope, setScope] = useState<'mine' | 'shared'>('mine');
    const sharing = useLibrarySharing();
    const tab = activeTab ?? localTab;
    const setTab = onTabChange ?? setLocalTab;
    const [filter, setFilter] = useState('all');
    const [query, setQuery] = useState('');
    const [localEditor, setLocalEditor] = useState<Editor | null>(null);
    const [localError, setLocalError] = useState<string | null>(null);
    const [localBusy, setLocalBusy] = useState(false);
    const editor = editorControl ? editorControl.editor : localEditor;
    const error = editorControl?.error ?? localError;
    const busy = localBusy || !!editorControl?.busy;
    const setError = editorControl?.onError ?? setLocalError;
    const setEditor: Dispatch<SetStateAction<LibraryEditorFields | null>> = editorControl?.onChange ?? (update => {
        setLocalEditor(current => {
            const next = typeof update === 'function' ? update(current) : update;
            return next && { ...next, status: current?.status ?? 'READY' };
        });
    });
    const [selectedId, setSelectedId] = useState<string>();
    const [deleting, setDeleting] = useState<LibraryItemDto | null>(null);
    const input = useRef<HTMLInputElement>(null);
    const lock = useRef(false);
    const mounted = useRef(true);
    useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
    const perform = async (action: () => Promise<unknown>) => {
        if (lock.current) return;
        lock.current = true; setLocalBusy(true); setError(null);
        try { await action(); }
        catch (failure) { if (mounted.current) setError(message(failure)); }
        finally { lock.current = false; if (mounted.current) setLocalBusy(false); }
    };
    const edit = (item?: LibraryItemDto) => {
        setError(null);
        if (editorControl) { editorControl.onChange(item ? { id: item.id, title: item.title ?? '', text: item.text, mediaIds: [...item.mediaIds] }
            : { title: '', text: '', mediaIds: [] }); return; }
        setLocalEditor(item ? { id: item.id, title: item.title ?? '', text: item.text, mediaIds: [...item.mediaIds], status: item.status === 'ARCHIVED' ? 'ARCHIVED' : 'READY' }
            : { title: '', text: '', mediaIds: [], status: 'READY' });
    };
    const submit = async () => {
        if (!editor) return;
        if (editorControl) { await editorControl.save(editor); return; }
        const title = editor.title.trim(); const text = editor.text.trim();
        if (!text && !editor.mediaIds.length) { setError('Добавь текст заготовки или медиа.'); return; }
        if (title.length > 200 || text.length > 20000 || editor.mediaIds.length > 20) { setError('Максимум: 200 символов в названии, 20 000 в тексте и 20 файлов.'); return; }
        await perform(async () => {
            await saveItem({ title: title || null, text, mediaIds: [...editor.mediaIds], ...(editor.id ? { status: localEditor!.status } : {}) }, editor.id);
            if (mounted.current) setEditor(null);
        });
    };
    const selectMedia = (id: string) => {
        if (!editor || busy) return;
        if (!editor.mediaIds.includes(id) && editor.mediaIds.length >= 20) { setError('К заготовке можно добавить до 20 файлов.'); return; }
        setError(null);
        setEditor(current => current && ({ ...current, mediaIds: current.mediaIds.includes(id) ? current.mediaIds.filter(value => value !== id) : [...current.mediaIds, id] }));
    };
    const addFiles = async (files: FileList | File[]) => {
        if (!editor) return;
        if (editorControl) { await editorControl.upload(files); return; }
        if (editor.mediaIds.length + files.length > 20) { setError('К заготовке можно добавить до 20 файлов.'); return; }
        await perform(async () => {
            const added = await upload(files);
            if (mounted.current) setEditor(current => current && ({ ...current, mediaIds: [...new Set([...current.mediaIds, ...added.map(item => item.id)])].slice(0, 20) }));
        });
    };
    const filtered = items.filter(item => (filter === 'all' || item.status === filter) && [item.title, item.text, ...orderedPostMedia(item.mediaIds, media).map(asset => asset.name)].join(' ').toLowerCase().includes(query.toLowerCase()));
    const selected = filtered.find(item => item.id === selectedId) ?? filtered[0];
    const next = selected && filtered[filtered.indexOf(selected) + 1];
    return <div className="content-library">
        <div className="page-heading library-heading"><h1>Мои материалы</h1>{tab === 'prepared' && scope === 'mine' && !editor && <Button className="action" disabled={busy} onClick={() => edit()}><Plus size={17}/>Новая заготовка</Button>}</div>
        <div className="library-navigation">
            <div className="library-tabs" role="tablist" aria-label="Библиотека" onKeyDown={event => {
                if (busy || !['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
                event.preventDefault();
                const nextTab = event.key === 'Home' ? 'prepared' : event.key === 'End' ? 'publications'
                    : tab === 'prepared' ? 'publications' : 'prepared';
                event.currentTarget.querySelector<HTMLButtonElement>('#' + nextTab + '-tab')?.focus();
                setTab(nextTab);
            }}>
                <Button role="tab" id="prepared-tab" aria-controls={tab + '-panel'} tabIndex={tab === 'prepared' ? 0 : -1} aria-selected={tab === 'prepared'} variant="ghost" disabled={busy} onClick={() => setTab('prepared')}>Заготовки</Button>
                <Button role="tab" id="publications-tab" aria-controls={tab + '-panel'} tabIndex={tab === 'publications' ? 0 : -1} aria-selected={tab === 'publications'} variant="ghost" disabled={busy} onClick={() => setTab('publications')}>Публикации</Button>
            </div>
            {openMedia && <Button variant="ghost" disabled={busy} onClick={openMedia}>Медиа</Button>}
        </div>
        {tab === 'publications' ? <section role="tabpanel" id="publications-panel" aria-labelledby="publications-tab">{children}</section> : <section role="tabpanel" id="prepared-panel" aria-labelledby="prepared-tab">
            {!editor && <div className="library-browser-toolbar">
                <div className="library-scope" role="group" aria-label="Источник заготовок">
                    <Button aria-pressed={scope === 'mine'} variant={scope === 'mine' ? 'secondary' : 'ghost'} disabled={busy} onClick={() => setScope('mine')}>Мои</Button>
                    <Button aria-pressed={scope === 'shared'} variant={scope === 'shared' ? 'secondary' : 'ghost'} disabled={busy} onClick={() => setScope('shared')}>Общие</Button>
                </div>
                {scope === 'mine' && <>
                    <select className="form-input" aria-label="Статус заготовок" value={filter} onChange={event => setFilter(event.target.value as typeof filter)}>
                        <option value="all">Все статусы</option><option value="READY">Готовые</option><option value="USED">Использованные</option><option value="ARCHIVED">Архив</option>
                    </select>
                    <div className="search-field"><Search size={16}/><input aria-label="Поиск заготовок" placeholder="Найти заготовку" value={query} onChange={event => setQuery(event.target.value)}/></div>
                </>}
            </div>}
            {scope === 'mine' && !editor && (startReview || startScheduling || batchControl) && <details className="library-tools">
                <summary>Инструменты планирования</summary>
                {startReview && <Button variant="outline" disabled={busy} onClick={startReview}>Разобрать заготовки</Button>}
                {startScheduling && <Button variant="outline" disabled={busy} onClick={startScheduling}>Распределить по слотам</Button>}
                {batchControl}
            </details>}
            {error && <p className="notice error" role="alert">{error}</p>}
            {editorControl?.notice && <p className="notice" role="status">{editorControl.notice}</p>}
            {editorControl?.blockedReason && <p className="notice error" role="alert">{editorControl.blockedReason}</p>}
            {sharing.error && sharing.admin && <p className="notice error" role="alert">{sharing.error}</p>}
            {scope === 'shared' && !editor ? <SharedLibrary ownerId={ownerId} onCopied={onSharedCopied ?? (async () => {})}/> : editor ? <Card className="library-editor" title={editor.id ? 'Редактировать заготовку' : 'Новая заготовка'}>
                <label htmlFor="library-title">Название <span className="muted">(необязательно)</span></label>
                <input id="library-title" aria-label="Название заготовки" className="form-input" value={editor.title} maxLength={200} disabled={busy} onChange={event => setEditor(current => current && ({ ...current, title: event.target.value }))}/>
                <label htmlFor="library-text">Текст заготовки</label>
                <textarea id="library-text" aria-label="Текст заготовки" className="editor-text" value={editor.text} maxLength={20000} disabled={busy} onChange={event => setEditor(current => current && ({ ...current, text: event.target.value }))}/>
                <div className="row-between"><h3>Медиа · {editor.mediaIds.length} / 20</h3><Button variant="outline" disabled={busy} onClick={() => input.current?.click()}><Upload size={16}/>Загрузить медиа</Button></div>
                <input ref={input} type="file" hidden multiple aria-label="Загрузить медиа заготовки" accept="image/jpeg,image/png,image/webp,video/mp4,video/webm" disabled={busy} onChange={async event => { const files = Array.from(event.target.files ?? []); event.target.value = ''; if (files.length) await addFiles(files); }}/>
                {editor.mediaIds.length > 0 && <div className="attachment-chips">{orderedPostMedia(editor.mediaIds, media).map(asset => <span key={asset.id}>{asset.name}<button disabled={busy} aria-label={`Убрать ${asset.name}`} onClick={() => selectMedia(asset.id)}><X size={13}/></button></span>)}</div>}
                <p className="mini-note">Выбери файлы из медиатеки в нужном порядке или загрузи новые.</p>
                {media.length ? <div className="media-picker-grid library-media-picker">{media.map(asset => <button key={asset.id} className={editor.mediaIds.includes(asset.id) ? 'active' : ''} disabled={busy} aria-pressed={editor.mediaIds.includes(asset.id)} onClick={() => selectMedia(asset.id)}>{asset.type.startsWith('video/') ? <video src={asset.url} muted/> : <img src={asset.url} alt=""/>}<span>{asset.name}</span></button>)}</div> : <p className="mini-note">Медиатека пока пуста.</p>}
                <div className="library-editor-actions"><Button disabled={busy || !!editorControl?.blockedReason} onClick={() => { void submit(); }}>Сохранить</Button><Button disabled={busy} variant="outline" onClick={() => { if (editorControl) editorControl.cancel(); else { setEditor(null); setError(null); } }}>Отмена</Button>{busy && <span role="status">Сохранение / загрузка…</span>}</div>
            </Card> : selected ? <div className="library-browser">
                <ul className="library-item-list" aria-label="Мои заготовки">
                    {filtered.map(item => {
                        const cover = orderedPostMedia(item.mediaIds, media)[0];
                        return <li key={item.id}><button type="button" aria-pressed={item.id === selected.id} onClick={() => setSelectedId(item.id)}>
                            {cover?.type.startsWith('image/') ? <img src={cover.url} alt="" loading="lazy"/> : <span className="library-list-placeholder" aria-hidden="true">{cover ? '▶' : '≡'}</span>}
                            <span><strong>{titleFor(item)}</strong><small>{statuses[item.status]}</small></span>
                        </button></li>;
                    })}
                </ul>
                <article key={selected.id} className="content-card library-card library-selected">
                    {selected.mediaIds.length > 0 && <div className="library-media-preview">{orderedPostMedia(selected.mediaIds, media).map(asset => <MediaPreview key={asset.id} item={asset}/>)}</div>}
                    <div className="content-card-body">
                        <span className={`pill library-status-${selected.status.toLowerCase()}`}>{statuses[selected.status]}</span>
                        <h2>{titleFor(selected)}</h2>
                        <time dateTime={selected.updatedAt}>Обновлено {new Date(selected.updatedAt).toLocaleDateString('ru-RU', { timeZone: 'Europe/Moscow' })}</time>
                        <div className="library-card-actions">
                            {(selected.status === 'READY' || selected.status === 'USED') && <Button disabled={busy} onClick={() => createPublication(selected)}>В календарь</Button>}
                            <Button variant="outline" disabled={!next || busy} onClick={() => next && setSelectedId(next.id)}>Следующая</Button>
                            {selected.status === 'READY' && <Button variant="ghost" disabled={busy} onClick={() => { void perform(() => saveItem({ ...itemContent(selected), status: 'ARCHIVED' }, selected.id)); }}>В архив</Button>}
                            {selected.status === 'ARCHIVED' && <Button variant="outline" disabled={busy} onClick={() => { void perform(() => saveItem({ ...itemContent(selected), status: 'READY' }, selected.id)); }}>Вернуть из архива</Button>}
                            <details className="library-item-more">
                                <summary>Ещё</summary>
                                <div>
                                    <Button variant="ghost" disabled={busy} onClick={() => edit(selected)}>Редактировать</Button>
                                    {selected.status === 'USED' && selected.sourcePostId && posts.some(post => post.id === selected.sourcePostId) && <Button variant="ghost" disabled={busy} onClick={() => openPublication(selected.sourcePostId!)}>Открыть публикацию</Button>}
                                    {sharing.admin && (selected.status === 'READY' || sharing.sourceIds.includes(selected.id)) && <Button variant="ghost" disabled={busy || sharing.busy} onClick={() => sharing.toggle(selected.id)}>{sharing.sourceIds.includes(selected.id) ? 'Убрать из общей библиотеки' : 'Добавить в общую библиотеку'}</Button>}
                                    {sharing.admin && selected.status==='READY' && <CatalogExpiryControl key={`${selected.id}:${sharing.expiryBySource[selected.id]??'none'}`} expiry={sharing.expiryBySource[selected.id]} shared={sharing.sourceIds.includes(selected.id)} disabled={busy||sharing.busy} onSave={expiry=>sharing.saveExpiry(selected.id,expiry)}/>}
                                    <Button variant="ghost" disabled={busy} className="delete-button" onClick={() => { setDeleting(selected); setError(null); }}>Удалить</Button>
                                </div>
                            </details>
                        </div>
                        {selected.text && <p className="library-selected-text">{selected.text}</p>}
                    </div>
                </article>
            </div> : <Card><Empty title="Заготовки не найдены" description={query || filter !== 'all' ? 'Измени запрос или статус.' : 'Создай первую заготовку с текстом или медиа.'}/></Card>}
        </section>}
        {deleting && <AlertDialog open onOpenChange={open => { if (!open && !busy) setDeleting(null); }}><AlertDialogContent><AlertDialogTitle>Удалить заготовку?</AlertDialogTitle><AlertDialogDescription>«{deleting.title || 'Без названия'}» будет удалена. Медиа и созданная публикация останутся.</AlertDialogDescription>{error && <p role="alert">{error}</p>}<AlertDialogFooter><AlertDialogCancel disabled={busy}>Отмена</AlertDialogCancel><Button disabled={busy} className="destructive-action" onClick={() => { void perform(async () => { await deleteItem(deleting.id); if (mounted.current) setDeleting(null); }); }}>Подтвердить удаление</Button></AlertDialogFooter></AlertDialogContent></AlertDialog>}
    </div>;
}
