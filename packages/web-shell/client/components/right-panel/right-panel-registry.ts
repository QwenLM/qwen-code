/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ArtifactPanelTab } from '../artifacts/ArtifactPanel';

export type BuiltinRightPanelTabKind = Exclude<
  ArtifactPanelTab['kind'],
  'pending'
>;

/**
 * Single-source metadata for every built-in right-panel tab kind.
 *
 * Aligns with `docs/design/2026-12-18-web-shell-panel-registry.md` (S4): adding
 * a new variant to `ArtifactPanelTab` requires declaring its ownership,
 * keep-alive, persistence, and tab-strip chrome flags here.
 */
export interface RightPanelTabSpec {
  readonly kind: BuiltinRightPanelTabKind;
  /** Whether the tab resolves files/actions against a specific workspace target. */
  readonly workspaceScoped: boolean;
  /** Whether the tab stays mounted (hidden via `hidden`/CSS) while inactive. */
  readonly keepAlive: boolean;
  /** Whether the tab kind is eligible for persisted session tab restoration. */
  readonly persistable: boolean;
  /** Whether the tab strip omits a leading icon and displays the title alone. */
  readonly hidesTabIcon?: boolean;
  /** Whether the tab icon uses the artifact thumbnail chrome class. */
  readonly usesArtifactIconChrome?: boolean;
}

export const RIGHT_PANEL_TAB_SPECS = Object.freeze({
  files: {
    kind: 'files',
    workspaceScoped: false,
    keepAlive: true,
    persistable: true,
  },
  web_preview: {
    kind: 'web_preview',
    workspaceScoped: false,
    keepAlive: true,
    persistable: true,
  },
  source: {
    kind: 'source',
    workspaceScoped: false,
    keepAlive: false,
    persistable: false,
  },
  review: {
    kind: 'review',
    workspaceScoped: true,
    keepAlive: false,
    persistable: true,
  },
  file: {
    kind: 'file',
    workspaceScoped: true,
    keepAlive: false,
    persistable: true,
  },
  artifact: {
    kind: 'artifact',
    workspaceScoped: true,
    keepAlive: false,
    persistable: true,
    usesArtifactIconChrome: true,
  },
  scheduled_task: {
    kind: 'scheduled_task',
    workspaceScoped: true,
    keepAlive: false,
    persistable: true,
  },
  image: {
    kind: 'image',
    workspaceScoped: false,
    keepAlive: false,
    persistable: true,
  },
  subagent: {
    kind: 'subagent',
    workspaceScoped: false,
    keepAlive: false,
    persistable: true,
  },
  monitor: {
    kind: 'monitor',
    workspaceScoped: false,
    keepAlive: false,
    persistable: true,
  },
  shell: {
    kind: 'shell',
    workspaceScoped: false,
    keepAlive: false,
    persistable: true,
  },
  side_task: {
    kind: 'side_task',
    workspaceScoped: false,
    keepAlive: false,
    persistable: true,
  },
  session: {
    kind: 'session',
    workspaceScoped: false,
    keepAlive: false,
    persistable: false,
    hidesTabIcon: true,
  },
  terminal: {
    kind: 'terminal',
    workspaceScoped: false,
    keepAlive: true,
    persistable: true,
  },
  trajectory: {
    kind: 'trajectory',
    workspaceScoped: false,
    keepAlive: false,
    persistable: true,
  },
  token_usage: {
    kind: 'token_usage',
    workspaceScoped: false,
    keepAlive: false,
    persistable: true,
  },
  context_usage: {
    kind: 'context_usage',
    workspaceScoped: false,
    keepAlive: false,
    persistable: true,
  },
  artifacts: {
    kind: 'artifacts',
    workspaceScoped: false,
    keepAlive: false,
    persistable: true,
  },
  workflow: {
    kind: 'workflow',
    workspaceScoped: false,
    keepAlive: false,
    persistable: true,
  },
  team: {
    kind: 'team',
    workspaceScoped: false,
    keepAlive: false,
    persistable: true,
  },
  swarm: {
    kind: 'swarm',
    workspaceScoped: false,
    keepAlive: false,
    persistable: true,
  },
  turn_calls: {
    kind: 'turn_calls',
    workspaceScoped: false,
    keepAlive: false,
    persistable: true,
  },
  pr: {
    kind: 'pr',
    workspaceScoped: true,
    keepAlive: false,
    persistable: true,
  },
  sub_sessions: {
    kind: 'sub_sessions',
    workspaceScoped: false,
    keepAlive: true,
    persistable: true,
  },
} as const satisfies Record<BuiltinRightPanelTabKind, RightPanelTabSpec>);

export type KeepAliveRightPanelTabKind = {
  [K in BuiltinRightPanelTabKind]: (typeof RIGHT_PANEL_TAB_SPECS)[K]['keepAlive'] extends true
    ? K
    : never;
}[BuiltinRightPanelTabKind];

export type NonKeepAliveRightPanelTab = Exclude<
  ArtifactPanelTab,
  { kind: KeepAliveRightPanelTabKind }
>;

export function getRightPanelTabSpec(
  kind: BuiltinRightPanelTabKind,
): RightPanelTabSpec {
  return RIGHT_PANEL_TAB_SPECS[kind];
}

export function isWorkspaceScopedRightPanelTabKind(
  kind: BuiltinRightPanelTabKind,
): boolean {
  return RIGHT_PANEL_TAB_SPECS[kind].workspaceScoped;
}

export function isKeepAliveRightPanelTabKind(
  kind: BuiltinRightPanelTabKind,
): kind is KeepAliveRightPanelTabKind {
  return RIGHT_PANEL_TAB_SPECS[kind].keepAlive;
}

export function isNonKeepAliveRightPanelTab(
  tab: ArtifactPanelTab,
): tab is NonKeepAliveRightPanelTab {
  return tab.kind === 'pending' || !isKeepAliveRightPanelTabKind(tab.kind);
}

export function isPersistableRightPanelTabKind(
  kind: BuiltinRightPanelTabKind,
): boolean {
  return RIGHT_PANEL_TAB_SPECS[kind].persistable;
}

export const PLUGIN_RIGHT_PANEL_TAB_PREFIX = 'plugin:';

export function buildPluginRightPanelTabId(
  tabKey: string,
  instanceId?: string,
): string {
  const normalizedKey = tabKey.trim();
  const normalizedInstance = instanceId?.trim();
  return normalizedInstance
    ? `${PLUGIN_RIGHT_PANEL_TAB_PREFIX}${normalizedKey}:${normalizedInstance}`
    : `${PLUGIN_RIGHT_PANEL_TAB_PREFIX}${normalizedKey}`;
}

export function isPluginRightPanelTabId(tabId: string): boolean {
  return tabId.startsWith(PLUGIN_RIGHT_PANEL_TAB_PREFIX);
}
