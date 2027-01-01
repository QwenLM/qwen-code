/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type {
  DaemonChannelsSnapshot,
  DaemonSessionSummary,
  DaemonWorkspaceMcpServerStatus,
  DaemonWorkspaceMcpStatus,
} from '@qwen-code/sdk/daemon';
import {
  dropExpiredFacets,
  formatOverviewValue,
  isOverviewFacetKnown,
  isRuntimeDiscoveredFacet,
  mergeOverviewSnapshots,
  overviewDetail,
  overviewFacetHasIssue,
  summarizeChannels,
  summarizeExtensions,
  summarizeHooks,
  summarizeMcp,
  summarizeSessions,
  summarizeSkills,
  type WorkspaceOverviewSnapshot,
} from './workspaceOverviewModel';

function server(
  overrides: Partial<DaemonWorkspaceMcpServerStatus>,
): DaemonWorkspaceMcpServerStatus {
  return {
    kind: 'mcp_server',
    name: 'srv',
    status: 'ok',
    transport: 'stdio',
    disabled: false,
    ...overrides,
  } as DaemonWorkspaceMcpServerStatus;
}

function mcpStatus(
  overrides: Partial<DaemonWorkspaceMcpStatus>,
): DaemonWorkspaceMcpStatus {
  return {
    v: 1,
    workspaceCwd: '/tmp/ws',
    initialized: true,
    discoveryState: 'completed',
    servers: [],
    ...overrides,
  };
}

describe('summarizeSessions', () => {
  it('counts running and attention-needing sessions', () => {
    const sessions = [
      { sessionId: 'a', workspaceCwd: '/w', hasActivePrompt: true },
      { sessionId: 'b', workspaceCwd: '/w', isWaitingForPermission: true },
      {
        sessionId: 'c',
        workspaceCwd: '/w',
        hasActivePrompt: true,
        pendingInteractionCount: 2,
      },
      { sessionId: 'd', workspaceCwd: '/w' },
    ] as DaemonSessionSummary[];
    expect(summarizeSessions(sessions, true)).toEqual({
      total: 4,
      running: 2,
      attention: 2,
      truncated: true,
    });
  });

  it('counts a session waiting on a user question as needing attention', () => {
    // Live state carries isWaitingForUserQuestion without a pending
    // interaction count, so the flag must count on its own.
    const sessions = [
      { sessionId: 'a', workspaceCwd: '/w', isWaitingForUserQuestion: true },
    ] as DaemonSessionSummary[];
    expect(summarizeSessions(sessions)).toEqual({
      total: 1,
      running: 0,
      attention: 1,
      truncated: false,
    });
  });
});

