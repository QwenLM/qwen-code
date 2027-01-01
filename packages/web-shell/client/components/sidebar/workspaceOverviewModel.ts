/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  DaemonChannelsSnapshot,
  DaemonMcpDiscoveryState,
  DaemonSessionSummary,
  DaemonWorkspaceHooksStatus,
  DaemonWorkspaceMcpStatus,
  DaemonWorkspaceMemoryStatus,
  DaemonWorkspaceSkillsStatus,
  WorkspaceExtensionProjection,
} from '@qwen-code/sdk/daemon';
import type { useI18n } from '../../i18n';
import { isDiagnosticMcpServerRow } from '../../hooks/mcp-status-row-filter';

type Translate = ReturnType<typeof useI18n>['t'];

/**
 * Facets the sidebar can summarize per workspace. Each maps to one
 * workspace-qualified daemon route; the order here is the chip order.
 */
export const WORKSPACE_OVERVIEW_ITEMS = [
  'mcp',
  'skills',
  'extensions',
  'channels',
  'context',
  'hooks',
] as const;

export type WorkspaceOverviewItem = (typeof WORKSPACE_OVERVIEW_ITEMS)[number];

export const DEFAULT_WORKSPACE_OVERVIEW_ITEMS: readonly WorkspaceOverviewItem[] =
  ['mcp', 'skills', 'extensions', 'channels', 'context', 'hooks'];

/** Management pages exposed inside the workspace `⋮` menu. */
export type WorkspaceMenuManagementTarget =
  | 'mcp'
  | 'skills'
  | 'extensions'
  | 'channels'
  | 'settings';

/** Management targets a workspace row or hover details popover can open. */
export type WorkspaceManagementTarget =
  | WorkspaceMenuManagementTarget
  | 'context'
  | 'hooks';

export interface WorkspaceSessionStats {
  /** Sessions in the list the stats were computed from. */
  total: number;
  /** Sessions with a prompt in flight. */
  running: number;
  /** Sessions blocked on the user (permission, question, other interaction). */
  attention: number;
  /** The list was one page of a longer catalog, so `total` is a lower bound. */
  truncated: boolean;
}

export function summarizeSessions(
  sessions: readonly DaemonSessionSummary[],
  truncated = false,
): WorkspaceSessionStats {
  let running = 0;
  let attention = 0;
  for (const session of sessions) {
    if (session.hasActivePrompt) running += 1;
    if (
      session.isWaitingForPermission ||
      session.isWaitingForUserQuestion ||
      (session.pendingInteractionCount ?? 0) > 0
    ) {
      attention += 1;
    }
  }
  return { total: sessions.length, running, attention, truncated };
}

/**
 * MCP, skills, context files and hooks are discovered by the workspace's ACP
 * child. While no child is live the daemon answers with an idle placeholder
 * (`initialized: false`, empty lists); that placeholder must render as
 * "unknown", never as zero.
 */
export interface WorkspaceMcpSummary {
  initialized: boolean;
  discoveryState?: DaemonMcpDiscoveryState;
  configured: number;
  connected: number;
  /** Enabled servers the runtime reports as errored. */
  failed: number;
  disabled: number;
}

export function summarizeMcp(
  status: DaemonWorkspaceMcpStatus,
): WorkspaceMcpSummary {
  // Bundled built-in servers and runtime-only pool diagnostic rows are
  // managed outside user MCP settings; exclude them so starting or reclaiming
  // their pooled process never changes the "configured" count shown here or
  // on the MCP management page.
  const managedServers = status.servers.filter(
    (server) => !isDiagnosticMcpServerRow(server),
  );
  let connected = 0;
  let failed = 0;
  let disabled = 0;
  for (const server of managedServers) {
    if (server.disabled) {
      disabled += 1;
      continue;
    }
    if (server.mcpStatus === 'connected') connected += 1;
    if (server.status === 'error') failed += 1;
  }
  return {
    initialized: status.initialized,
    discoveryState: status.discoveryState,
    configured: managedServers.length,
    connected,
    failed,
    disabled,
  };
}

