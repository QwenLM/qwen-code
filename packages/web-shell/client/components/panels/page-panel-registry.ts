/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { WebShellMainView } from '../../hooks/useMobileComposerCollapse';
import type { WebShellPage } from '../../utils/navigationUrl';
import type { WebShellSidebarPrimaryNavItem } from '../sidebar/WebShellSidebar';

export type BuiltinActivePanel =
  | 'settings'
  | 'status'
  | 'sessions'
  | 'monitor'
  | 'extensions'
  | 'mcp'
  | 'skills'
  | 'plugins'
  | 'agents'
  | 'channels'
  | 'channel-events'
  | 'event-inbox'
  | 'live'
  | 'workspaces';

export type MainViewPageId = Exclude<WebShellMainView, 'chat' | 'split'>;

export type InlinePanelInitialFocus = 'heading' | 'plugin-tab';

export interface InlinePagePanelMeta<
  Id extends BuiltinActivePanel = BuiltinActivePanel,
> {
  readonly id: Id;
  readonly mount: 'inline';
  readonly titleKey: string;
  readonly urlPage?: WebShellPage;
  readonly primaryNavItem?: WebShellSidebarPrimaryNavItem;
  readonly ownHeader: boolean;
  readonly initialFocus?: InlinePanelInitialFocus;
  readonly shadowDom: boolean;
  readonly sidebarHighlight?: 'home';
  readonly hubGroup?: 'channels';
}

export interface MainViewPagePanelMeta<
  Id extends MainViewPageId = MainViewPageId,
> {
  readonly id: Id;
  readonly mount: 'main-view';
  readonly urlPage?: WebShellPage;
  readonly primaryNavItem?: WebShellSidebarPrimaryNavItem;
}

export type BuiltinPagePanelMeta = InlinePagePanelMeta | MainViewPagePanelMeta;

export const INLINE_PAGE_PANELS: Readonly<
  Record<BuiltinActivePanel, InlinePagePanelMeta>
> = {
  settings: {
    id: 'settings',
    mount: 'inline',
    titleKey: 'settings.title',
    urlPage: 'settings',
    ownHeader: false,
    shadowDom: false,
  },
  status: {
    id: 'status',
    mount: 'inline',
    titleKey: 'daemon.title',
    ownHeader: false,
    shadowDom: false,
  },
  sessions: {
    id: 'sessions',
    mount: 'inline',
    titleKey: 'sessionsOverview.title',
    ownHeader: false,
    shadowDom: false,
  },
  monitor: {
    id: 'monitor',
    mount: 'inline',
    titleKey: 'monitor.title',
    ownHeader: false,
    shadowDom: false,
  },
  extensions: {
    id: 'extensions',
    mount: 'inline',
    titleKey: 'extensions.manage.title',
    ownHeader: true,
    initialFocus: 'heading',
    shadowDom: true,
    sidebarHighlight: 'home',
  },
  mcp: {
    id: 'mcp',
    mount: 'inline',
    titleKey: 'mcp.title',
    ownHeader: true,
    shadowDom: true,
    sidebarHighlight: 'home',
  },
  skills: {
    id: 'skills',
    mount: 'inline',
    titleKey: 'skills.title',
    ownHeader: true,
    shadowDom: true,
    sidebarHighlight: 'home',
  },
  plugins: {
    id: 'plugins',
    mount: 'inline',
    titleKey: 'plugins.title',
    urlPage: 'plugins',
    primaryNavItem: 'plugins',
    ownHeader: true,
    initialFocus: 'plugin-tab',
    shadowDom: true,
  },
  agents: {
    id: 'agents',
    mount: 'inline',
    titleKey: 'agents.title',
    ownHeader: true,
    shadowDom: true,
    sidebarHighlight: 'home',
  },
  channels: {
    id: 'channels',
    mount: 'inline',
    titleKey: 'sidebar.channelSettings',
    urlPage: 'channels',
    primaryNavItem: 'channels',
    ownHeader: true,
    initialFocus: 'heading',
    shadowDom: true,
    hubGroup: 'channels',
  },
  'channel-events': {
    id: 'channel-events',
    mount: 'inline',
    titleKey: 'channels.tabs.logs',
    urlPage: 'channel-events',
    primaryNavItem: 'channelEvents',
    ownHeader: true,
    initialFocus: 'heading',
    // Shares the mounted ChannelsHubPage subtree with `channels`; keeping
    // shadowDom aligned prevents ShadowDomBoundary from remounting the hub
    // into light DOM when switching between Configuration and Activity logs.
    shadowDom: true,
    hubGroup: 'channels',
  },
  'event-inbox': {
    id: 'event-inbox',
    mount: 'inline',
    titleKey: 'eventInbox.title',
    urlPage: 'event-inbox',
    primaryNavItem: 'eventInbox',
    ownHeader: true,
    initialFocus: 'heading',
    shadowDom: false,
  },
  live: {
    id: 'live',
    mount: 'inline',
    titleKey: 'sidebar.liveSettings',
    urlPage: 'live',
    primaryNavItem: 'live',
    ownHeader: true,
    initialFocus: 'heading',
    shadowDom: false,
  },
  workspaces: {
    id: 'workspaces',
    mount: 'inline',
    titleKey: 'workspacesOverview.title',
    ownHeader: true,
    initialFocus: 'heading',
    shadowDom: false,
  },
};

