import { Button } from '@/components/ui/button';
export type MaterialsTab = 'prepared' | 'publications' | 'media';

const materialsTabs = [
    { id: 'prepared', label: 'Заготовки' },
    { id: 'publications', label: 'Публикации' },
    { id: 'media', label: 'Медиа' },
] as const;

// Hookless: both workspaces use the same accessible markup without changing
// their existing mounting, deep links, or editor/upload lifecycle.
export function renderMaterialsTabs(active: MaterialsTab, onChange: (tab: MaterialsTab) => void, busy = false, mediaAvailable = true) {
    const enabled = materialsTabs.filter(tab => tab.id !== 'media' || mediaAvailable);
    const select = (tab: MaterialsTab, retainFocus: boolean) => {
        onChange(tab);
        // Crossing the Media route remounts the workspace. Restore keyboard
        // focus on the newly selected tab after that React commit.
        if (retainFocus && typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
            window.requestAnimationFrame(() => {
                const target = document.getElementById(tab + '-tab');
                if (target?.getAttribute('aria-selected') === 'true') target.focus();
            });
        }
    };
    return <div className="library-navigation">
        <div className="library-tabs" role="tablist" aria-label="Библиотека" onKeyDown={event => {
            if (busy || !['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
            event.preventDefault();
            const index = enabled.findIndex(tab => tab.id === active);
            const nextTab = (event.key === 'Home' ? enabled[0] : event.key === 'End' ? enabled[enabled.length - 1]
                : enabled[(index + (event.key === 'ArrowRight' ? 1 : enabled.length - 1)) % enabled.length]).id;
            event.currentTarget.querySelector<HTMLButtonElement>('#' + nextTab + '-tab')?.focus();
            select(nextTab, true);
        }}>
            {materialsTabs.map(tab => <Button key={tab.id} type="button" role="tab" id={tab.id + '-tab'}
                aria-controls={tab.id + '-panel'} tabIndex={active === tab.id ? 0 : -1}
                aria-selected={active === tab.id} variant="ghost" disabled={busy || (tab.id === 'media' && !mediaAvailable)}
                onClick={event => select(tab.id, event?.detail === 0)}>{tab.label}</Button>)}
        </div>
    </div>;
}

// The inactive tab targets exist for aria-controls but contain no duplicated
// data or alternate editors. The selected panel owns the real workspace.
export function inactiveMaterialsPanels(active: MaterialsTab) {
    return materialsTabs.filter(tab => tab.id !== active).map(tab =>
        <section key={tab.id} role="tabpanel" id={tab.id + '-panel'} aria-labelledby={tab.id + '-tab'} hidden/>);
}