describe('summarizeHooks', () => {
  it('counts hooks and carries the disabled flag', () => {
    expect(
      summarizeHooks({
        v: 1,
        workspaceCwd: '/w',
        initialized: true,
        disabled: true,
        hooks: [{ name: 'a' }, { name: 'b' }] as never,
        events: { BeforeTool: {} } as never,
      }),
    ).toEqual({
      initialized: true,
      count: 2,
      disabled: true,
      untrusted: 0,
      broken: 0,
    });
  });

  it('counts trust-withheld hooks and flags the facet', () => {
    const hooks = summarizeHooks({
      v: 1,
      workspaceCwd: '/w',
      initialized: true,
      disabled: false,
      hooks: [
        { enabled: true },
        { enabled: false, disabledReason: 'untrusted' },
        { enabled: false, disabledReason: 'registryDisabled' },
        { enabled: false },
      ] as never,
      events: {} as never,
    });
    expect(hooks.untrusted).toBe(1);
    const snapshot: WorkspaceOverviewSnapshot = { hooks, fetchedAt: 0 };
    expect(formatOverviewValue(snapshot, 'hooks')).toBe('4');
    expect(overviewFacetHasIssue(snapshot, 'hooks')).toBe(true);
  });

  it('counts broken hooks from the daemon count or per-hook health', () => {
    const fromCount = summarizeHooks({
      v: 1,
      workspaceCwd: '/w',
      initialized: true,
      disabled: false,
      brokenCount: 2,
      hooks: [{ enabled: true }] as never,
      events: {} as never,
    });
    expect(fromCount.broken).toBe(2);
    const fromHealth = summarizeHooks({
      v: 1,
      workspaceCwd: '/w',
      initialized: true,
      disabled: false,
      hooks: [
        { enabled: true, health: { status: 'broken' } },
        { enabled: true, health: { status: 'ok' } },
        { enabled: true },
      ] as never,
      events: {} as never,
    });
    expect(fromHealth.broken).toBe(1);
    const snapshot: WorkspaceOverviewSnapshot = {
      hooks: fromHealth,
      fetchedAt: 0,
    };
    expect(overviewFacetHasIssue(snapshot, 'hooks')).toBe(true);
    const t = (key: string, vars?: Record<string, string | number>) =>
      `${key}:${vars?.['broken'] ?? ''}`;
    expect(overviewDetail(t as never, snapshot, 'hooks')).toBe(
      'sidebar.overview.hooksBroken:1',
    );
  });

  it('does not flag broken or untrusted hooks as an issue when hooks are disabled', () => {
    const disabledSnapshot: WorkspaceOverviewSnapshot = {
      hooks: {
        initialized: true,
        count: 2,
        disabled: true,
        untrusted: 1,
        broken: 1,
      },
      fetchedAt: 0,
    };
    expect(overviewFacetHasIssue(disabledSnapshot, 'hooks')).toBe(false);
    const t = (key: string, vars?: Record<string, string | number>) =>
      `${key}:${vars?.['count'] ?? ''}`;
    expect(overviewDetail(t as never, disabledSnapshot, 'hooks')).toBe(
      'sidebar.overview.hooksDisabled:2',
    );
  });

  it('keeps an uninitialized runtime unknown', () => {
    const snapshot: WorkspaceOverviewSnapshot = {
      hooks: summarizeHooks({
        v: 1,
        workspaceCwd: '/w',
        initialized: false,
        disabled: false,
        hooks: [],
        events: {},
      }),
      fetchedAt: 1,
    };
    expect(isOverviewFacetKnown(snapshot, 'hooks')).toBe(false);
    expect(
      isOverviewFacetKnown(
        {
          hooks: {
            initialized: true,
            count: 0,
            disabled: false,
            untrusted: 0,
            broken: 0,
          },
          fetchedAt: 1,
        },
        'hooks',
      ),
    ).toBe(true);
  });
  it('exposes the reported pending approval even before child initialization', () => {
    const snapshot: WorkspaceOverviewSnapshot = {
      hooks: summarizeHooks({
        v: 1,
        workspaceCwd: '/w',
        initialized: false,
        disabled: false,
        hooks: [],
        events: {},
        pendingApproval: true,
        pendingApprovalHooks: ['PreToolUse echo local-check'],
      }),
      fetchedAt: 1,
    };
    expect(snapshot.hooks).toMatchObject({
      initialized: true,
      count: 1,
      disabled: false,
      untrusted: 1,
      broken: 0,
    });
    expect(isOverviewFacetKnown(snapshot, 'hooks')).toBe(true);
  });
});

describe('isRuntimeDiscoveredFacet', () => {
  it('separates ACP-discovered facets from daemon-side ones', () => {
    expect(
      (['mcp', 'skills', 'hooks'] as const).map(isRuntimeDiscoveredFacet),
    ).toEqual([true, true, true]);
    expect(
      (['extensions', 'channels', 'context'] as const).map(
        isRuntimeDiscoveredFacet,
      ),
    ).toEqual([false, false, false]);
  });
});

describe('context facet', () => {
  it('treats the daemon answer for a workspace without context files as a known zero', () => {
    // The memory route is filesystem-only: `initialized: false` with no files
    // is its definitive "nothing here", not a runtime still starting.
    const snapshot: WorkspaceOverviewSnapshot = {
      context: { initialized: false, fileCount: 0, ruleCount: 0 },
      fetchedAt: 1,
    };
    expect(isOverviewFacetKnown(snapshot, 'context')).toBe(true);
    expect(isOverviewFacetKnown({ fetchedAt: 1 }, 'context')).toBe(false);
  });
});

