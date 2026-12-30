'use client';
import { ManualAccessNotice } from './manual-access-notice';
import Link from 'next/link.js';
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type Dispatch, type SetStateAction } from 'react';
import { Home, CalendarDays, Folder, Share2, BarChart3, Settings as SettingsIcon, Search, Bell, ChevronDown, Pencil, Trash2, Clock, Info, Layers, Loader2, Copy, UsersRound } from 'lucide-react';
import { SidebarProvider, Sidebar, SidebarHeader, SidebarContent, SidebarMenu, SidebarMenuItem, SidebarMenuButton, SidebarTrigger, useSidebar } from '@/components/ui/sidebar';
import { Button } from '@/components/ui/button';
import { DropdownMenu, DropdownMenuTrigger, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator } from '@/components/ui/dropdown-menu';
import { Sheet, SheetContent, SheetTitle, SheetDescription } from '@/components/ui/sheet';
import { AlertDialog, AlertDialogContent, AlertDialogTitle, AlertDialogDescription, AlertDialogFooter, AlertDialogCancel, AlertDialogAction } from '@/components/ui/alert-dialog';
import { Toaster } from '@/components/ui/sonner';
import { toast } from 'sonner';
import { Dashboard } from './dashboard';
import { PublicationPreview } from './publication-preview';
import { Composer } from './composer';
import { Calendar } from './calendar';
import { Content, MediaLibrary } from './library';
import { ContentLibrary } from './content-library';
import { SchedulingPlan } from './scheduling-plan';
import { LibraryBatch } from './library-batch';
import { SwipePlanner } from './swipe-planner';
import {SharedFeed} from './shared-feed';
import { submitSwipeApproval, retrySwipeApproval, type SwipeApproval } from '@/lib/client/swipe-planner';
import {readPendingDislike,submitSwipeDislike,retrySwipeDislike,isDecisionResultDeleted,type SwipeDecisionOutcome} from '@/lib/client/swipe-feedback';
import {SwipePreferences} from './swipe-preferences';
import { Settings, SocialAccounts } from './settings';
import { Analytics } from './analytics';
import { ApprovalCancellation } from './approval-cancellation';
import { plannerRoute } from '@/lib/planner-navigation';
import { clearSavedRecovery, editorFields, initialEditorUi, readRecovery, restoreRecovery, sessionRecoveryStorage, shouldReplaceEditor, writeRecovery, type EditorFields, type EditorUiIntent } from '@/lib/client/editor-recovery';
import { libraryRecoveryStorage, libraryEditorFields, readLibraryEditorRecovery, writeLibraryEditorRecovery,
    clearSavedLibraryEditorRecovery, discardLibraryEditorRecovery, restoreLibraryEditorRecovery,
    type LibraryEditorFields, type LibraryEditorSnapshot } from '@/lib/client/library-editor-recovery';
import { completePendingCreation, readPendingCreation, submitPendingCreation, type CreationIntent } from '@/lib/client/pending-creation';
import { composerVkVideo, type VkVideoAction } from '@/lib/client/vk-video-editor';
import { orderedPostMedia } from '@/lib/post-media';
import { readLibraryCreationAttempt, writeLibraryCreationAttempt, clearLibraryCreationAttempt, type LibraryCreationAttempt } from '@/lib/client/library-creation-attempt';
import { canonicalLibraryCreateInput } from '@/lib/contracts/library';
import { SocialIcon, StatusBadge, Action, dateLabel } from './common';
import { blankPost, validatePost, movePost, hasMixedSchedule, networkNames, publicationLabel, isDatedDraft, targetLabel, notificationPosts, fromServerPost, toSavePostInput, toPublishNowInput, hasPendingPublications, type ComposerPostInput, type Post, type Media, type Network, type Status } from '@/lib/planner';
import {isSocialAccountUsable, type SocialAccountDto, type SocialConnectionAction} from '@/lib/contracts/planner';
import {beginSocialConnection, changeSocialConnection, validatedSocialConnectionLaunch} from '@/lib/client/planly-api';
import type { CreateLibraryItemInput, LibraryItemDto } from '@/lib/contracts/library';
import {
    loadPlanner, loadProfile, logoutSession, invalidateClientSessionRequests, cancelPostTargetApproval,
    loadLibraryItems, loadMedia,
    createLibraryItem,
    updateLibraryItem,
    removeLibraryItem,

    loadPlannerSlot,
    PlanlyApiError,
    savePost as savePostApi,
    removePost as removePostApi,
    saveProfile as saveProfileApi,
    setAccountEnabled as setAccountEnabledApi,
    connectSocialAccount as connectSocialAccountApi,
    startVkConnection,
    disconnectVkConnection,
    uploadMedia as uploadMediaApi,
    removeMedia as removeMediaApi,
    type MediaAssetWithPreview,
} from '@/lib/client/planly-api';

const navigation = [
    [
        { id: 'dashboard', label: 'Главная', icon: Home },
        { id: 'feed', label: 'Готовые посты', icon: Layers },
        { id: 'calendar', label: 'Календарь', icon: CalendarDays },
        { id: 'content', label: 'Мои материалы', icon: Folder },
    ],
    [
        { id: 'connections', label: 'Соцсети', icon: Share2 },
        { id: 'analytics', label: 'Аналитика', icon: BarChart3 },
        { id: 'settings', label: 'Настройки', icon: SettingsIcon },
    ],
];

type PlannerData = {
    posts: Post[];
    media: Media[];
    name: string;
    socialAccounts: SocialAccountDto[];
    libraryItems: LibraryItemDto[];
};

type OwnerLifetime = { id: string; generation: object };

const initial: PlannerData = { posts: [], media: [], name: 'Данил', socialAccounts: [], libraryItems: [] };

type ComposerUploadContext = { ownerId: string; token: string; generation: object | null };
type ComposerUploadBatch = { id: string; context: ComposerUploadContext };

function toUiMedia(item: MediaAssetWithPreview): Media {
    return { id: item.id, name: item.originalName, url: item.previewUrl, type: item.mimeType, size: item.byteSize };
}

function errorMessage(error: unknown, fallback: string): string {
    return error instanceof Error && error.message ? error.message : fallback;
}

function Navigation({ view, navigate, showAdmin }: { view: string; navigate: (view: string) => void; showAdmin: boolean }) {
    const { setOpen, setOpenMobile } = useSidebar();
    const wideViewport = useRef<boolean | null>(null);
    useEffect(() => {
        const resize = () => {
            const wide = window.innerWidth >= 1200;
            if (wideViewport.current === wide) return;
            wideViewport.current = wide;
            setOpen(wide);
        };
        resize();
        window.addEventListener('resize', resize);
        return () => window.removeEventListener('resize', resize);
    }, [setOpen]);
    return <Sidebar collapsible="icon" className={`planner-sidebar lentaro-sidebar ${view === 'calendar' ? 'calendar-navigation' : ''}`}>
        <SidebarHeader className="brand-header">
            <button className="brand" onClick={() => navigate('dashboard')} aria-label="Lentaro — главная">
                <Layers size={30}/><span className="brand-name">Lentaro</span>
            </button>
        </SidebarHeader>
        <SidebarContent className="nav-content lentaro-navigation">
            {navigation.map((group, index) => <SidebarMenu key={group[0].id} className={index === 0 ? undefined : 'lentaro-nav-secondary'}>
                {group.map(item => <SidebarMenuItem key={item.id}>
                    <SidebarMenuButton className="nav-item" isActive={view === item.id || (view === 'media' && item.id === 'content')} tooltip={item.label}
                        onClick={() => { navigate(item.id); setOpenMobile(false); }}>
                        <item.icon size={20}/><span>{item.label}</span>
                    </SidebarMenuButton>
                </SidebarMenuItem>)}
            </SidebarMenu>)}
            {showAdmin && <SidebarMenu className="lentaro-nav-secondary">
                <SidebarMenuItem>
                    <SidebarMenuButton asChild className="nav-item" tooltip="Админ-панель">
                        <Link href="/admin" onClick={() => setOpenMobile(false)}><UsersRound size={20}/><span>Админ-панель</span></Link>
                    </SidebarMenuButton>
                </SidebarMenuItem>
            </SidebarMenu>}
        </SidebarContent>
    </Sidebar>;
}