export interface WorkspaceSkillsSummary {
  initialized: boolean;
  total: number;
  enabled: number;
}

export function summarizeSkills(
  status: DaemonWorkspaceSkillsStatus,
): WorkspaceSkillsSummary {
  return {
    initialized: status.initialized,
    total: status.skills.length,
    enabled: status.skills.filter((skill) => !skill.disabledReason).length,
  };
}

export interface WorkspaceExtensionsSummary {
  total: number;
  active?: number;
}

export function summarizeExtensions(
  projection: WorkspaceExtensionProjection,
): WorkspaceExtensionsSummary {
  return {
    total: projection.extensions.length,
    active: projection.extensions.filter(
      (extension) => extension.effectiveActivation === 'enabled',
    ).length,
  };
}

export interface WorkspaceChannelsSummary {
  configured: number;
  /** Instances whose worker is connected (fully or partially). */
  connected?: number;
  failed?: number;
}

export function summarizeChannels(
  snapshot: DaemonChannelsSnapshot,
): WorkspaceChannelsSummary {
  let connected = 0;
  let failed = 0;
  const instances = Object.values(snapshot.instances);
  for (const instance of instances) {
    const state = instance.runtime?.state;
    if (state === 'connected' || state === 'partial') connected += 1;
    else if (state === 'error') failed += 1;
  }
  return { configured: instances.length, connected, failed };
}

/**
 * Context files are read from disk by the daemon itself (no ACP child), so
 * the route always answers definitively: `initialized: false` is its way of
 * saying no context file exists, and renders as a count of 0.
 */
export interface WorkspaceContextSummary {
  initialized: boolean;
  fileCount: number;
  ruleCount: number;
}

export function summarizeContext(
  status: DaemonWorkspaceMemoryStatus,
): WorkspaceContextSummary {
  return {
    initialized: status.initialized,
    fileCount: status.fileCount,
    ruleCount: status.ruleCount,
  };
}

export interface WorkspaceHooksSummary {
  initialized: boolean;
  count: number;
  disabled: boolean;
  /** Hooks the trust gate withholds (reason 'untrusted'); older daemons omit the reason. */
  untrusted: number;
  /** Hooks whose static health is broken; older daemons omit the field. */
  broken: number;
}

export function summarizeHooks(
  status: DaemonWorkspaceHooksStatus,
): WorkspaceHooksSummary {
  const pendingApproval =
    status.pendingApproval === true
      ? (status.pendingApprovalHooks?.length ?? 0)
      : 0;
  return {
    initialized: status.initialized || pendingApproval > 0,
    count: Math.max(status.hooks.length, pendingApproval),
    disabled: status.disabled,
    untrusted: Math.max(
      pendingApproval,
      status.hooks.filter(
        (hook) => !hook.enabled && hook.disabledReason === 'untrusted',
      ).length,
    ),
    broken:
      status.brokenCount ??
      status.hooks.filter((hook) => hook.health?.status === 'broken').length,
  };
}

/**
 * One workspace's facet summaries. A facet is `undefined` when it was not
 * requested or its fetch failed (older daemon without the route, network
 * blip); the hook keeps the previous value of a facet across a transient
 * failure so a chip does not blank for a whole poll interval.
 */
export interface WorkspaceOverviewSnapshot {
  mcp?: WorkspaceMcpSummary;
  skills?: WorkspaceSkillsSummary;
  extensions?: WorkspaceExtensionsSummary;
  channels?: WorkspaceChannelsSummary;
  context?: WorkspaceContextSummary;
  hooks?: WorkspaceHooksSummary;
  fetchedAt: number;
}

/**
 * Facets the workspace's ACP child discovers, which stay unknown until it
 * reports; extensions, channels and context files are answered by the daemon
 * itself and are known as soon as the route responds.
 */