export const MAIN_VIEW_PAGE_PANELS: Readonly<
  Record<MainViewPageId, MainViewPagePanelMeta>
> = {
  cockpit: {
    id: 'cockpit',
    mount: 'main-view',
  },
  scheduledTasks: {
    id: 'scheduledTasks',
    mount: 'main-view',
    urlPage: 'scheduled-tasks',
    primaryNavItem: 'scheduledTasks',
  },
  prWatches: {
    id: 'prWatches',
    mount: 'main-view',
    urlPage: 'pr-watches',
    primaryNavItem: 'prWatches',
  },
  workflows: {
    id: 'workflows',
    mount: 'main-view',
  },
  goals: {
    id: 'goals',
    mount: 'main-view',
    urlPage: 'goals',
    primaryNavItem: 'goals',
  },
  artifacts: {
    id: 'artifacts',
    mount: 'main-view',
    urlPage: 'artifacts',
    primaryNavItem: 'artifacts',
  },
};

const PAGE_PANEL_BY_URL_PAGE = new Map<WebShellPage, BuiltinPagePanelMeta>();
for (const panel of [
  ...Object.values(INLINE_PAGE_PANELS),
  ...Object.values(MAIN_VIEW_PAGE_PANELS),
]) {
  if (panel.urlPage) {
    PAGE_PANEL_BY_URL_PAGE.set(panel.urlPage, panel);
  }
}

export function getInlinePagePanel(
  panel: string | null | undefined,
): InlinePagePanelMeta | undefined {
  if (
    typeof panel !== 'string' ||
    !Object.prototype.hasOwnProperty.call(INLINE_PAGE_PANELS, panel)
  ) {
    return undefined;
  }
  return INLINE_PAGE_PANELS[panel as BuiltinActivePanel];
}

export function getMainViewPagePanel(
  view: WebShellMainView | string | null | undefined,
): MainViewPagePanelMeta | undefined {
  if (
    typeof view !== 'string' ||
    !Object.prototype.hasOwnProperty.call(MAIN_VIEW_PAGE_PANELS, view)
  ) {
    return undefined;
  }
  return MAIN_VIEW_PAGE_PANELS[view as MainViewPageId];
}

export function getPagePanelByUrlPage(
  page: WebShellPage,
): BuiltinPagePanelMeta | undefined {
  return PAGE_PANEL_BY_URL_PAGE.get(page);
}

export function isShadowDomPagePanel(panel: string | null): boolean {
  return getInlinePagePanel(panel)?.shadowDom === true;
}

export function isChannelsHubPanel(panel: string | null | undefined): boolean {
  return getInlinePagePanel(panel)?.hubGroup === 'channels';
}

export function getInlinePanelMountKey(panel: BuiltinActivePanel): string {
  return INLINE_PAGE_PANELS[panel].hubGroup ?? panel;
}

export function resolveSidebarPageForInlinePanel<T extends string>(
  panel: T | null,
  options: { channelNavigationEnabled: boolean },
): T | 'home' | 'channels' | null {
  if (panel === null) return null;
  const meta = getInlinePagePanel(panel);
  if (!meta) return panel;
  if (meta.sidebarHighlight === 'home') return 'home';
  if (meta.hubGroup === 'channels' && !options.channelNavigationEnabled) {
    return 'channels';
  }
  return panel;
}

export function getVisibleNavigationPage(
  activePanel: string | null | undefined,
  mainView: WebShellMainView,
): WebShellPage | undefined {
  const inlinePage = getInlinePagePanel(activePanel)?.urlPage;
  if (inlinePage) return inlinePage;
  return getMainViewPagePanel(mainView)?.urlPage;
}
