/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { getTranslator } from '../../i18n';
import { WEB_SHELL_PAGES } from '../../utils/navigationUrl';
import {
  INLINE_PAGE_PANELS,
  MAIN_VIEW_PAGE_PANELS,
  getInlinePagePanel,
  getInlinePanelMountKey,
  getMainViewPagePanel,
  getPagePanelByUrlPage,
  getVisibleNavigationPage,
  isChannelsHubPanel,
  isShadowDomPagePanel,
  resolveSidebarPageForInlinePanel,
  type BuiltinActivePanel,
} from './page-panel-registry';

describe('page-panel-registry', () => {
  it('keeps keys, ids, mount kinds, and English titles valid for every inline panel', () => {
    const t = getTranslator('en-US');
    const entries = Object.entries(INLINE_PAGE_PANELS);
    expect(entries).toHaveLength(14);

    for (const [key, meta] of entries) {
      expect(meta.id).toBe(key);
      expect(meta.mount).toBe('inline');
      expect(t(meta.titleKey)).not.toBe(meta.titleKey);
    }
  });

  it('keeps keys, ids, and mount kinds valid for every main-view page panel', () => {
    const entries = Object.entries(MAIN_VIEW_PAGE_PANELS);
    expect(entries).toHaveLength(6);

    for (const [key, meta] of entries) {
      expect(meta.id).toBe(key);
      expect(meta.mount).toBe('main-view');
    }
  });

  it('maps WEB_SHELL_PAGES bijectively to registered panels', () => {
    const registeredPages = [
      ...Object.values(INLINE_PAGE_PANELS),
      ...Object.values(MAIN_VIEW_PAGE_PANELS),
    ]
      .map((panel) => panel.urlPage)
      .filter((page): page is NonNullable<typeof page> => page !== undefined);

    expect(new Set(registeredPages).size).toBe(registeredPages.length);
    expect([...registeredPages].sort()).toEqual([...WEB_SHELL_PAGES].sort());

    for (const page of WEB_SHELL_PAGES) {
      const panel = getPagePanelByUrlPage(page);
      expect(panel).toBeDefined();
      expect(panel?.urlPage).toBe(page);
      if (page === 'settings') {
        expect(panel?.primaryNavItem).toBeUndefined();
      } else {
        expect(panel?.primaryNavItem).toBeDefined();
      }
    }
  });

  it('pins the metadata contract for every inline and main-view page panel', () => {
    const inlineContract = Object.fromEntries(
      Object.values(INLINE_PAGE_PANELS).map((meta) => [
        meta.id,
        [
          meta.titleKey,
          meta.urlPage ?? null,
          meta.primaryNavItem ?? null,
          meta.ownHeader,
          meta.initialFocus ?? null,
          meta.shadowDom,
          meta.sidebarHighlight ?? null,
          meta.hubGroup ?? null,
        ],
      ]),
    );

    expect(inlineContract).toEqual({
      settings: [
        'settings.title',
        'settings',
        null,
        false,
        null,
        false,
        null,
        null,
      ],
      status: ['daemon.title', null, null, false, null, false, null, null],
      sessions: [
        'sessionsOverview.title',
        null,
        null,
        false,
        null,
        false,
        null,
        null,
      ],
      monitor: ['monitor.title', null, null, false, null, false, null, null],
      extensions: [
        'extensions.manage.title',
        null,
        null,
        true,
        'heading',
        true,
        'home',
        null,
      ],
      mcp: ['mcp.title', null, null, true, null, true, 'home', null],
      skills: ['skills.title', null, null, true, null, true, 'home', null],
      plugins: [
        'plugins.title',
        'plugins',
        'plugins',
        true,
        'plugin-tab',
        true,
        null,
        null,
      ],
      agents: ['agents.title', null, null, true, null, true, 'home', null],
      channels: [
        'sidebar.channelSettings',
        'channels',
        'channels',
        true,
        'heading',
        true,
        null,
        'channels',
      ],
      'channel-events': [
        'channels.tabs.logs',
        'channel-events',
        'channelEvents',
        true,
        'heading',
        true,
        null,
        'channels',
      ],
      'event-inbox': [
        'eventInbox.title',
        'event-inbox',
        'eventInbox',
        true,
        'heading',
        false,
        null,
        null,
      ],
      live: [
        'sidebar.liveSettings',
        'live',
        'live',
        true,
        'heading',
        false,
        null,
        null,
      ],
      workspaces: [
        'workspacesOverview.title',
        null,
        null,
        true,
        'heading',
        false,
        null,
        null,
      ],
    });

    const mainViewContract = Object.fromEntries(
      Object.values(MAIN_VIEW_PAGE_PANELS).map((meta) => [
        meta.id,
        [meta.urlPage ?? null, meta.primaryNavItem ?? null],
      ]),
    );

    expect(mainViewContract).toEqual({
      cockpit: [null, null],
      scheduledTasks: ['scheduled-tasks', 'scheduledTasks'],
      prWatches: ['pr-watches', 'prWatches'],
      workflows: [null, null],
      goals: ['goals', 'goals'],
      artifacts: ['artifacts', 'artifacts'],
    });
  });

  it('keeps shadowDom and mountKey aligned for panels sharing a hubGroup', () => {
    const byHub = new Map<string, BuiltinActivePanel[]>();
    for (const panel of Object.values(INLINE_PAGE_PANELS)) {
      if (!panel.hubGroup) continue;
      const list = byHub.get(panel.hubGroup) ?? [];
      list.push(panel.id);
      byHub.set(panel.hubGroup, list);
    }

    expect(byHub.get('channels')).toEqual(['channels', 'channel-events']);

    for (const [hubGroup, ids] of byHub) {
      const shadowValues = new Set(
        ids.map((id) => INLINE_PAGE_PANELS[id].shadowDom),
      );
      expect(shadowValues.size).toBe(1);
      for (const id of ids) {
        expect(getInlinePanelMountKey(id)).toBe(hubGroup);
      }
    }
  });

  it('guards own-property lookups against null, custom keys, and prototype keys', () => {
    expect(getInlinePagePanel(null)).toBeUndefined();
    expect(getInlinePagePanel(undefined)).toBeUndefined();
    expect(getInlinePagePanel('custom:bi')).toBeUndefined();
    expect(getInlinePagePanel('toString')).toBeUndefined();
    expect(getInlinePagePanel('__proto__')).toBeUndefined();

    expect(getMainViewPagePanel(null)).toBeUndefined();
    expect(getMainViewPagePanel('chat')).toBeUndefined();
    expect(getMainViewPagePanel('split')).toBeUndefined();
    expect(getMainViewPagePanel('constructor')).toBeUndefined();

    expect(isShadowDomPagePanel('toString')).toBe(false);
    expect(isChannelsHubPanel('channels')).toBe(true);
    expect(isChannelsHubPanel('channel-events')).toBe(true);
    expect(isChannelsHubPanel('plugins')).toBe(false);
  });

  it('resolves sidebar active page for slash-command panels, channels hub, and custom panels', () => {
    for (const id of ['extensions', 'mcp', 'skills', 'agents'] as const) {
      expect(
        resolveSidebarPageForInlinePanel(id, {
          channelNavigationEnabled: false,
        }),
      ).toBe('home');
      expect(
        resolveSidebarPageForInlinePanel(id, {
          channelNavigationEnabled: true,
        }),
      ).toBe('home');
    }

    expect(
      resolveSidebarPageForInlinePanel('channel-events', {
        channelNavigationEnabled: false,
      }),
    ).toBe('channels');
    expect(
      resolveSidebarPageForInlinePanel('channel-events', {
        channelNavigationEnabled: true,
      }),
    ).toBe('channel-events');
    expect(
      resolveSidebarPageForInlinePanel('channels', {
        channelNavigationEnabled: false,
      }),
    ).toBe('channels');
    expect(
      resolveSidebarPageForInlinePanel('plugins', {
        channelNavigationEnabled: false,
      }),
    ).toBe('plugins');
    expect(
      resolveSidebarPageForInlinePanel('custom:analytics', {
        channelNavigationEnabled: false,
      }),
    ).toBe('custom:analytics');
    expect(
      resolveSidebarPageForInlinePanel(null, {
        channelNavigationEnabled: false,
      }),
    ).toBeNull();
  });

  it('derives the visible navigation URL page from inline panel first, then mainView', () => {
    expect(getVisibleNavigationPage('plugins', 'chat')).toBe('plugins');
    expect(getVisibleNavigationPage('channel-events', 'chat')).toBe(
      'channel-events',
    );
    expect(getVisibleNavigationPage('settings', 'scheduledTasks')).toBe(
      'settings',
    );
    expect(getVisibleNavigationPage('sessions', 'chat')).toBeUndefined();
    expect(getVisibleNavigationPage('sessions', 'scheduledTasks')).toBe(
      'scheduled-tasks',
    );
    expect(getVisibleNavigationPage('custom:demo', 'goals')).toBe('goals');
    expect(getVisibleNavigationPage(null, 'prWatches')).toBe('pr-watches');
    expect(getVisibleNavigationPage(null, 'artifacts')).toBe('artifacts');
    expect(getVisibleNavigationPage(null, 'workflows')).toBeUndefined();
    expect(getVisibleNavigationPage(null, 'cockpit')).toBeUndefined();
    expect(getVisibleNavigationPage(null, 'split')).toBeUndefined();
    expect(getVisibleNavigationPage(null, 'chat')).toBeUndefined();
  });
});