export default function PlannerApp({ showAdmin = false, showBilling = false, collectionViewerId = null }: { showAdmin?: boolean; showBilling?: boolean; collectionViewerId?: string|null } = {}) {
    const [data, setData] = useState<PlannerData>(initial);
    const [ready, setReady] = useState(false);
    const [signingOut,setSigningOut]=useState(false);
    const [loadError, setLoadError] = useState(false);
    const [view, setView] = useState('dashboard');
    const [calendarPane, setCalendarPane] = useState<'auto' | 'open' | 'closed'>('auto');
    const [query, setQuery] = useState('');
    const [contentTab, setContentTab] = useState<'prepared' | 'publications'>('prepared');
    const [reviewing, setReviewing] = useState(false);
    const [scheduling, setScheduling] = useState(false);
    const [draft, setDraftState] = useState<Post>(blankPost);
    const draftRef = useRef(draft);
    const [editorUi, setEditorUiState] = useState<EditorUiIntent>(() => initialEditorUi(draft));
    const editorUiRef = useRef(editorUi);
    const editorRevision = useRef(0);
    const [initialEditorToken] = useState(() => crypto.randomUUID());
    const editorToken = useRef(initialEditorToken);
    const [editorKey, setEditorKey] = useState(initialEditorToken);
    const [creationPending, setCreationPending] = useState(false);
    const [dislikePending,setDislikePending]=useState(false);
    const [decisionNotice,setDecisionNotice]=useState<string|null>(null);
    const queueToken=useRef<object|null>(null);
    const ownerLifetime = useRef<OwnerLifetime | null>(null);
    const [ownerContext, setOwnerContext] = useState<OwnerLifetime | null>(null);
    const connectionOperations = useRef(new Map<string,object>());
    const [accountBusy,setAccountBusy]=useState<Record<string,boolean>>({});
    const ownerMounted = useRef(true);
    const isOwnerCurrent = useCallback((context: OwnerLifetime | null): boolean => ownerMounted.current && !!context &&
        ownerLifetime.current?.id === context.id && ownerLifetime.current.generation === context.generation, []);
    useEffect(() => {
        ownerMounted.current = true;
        return () => { ownerMounted.current = false; invalidateClientSessionRequests(); ownerLifetime.current = null; };
    }, []);
    const persistedEditor = useRef<EditorFields | null>(null);
    const persistedEditorUi = useRef<EditorUiIntent | null>(null);
    const recoveryErrorShown = useRef(false);
    const [recoveryNotice, setRecoveryNotice] = useState<string | null>(null);
    const [detailId, setDetailId] = useState<string | null>(null);
    const [confirm, setConfirm] = useState<{ type: 'post' | 'media'; id: string; label: string } | null>(null);
    const saveLock = useRef(false);
    const queueOperationOwner = useRef<OwnerLifetime | null>(null);
    const libraryRevision = useRef(0);
    const mediaRevision = useRef(0);
    const [saveBusy, setSaveBusy] = useState(false);
    const dataRef = useRef(data);
    useEffect(() => { dataRef.current = data; }, [data]);
    const [libraryEditor, setLibraryEditor] = useState<LibraryEditorSnapshot | null>(null);
    const libraryEditorRef = useRef<LibraryEditorSnapshot | null>(null);
    const libraryOwner = useRef<string | null>(null);
    const libraryGeneration = useRef<object>({});
    const [libraryContext, setLibraryContext] = useState<{ owner: string | null; generation: object }>({ owner: null, generation: {} });
    const libraryMounted = useRef(true);
    const libraryPersisted = useRef<LibraryEditorSnapshot | null>(null);
    const libraryOperation = useRef<object | null>(null);
    const [libraryBusy, setLibraryBusy] = useState(false);
    const [libraryError, setLibraryError] = useState<string | null>(null);
    const [libraryNotice, setLibraryNotice] = useState<string | null>(null);
    const libraryAttemptGeneration = useRef<object>({});
    const [libraryCreationNotice, setLibraryCreationNotice] = useState<string | null>(null);
    const unresolvedLibraryNotice = 'Результат предыдущего создания заготовки ещё не подтверждён. Сохранение сначала проверит его; новая заготовка сохранится отдельным следующим нажатием.';
    const libraryStorageWarning = 'Восстановление заготовки после обновления страницы недоступно. Не закрывай вкладку до подтверждения сохранения.';

    useEffect(() => {
        libraryMounted.current = true;
        return () => { libraryMounted.current = false; libraryGeneration.current = {}; };
    }, []);
    const persistLibraryEditor = useCallback((snapshot: LibraryEditorSnapshot): boolean => {
        const storage = libraryRecoveryStorage();
        const owner = libraryOwner.current;
        const durable = !!storage && !!owner && writeLibraryEditorRecovery(storage, owner, snapshot) &&
            JSON.stringify(readLibraryEditorRecovery(storage, owner).snapshot) === JSON.stringify(snapshot) && libraryEditorRef.current === snapshot;
        libraryPersisted.current = durable ? snapshot : null;
        if (!durable) setLibraryNotice(libraryStorageWarning);
        return durable;
    }, []);
    const bindLibraryOwner = useCallback((owner: string, items: LibraryItemDto[], media: Media[]) => {
        if (libraryOwner.current === owner) { setLibraryContext({ owner, generation: libraryGeneration.current }); return; }
        libraryOwner.current = owner; libraryGeneration.current = {};
        libraryAttemptGeneration.current = {}; setLibraryCreationNotice(null);
        setLibraryContext({ owner, generation: libraryGeneration.current });
        libraryOperation.current = null; setLibraryBusy(false); setLibraryError(null); setLibraryNotice(null);
        libraryPersisted.current = null; libraryEditorRef.current = null; setLibraryEditor(null);
        const storage = libraryRecoveryStorage();
        if (!storage) { setLibraryNotice(libraryStorageWarning); return; }
        const creation = readLibraryCreationAttempt(storage, owner);
        if (creation.attempt) setLibraryCreationNotice(unresolvedLibraryNotice);
        if (creation.invalid || creation.unavailable) setLibraryCreationNotice('Не удалось прочитать предыдущее создание заготовки. Новое создание недоступно; локальный текст сохранён.');
        const cached = readLibraryEditorRecovery(storage, owner);
        if (cached.unavailable) { setLibraryNotice(libraryStorageWarning); return; }
        if (cached.invalid) { setLibraryError('Локальная заготовка повреждена и не восстановлена.'); return; }
        if (!cached.snapshot) return;
        const restored = restoreLibraryEditorRecovery(cached.snapshot, items, media);
        const snapshot = restored.missingMediaCount ? { ...restored.snapshot, revision: restored.snapshot.revision + 1 } : restored.snapshot;
        libraryEditorRef.current = snapshot; setLibraryEditor(snapshot);
        setLibraryNotice(`Несохранённая заготовка восстановлена в этой вкладке.${restored.missingMediaCount ? ` Удалённые файлы исключены: ${restored.missingMediaCount}.` : ''}`);
        persistLibraryEditor(snapshot);
    }, [persistLibraryEditor]);
    const cancelLibraryEditor = (expectedToken: string | null) => {
        const current = libraryEditorRef.current;
        if (!libraryMounted.current || !libraryOwner.current || !current || current.token !== expectedToken) return;
        const storage = libraryRecoveryStorage();
        if (!storage || !discardLibraryEditorRecovery(storage, libraryOwner.current, current.token)) {
            setLibraryError('Не удалось удалить локальную заготовку. Форма сохранена — повтори отмену.'); return;
        }
        libraryEditorRef.current = null; libraryPersisted.current = null; setLibraryEditor(null);
        libraryOperation.current = null; setLibraryBusy(false); setLibraryError(null); setLibraryNotice(null);
    };
    const changeLibraryEditor = (update: SetStateAction<LibraryEditorFields | null>, expectedToken: string | null) => {
        const current = libraryEditorRef.current;
        if (!libraryMounted.current || !libraryOwner.current || (current?.token ?? null) !== expectedToken) return;
        const fields = typeof update === 'function' ? update(current?.editor ?? null) : update;
        if (!fields) { cancelLibraryEditor(expectedToken); return; }
        const sameIdentity = typeof update === 'function' && !!current;
        const next: LibraryEditorSnapshot = { version: 1, token: sameIdentity ? current.token : crypto.randomUUID(),
            revision: sameIdentity ? current.revision + 1 : 0, editor: libraryEditorFields(fields) };
        if (!sameIdentity) { libraryOperation.current = null; setLibraryBusy(false); setLibraryNotice(null); }
        libraryEditorRef.current = next; setLibraryEditor(next); setLibraryError(null); persistLibraryEditor(next);
    };
    useEffect(() => {
        const current = libraryEditorRef.current;
        if (!current || !libraryMounted.current || !libraryOwner.current) return;
        const restored = restoreLibraryEditorRecovery(current, data.libraryItems, data.media);
        if (!restored.missingMediaCount) return;
        const next = { ...restored.snapshot, revision: current.revision + 1 };
        libraryEditorRef.current = next; setLibraryEditor(next);
        setLibraryNotice(`Удалённые файлы исключены: ${restored.missingMediaCount}. Текст заготовки сохранён.`);
        persistLibraryEditor(next);
    }, [data.media, data.libraryItems, persistLibraryEditor]);

    const composerBatches = useRef(new Map<string, ComposerUploadBatch>());
    const removedMediaIds = useRef(new Set<string>());
    const [composerUploads, setComposerUploads] = useState<{
        ownerId: string | null; generation: object | null; batches: ComposerUploadBatch[];
    }>({ ownerId: null, generation: null, batches: [] });
    const publishComposerUploads = useCallback(() => {
        if (!ownerMounted.current) return;
        const lifetime = ownerLifetime.current;
        setComposerUploads({ ownerId: lifetime?.id ?? null, generation: lifetime?.generation ?? null,
            batches: Array.from(composerBatches.current.values()) });
    }, []);
    useEffect(() => {
        const batches = composerBatches.current;
        return () => { batches.clear(); };
    }, []);
    const isCurrentComposerOwner = (context: ComposerUploadContext) => !!context.generation &&
        isOwnerCurrent({ id: context.ownerId, generation: context.generation });
    const isCurrentComposerEditor = (context: ComposerUploadContext) =>
        isCurrentComposerOwner(context) && editorToken.current === context.token;
    const hasPendingComposerUpload = () => Array.from(composerBatches.current.values())
        .some(batch => isCurrentComposerEditor(batch.context));

    const updateEditorToken = useCallback((token: string) => {
        editorToken.current = token;
        setEditorKey(token);
    }, []);

    const warnRecoveryUnavailable = useCallback(() => {
        if (recoveryErrorShown.current) return;
        recoveryErrorShown.current = true;
        toast.error('Восстановление после обновления страницы недоступно. Не закрывай вкладку до подтверждения сохранения.');
    }, []);

    const assignEditorUi = useCallback((ui: EditorUiIntent) => {
        editorUiRef.current = { ...ui };
        setEditorUiState(editorUiRef.current);
    }, []);
    const persistEditor = useCallback((next: Post) => {
        const ownerId = ownerLifetime.current?.id;
        if (!ownerId) return;
        const storage = sessionRecoveryStorage();
        if (!storage || !writeRecovery(storage, ownerId, next, editorUiRef.current)) {
            persistedEditor.current = null;
            persistedEditorUi.current = null;
            warnRecoveryUnavailable();
        } else {
            persistedEditor.current = editorFields(next);
            persistedEditorUi.current = { ...editorUiRef.current };
        }
    }, [warnRecoveryUnavailable]);
    const isCurrentEditorDurable = () => persistedEditor.current !== null &&
        persistedEditorUi.current?.publishMode === editorUiRef.current.publishMode &&
        JSON.stringify(persistedEditor.current) === JSON.stringify(editorFields(draftRef.current));
    const changePublishMode = useCallback((publishMode: EditorUiIntent['publishMode']) => {
        if ((publishMode !== 'now' && publishMode !== 'scheduled') || publishMode === editorUiRef.current.publishMode) return;
        assignEditorUi({ publishMode });
        editorRevision.current += 1;
        persistEditor(draftRef.current);
    }, [assignEditorUi, persistEditor]);

    // Persist outside React updater functions, which Strict Mode may run twice.
    const setDraft: Dispatch<SetStateAction<Post>> = useCallback(update => {
        const updated = typeof update === 'function' ? update(draftRef.current) : update;
        const next = updated.id ? { ...updated, sourceLibraryItemId: null } : updated;
        draftRef.current = next;
        editorRevision.current += 1;
        setDraftState(next);
        persistEditor(next);
    }, [persistEditor]);

    const clearSubmittedEditor = (post: Post, revision: number): boolean => {
        if (editorRevision.current !== revision) return false;
        const ownerId = ownerLifetime.current?.id;
        if (ownerId) {
            const storage = sessionRecoveryStorage();
            if (!storage || !isCurrentEditorDurable() || !clearSavedRecovery(storage, ownerId, persistedEditor.current ?? post, editorUiRef.current)) { warnRecoveryUnavailable(); return false; }
            else { persistedEditor.current = null; persistedEditorUi.current = null; }
        }
        const next = blankPost();
        assignEditorUi(initialEditorUi(next));
        draftRef.current = next;
        editorRevision.current += 1;
        updateEditorToken(crypto.randomUUID());
        setDraftState(next);
        setRecoveryNotice(null);
        return true;
    };

    // Bootstrap and owner replacement share the same recovery/pending precedence.
    const hydrateComposerOwner = useCallback((snapshot: Awaited<ReturnType<typeof loadPlanner>>) => {
        const posts = snapshot.posts.map(fromServerPost);
        const media = snapshot.media.map(toUiMedia);
        const storage = sessionRecoveryStorage();
        if (!storage) warnRecoveryUnavailable();
        else {
            const cached = readRecovery(storage, snapshot.profile.id);
            let pending: ReturnType<typeof readPendingCreation> = null, pendingReadError: unknown;
            try { pending = readPendingCreation(storage, snapshot.profile.id); } catch (error) { pendingReadError = error; }
            if (cached.unavailable) warnRecoveryUnavailable();
            else if (cached.invalid) toast.error('Локальный черновик повреждён и не восстановлен.');
            else if (cached.editor) {
                const pendingAcknowledgement = !!(pending && pending.origin !== 'swipe-planner' &&
                    pending.editorToken === pending.activeEditorToken && pending.acknowledgedId === cached.editor.id);
                // Replaying the same frozen creation must not manufacture a new
                // schedule edit from the server's acknowledgement snapshot.
                const restored = restoreRecovery(cached.editor, posts, media, pendingAcknowledgement);
                assignEditorUi(cached.ui ?? initialEditorUi(restored.draft));
                draftRef.current = restored.draft;
                editorRevision.current += 1;
                setDraftState(restored.draft);
                setRecoveryNotice(`${restored.missingPost ? 'Исходный пост удалён. Текст восстановлен как новый черновик.' : 'Несохранённый пост восстановлен в этой вкладке.'}${restored.scheduleRefreshed ? ' Расписание и площадки обновлены по серверу. Проверь их перед сохранением.' : ''}${restored.missingMediaCount ? ` Удалённые файлы исключены: ${restored.missingMediaCount}.` : ''}`);
                persistEditor(restored.draft);
            }
            try {
                if (pendingReadError) throw pendingReadError;
                setDislikePending(!!readPendingDislike(storage,snapshot.profile.id));
                if (pending) {
                    if (pending.origin !== 'swipe-planner') updateEditorToken(pending.activeEditorToken);
                    setCreationPending(true);
                    if (pending.origin !== 'swipe-planner' && !cached.editor && pending.editorToken === pending.activeEditorToken) {
                        const restored = restoreRecovery(pending.editor, posts, media);
                        assignEditorUi(pending.editorUi ?? initialEditorUi(restored.draft));
                        draftRef.current = restored.draft;
                        editorRevision.current += 1;
                        setDraftState(restored.draft);
                        persistEditor(restored.draft);
                    }
                    if (pending.origin !== 'swipe-planner' && pending.acknowledgedId && pending.editorToken === editorToken.current) {
                        const next = { ...draftRef.current, id: pending.acknowledgedId, sourceLibraryItemId: null };
                        draftRef.current = next; setDraftState(next);
                        persistEditor(next);
                    }
                    setRecoveryNotice('Предыдущее создание поста ещё не завершено в этой вкладке. Повтори сохранение, чтобы проверить его результат.');
                }
            } catch (error) {
                setCreationPending(true);
                setRecoveryNotice(errorMessage(error, 'Не удалось восстановить предыдущее сохранение.'));
            }
        }
    }, [updateEditorToken, warnRecoveryUnavailable, assignEditorUi, persistEditor]);

    const transitionOwner = useCallback((snapshot: Awaited<ReturnType<typeof loadPlanner>>): boolean => {
        if (ownerLifetime.current?.id === snapshot.profile.id) return false;
        invalidateClientSessionRequests();setSigningOut(false);
        ownerLifetime.current = null;
        connectionOperations.current.clear();setAccountBusy({});
        setReviewing(false); queueOperationOwner.current = null; saveLock.current = false; setSaveBusy(false);
        setScheduling(false);
        composerBatches.current.clear(); removedMediaIds.current.clear();
        const next = blankPost();
        assignEditorUi(initialEditorUi(next));
        draftRef.current = next; editorRevision.current += 1;
        setDraftState(next); persistedEditor.current = null; persistedEditorUi.current = null;
        setCreationPending(false); setDislikePending(false);setDecisionNotice(null);queueToken.current=null; setRecoveryNotice(null); recoveryErrorShown.current = false;
        setConfirm(null);setDetailId(null);setQuery('');setCalendarPane('auto');
        updateEditorToken(crypto.randomUUID());
        const context = { id: snapshot.profile.id, generation: {} };
        ownerLifetime.current = context; setOwnerContext(context);
        publishComposerUploads();
        setData({ posts: snapshot.posts.map(fromServerPost), media: snapshot.media.map(toUiMedia),
            name: snapshot.profile.displayName, socialAccounts: snapshot.socialAccounts, libraryItems: snapshot.libraryItems });
        hydrateComposerOwner(snapshot);
        bindLibraryOwner(snapshot.profile.id, snapshot.libraryItems, snapshot.media.map(toUiMedia));
        return true;
    }, [hydrateComposerOwner, bindLibraryOwner, updateEditorToken, assignEditorUi, publishComposerUploads]);

    useEffect(() => {
        let active = true;
        loadPlanner().then(snapshot => {
            if (!active) return;
            transitionOwner(snapshot);
            setLoadError(false);
        }).catch(() => {
            if (!active) return;
            setLoadError(true);
        }).finally(() => { if (active) setReady(true); });
        return () => { active = false; };
    }, [transitionOwner]);

    useEffect(() => {
        const sync = () => {
            const hash = window.location.hash.slice(1);
            const route = plannerRoute(hash);
            const nextView = route?.view ?? 'dashboard';
            setContentTab(route?.tab ?? 'prepared');
            if (hash === 'socials') window.history.replaceState(window.history.state, '', '#settings');
            setReviewing(false); setScheduling(false);
            setView(nextView);
        };
        sync();
        window.addEventListener('hashchange', sync);
        return () => window.removeEventListener('hashchange', sync);
    }, []);
    useEffect(() => {
        if (!ready || !isOwnerCurrent(ownerContext) || !window.location.search) return;
        const url = new URL(window.location.href);
        const feedback = url.searchParams.get('vk');
        if (feedback !== 'connected' && feedback !== 'video-consent' && feedback !== 'reconnect' && feedback !== 'video-consent-pending') return;
        url.searchParams.delete('vk');
        window.history.replaceState(window.history.state, '', `${url.pathname}${url.search}${url.hash}`);
        if (feedback === 'video-consent') toast.info('Проверьте подключение VK в настройках. Отправка видео пока не включена.');
        else if (feedback === 'video-consent-pending') toast.info('Для доступа к видео дождитесь завершения или отмены всех незавершённых публикаций VK.');
        else if (feedback === 'connected') toast.success('VK подключён: права публикации подтверждены.');
        else toast.error('VK не подтвердил новые разрешения. Статус текущего подключения можно посмотреть в настройках.');
    }, [ready, ownerContext, isOwnerCurrent]);
    const navigate = useCallback((v: string) => {
        const route = plannerRoute(v);
        if (!route) return;
        setContentTab(route.tab);
        if (route.view !== 'content') { setReviewing(false); setScheduling(false); }
        setView(route.view);
        window.location.hash = route.hash;
        window.scrollTo({ top: 0, behavior: 'instant' });
    }, []);

    const refreshSharedCopies = async () => {
        const context = ownerLifetime.current;
        if (!isOwnerCurrent(context)) return;
        let revision = libraryRevision.current, mediaVersion = mediaRevision.current;
        let [profile, libraryItems, media] = await Promise.all([loadProfile(), loadLibraryItems(), loadMedia()]);
        while (isOwnerCurrent(context)) {
            const confirmed = await loadProfile();
            if (!isOwnerCurrent(context)) return;
            if (profile.id !== context!.id || confirmed.id !== context!.id) {
                invalidateClientSessionRequests(); window.location.assign('/');
                throw new Error('Кабинет изменился. Обнови страницу.');
            }
            if (revision === libraryRevision.current && mediaVersion === mediaRevision.current) {
                // Refresh only personal library/media, without bootstrap's scheduler.
                setData(current => ({ ...current, libraryItems, media: media.map(toUiMedia) }));
                libraryRevision.current++; mediaRevision.current++;
                return;
            }
            // A newer acknowledgement invalidates this snapshot, including the
            // copied IDs. Read current authority instead of restoring stale copies.
            revision = libraryRevision.current; mediaVersion = mediaRevision.current;
            [profile, libraryItems, media] = await Promise.all([loadProfile(), loadLibraryItems(), loadMedia()]);
        }
    };

    const refreshSharedFeed = async () => {
        const context = ownerLifetime.current;
        while (isOwnerCurrent(context)) {
            const libraryVersion = libraryRevision.current, mediaVersion = mediaRevision.current;
            const snapshot = await loadPlanner();
            if (!isOwnerCurrent(context)) return;
            if (snapshot.profile.id !== context!.id) { transitionOwner(snapshot); return; }
            if (libraryVersion !== libraryRevision.current || mediaVersion !== mediaRevision.current) continue;
            setData(current => ({ ...current, posts: snapshot.posts.map(fromServerPost), socialAccounts: snapshot.socialAccounts,
                libraryItems: snapshot.libraryItems, media: snapshot.media.map(toUiMedia) }));
            libraryRevision.current++; mediaRevision.current++;
            return;
        }
    };

    const hasScheduledPosts = hasPendingPublications(data.posts);
    useEffect(()=>{
        if (!ready || !hasScheduledPosts) return;
        let active=true;
        let busy=false;
        const poll=async()=>{
            if (busy || document.hidden) return;
            busy=true;
            const revision = libraryRevision.current;
            const mediaVersion = mediaRevision.current;
            try {
                // During a mutation only probe identity; retain the existing
                // owner bootstrap/scheduler pause unless the session changed.
                if(saveLock.current && (await loadProfile()).id===ownerLifetime.current?.id)return;
                const snapshot=await loadPlanner();
                if (active && (snapshot.profile.id!==ownerLifetime.current?.id || !saveLock.current || isOwnerCurrent(queueOperationOwner.current))) {
                    const ownerChanged = !!snapshot.profile?.id && transitionOwner(snapshot);
                    if (!ownerChanged && !saveLock.current) setData(current=>({...current,posts:snapshot.posts.map(fromServerPost),socialAccounts:snapshot.socialAccounts,
                        ...(snapshot.media && (ownerChanged || mediaVersion === mediaRevision.current) ? { media: snapshot.media.map(toUiMedia) } : {}),
                        ...(ownerChanged ? { name: snapshot.profile.displayName } : {}),
                        libraryItems:ownerChanged || revision === libraryRevision.current ? snapshot.libraryItems : current.libraryItems}));
                }
            } catch { /* Initial loading and mutations already display errors; polling remains quiet. */ }
            finally {busy=false;}
        };
        const timer=setInterval(()=>{void poll();},5000);
        return ()=>{active=false;clearInterval(timer);};
    },[ready,hasScheduledPosts,data.posts,transitionOwner,isOwnerCurrent]);

    const verifiedConnectionAction = async(id:string,action:SocialConnectionAction,destinationId?:string)=>{
        const context=ownerContext,account=data.socialAccounts.find(value=>value.id===id);
        if(!isOwnerCurrent(context) || !account?.connection || connectionOperations.current.has(id))return;
        const operation={};connectionOperations.current.set(id,operation);setAccountBusy(current=>({...current,[id]:true}));
        const active=()=>isOwnerCurrent(context) && connectionOperations.current.get(id)===operation;
        try {
            if(action==='begin') {
                const result=await beginSocialConnection(id,destinationId??'');
                if(!active())return;
                const url=validatedSocialConnectionLaunch(account.provider,result.launchUrl);
                window.location.assign(url);
                return;
            }
            await changeSocialConnection(id,action,account.connection.bindingRevision);
            if(!active())return;
            const snapshot=await loadPlanner();
            if(!active())return;
            if(snapshot.profile.id!==context!.id){transitionOwner(snapshot);return;}
            setData(current=>({...current,socialAccounts:snapshot.socialAccounts}));
            toast.success(action==='enable'?'Площадка включена после проверки прав.':action==='pause'?'Площадка на паузе. Резервирование сохранено; уже начатая отправка может завершиться.':'Резервирование снято. Черновики, медиа и история сохранены.');
        }catch(error){
            if(!active())return;
            if(action==='begin' && account.provider==='telegram' && error instanceof PlanlyApiError){
                if(error.status===422){
                    toast.error('Введи @имя группы или канала, ссылку t.me/имя или отрицательный ID чата.');
                    return;
                }
                const body=error.body;
                if(error.status===403 && body && typeof body==='object' && 'code' in body && body.code==='CONTROL_FAILED'){
                    toast.error('Проверь адрес и права бота в Telegram. Бот должен быть администратором, а в канале ему нужно право публиковать сообщения.');
                    return;
                }
            }
            const message=action==='release' && error instanceof PlanlyApiError && error.status===409
                ?'Снять резервирование пока нельзя. Нерешённые публикации требуют отдельного ручного разбора. Черновики, медиа и история сохранены; автоматической передачи канала нет.'
                :error instanceof PlanlyApiError && error.status===503?'Подключение пока недоступно. Администратору нужно настроить Mini App и бота.'
                :'Не удалось подтвердить действие. Обнови страницу и начни подключение заново, если изменились права или состояние. Данные сохранены.';
            toast.error(message);
        }finally{if(active()){connectionOperations.current.delete(id);setAccountBusy(current=>{const next={...current};delete next[id];return next;});}}
    };
    const connectSocial = async(id:string,destinationId:string,consent?:'video')=>{
        if(data.socialAccounts.find(account=>account.id===id)?.connection){await verifiedConnectionAction(id,'begin',destinationId);return;}
        if (data.socialAccounts.find(account => account.id === id)?.provider === 'vk') {
            const context = ownerLifetime.current;
            if (!isOwnerCurrent(context)) return;
            try {
                if (consent === 'video' && !data.socialAccounts.find(account => account.id === id)?.vkVideoConsentPilot) return;
                const result = await startVkConnection(id, destinationId, consent);
                if (!isOwnerCurrent(context)) return;
                const url = new URL(result.authorizationUrl);
                if (url.origin !== 'https://id.vk.ru' || url.pathname !== '/authorize') throw new Error('Не удалось подтвердить адрес VK ID.');
                window.location.assign(url.toString());
            } catch (error) { if (isOwnerCurrent(context)) toast.error(errorMessage(error, 'Не удалось подключить VK.')); }
            return;
        }
        try {
            const account=await connectSocialAccountApi(id,destinationId);
            setData(current=>({...current,socialAccounts:current.socialAccounts.map(item=>item.id===id ? account : item)}));
            toast.success(`${networkNames[account.provider]} подключён: права публикации подтверждены`);
        } catch(error) {toast.error(errorMessage(error,'Не удалось подключить площадку.'));}
    };

    const disconnectVk = async (id: string) => {
        const context = ownerLifetime.current;
        if (!isOwnerCurrent(context)) return;
        try {
            const account = await disconnectVkConnection(id);
            if (!isOwnerCurrent(context)) return;
            setData(current => ({ ...current, socialAccounts: current.socialAccounts.map(item => item.id === id ? account : item) }));
            toast.success('VK отключён.');
        } catch (error) { if (isOwnerCurrent(context)) toast.error(errorMessage(error, 'Не удалось отключить VK.')); }
    };

    const accounts = useMemo(() => {
        const result: Record<Network, boolean> = { telegram: false, max: false, vk: false };
        for (const account of data.socialAccounts) {
            result[account.provider] = isSocialAccountUsable(account);
        }
        return result;
    }, [data.socialAccounts]);

    const submitEditor = async (post: Post, input: () => ComposerPostInput, intent: CreationIntent, token: string) => {
        const context=ownerContext;
        const storage = sessionRecoveryStorage();
        const owner = ownerLifetime.current?.id;
        const pending = storage && owner ? readPendingCreation(storage, owner) : null;
        if (pending?.origin === 'swipe-planner') throw new Error('Сначала восстанови предыдущее одобрение в Swipe Planner.');
        if (post.id && !pending) return { saved: await savePostApi(input(), post.id), pending: null, belongsToEditor: true, updateError: undefined };
        if (!storage || !owner) throw new Error('Не удалось сохранить повторяемый запрос в этой вкладке. Новый пост не отправлен.');
        try {
            const result = await submitPendingCreation(storage, owner, token, post, input, intent, { editorUi: editorUiRef.current, isCurrent:()=>isOwnerCurrent(context) });
            if(isOwnerCurrent(context))setCreationPending(true);
            return result;
        } catch (error) {
            if(!isOwnerCurrent(context))throw error;
            const pending = readPendingCreation(storage, owner);
            setCreationPending(!!pending);
            if (pending) setRecoveryNotice('Результат предыдущего создания поста пока не подтверждён. Повтори сохранение, чтобы восстановить его без нового поста.');
            throw error;
        }
    };

    const acknowledgeEditor = (result: Awaited<ReturnType<typeof submitEditor>>, post: Post, revision: number, token: string): boolean => {
        let cleared = false;
        if (result.belongsToEditor && editorToken.current === token) {
            if (result.updateError || editorRevision.current !== revision) setDraft(current => ({ ...current, id: result.saved.id }));
            else {
                cleared = clearSubmittedEditor(post, revision);
                if (!cleared) setDraft(current => ({ ...current, id: result.saved.id }));
            }
        }
        const storage = sessionRecoveryStorage();
        if (result.pending && storage && ownerLifetime.current?.id) {
            // Persist the acknowledged ID before discarding the durable original request.
            const editorDurable = cleared || isCurrentEditorDurable();
            if (editorDurable) {
                try { completePendingCreation(storage, ownerLifetime.current?.id, result.pending.key); setCreationPending(false); }
                catch { warnRecoveryUnavailable(); }
            }
        }
        return cleared;
    };

    const editBlockedReasonFor = (post: Post): string | null => post.id
        ? data.posts.find(item => item.id === post.id)?.editBlockedReason ?? post.editBlockedReason ?? null : null;
    const noteEditConflict = (post: Post, error: unknown) => {
        if (!(error instanceof PlanlyApiError) || error.status !== 409 || !error.body || typeof error.body !== 'object' ||
            !('code' in error.body) || error.body.code !== 'POST_EDIT_BLOCKED') return;
        const id = post.id || draftRef.current.id;
        if (!id) return;
        setData(current => ({ ...current, posts: current.posts.map(item => item.id === id ? { ...item, editBlockedReason: error.message } : item) }));
        if (draftRef.current.id === id) setDraft(current => ({ ...current, editBlockedReason: error.message }));
    };

    const withDisplayedVkDestination = (input: ComposerPostInput, post: Post, vkVideoAction?: VkVideoAction): ComposerPostInput => {
        if (input.status !== 'READY' || !input.targets.some(target => target.provider === 'vk')) return input;
        const vkAccounts = data.socialAccounts.filter(account => account.provider === 'vk' && isSocialAccountUsable(account));
        const selected = vkAccounts.length === 1 ? vkAccounts[0] : undefined;
        const destination = data.socialAccounts.find(account => account.provider === 'vk')?.providerAccountId;
        if (!destination) throw new Error('Подключи сообщество VK в разделе «Соцсети».');
        if (vkVideoAction) {
            const current = composerVkVideo(post, orderedPostMedia(post.mediaIds, data.media), selected);
            if (current.action !== vkVideoAction || selected?.providerAccountId !== destination) throw new Error('Возможность публикации видео VK изменилась. Проверь медиа и подключение, затем подтверди отправку заново.');
        }
        return { ...input, expectedVkDestinationId: destination, ...(vkVideoAction ? { vkVideoAction, ...(post.title!==undefined?{title:post.title}:{}) } : {}) };
    };

    const save = async (post: Post, status: Status, vkVideoAction?: VkVideoAction) => {
        const context=ownerContext;
        if (!isOwnerCurrent(ownerContext)) return;
        if (saveLock.current || hasPendingComposerUpload()) return;
        if (status !== 'draft' && status !== 'scheduled') return;
        const blockedReason = editBlockedReasonFor(post);
        if (!creationPending && blockedReason) { toast.error(blockedReason); return; }
        const error = creationPending ? null : validatePost(post, status);
        if (error) { toast.error(error); return; }
        saveLock.current = true;
        setSaveBusy(true);
        const revision = editorRevision.current;
        const token = editorToken.current;
        try {
            const result = await submitEditor(post, () => withDisplayedVkDestination(toSavePostInput(post, status), post, status === 'scheduled' ? vkVideoAction : undefined), status==='draft'&&post.draftCalendarDate===true?'dated-draft':status, token);
            if(!isOwnerCurrent(context))return;
            const saved = fromServerPost(result.saved);
            setData(current => ({ ...current, posts: current.posts.some(item => item.id === saved.id) ? current.posts.map(item => item.id === saved.id ? saved : item) : [saved, ...current.posts] }));
            const cleared = acknowledgeEditor(result, post, revision, token);
            await refreshSourceLibrary(post, result);
            if(!isOwnerCurrent(context))return;
            if (result.updateError) throw result.updateError;
            const savedDatedDraft = isDatedDraft(saved);
            if (cleared && view !== 'dashboard') {
                setQuery('');
                if(!savedDatedDraft||view!=='calendar')navigate(savedDatedDraft?'calendar':'content/publications');
            }
            toast.success(result.belongsToEditor ? (status === 'draft' ? savedDatedDraft ? 'Черновик с датой сохранён в календаре. Автоматической отправки не будет.' : 'Черновик сохранён' : 'Расписание сохранено') : 'Предыдущее сохранение восстановлено. Теперь можно сохранить текущий черновик.');
        } catch (error) {
            if(!isOwnerCurrent(context))return;
            noteEditConflict(post, error);
            toast.error(errorMessage(error, 'Не удалось сохранить пост. Текст остался в редакторе.'));
        } finally {
            if(isOwnerCurrent(context)){saveLock.current = false;setSaveBusy(false);}
        }
    };

    const replaceEditor = (next: Post, preservesCurrent = false, inCalendar = false): boolean => {
        const storage = sessionRecoveryStorage();
        if (storage && ownerLifetime.current?.id) {
            try {
                if (readPendingCreation(storage, ownerLifetime.current?.id)) {
                    toast.error('Сначала повтори предыдущее сохранение, чтобы восстановить его результат.');
                    return false;
                }
            }
            catch { toast.error('Сначала восстанови результат предыдущего сохранения.'); return false; }
        }
        if (!preservesCurrent && shouldReplaceEditor(draftRef.current, next, data.posts) && !window.confirm('В редакторе есть несохранённые изменения. Заменить их другим постом?')) return false;
        const nextToken = crypto.randomUUID();
        assignEditorUi(initialEditorUi(next));
        updateEditorToken(nextToken);
        setDraft(next);
        setRecoveryNotice(null);
        if (inCalendar) setCalendarPane('open');
        else navigate('create');
        return true;
    };
    const editPost = (post: Post) => {
        if (editBlockedReasonFor(post)) { setDetailId(post.id); return; }
        if (replaceEditor({ ...post, sourceLibraryItemId: null, mediaIds: [...post.mediaIds], networks: [...post.networks], overrides: { ...post.overrides } }, false, view === 'calendar')) setDetailId(null);
    };
    const duplicatePost = (post: Post, preservesCurrent = false) => {
        if (replaceEditor({ ...post, id: '', planOnly:undefined, sourceLibraryItemId: null, status: 'draft', targets: [], scheduleBaseline: undefined, scheduleOverride: undefined, editBlockedReason: null,
            mediaIds: [...post.mediaIds], networks: [...post.networks], overrides: { ...post.overrides } }, preservesCurrent)) {
            setDetailId(null);
            toast.info('Копия открыта в редакторе. Сохрани её как новый пост.');
        }
    };
    const cancelApproval = async (postId:string,targetId:string,input:import('@/lib/contracts/planner').CancelApprovalInput) => {
        const context=ownerLifetime.current;
        if(!isOwnerCurrent(context))return;
        let failure:unknown;
        try{await cancelPostTargetApproval(postId,targetId,input);}catch(error){failure=error;}
        if(!isOwnerCurrent(context))return;
        const snapshot=await loadPlanner();
        if(!isOwnerCurrent(context))return;
        if(snapshot.profile.id!==context!.id){transitionOwner(snapshot);return;}
        setData(current=>({...current,posts:snapshot.posts.map(fromServerPost),socialAccounts:snapshot.socialAccounts}));
        if(failure)throw failure;
    };
    const createPost = (date?: string, time?: string) => { replaceEditor({ ...blankPost(), ...(date ? { date, status: 'scheduled' as const } : {}), ...(time ? { time } : {}) }, false, view === 'calendar'); };

    const createFromLibrary = (item: LibraryItemDto) => {
        const source = data.libraryItems.find(current => current.id === item.id);
        if (source?.status !== 'READY' && source?.status !== 'USED') return;
        replaceEditor({ ...blankPost(), text: source.text, mediaIds: [...source.mediaIds], sourceLibraryItemId: source.id });
    };

    const saveLibraryItem = async (input: CreateLibraryItemInput & { status?: 'READY' | 'ARCHIVED' }, id?: string, creationKey?: string, canApply?: () => boolean) => {
        const owner = libraryOwner.current, generation = libraryGeneration.current;
        const context = ownerContext;
        if (!isOwnerCurrent(context)) throw new Error('Редактор больше не активен.');
        if (!id && !creationKey) throw new Error('Новую заготовку нужно сохранить через редактор с подтверждённым локальным созданием.');
        const saved = id ? await updateLibraryItem(id, { ...input, status: input.status ?? 'READY' }) : await createLibraryItem(input, creationKey!);
        if (!saved || typeof saved.id !== 'string' || !saved.id.trim()) throw new Error('Сервер не подтвердил сохранение заготовки.');
        if (!isOwnerCurrent(context) || !libraryMounted.current || libraryOwner.current !== owner || libraryGeneration.current !== generation || canApply && !canApply()) return saved;
        libraryRevision.current += 1;
        setData(current => ({ ...current, libraryItems: [saved, ...current.libraryItems.filter(item => item.id !== saved.id)] }));
        return saved;
    };
    const deleteLibraryItem = async (id: string) => {
        await removeLibraryItem(id);
        libraryRevision.current += 1;
        setData(current => ({ ...current, libraryItems: current.libraryItems.filter(item => item.id !== id) }));
    };
    const refreshSourceLibrary = async (post: Post, result: Awaited<ReturnType<typeof submitEditor>>, context = ownerContext) => {
        if (!isOwnerCurrent(context)) return;
        const returnedToDraft = (post.status === 'scheduled' || post.status === 'held') && result.saved.status === 'DRAFT';
        if (!returnedToDraft && !post.sourceLibraryItemId && !result.pending?.input.sourceLibraryItemId) return;
        try {
            let revision = libraryRevision.current;
            let libraryItems = await loadLibraryItems();
            // A concurrent Library acknowledgement invalidates the older list,
            // but the newly consumed source still needs an authoritative refresh.
            while (isOwnerCurrent(context) && revision !== libraryRevision.current) {
                revision = libraryRevision.current;
                libraryItems = await loadLibraryItems();
            }
            if (!isOwnerCurrent(context)) return;
            libraryRevision.current += 1;
            setData(current => ({ ...current, libraryItems }));
        } catch {
            if (!isOwnerCurrent(context)) return;
            toast.error('Пост сохранён, но библиотеку не удалось обновить. Обнови страницу, чтобы увидеть статус заготовки.');
        }
    };

    const acknowledgeQueue = async (result: Awaited<ReturnType<typeof submitSwipeApproval>>, context: OwnerLifetime) => {
        const storage = sessionRecoveryStorage();
        if (!isOwnerCurrent(context) || !storage || readPendingCreation(storage,context.id)?.key!==result.pending.key) return {status:'stale' as const};
        const saved = fromServerPost(result.saved);
        const outcome = { status:'confirmed' as const,id: saved.id, scheduledAt: result.saved.targets.find(target => target.scheduledAt)?.scheduledAt ?? null };
        setData(current => ({ ...current, posts: current.posts.some(post => post.id === saved.id)
            ? current.posts.map(post => post.id === saved.id ? saved : post) : [saved, ...current.posts] }));
        completePendingCreation(storage, context.id, result.pending.key);
        if (!isOwnerCurrent(context)) return {status:'stale' as const};
        setCreationPending(false); setRecoveryNotice(null);
        await refreshSourceLibrary({ ...blankPost(), sourceLibraryItemId: result.pending.input.sourceLibraryItemId }, result, context);
        return isOwnerCurrent(context) ? outcome : {status:'stale' as const};
    };

    const terminalQueue = async (context:OwnerLifetime) => {
        if(!isOwnerCurrent(context))return {status:'stale' as const};
        setDecisionNotice('Результат подтверждённого решения удалён. Новое решение не создано.');setRecoveryNotice(null);
        const revision=++libraryRevision.current;
        try{const libraryItems=await loadLibraryItems();if(isOwnerCurrent(context)&&revision===libraryRevision.current)setData(current=>({...current,libraryItems}));}catch{/* The terminal receipt is final even when refresh is unavailable. */}
        return {status:isOwnerCurrent(context)?'terminal':'stale'} as const;
    };

    const refreshQueueConflict = async (error: unknown, context: OwnerLifetime) => {
        if (!isOwnerCurrent(context) || !(error instanceof PlanlyApiError) || !error.body || typeof error.body !== 'object' ||
            !('code' in error.body) || !['LIBRARY_SOURCE_STALE', 'LIBRARY_SOURCE_CONFLICT'].includes(String(error.body.code))) return;
        const revision = ++libraryRevision.current;
        try {
            const libraryItems = await loadLibraryItems();
            if (isOwnerCurrent(context) && revision === libraryRevision.current) setData(current => ({ ...current, libraryItems }));
        } catch { if (isOwnerCurrent(context)) toast.error('Не удалось обновить заготовку. Обнови страницу перед повторным одобрением.'); }
    };

    const approveQueueItem = async (item: LibraryItemDto, approval: SwipeApproval) => {
        const context = ownerContext;
        if (!isOwnerCurrent(context)) throw new Error('Владелец пространства изменился.');
        if (saveLock.current || creationPending || dislikePending) throw new Error('Сначала восстанови предыдущее сохранение.');
        const storage = sessionRecoveryStorage();
        if (!storage) throw new Error('Повторяемый запрос недоступен. Новый пост не отправлен.');
        queueOperationOwner.current = context; saveLock.current = true; setSaveBusy(true);
        const operation={};queueToken.current=operation;
        try { return await acknowledgeQueue(await submitSwipeApproval(storage, context!.id, item, approval, () => isOwnerCurrent(context)), context!); }
        catch (error) {
            if (isOwnerCurrent(context)) {
                const pending = readPendingCreation(storage, context!.id); setCreationPending(!!pending);
                if(isDecisionResultDeleted(error) && !pending)return terminalQueue(context!);
                if (pending) setRecoveryNotice('Результат одобрения пока не подтверждён. Повтори сохранение с исходным запросом.');
                await refreshQueueConflict(error, context!);
            }
            throw error;
        } finally { if (isOwnerCurrent(context) && queueToken.current===operation) {queueToken.current=null; queueOperationOwner.current = null; saveLock.current = false; setSaveBusy(false); } }
    };

    const applyDislikeOutcome=async(outcome:SwipeDecisionOutcome,context:OwnerLifetime)=>{
        if(!isOwnerCurrent(context)||outcome.status==='stale')return {status:'stale' as const};
        setDislikePending(false);
        if(outcome.status==='terminal')return terminalQueue(context);
        libraryRevision.current+=1;setData(current=>({...current,libraryItems:current.libraryItems.map(value=>value.id===outcome.saved.id?outcome.saved:value)}));
        return {status:'confirmed' as const};
    };
    const rejectQueueItem = async (item: LibraryItemDto,inputMethod:SwipeApproval['inputMethod']='button') => {
        const context = ownerContext;
        if (!isOwnerCurrent(context)) throw new Error('Владелец пространства изменился.');
        if (saveLock.current || creationPending || dislikePending) throw new Error('Сначала восстанови предыдущее сохранение.');
        const storage=sessionRecoveryStorage();if(!storage)throw Error('Повторяемый запрос недоступен.');
        const operation={};queueToken.current=operation;
        queueOperationOwner.current = context; saveLock.current = true; setSaveBusy(true);
        try {
            return await applyDislikeOutcome(await submitSwipeDislike(storage,context!.id,item,inputMethod,()=>isOwnerCurrent(context)),context!);
        } catch (error) {if(isOwnerCurrent(context))setDislikePending(!!readPendingDislike(storage,context!.id)); await refreshQueueConflict(error, context!); throw error; }
        finally { if (isOwnerCurrent(context) && queueToken.current===operation) {queueToken.current=null; queueOperationOwner.current = null; saveLock.current = false; setSaveBusy(false); } }
    };

    const retryDislike=async()=>{
        const context=ownerContext,storage=sessionRecoveryStorage();if(!isOwnerCurrent(context)||!storage||saveLock.current)return;
        const operation={};queueToken.current=operation;queueOperationOwner.current=context;saveLock.current=true;setSaveBusy(true);
        try{await applyDislikeOutcome(await retrySwipeDislike(storage,context!.id,()=>isOwnerCurrent(context)),context!);}
        catch(error){if(isOwnerCurrent(context)){setDislikePending(!!readPendingDislike(storage,context!.id));toast.error(errorMessage(error,'Не удалось восстановить решение.'));}}
        finally{if(isOwnerCurrent(context)&&queueToken.current===operation){queueToken.current=null;queueOperationOwner.current=null;saveLock.current=false;setSaveBusy(false);}}
    };

    const reschedule = async (post: Post, date: string, time: string) => {
        if(post.status==='draft'||post.planOnly){toast.error('Измени дату черновика в редакторе и сохрани его без отправки.');return;}
        if (creationPending) { toast.error('Сначала повтори предыдущее сохранение, чтобы восстановить его результат.'); return; }
        const blockedReason = editBlockedReasonFor(post);
        if (blockedReason) { toast.error(blockedReason); return; }
        if (hasMixedSchedule(post)) { toast.error('У площадок разное расписание. Перенос группы доступен только через редактор с явным назначением единого времени.'); return; }
        const next = movePost(post, date, time);
        const validation = validatePost(next, 'scheduled');
        if (validation) { toast.error(validation); return; }
        try {
            const saved = fromServerPost(await savePostApi(toSavePostInput(next, 'scheduled'), post.id));
            setData(current => ({ ...current, posts: current.posts.map(item => item.id === post.id ? saved : item) }));
            toast.success(`Пост перенесён на ${dateLabel(date)}, ${time}`);
        } catch (error) {
            noteEditConflict(post, error);
            toast.error(errorMessage(error, 'Не удалось перенести публикацию.'));
        }
    };

    const upload = async (files: FileList | File[], canApply?: () => boolean, canNotify?: () => boolean): Promise<Media[]> => {
        const context = ownerContext;
        const permitted = () => isOwnerCurrent(context) && (!canApply || canApply());
        const added: Media[] = [];
        for (const file of Array.from(files)) {
            if (!permitted()) break;
            try {
                const item = toUiMedia(await uploadMediaApi(file));
                if (!permitted()) break;
                removedMediaIds.current.delete(item.id);
                added.push(item);
                mediaRevision.current += 1;
                setData(current => ({ ...current, media: [...current.media.filter(media => media.id !== item.id), item] }));
            } catch (error) {
                // The controlled Library editor owns its token-scoped messages.
                if (permitted() && (canNotify ? canNotify() : !canApply)) toast.error(`${file.name}: ${errorMessage(error, 'не удалось загрузить файл')}`);
            }
        }
        if (permitted() && added.length && (canNotify ? canNotify() : !canApply)) toast.success(`Добавлено файлов: ${added.length}`);
        return added;
    };

    const saveLibraryEditor = async (fields: LibraryEditorFields, expectedToken: string | null, expectedAttemptGeneration: object) => {
        const submitted = libraryEditorRef.current, owner = libraryOwner.current, generation = libraryGeneration.current;
        const context = ownerContext;
        if (!isOwnerCurrent(context) || !libraryMounted.current || !owner || !submitted || submitted.token !== expectedToken || libraryOperation.current || libraryAttemptGeneration.current !== expectedAttemptGeneration) return;
        if (JSON.stringify(libraryEditorFields(fields)) !== JSON.stringify(libraryEditorFields(submitted.editor))) return;
        const storage = libraryRecoveryStorage();
        const cached = storage ? readLibraryCreationAttempt(storage, owner) : { attempt: null, invalid: false, unavailable: true };
        // Resolve a valid old intent before saving either kind of replacement editor.
        // Known items can still be PATCHed when no valid pending intent can be read.
        let attempt: LibraryCreationAttempt | null = cached.attempt;
        if (!submitted.editor.id && (cached.invalid || cached.unavailable)) {
            setLibraryError('Не удалось подтвердить локальное создание заготовки. Новое создание не отправлено.'); return;
        }
        const source = submitted.editor.id ? dataRef.current.libraryItems.find(item => item.id === submitted.editor.id) : null;
        if (!attempt && submitted.editor.id && !source) { setLibraryError('Исходная заготовка удалена. Сохранение недоступно.'); return; }
        const title = submitted.editor.title.trim(), text = submitted.editor.text.trim();
        if (!attempt && !text && !submitted.editor.mediaIds.length) { setLibraryError('Добавь текст заготовки или медиа.'); return; }
        if (!attempt && (title.length > 200 || text.length > 20000 || submitted.editor.mediaIds.length > 20)) { setLibraryError('Максимум: 200 символов в названии, 20 000 в тексте и 20 файлов.'); return; }
        if (!attempt && !submitted.editor.id) {
            attempt = { version: 1, creationKey: crypto.randomUUID(), editorToken: submitted.token, editorRevision: submitted.revision,
                input: { title: title || null, text, mediaIds: [...submitted.editor.mediaIds] } };
            if (!storage || !writeLibraryCreationAttempt(storage, owner, attempt)) {
                setLibraryError('Не удалось сохранить локальное создание заготовки. Запрос не отправлен; текст остался в редакторе.'); return;
            }
        }
        if (attempt) setLibraryCreationNotice(unresolvedLibraryNotice);
        const operation = {};
        libraryOperation.current = operation; setLibraryBusy(true); setLibraryError(null);
        const active = () => isOwnerCurrent(context) && libraryMounted.current && libraryOwner.current === owner && libraryGeneration.current === generation && libraryOperation.current === operation && libraryAttemptGeneration.current === expectedAttemptGeneration;
        const belongs = () => active() && libraryEditorRef.current?.token === submitted.token;
        const clearAttempt = (): boolean => {
            if (!active() || !attempt || !storage || !clearLibraryCreationAttempt(storage, owner, attempt) || !active()) return false;
            libraryAttemptGeneration.current = {}; setLibraryCreationNotice(null); return true;
        };
        const rawDurable = (snapshot: LibraryEditorSnapshot): boolean => !!storage &&
            JSON.stringify(readLibraryEditorRecovery(storage, owner).snapshot) === JSON.stringify(snapshot) && libraryEditorRef.current === snapshot;
        try {
            const saved = attempt ? await saveLibraryItem(attempt.input, undefined, attempt.creationKey, active)
                : await saveLibraryItem({ title: title || null, text, mediaIds: [...submitted.editor.mediaIds],
                    ...(source ? { status: source.status === 'ARCHIVED' ? 'ARCHIVED' : 'READY' } : {}) }, submitted.editor.id, undefined, active);
            if (!belongs()) return;
            const current = libraryEditorRef.current!;
            // Cancel/replacement resolves only the old intent. Never attach its ID to the replacement.
            if (attempt && current.token !== attempt.editorToken) {
                if (rawDurable(current) && clearAttempt()) setLibraryNotice('Предыдущее создание проверено. Новая заготовка ещё не сохранена — нажми «Сохранить» отдельно.');
                else setLibraryNotice(libraryStorageWarning);
                return;
            }
            const unchanged = JSON.stringify(current) === JSON.stringify(submitted);
            const originalRevision = !attempt || current.revision === attempt.editorRevision;
            const dtoMatches = !attempt || JSON.stringify(canonicalLibraryCreateInput(saved)) === JSON.stringify(attempt.input);
            const durable = unchanged && originalRevision && dtoMatches && rawDurable(current);
            const cleared = durable && storage && clearSavedLibraryEditorRecovery(storage, owner, current);
            const remaining = cleared && storage ? readLibraryEditorRecovery(storage, owner) : null;
            if (remaining && !remaining.unavailable && !remaining.invalid && !remaining.snapshot && libraryEditorRef.current === current && active()) {
                libraryEditorRef.current = null; libraryPersisted.current = null; setLibraryEditor(null); setLibraryNotice(null);
                if (attempt && !clearAttempt()) {
                    // Failed envelope cleanup must keep an explicit retry control, with a known ID.
                    const next = { ...current, revision: current.revision + 1, editor: libraryEditorFields({ ...current.editor, id: saved.id }) };
                    libraryEditorRef.current = next; setLibraryEditor(next); persistLibraryEditor(next); setLibraryNotice(libraryStorageWarning);
                }
            } else {
                const latest = libraryEditorRef.current;
                if (!latest || latest.token !== current.token || !active()) return;
                const next = { ...latest, revision: latest.revision + 1, editor: libraryEditorFields({ ...latest.editor, id: saved.id }) };
                libraryEditorRef.current = next; setLibraryEditor(next);
                if (unchanged) setLibraryNotice(libraryStorageWarning);
                const persisted = persistLibraryEditor(next);
                if (attempt && (durable || !persisted || !rawDurable(next) || !clearAttempt())) setLibraryNotice(libraryStorageWarning);
                else if (attempt) setLibraryNotice('Результат создания подтверждён. Текущие изменения сохранены локально; отправь их отдельным нажатием «Сохранить».');
            }
        } catch (error) {
            if (!belongs()) return;
            const code = error instanceof PlanlyApiError && error.body && typeof error.body === 'object' && 'code' in error.body ? error.body.code : null;
            if (attempt && error instanceof PlanlyApiError && error.status === 410 && code === 'LIBRARY_CREATION_RESULT_DELETED') {
                const current = libraryEditorRef.current!;
                // The old ID may have been attached after a previous cleanup failure; remove only that editor's ID.
                const next = current.token === attempt.editorToken && current.editor.id
                    ? { ...current, revision: current.revision + 1, editor: libraryEditorFields({ title: current.editor.title, text: current.editor.text, mediaIds: current.editor.mediaIds }) } : current;
                if (next !== current) { libraryEditorRef.current = next; setLibraryEditor(next); }
                if (persistLibraryEditor(next) && rawDurable(next) && clearAttempt()) setLibraryNotice('Предыдущая заготовка была создана и затем удалена. Текст сохранён; новое создание возможно отдельным нажатием «Сохранить».');
                else setLibraryNotice(libraryStorageWarning);
            } else if (attempt && error instanceof PlanlyApiError && [400,404,422].includes(error.status)) {
                // These route responses are definitively precommit. Correction gets its own explicit intent.
                if (!clearAttempt()) setLibraryNotice(libraryStorageWarning);
                setLibraryError(errorMessage(error, 'Заготовка не создана. Исправь данные и повтори сохранение.'));
            } else setLibraryError(errorMessage(error, 'Не удалось сохранить заготовку. Текст остался в редакторе.'));
        }
        finally { if (libraryMounted.current && libraryOperation.current === operation) { libraryOperation.current = null; setLibraryBusy(false); } }
    };
    const uploadLibraryEditor = async (files: FileList | File[], expectedToken: string | null) => {
        const current = libraryEditorRef.current, owner = libraryOwner.current, generation = libraryGeneration.current;
        if (!libraryMounted.current || !owner || !current || current.token !== expectedToken || libraryOperation.current) return;
        if (current.editor.mediaIds.length + files.length > 20) { setLibraryError('К заготовке можно добавить до 20 файлов.'); return; }
        const operation = {};
        libraryOperation.current = operation; setLibraryBusy(true); setLibraryError(null);
        const activeOwner = () => libraryMounted.current && libraryOwner.current === owner && libraryGeneration.current === generation;
        const belongs = () => activeOwner() && libraryEditorRef.current?.token === current.token;
        try {
            const added = await upload(files, activeOwner);
            if (!belongs()) return;
            const latest = libraryEditorRef.current!;
            const next = { ...latest, revision: latest.revision + 1, editor: { ...latest.editor,
                mediaIds: [...new Set([...latest.editor.mediaIds, ...added.map(item => item.id)])].slice(0, 20) } };
            libraryEditorRef.current = next; setLibraryEditor(next); persistLibraryEditor(next);
            if (added.length < files.length) setLibraryError('Часть файлов не удалось загрузить. Загруженные файлы добавлены к заготовке.');
        } catch (error) { if (belongs()) setLibraryError(errorMessage(error, 'Не удалось загрузить медиа заготовки.')); }
        finally { if (libraryMounted.current && libraryOperation.current === operation) { libraryOperation.current = null; setLibraryBusy(false); } }
    };
    const libraryToken = libraryEditor?.token ?? null;
    const renderedLibraryAttemptGeneration = libraryAttemptGeneration.current;
    const libraryControlOwner = libraryContext.owner, libraryControlGeneration = libraryContext.generation;
    const libraryControlActive = () => isOwnerCurrent(ownerContext) && libraryMounted.current && libraryOwner.current === libraryControlOwner && libraryGeneration.current === libraryControlGeneration;
    const libraryEditorControl = {
        editor: libraryEditor?.editor ?? null, busy: libraryBusy, error: libraryError, notice: [libraryCreationNotice, libraryNotice].filter(Boolean).join(' ') || null,
        blockedReason: libraryEditor?.editor.id && libraryCreationNotice !== unresolvedLibraryNotice && !data.libraryItems.some(item => item.id === libraryEditor.editor.id)
            ? 'Исходная заготовка удалена. Сохранение недоступно.' : null,
        onChange: (update: SetStateAction<LibraryEditorFields | null>) => { if (libraryControlActive()) changeLibraryEditor(update, libraryToken); },
        onError: (message: string | null) => {
            if (libraryControlActive() && (libraryEditorRef.current?.token ?? null) === libraryToken) setLibraryError(message);
        },
        save: (fields: LibraryEditorFields) => libraryControlActive() ? saveLibraryEditor(fields, libraryToken, renderedLibraryAttemptGeneration) : Promise.resolve(),
        upload: (files: FileList | File[]) => libraryControlActive() ? uploadLibraryEditor(files, libraryToken) : Promise.resolve(),
        cancel: () => { if (libraryControlActive()) cancelLibraryEditor(libraryToken); },
    };

    const uploadComposerEditor = async (files: FileList | File[], context: ComposerUploadContext): Promise<void> => {
        if (!isCurrentComposerEditor(context) || !files.length) return;
        const batch: ComposerUploadBatch = { id: crypto.randomUUID(), context };
        // Register before awaiting: direct submit callbacks consult this map.
        composerBatches.current.set(batch.id, batch);
        publishComposerUploads();
        try {
            const added = await upload(files, () => isCurrentComposerOwner(context), () => isCurrentComposerEditor(context));
            if (added.length && isCurrentComposerEditor(context)) {
                // A whole batch appends on completion; its files retain input order.
                const addedIds = added.filter(item => !removedMediaIds.current.has(item.id)).map(item => item.id);
                setDraft(current => ({ ...current,
                    mediaIds: [...new Set([...current.mediaIds, ...addedIds])] }));
            }
        } catch (error) {
            if (isCurrentComposerEditor(context)) toast.error(errorMessage(error, 'Не удалось загрузить файлы.'));
        } finally {
            composerBatches.current.delete(batch.id);
            if (isCurrentComposerOwner(context)) publishComposerUploads();
        }
    };

    const failedPosts = notificationPosts(data.posts);
    const details = data.posts.find(p => p.id === detailId);
    const publishNow = async(post:Post,vkVideoAction?:VkVideoAction)=>{
        const context=ownerContext;
        if (!isOwnerCurrent(ownerContext)) return;
        if (saveLock.current || hasPendingComposerUpload()) return;
        const blockedReason = editBlockedReasonFor(post);
        if (!creationPending && blockedReason) { toast.error(blockedReason); return; }
        const error = validatePost(post,'draft');
        if (!creationPending && (error || !post.networks.length || post.networks.some(network=>!accounts[network]))) {
            toast.error(error ?? 'Выбери подключённый канал для публикации.'); return;
        }
        saveLock.current=true;setSaveBusy(true);
        const revision = editorRevision.current;
        const token = editorToken.current;
        try {
            const result=await submitEditor(post,()=>withDisplayedVkDestination(toPublishNowInput(post),post,vkVideoAction),'now',token);
            if(!isOwnerCurrent(context))return;
            const saved=fromServerPost(result.saved);
            setData(current=>({...current,posts:current.posts.some(item=>item.id===saved.id) ? current.posts.map(item=>item.id===saved.id ? saved : item) : [saved,...current.posts]}));
            const cleared = acknowledgeEditor(result, post, revision, token);
            await refreshSourceLibrary(post, result);
            if(!isOwnerCurrent(context))return;
            if (result.updateError) throw result.updateError;
            if (cleared) navigate('content/publications');
            toast.success(result.belongsToEditor ? (vkVideoAction || result.pending?.input.vkVideoAction ? 'Запрос сохранён. Статус видео и записи на стене смотри в карточке публикации.' : 'Пост передан в очередь. Ждём подтверждения площадки.') : 'Предыдущее сохранение восстановлено. Теперь можно сохранить текущий черновик.');
        } catch(error) {if(isOwnerCurrent(context)){noteEditConflict(post, error); toast.error(errorMessage(error,'Не удалось отправить пост в очередь.'));}}
        finally {if(isOwnerCurrent(context)){saveLock.current=false;setSaveBusy(false);}}
    };

    const retryCreation = async () => {
        const context = ownerContext;
        if (!isOwnerCurrent(ownerContext)) return;
        if (hasPendingComposerUpload()) return;
        const storage = sessionRecoveryStorage();
        if (!storage || !ownerLifetime.current?.id) return;
        try {
            const pending = readPendingCreation(storage, ownerLifetime.current?.id);
            if (!pending) return;
            if (pending.origin === 'swipe-planner') {
                if (saveLock.current) return;
                const operation={};queueToken.current=operation;
                queueOperationOwner.current = context; saveLock.current = true; setSaveBusy(true);
                try { await acknowledgeQueue(await retrySwipeApproval(storage, context!.id, () => isOwnerCurrent(context)), context!); }
                catch(error){if(isOwnerCurrent(context)&&isDecisionResultDeleted(error)&&!readPendingCreation(storage,context!.id))await terminalQueue(context!);else throw error;}
                finally { if (isOwnerCurrent(context)&&queueToken.current===operation) {queueToken.current=null; setCreationPending(!!readPendingCreation(storage, context!.id)); queueOperationOwner.current = null; saveLock.current = false; setSaveBusy(false); } }
                return;
            }
            if (pending.intent === 'now') await publishNow(draftRef.current);
            else if(pending.intent==='dated-draft')await save({...draftRef.current,draftCalendarDate:true},'draft');
            else await save(draftRef.current, pending.intent);
        } catch (error) { if (isOwnerCurrent(context)) toast.error(errorMessage(error, 'Не удалось восстановить сохранение.')); }
    };

    const editorBlockedReason = editBlockedReasonFor(draft);
    const setDraftForOwner: Dispatch<SetStateAction<Post>> = update => {
        if (isOwnerCurrent(ownerContext)) setDraft(update);
    };
    const changePublishModeForOwner = (mode: EditorUiIntent['publishMode']) => {
        if (isOwnerCurrent(ownerContext)) changePublishMode(mode);
    };
    const composerContext: ComposerUploadContext = {
        ownerId: composerUploads.ownerId ?? '', token: editorKey, generation: composerUploads.generation,
    };
    const composer = { draft, setDraft: setDraftForOwner, publishMode: editorUi.publishMode, onPublishModeChange: changePublishModeForOwner, media: data.media, upload,
        uploadControl: {
            busy: composerUploads.batches.some(batch => batch.context.ownerId === composerContext.ownerId &&
                batch.context.generation === composerContext.generation && batch.context.token === composerContext.token),
            addFiles: (files: FileList | File[]) => uploadComposerEditor(files, composerContext),
        },
        save: (post: Post, status: Status, vkVideoAction?: VkVideoAction) => { if (isCurrentComposerEditor(composerContext)) return save(post, status, vkVideoAction); },
        publishNow: (post: Post, vkVideoAction?: VkVideoAction) => { if (isCurrentComposerEditor(composerContext)) return publishNow(post, vkVideoAction); },
        saving: saveBusy, accounts, previewAccounts: data.socialAccounts, vkAccount: data.socialAccounts.find(account => account.provider === 'vk'),
        editBlockedReason: editorBlockedReason, duplicatePost: () => duplicatePost(draftRef.current, true) };

    const updateAccount = async (id: string, enabled: boolean) => {
        if(data.socialAccounts.find(account=>account.id===id)?.connection){await verifiedConnectionAction(id,enabled?'enable':'pause');return;}
        if (data.socialAccounts.find(account => account.id === id)?.provider === 'vk') {
            if (!enabled) await disconnectVk(id);
            return;
        }
        try {
            const saved = await setAccountEnabledApi(id, enabled);
            setData(current => ({ ...current, socialAccounts: current.socialAccounts.map(account => account.id === saved.id ? saved : account) }));
            toast.success(enabled ? 'Площадка включена' : 'Площадка отключена');
        } catch (error) {
            toast.error(errorMessage(error, 'Не удалось изменить площадку.'));
        }
    };

    const updateName = async (name: string) => {
        const context = ownerContext;
        if (!isOwnerCurrent(context)) return;
        try {
            const saved = await saveProfileApi({ displayName: name });
            if (!isOwnerCurrent(context)) return;
            setData(current => ({ ...current, name: saved.displayName }));
            toast.success('Имя сохранено');
        } catch (error) {
            if (isOwnerCurrent(context)) toast.error(errorMessage(error, 'Не удалось сохранить имя.'));
        }
    };
    const logout = async () => {
        const context=ownerContext;
        if(!isOwnerCurrent(context)||signingOut)return;
        setSigningOut(true);
        try {
            await logoutSession();
            if(!isOwnerCurrent(context))return;
            ownerLifetime.current=null;setOwnerContext(null);setReady(false);
            invalidateClientSessionRequests();
            setData({posts:[],media:[],name:'',socialAccounts:[],libraryItems:[]});
            setDetailId(null);setConfirm(null);
            window.location.assign('/login');
        }catch(error){if(isOwnerCurrent(context))toast.error(errorMessage(error,'Не удалось выйти.'));}
        finally{if(isOwnerCurrent(context))setSigningOut(false);}
    };

    const confirmDelete = async () => {
        const context=ownerContext;
        if(!isOwnerCurrent(context))return;
        if (creationPending) { toast.error('Сначала повтори предыдущее сохранение, чтобы восстановить его результат.'); return; }
        if (!confirm) return;
        const selected = confirm;
        try {
            if (selected.type === 'post') {
                await removePostApi(selected.id);
                if(!isOwnerCurrent(context))return;
                setData(current => ({ ...current, posts: current.posts.filter(post => post.id !== selected.id) }));
                setDetailId(null);
            } else {
                await removeMediaApi(selected.id);
                if(!isOwnerCurrent(context))return;
                mediaRevision.current += 1;
                // A pending batch may still hold this earlier successful upload.
                removedMediaIds.current.add(selected.id);
                setData(current => ({ ...current, media: current.media.filter(media => media.id !== selected.id) }));
                setDraft(current => ({ ...current, mediaIds: current.mediaIds.filter(id => id !== selected.id) }));
            }
            setConfirm(null);
            toast.success('Удалено');
        } catch (error) {
            if(isOwnerCurrent(context))toast.error(errorMessage(error, 'Не удалось удалить.'));
        }
    };

    if (loadError) return <main className="bootstrap-failure">
        <section role="alert">
            <Info size={24} aria-hidden="true"/>
            <h1>Не удалось открыть рабочее пространство</h1>
            <p>Не удалось загрузить серверные данные. Обнови страницу после восстановления соединения.</p>
            <Button onClick={() => window.location.reload()}>Повторить загрузку</Button>
        </section>
    </main>;

    return <SidebarProvider style={{ '--sidebar-width': view === 'calendar' ? 'clamp(180px, 14vw, 220px)' : 'clamp(225px, 18vw, 300px)', '--sidebar-width-icon': '72px' } as CSSProperties}><Navigation view={view} navigate={navigate} showAdmin={showAdmin}/><div className="app-main">
        <nav className="mobile-dock" aria-label="Быстрые переходы">
            {[...navigation[0], navigation[1][2]].map(({ id, icon: Icon, label }) =>
                <button key={id} aria-current={view === id ? 'page' : undefined} onClick={() => navigate(id)}>
                    <Icon size={20}/>{{ feed: 'Готовые посты', content: 'Материалы', settings: 'Профиль' }[id] ?? label}
                </button>)}
        </nav>
        <header className={`topbar ${view === 'dashboard' ? 'dashboard-topbar' : ''}`}><div className="topbar-left"><SidebarTrigger className="mobile-menu"/><div className="global-search"><Search size={18}/><input placeholder="Поиск по постам, медиа, хештегам…" aria-label="Поиск по постам, медиа, хештегам" value={query} onChange={e => setQuery(e.target.value)} onKeyDown={e => { if (e.key === 'Enter') { navigate('content/publications'); } }}/><kbd>↵</kbd></div></div><div className="topbar-right"><DropdownMenu><DropdownMenuTrigger asChild><Button variant="ghost" size="icon" className="notifications" aria-label="Уведомления"><Bell size={19}/>{failedPosts.length > 0 && <i />}</Button></DropdownMenuTrigger><DropdownMenuContent align="end" className="notification-menu"><DropdownMenuLabel>Уведомления</DropdownMenuLabel><DropdownMenuSeparator />{failedPosts.map(post => <DropdownMenuItem key={post.id} onSelect={() => setDetailId(post.id)}>Ошибка: {post.title?.trim() || post.text.trim().split('\n')[0] || 'Публикация без названия'}</DropdownMenuItem>)}<DropdownMenuItem onClick={() => navigate('calendar')}><Clock size={16}/>Постов в расписании: {data.posts.filter(p => p.status === 'scheduled').length}</DropdownMenuItem></DropdownMenuContent></DropdownMenu><span className="topbar-divider"/><DropdownMenu><DropdownMenuTrigger asChild><Button variant="ghost" className="profile-button"><span className="user-avatar">{data.name.slice(0, 1).toUpperCase()}</span><span>{data.name}</span><ChevronDown size={14}/></Button></DropdownMenuTrigger><DropdownMenuContent align="end"><DropdownMenuItem onClick={() => navigate('settings')}><SettingsIcon size={16}/>Настройки профиля</DropdownMenuItem><DropdownMenuItem onClick={() => navigate('connections')}><Share2 size={16}/>Мои соцсети</DropdownMenuItem></DropdownMenuContent></DropdownMenu></div></header><main className={`workspace view-${view}`} id="workspace">{ready && ownerContext && <ManualAccessNotice key={ownerContext.id} />}{decisionNotice && <p role="status">{decisionNotice}</p>}{dislikePending && <div className="notice"><p>Проверь результат предыдущего решения.</p><Button disabled={saveBusy} onClick={()=>{void retryDislike();}}>Повторить решение</Button></div>}{creationPending && <div className="notice"><Info size={18}/><p>Проверь результат предыдущего создания поста перед новым сохранением.</p><Button onClick={() => { void retryCreation(); }} disabled={saveBusy || composer.uploadControl.busy}>Повторить сохранение</Button></div>}{recoveryNotice && <div className="notice"><Info size={18}/><p>{recoveryNotice} На сервер он попадёт после сохранения.</p><button className="inline-link" onClick={() => navigate('create')}>Открыть редактор</button></div>}{!ready ? <div className="loading-state"><Loader2 className="animate-spin"/><p>Открываем твоё пространство…</p></div> : <>{view === 'dashboard' && !reviewing && <Dashboard createPost={() => createPost()} posts={data.posts} media={data.media} accounts={data.socialAccounts} navigate={navigate} openPost={post => setDetailId(post.id)}/>} {view === 'feed' && ownerContext && <SharedFeed onWrite={() => createPost()} key={ownerContext.id} ownerContext={ownerContext} isOwnerCurrent={isOwnerCurrent} accounts={data.socialAccounts} onPreview={loadPlannerSlot} onClose={()=>navigate('dashboard')} onOpenPost={setDetailId} onSaved={refreshSharedFeed}/>} {view === 'create' && <><div className="page-heading"><div><div className="eyebrow">ОТ ИДЕИ К ПУБЛИКАЦИИ</div><h1>{editorBlockedReason ? 'Просмотр поста' : draft.id ? 'Редактировать пост' : 'Создать пост'}</h1><p>Текст, медиа и площадки — всё на одном экране.</p></div><span className="pill neutral">Content Core</span></div><Composer key={editorKey} {...composer}/></>}{view === 'calendar' && <Calendar key={ownerContext?.id} media={data.media} posts={data.posts} openPost={p => setDetailId(p.id)}
            createPost={createPost} reschedule={reschedule} selected={draft} pane={calendarPane} setPane={setCalendarPane} editorKey={editorKey}>
            <Composer key={editorKey} {...composer} calendar expand={() => navigate('create')}/>
        </Calendar>} {view === 'content' && scheduling && ownerContext && <SchedulingPlan key={ownerContext.id} ownerContext={ownerContext} isOwnerCurrent={isOwnerCurrent} media={[]} onClose={() => setScheduling(false)} onSaved={async () => { const context=ownerContext; const snapshot=await loadPlanner(); if (!isOwnerCurrent(context)) return; if (snapshot.profile.id !== context.id) { transitionOwner(snapshot); return; } setData(current=>({...current,posts:snapshot.posts.map(fromServerPost),socialAccounts:snapshot.socialAccounts})); }}/>} {view === 'content' && reviewing && !scheduling && <SwipePlanner key={ownerContext?.id} origin='content' onAddItem={() => { setReviewing(false); navigate('content'); libraryEditorControl.onChange({ title: '', text: '', mediaIds: [] }); }} items={data.libraryItems} media={data.media} socialAccounts={data.socialAccounts} busy={saveBusy} pending={creationPending || dislikePending} preferences={<SwipePreferences key={ownerContext?.id} isCurrent={()=>isOwnerCurrent(ownerContext)}/>} onPreview={loadPlannerSlot} onApprove={approveQueueItem} onReject={rejectQueueItem} onEdit={createFromLibrary} onClose={() => { setReviewing(false); navigate('content'); }} onOpenPost={setDetailId}/>} {view === 'content' && !reviewing && !scheduling && <ContentLibrary startScheduling={ownerContext ? () => setScheduling(true) : undefined} openMedia={() => navigate('media')} key={ownerContext?.id} batchControl={ownerContext && <LibraryBatch ownerContext={ownerContext} isOwnerCurrent={isOwnerCurrent} items={data.libraryItems} accounts={data.socialAccounts} onSaved={async () => { const context=ownerContext; if (!isOwnerCurrent(context)) return; const libraryVersion=libraryRevision.current, mediaVersion=mediaRevision.current; const snapshot=await loadPlanner(); if (!isOwnerCurrent(context)) return; if (snapshot.profile.id !== context.id) { transitionOwner(snapshot); return; } setData(current=>({...current,posts:snapshot.posts.map(fromServerPost),socialAccounts:snapshot.socialAccounts,...(libraryVersion===libraryRevision.current?{libraryItems:snapshot.libraryItems}:{}),...(mediaVersion===mediaRevision.current?{media:snapshot.media.map(toUiMedia)}:{})})); }}/>} ownerId={ownerContext?.id} onSharedCopied={refreshSharedCopies} editorControl={libraryEditorControl} startReview={() => { if (isOwnerCurrent(ownerContext)) { setReviewing(true); } }} items={data.libraryItems} media={data.media} posts={data.posts} activeTab={contentTab} onTabChange={tab => navigate(tab === 'publications' ? 'content/publications' : 'content')} upload={upload} saveItem={saveLibraryItem} deleteItem={deleteLibraryItem} createPublication={createFromLibrary} openPublication={setDetailId}><Content startScheduling={() => setScheduling(true)} posts={data.posts} media={data.media} query={query} setQuery={setQuery} openPost={p => setDetailId(p.id)} editPost={editPost} create={() => createPost()} deletePost={p => setConfirm({ type: 'post', id: p.id, label: p.text.split('\n')[0] })} duplicatePost={duplicatePost}/></ContentLibrary>}{view === 'media' && <MediaLibrary onMaterialsTabChange={tab => navigate(tab === 'media' ? 'media' : tab === 'publications' ? 'content/publications' : 'content')} media={data.media} upload={upload} remove={m => setConfirm({ type: 'media', id: m.id, label: m.name })} useMedia={m => { replaceEditor({ ...blankPost(), mediaIds: [m.id] }); }}/>}{view === 'analytics' && <Analytics ownerContext={ownerContext} collectionViewerId={collectionViewerId}/>} {view === 'connections' && <SocialAccounts showAdmin={showAdmin} key={ownerContext?.id} accounts={data.socialAccounts} connect={connectSocial} disconnect={disconnectVk} accountBusy={accountBusy} release={id => verifiedConnectionAction(id, 'release')} toggle={updateAccount}/>}
{view === 'settings' && <Settings showAdmin={showAdmin} showBilling={showBilling} key={ownerContext?.id} logout={logout} signingOut={signingOut} name={data.name} saveName={updateName} accounts={data.socialAccounts} connect={connectSocial} disconnect={disconnectVk} accountBusy={accountBusy} release={id => verifiedConnectionAction(id, 'release')} toggle={updateAccount}/>}</>}</main></div><Sheet open={!!details} onOpenChange={open => { if (!open) setDetailId(null); }}><SheetContent className="post-sheet">{details && <><SheetTitle>Публикация</SheetTitle><SheetDescription>{hasMixedSchedule(details) ? 'Разное расписание по площадкам' : <>{dateLabel(details.date)} · {details.time} МСК</>}</SheetDescription><StatusBadge status={details.status} label={publicationLabel(details)}/><PublicationPreview key={details.id} post={details} media={data.media}/><div className="target-statuses"><h3>Статус по каждой соцсети</h3>{details.targets.map(t => <div key={t.network}><SocialIcon network={t.network} small/><span>{networkNames[t.network]}</span>{t.scheduledAt && <time dateTime={t.scheduledAt}>{new Date(t.scheduledAt).toLocaleString('ru-RU', { timeZone: 'Europe/Moscow' })} МСК</time>}<StatusBadge status={t.status} label={targetLabel(t)}/>{t.error && <small role="status">{t.error}</small>}{t.remoteUrl && <a href={t.remoteUrl} target="_blank" rel="noopener noreferrer">Открыть в {networkNames[t.network]}</a>}<ApprovalCancellation key={`${ownerContext?.id}:${details.id}:${t.id}`} target={t} isCurrent={()=>isOwnerCurrent(ownerContext)} onCancel={input=>cancelApproval(details.id,t.id!,input)}/></div>)}</div><div className="detail-actions">{details.editBlockedReason ? <><p className="mini-note" role="status">{details.editBlockedReason}</p><Action secondary onClick={() => duplicatePost(details)}><Copy size={16}/>Дублировать в черновик</Action></> : <Action secondary onClick={() => editPost(details)}><Pencil size={16}/>{details.status === 'held' ? 'Пересмотреть и выбрать время' : 'Редактировать / перенести'}</Action>}<Button variant="ghost" className="delete-button" onClick={() => setConfirm({ type: 'post', id: details.id, label: details.text.split('\n')[0] })}><Trash2 size={16}/>Удалить пост</Button></div></>}</SheetContent></Sheet><AlertDialog open={!!confirm} onOpenChange={open => { if (!open) setConfirm(null); }}><AlertDialogContent><AlertDialogTitle>{confirm?.type === 'media' ? 'Удалить файл?' : 'Удалить публикацию?'}</AlertDialogTitle><AlertDialogDescription>«{confirm?.label}» будет удалён из Lentaro.{confirm?.type === 'media' ? ' Прикреплённый к посту файл удалить нельзя.' : ' Удаление из Lentaro не удалит уже опубликованные посты в Telegram, MAX и VK. Это действие нельзя отменить.'}</AlertDialogDescription><AlertDialogFooter><AlertDialogCancel>Отмена</AlertDialogCancel><AlertDialogAction className="destructive-action" onClick={() => { void confirmDelete(); }}>Удалить</AlertDialogAction></AlertDialogFooter></AlertDialogContent></AlertDialog><Toaster position="bottom-right" richColors theme="light"/></SidebarProvider>;
}