describe('summarizeMcp', () => {
  it('separates connected, failed and disabled servers', () => {
    const summary = summarizeMcp(
      mcpStatus({
        servers: [
          server({ name: 'a', mcpStatus: 'connected' }),
          server({ name: 'b', mcpStatus: 'disconnected', status: 'error' }),
          server({ name: 'c', disabled: true, status: 'error' }),
          server({ name: 'd', mcpStatus: 'connecting' }),
        ],
      }),
    );
    expect(summary).toEqual({
      initialized: true,
      discoveryState: 'completed',
      configured: 4,
      connected: 1,
      failed: 1,
      disabled: 1,
    });
  });

  it('excludes bundled and runtime-only pool diagnostic servers from configured counts', () => {
    const summary = summarizeMcp(
      mcpStatus({
        servers: [
          server({
            name: 'generated-ui',
            mcpStatus: 'connected',
            configOrigin: 'bundled',
            entryCount: 1,
          }),
          server({
            name: 'pool-only-runtime',
            mcpStatus: 'connected',
            configOrigin: 'runtime',
            entryCount: 1,
          }),
          server({
            name: 'configured-pooled',
            mcpStatus: 'connected',
            configOrigin: 'workspace_settings',
            entryCount: 1,
            config: { command: 'node', args: ['server.js'] },
          }),
          server({
            name: 'configured-extension',
            mcpStatus: 'connected',
            configOrigin: 'extension',
            entryCount: 1,
          }),
          server({
            name: 'runtime-configured-pooled',
            mcpStatus: 'connected',
            configOrigin: 'runtime',
            entryCount: 1,
            config: { command: 'node', args: ['runtime.js'] },
            resourceCount: 1,
          }),
          server({
            name: 'runtime-sdk-unpooled',
            mcpStatus: 'connected',
            configOrigin: 'runtime',
            resourceCount: 1,
          }),
          server({
            name: 'runtime-websocket-pooled',
            mcpStatus: 'connected',
            configOrigin: 'runtime',
            entryCount: 1,
            resourceCount: 0,
          }),
          server({
            name: 'runtime-disabled-stdio-pooled',
            mcpStatus: 'disconnected',
            disabled: true,
            configOrigin: 'runtime',
            entryCount: 1,
            config: { command: 'node', args: ['runtime.js'] },
          }),
          server({
            name: 'runtime-disabled-no-pool',
            mcpStatus: 'disconnected',
            disabled: true,
            configOrigin: 'runtime',
          }),
          server({ name: 'a', mcpStatus: 'connected' }),
        ],
      }),
    );
    expect(summary).toEqual({
      initialized: true,
      discoveryState: 'completed',
      configured: 8,
      connected: 6,
      failed: 0,
      disabled: 2,
    });

    const bundledOnly = summarizeMcp(
      mcpStatus({
        servers: [
          server({
            name: 'generated-ui',
            mcpStatus: 'connected',
            configOrigin: 'bundled',
            entryCount: 1,
          }),
        ],
      }),
    );
    expect(bundledOnly).toMatchObject({
      configured: 0,
      connected: 0,
      failed: 0,
      disabled: 0,
    });
  });

  it('keeps the idle placeholder unknown rather than reporting zero', () => {
    const snapshot: WorkspaceOverviewSnapshot = {
      mcp: summarizeMcp(
        mcpStatus({ initialized: false, discoveryState: undefined }),
      ),
      fetchedAt: 1,
    };
    expect(isOverviewFacetKnown(snapshot, 'mcp')).toBe(false);
    expect(overviewFacetHasIssue(snapshot, 'mcp')).toBe(false);
  });

  it('flags an issue when a server failed or never came up after discovery', () => {
    const failed: WorkspaceOverviewSnapshot = {
      mcp: summarizeMcp(
        mcpStatus({
          servers: [server({ mcpStatus: 'disconnected', status: 'error' })],
        }),
      ),
      fetchedAt: 1,
    };
    expect(overviewFacetHasIssue(failed, 'mcp')).toBe(true);

    const notUp: WorkspaceOverviewSnapshot = {
      mcp: summarizeMcp(
        mcpStatus({
          servers: [
            server({ name: 'a', mcpStatus: 'connected' }),
            server({ name: 'b', mcpStatus: 'disconnected' }),
          ],
        }),
      ),
      fetchedAt: 1,
    };
    expect(overviewFacetHasIssue(notUp, 'mcp')).toBe(true);

    const stillDiscovering: WorkspaceOverviewSnapshot = {
      mcp: summarizeMcp(
        mcpStatus({
          discoveryState: 'in_progress',
          servers: [server({ mcpStatus: 'connecting' })],
        }),
      ),
      fetchedAt: 1,
    };
    expect(overviewFacetHasIssue(stillDiscovering, 'mcp')).toBe(false);

    // While discovery is still running, a not-yet-connected but healthy
    // server is neither failed nor an issue.
    const spinningUp = summarizeMcp(
      mcpStatus({
        discoveryState: 'in_progress',
        servers: [server({ mcpStatus: 'disconnected', status: 'ok' })],
      }),
    );
    expect(spinningUp.failed).toBe(0);
    expect(spinningUp.connected).toBe(0);
    expect(
      overviewFacetHasIssue({ mcp: spinningUp, fetchedAt: 1 }, 'mcp'),
    ).toBe(false);

    // A server that errored while discovery is still running is an issue
    // right away; the completed-discovery undershoot is not the only path.
    const crashedEarly = summarizeMcp(
      mcpStatus({
        discoveryState: 'in_progress',
        servers: [server({ status: 'error', mcpStatus: 'disconnected' })],
      }),
    );
    expect(crashedEarly.failed).toBe(1);
    expect(
      overviewFacetHasIssue({ mcp: crashedEarly, fetchedAt: 1 }, 'mcp'),
    ).toBe(true);

    const disabledOnly: WorkspaceOverviewSnapshot = {
      mcp: summarizeMcp(mcpStatus({ servers: [server({ disabled: true })] })),
      fetchedAt: 1,
    };
    expect(overviewFacetHasIssue(disabledOnly, 'mcp')).toBe(false);
  });
});