export function isRuntimeDiscoveredFacet(item: WorkspaceOverviewItem): boolean {
  return item === 'mcp' || item === 'skills' || item === 'hooks';
}

/**
 * Whether a facet carries a countable value. Runtime-discovered facets are
 * unknown until the ACP child reports `initialized`; the rest are known as
 * soon as the daemon answers.
 */
export function isOverviewFacetKnown(
  snapshot: WorkspaceOverviewSnapshot | undefined,
  item: WorkspaceOverviewItem,
): boolean {
  if (!snapshot) return false;
  switch (item) {
    case 'mcp':
      return snapshot.mcp?.initialized === true;
    case 'skills':
      return snapshot.skills?.initialized === true;
    case 'extensions':
      return snapshot.extensions !== undefined;
    case 'channels':
      return snapshot.channels !== undefined;
    case 'context':
      return snapshot.context !== undefined;
    case 'hooks':
      return snapshot.hooks?.initialized === true;
    default:
      return false;
  }
}

/** Facets that warrant the warning tone on their chip. */
export function overviewFacetHasIssue(
  snapshot: WorkspaceOverviewSnapshot | undefined,
  item: WorkspaceOverviewItem,
): boolean {
  if (!isOverviewFacetKnown(snapshot, item)) return false;
  switch (item) {
    case 'mcp': {
      const mcp = snapshot?.mcp;
      if (!mcp) return false;
      if (mcp.failed > 0) return true;
      // Discovery finished but some enabled server never came up.
      return (
        mcp.discoveryState === 'completed' &&
        mcp.connected < mcp.configured - mcp.disabled
      );
    }
    case 'channels':
      return (snapshot?.channels?.failed ?? 0) > 0;
    case 'hooks': {
      const hooks = snapshot?.hooks;
      if (!hooks || hooks.disabled) return false;
      return hooks.untrusted > 0 || hooks.broken > 0;
    }
    default:
      return false;
  }
}

/** Remove facets whose carry-over has expired, keeping everything else. */
export function dropExpiredFacets(
  snapshot: WorkspaceOverviewSnapshot,
  expired: ReadonlySet<WorkspaceOverviewItem>,
): WorkspaceOverviewSnapshot {
  if (expired.size === 0) return snapshot;
  const trimmed: WorkspaceOverviewSnapshot = { fetchedAt: snapshot.fetchedAt };
  for (const item of WORKSPACE_OVERVIEW_ITEMS) {
    const value = snapshot[item];
    if (value !== undefined && !expired.has(item)) {
      Object.assign(trimmed, { [item]: value });
    }
  }
  return trimmed;
}

/**
 * Merge a fresh snapshot over the previous one, keeping a facet's last known
 * value when the new round did not answer for it — unless the facet is in
 * `expired`: a route that keeps failing (an older daemon after a rollback)
 * must eventually show as unavailable instead of a frozen count.
 */
export function mergeOverviewSnapshots(
  previous: WorkspaceOverviewSnapshot | undefined,
  next: WorkspaceOverviewSnapshot,
  requested: ReadonlySet<WorkspaceOverviewItem>,
  expired: ReadonlySet<WorkspaceOverviewItem> = new Set(),
): WorkspaceOverviewSnapshot {
  if (!previous) return next;
  const merged: WorkspaceOverviewSnapshot = { fetchedAt: next.fetchedAt };
  for (const item of WORKSPACE_OVERVIEW_ITEMS) {
    if (!requested.has(item)) continue;
    const value =
      next[item] ?? (expired.has(item) ? undefined : previous[item]);
    // Facet keys and their summary types line up one-to-one; the loop is
    // over the literal union, so assigning through Object.assign only
    // sidesteps the per-key narrowing TypeScript cannot express here.
    if (value !== undefined) Object.assign(merged, { [item]: value });
  }
  return merged;
}

