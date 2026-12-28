const views = ['dashboard', 'feed', 'create', 'calendar', 'content', 'media', 'analytics', 'settings', 'connections'] as const;
export type PlannerView = typeof views[number];

export type ContentTab = 'prepared' | 'publications';
export function plannerRoute(hash: string): {view: PlannerView; tab: ContentTab; hash: string} | null {
  if (hash === 'content/publications') return {view:'content', tab:'publications', hash};
  const view = normalizePlannerView(hash);
  return view ? {view, tab:'prepared', hash:view} : null;
}

export function normalizePlannerView(view: string): PlannerView | null {
  if (view === 'socials') return 'settings';
  return views.includes(view as PlannerView) ? view as PlannerView : null;
}