describe('summarizeSkills / summarizeExtensions / summarizeChannels', () => {
  it('counts enabled skills', () => {
    expect(
      summarizeSkills({
        v: 1,
        workspaceCwd: '/w',
        initialized: true,
        skills: [{ name: 'a' }, { name: 'b', disabledReason: 'hard' }] as never,
      }),
    ).toEqual({ initialized: true, total: 2, enabled: 1 });
  });

  it('keeps an uninitialized skills placeholder unknown', () => {
    const idle = summarizeSkills({
      v: 1,
      workspaceCwd: '/w',
      initialized: false,
      skills: [],
    });
    expect(isOverviewFacetKnown({ skills: idle, fetchedAt: 1 }, 'skills')).toBe(
      false,
    );
    expect(
      isOverviewFacetKnown(
        { skills: { initialized: true, total: 0, enabled: 0 }, fetchedAt: 1 },
        'skills',
      ),
    ).toBe(true);
  });

  it('counts active extensions from the projection', () => {
    expect(
      summarizeExtensions({
        v: 1,
        workspaceId: 'w',
        workspaceCwd: '/w',
        trusted: true,
        desiredGeneration: 0,
        appliedGeneration: 0,
        desiredManifestRevision: null,
        appliedManifestRevision: null,
        extensions: [
          { extensionId: 'a', effectiveActivation: 'enabled' },
          { extensionId: 'b', effectiveActivation: 'disabled' },
        ] as never,
      }),
    ).toEqual({ total: 2, active: 1 });
  });

  it('counts connected and failed channel instances', () => {
    const snapshot: DaemonChannelsSnapshot = {
      revision: '1',
      instances: {
        gh: { runtime: { state: 'connected' } },
        gl: { runtime: { state: 'partial' } },
        qq: { runtime: { state: 'error', lastError: 'boom' } },
        off: { runtime: { state: 'stopped' } },
      } as never,
    };
    expect(summarizeChannels(snapshot)).toEqual({
      configured: 4,
      connected: 2,
      failed: 1,
    });
    expect(
      overviewFacetHasIssue(
        { channels: summarizeChannels(snapshot), fetchedAt: 1 },
        'channels',
      ),
    ).toBe(true);
  });
});