/** The short value printed for a facet, or `undefined` while it is unknown. */
export function formatOverviewValue(
  snapshot: WorkspaceOverviewSnapshot | undefined,
  item: WorkspaceOverviewItem,
): string | undefined {
  if (!isOverviewFacetKnown(snapshot, item) || !snapshot) return undefined;
  switch (item) {
    case 'mcp': {
      const mcp = snapshot.mcp!;
      const enabled = mcp.configured - mcp.disabled;
      return enabled === 0 ? '0' : `${mcp.connected}/${enabled}`;
    }
    case 'skills':
      return String(snapshot.skills!.enabled);
    case 'extensions': {
      const ext = snapshot.extensions!;
      return ext.active === undefined || ext.active === ext.total
        ? String(ext.total)
        : `${ext.active}/${ext.total}`;
    }
    case 'channels': {
      const ch = snapshot.channels!;
      return ch.connected === undefined || ch.configured === 0
        ? String(ch.configured)
        : `${ch.connected}/${ch.configured}`;
    }
    case 'context':
      return String(snapshot.context!.fileCount);
    case 'hooks':
      // The value stays language-neutral; the localized withheld count and
      // remedy live in overviewDetail's tooltip.
      return String(snapshot.hooks!.count);
    default:
      return undefined;
  }
}

/** The long form of a facet's value, used as the tooltip row's title. */
export function overviewDetail(
  t: Translate,
  snapshot: WorkspaceOverviewSnapshot,
  item: WorkspaceOverviewItem,
): string {
  switch (item) {
    case 'mcp': {
      const mcp = snapshot.mcp!;
      return t('sidebar.overview.mcpDetail', {
        configured: mcp.configured,
        connected: mcp.connected,
        failed: mcp.failed,
        disabled: mcp.disabled,
      });
    }
    case 'skills': {
      const skills = snapshot.skills!;
      return t('sidebar.overview.skillsDetail', {
        total: skills.total,
        enabled: skills.enabled,
      });
    }
    case 'extensions': {
      const ext = snapshot.extensions!;
      if (ext.active === undefined)
        return `${t('sidebar.overview.extensions')}: ${ext.total}`;
      return t('sidebar.overview.extensionsDetail', {
        total: ext.total,
        active: ext.active,
      });
    }
    case 'channels': {
      const ch = snapshot.channels!;
      if (ch.connected === undefined || ch.failed === undefined)
        return String(ch.configured);
      return t('sidebar.overview.channelsDetail', {
        configured: ch.configured,
        connected: ch.connected,
        failed: ch.failed,
      });
    }
    case 'context': {
      const ctx = snapshot.context!;
      return t('sidebar.overview.contextDetail', {
        files: ctx.fileCount,
        rules: ctx.ruleCount,
      });
    }
    case 'hooks': {
      const hooks = snapshot.hooks!;
      if (hooks.disabled) {
        return t('sidebar.overview.hooksDisabled', { count: hooks.count });
      }
      if (hooks.broken > 0) {
        return t('sidebar.overview.hooksBroken', {
          count: hooks.count,
          broken: hooks.broken,
        });
      }
      return hooks.untrusted > 0
        ? t('sidebar.overview.hooksUntrusted', {
            count: hooks.count,
            untrusted: hooks.untrusted,
          })
        : t('sidebar.overview.hooksDetail', { count: hooks.count });
    }
    default:
      return '';
  }
}

/**
 * Which management entries a workspace row offers. Kept beside the target type
 * rather than in the menu component so consumers can import it without pulling
 * in the component module (which tests mock).
 */
export function resolveWorkspaceManagementTargets(
  primary: boolean,
  options: { splitSkillsEnabled: boolean; channelManagementEnabled: boolean },
): WorkspaceMenuManagementTarget[] {
  if (primary) return ['mcp', 'skills', 'extensions', 'channels', 'settings'];
  return [
    'mcp',
    ...(options.splitSkillsEnabled ? (['skills'] as const) : []),
    'extensions',
    ...(options.channelManagementEnabled ? (['channels'] as const) : []),
    'settings',
  ];
}