describe('mergeOverviewSnapshots', () => {
  it('keeps a facet from the previous round when the new round did not answer', () => {
    const previous: WorkspaceOverviewSnapshot = {
      mcp: {
        initialized: true,
        configured: 1,
        connected: 1,
        failed: 0,
        disabled: 0,
      },
      skills: { initialized: true, total: 3, enabled: 3 },
      fetchedAt: 1,
    };
    const next: WorkspaceOverviewSnapshot = {
      skills: { initialized: true, total: 4, enabled: 4 },
      fetchedAt: 2,
    };
    expect(
      mergeOverviewSnapshots(previous, next, new Set(['mcp', 'skills'])),
    ).toEqual({
      mcp: previous.mcp,
      skills: next.skills,
      fetchedAt: 2,
    });
  });

  it('lets a fresh idle placeholder overwrite a previously known facet', () => {
    // The ACP child died: the daemon now answers the placeholder, and the
    // chip must go back to unknown rather than freeze on the old count.
    const previous: WorkspaceOverviewSnapshot = {
      mcp: {
        initialized: true,
        configured: 2,
        connected: 2,
        failed: 0,
        disabled: 0,
      },
      fetchedAt: 1,
    };
    const next: WorkspaceOverviewSnapshot = {
      mcp: summarizeMcp(
        mcpStatus({ initialized: false, discoveryState: undefined }),
      ),
      fetchedAt: 2,
    };
    const merged = mergeOverviewSnapshots(previous, next, new Set(['mcp']));
    expect(merged.mcp?.initialized).toBe(false);
    expect(isOverviewFacetKnown(merged, 'mcp')).toBe(false);
  });

  it('drops an expired facet instead of carrying it over', () => {
    const previous: WorkspaceOverviewSnapshot = {
      skills: { initialized: true, total: 3, enabled: 3 },
      context: { initialized: true, fileCount: 1, ruleCount: 2 },
      fetchedAt: 1,
    };
    const merged = mergeOverviewSnapshots(
      previous,
      { fetchedAt: 2 },
      new Set(['skills', 'context']),
      new Set(['context']),
    );
    expect(merged).toEqual({ skills: previous.skills, fetchedAt: 2 });
  });

  it('trims expired facets from a snapshot without touching the rest', () => {
    const snapshot: WorkspaceOverviewSnapshot = {
      skills: { initialized: true, total: 3, enabled: 3 },
      context: { initialized: true, fileCount: 1, ruleCount: 2 },
      fetchedAt: 5,
    };
    expect(dropExpiredFacets(snapshot, new Set(['context']))).toEqual({
      skills: snapshot.skills,
      fetchedAt: 5,
    });
    expect(dropExpiredFacets(snapshot, new Set())).toBe(snapshot);
  });

  it('drops facets that are no longer requested', () => {
    const previous: WorkspaceOverviewSnapshot = {
      skills: { initialized: true, total: 3, enabled: 3 },
      context: { initialized: true, fileCount: 1, ruleCount: 2 },
      fetchedAt: 1,
    };
    expect(
      mergeOverviewSnapshots(
        previous,
        { skills: previous.skills, fetchedAt: 2 },
        new Set(['skills']),
      ),
    ).toEqual({ skills: previous.skills, fetchedAt: 2 });
  });
});

describe('formatOverviewValue', () => {
  const snapshot: WorkspaceOverviewSnapshot = {
    mcp: {
      initialized: true,
      discoveryState: 'completed',
      configured: 4,
      connected: 3,
      failed: 1,
      disabled: 0,
    },
    skills: { initialized: true, total: 12, enabled: 11 },
    extensions: { total: 4, active: 4 },
    channels: { configured: 2, connected: 2, failed: 0 },
    context: { initialized: true, fileCount: 2, ruleCount: 5 },
    fetchedAt: 1,
  };

  it('formats known facets and leaves unknown ones undefined', () => {
    expect(formatOverviewValue(snapshot, 'mcp')).toBe('3/4');
    expect(formatOverviewValue(snapshot, 'skills')).toBe('11');
    expect(formatOverviewValue(snapshot, 'extensions')).toBe('4');
    expect(formatOverviewValue(snapshot, 'channels')).toBe('2/2');
    // Context shows the file count, never the rule count or their sum.
    expect(formatOverviewValue(snapshot, 'context')).toBe('2');
    // The daemon reads context files itself: no files is a known zero.
    expect(
      formatOverviewValue(
        {
          context: { initialized: false, fileCount: 0, ruleCount: 0 },
          fetchedAt: 1,
        },
        'context',
      ),
    ).toBe('0');
    // A runtime facet that has not reported is unknown, never "0".
    expect(
      formatOverviewValue(
        {
          mcp: {
            initialized: false,
            configured: 0,
            connected: 0,
            failed: 0,
            disabled: 0,
          },
          fetchedAt: 1,
        },
        'mcp',
      ),
    ).toBeUndefined();
    expect(formatOverviewValue(undefined, 'mcp')).toBeUndefined();
  });

  it('counts MCP against enabled servers only', () => {
    expect(
      formatOverviewValue(
        {
          mcp: {
            initialized: true,
            configured: 2,
            connected: 0,
            failed: 0,
            disabled: 2,
          },
          fetchedAt: 1,
        },
        'mcp',
      ),
    ).toBe('0');
    expect(
      formatOverviewValue(
        {
          mcp: {
            initialized: true,
            configured: 4,
            connected: 2,
            failed: 1,
            disabled: 1,
          },
          fetchedAt: 1,
        },
        'mcp',
      ),
    ).toBe('2/3');
  });

  it('renders a workspace without channel instances as 0, not 0/0', () => {
    expect(
      formatOverviewValue(
        { channels: { configured: 0, connected: 0, failed: 0 }, fetchedAt: 1 },
        'channels',
      ),
    ).toBe('0');
  });

  it('keeps an uninitialized skills placeholder unknown', () => {
    expect(
      formatOverviewValue(
        {
          skills: { initialized: false, total: 0, enabled: 0 },
          fetchedAt: 1,
        },
        'skills',
      ),
    ).toBeUndefined();
  });

  it('shows the active/total split only when they differ', () => {
    expect(
      formatOverviewValue(
        { extensions: { total: 4, active: 2 }, fetchedAt: 1 },
        'extensions',
      ),
    ).toBe('2/4');
  });

  it('formats the opt-in hooks facet, including its disabled state', () => {
    expect(
      formatOverviewValue(
        {
          hooks: {
            initialized: true,
            count: 3,
            disabled: true,
            untrusted: 0,
            broken: 0,
          },
          fetchedAt: 1,
        },
        'hooks',
      ),
    ).toBe('3');
    expect(
      formatOverviewValue(
        {
          hooks: {
            initialized: true,
            count: 1,
            disabled: false,
            untrusted: 0,
            broken: 0,
          },
          fetchedAt: 1,
        },
        'hooks',
      ),
    ).toBe('1');
    // Hooks are opt-in: uninitialized is unknown, never zero.
    expect(
      formatOverviewValue(
        {
          hooks: {
            initialized: false,
            count: 0,
            disabled: false,
            untrusted: 0,
            broken: 0,
          },
          fetchedAt: 1,
        },
        'hooks',
      ),
    ).toBeUndefined();
  });

  it('shows a managed extension count without a label prefix', () => {
    const t = (key: string, vars?: Record<string, string | number>) =>
      vars ? `${key}:${JSON.stringify(vars)}` : `T(${key})`;
    expect(
      overviewDetail(
        t as never,
        { extensions: { total: 3 }, fetchedAt: 1 },
        'extensions',
      ),
    ).toBe('3');
    expect(
      overviewDetail(
        t as never,
        { extensions: { total: 3, active: 2 }, fetchedAt: 1 },
        'extensions',
      ),
    ).toBe('sidebar.overview.extensionsDetail:{"total":3,"active":2}');
    expect(
      overviewDetail(
        t as never,
        { channels: { configured: 2 }, fetchedAt: 1 },
        'channels',
      ),
    ).toBe('2');
  });
});
