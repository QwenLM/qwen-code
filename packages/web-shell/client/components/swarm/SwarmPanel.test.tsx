/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ACPToolCall } from '../../adapters/types';
import { I18nProvider } from '../../i18n';
import { TranscriptRenderModeProvider } from '../../transcriptRenderMode';
import { ToolGroup } from '../messages/ToolGroup';
import { SwarmPanel } from './SwarmPanel';
import {
  buildSwarmTabId,
  extractSwarmToolInfo,
  isWorkItemVerifiedDone,
  projectMentionsGraph,
} from './swarm-helpers';
import {
  createSwarmPanelTab,
  parsePersistedSwarmTab,
  restoreSwarmTab,
  serializePersistedSwarmTab,
  upsertSwarmPanelTab,
} from './swarm-tab-persistence';
import type {
  SwarmBoardMessage,
  SwarmMemberRecord,
  SwarmPlanFile,
  SwarmSnapshotDataResponse,
  SwarmSnapshotQuery,
  SwarmSnapshotResponse,
} from './swarm-types';

const BASE_TS = 1_770_000_000_000;

function makeMembers(): SwarmMemberRecord[] {
  return [
    {
      name: 'coordinator',
      role: 'coordinator',
      addedBy: 'coordinator',
      agentId: 'coord-1',
      model: 'qwen3-max',
      workspaceMode: 'inherit',
      workspacePath: '/repo',
      state: 'waiting',
      postsCount: 2,
      lastPostSeq: 5,
      lastReadSeq: 5,
      lastNudgedSeq: 5,
      createdAt: BASE_TS,
    },
    {
      name: 'api',
      role: 'worker',
      addedBy: 'coordinator',
      agentId: 'worker-api',
      conversationId: 'conv-api',
      model: 'qwen3-coder',
      workspaceMode: 'share',
      workspacePath: '/repo/.worktrees/api',
      state: 'working',
      activity: 'Implementing cursor pagination',
      awaitingApproval: true,
      waitingOn: ['qa'],
      postsCount: 2,
      lastPostSeq: 4,
      lastReadSeq: 4,
      lastNudgedSeq: 4,
      createdAt: BASE_TS + 1000,
    },
    {
      name: 'qa',
      role: 'verifier',
      addedBy: 'coordinator',
      agentId: 'worker-qa',
      model: 'qwen3-coder',
      workspaceMode: 'inherit',
      workspacePath: '/repo',
      state: 'waiting',
      postsCount: 1,
      lastPostSeq: 3,
      lastReadSeq: 3,
      lastNudgedSeq: 3,
      createdAt: BASE_TS + 2000,
    },
    {
      name: 'docs',
      role: 'worker',
      addedBy: 'coordinator',
      agentId: 'worker-docs',
      model: 'qwen3-coder',
      workspaceMode: 'branch',
      workspacePath: '/repo/.worktrees/docs',
      state: 'stopped',
      postsCount: 0,
      lastPostSeq: 0,
      lastReadSeq: 2,
      lastNudgedSeq: 2,
      createdAt: BASE_TS + 3000,
    },
    {
      name: 'old-helper',
      role: 'worker',
      addedBy: 'api',
      agentId: 'worker-old',
      model: 'qwen3-coder',
      workspaceMode: 'inherit',
      workspacePath: '/repo',
      state: 'killed',
      postsCount: 1,
      lastPostSeq: 2,
      lastReadSeq: 2,
      lastNudgedSeq: 2,
      createdAt: BASE_TS + 4000,
      killedAt: BASE_TS + 50_000,
    },
    {
      name: 'monitor',
      role: 'monitor',
      addedBy: 'coordinator',
      agentId: 'worker-monitor',
      workspaceMode: 'inherit',
      workspacePath: '/repo',
      state: 'waiting',
      postsCount: 0,
      lastPostSeq: 0,
      lastReadSeq: 5,
      lastNudgedSeq: 5,
      createdAt: BASE_TS + 5000,
    },
  ];
}

function makePosts(): SwarmBoardMessage[] {
  return [
    {
      seq: 1,
      agent: 'coordinator',
      text: '@api Build search pagination endpoint',
      mentions: ['api'],
      all: false,
      refs: [],
      kind: 'brief',
      ts: BASE_TS + 10_000,
    },
    {
      seq: 2,
      agent: 'old-helper',
      text: '@api Found legacy cursor helper in search.ts',
      mentions: ['api'],
      all: false,
      refs: [1],
      kind: 'post',
      ts: BASE_TS + 30_000,
    },
    {
      seq: 3,
      agent: 'qa',
      text: '@api Please verify last-page edge case from #1 and #2',
      mentions: ['api'],
      all: false,
      refs: [1, 2],
      kind: 'post',
      ts: BASE_TS + 70_000,
    },
    {
      seq: 4,
      agent: 'api',
      text:
        '@qa @qa Pagination fix ready for verification, see #3. ' +
        'x'.repeat(340),
      mentions: ['qa', 'qa', 'api'], // duplicate + self-loop to verify dedupe
      all: false,
      refs: [3],
      kind: 'post',
      ts: BASE_TS + 110_000,
    },
    {
      seq: 5,
      agent: 'coordinator',
      text: '@all Sync: API submitted, waiting on QA sign-off for #4',
      mentions: [],
      all: true,
      refs: [4],
      kind: 'post',
      ts: BASE_TS + 150_000,
    },
  ];
}

function makePlan(): SwarmPlanFile {
  return {
    schemaVersion: 1,
    goal: 'Ship cursor pagination with verified tests',
    goalSummary: 'Replace offset pagination across search endpoints',
    threads: [
      {
        id: 'thread-api',
        title: 'Search API',
        // Intentional duplicate 'w1' to verify ID deduplication
        workItemIds: ['w1', 'w1', 'w2'],
      },
      {
        id: 'thread-qa',
        title: 'Integration QA',
        workItemIds: ['w3'],
      },
    ],
    workItems: {
      w1: {
        id: 'w1',
        title: 'Cursor encoder',
        owners: ['api'],
        status: 'done',
        submissionState: 'submitted',
        verificationState: 'passed',
        updatedAt: BASE_TS + 60_000,
      },
      w2: {
        id: 'w2',
        title: 'Last-page cursor fix',
        description: 'Handles empty trailing cursor cleanly',
        owners: ['api'],
        // Submitted by worker with status=done, NOT verified passed!
        status: 'done',
        submissionState: 'submitted',
        verificationState: 'pending',
        updatedAt: BASE_TS + 110_000,
      },
      w3: {
        id: 'w3',
        title: 'Regression verification',
        owners: ['qa'],
        status: 'running',
        updatedAt: BASE_TS + 120_000,
      },
      w4: {
        id: 'w4',
        title: 'Release notes update',
        owners: ['docs'],
        status: 'done',
        updatedAt: BASE_TS + 130_000,
      },
    },
    updatedAt: BASE_TS + 150_000,
  };
}

function makeSnapshotResponse(
  overrides: Partial<SwarmSnapshotDataResponse> = {},
): SwarmSnapshotDataResponse {
  const posts = overrides.posts ?? makePosts();
  const head = overrides.head ?? posts[posts.length - 1]?.seq ?? 0;
  return {
    state: 'live',
    unchanged: false,
    etag: 'etag-1',
    revision: 5,
    rosterKey: 'rk-1',
    swarm: {
      swarmId: 'swarm-alpha',
      sessionId: 'sess-1',
      title: 'Search Pagination Swarm',
      createdAt: BASE_TS,
      updatedAt: BASE_TS + 150_000,
      head,
      revision: 5,
      rosterKey: 'rk-1',
    },
    members: makeMembers(),
    plan: makePlan(),
    head,
    posts,
    incremental: false,
    ...overrides,
  };
}

describe('Swarm entry extraction, tab deduplication & persistence', () => {
  afterEach(() => {
    cleanup();
  });

  it('extracts add/status swarm_result calls, ignores kill/failed calls, and deduplicates strictly by (sessionId, swarmId)', () => {
    const addTool: ACPToolCall = {
      callId: 'c-add',
      toolName: 'swarm',
      title: 'Swarm',
      status: 'completed',
      args: { action: 'add', name: 'api' },
      rawOutput: {
        type: 'swarm_result',
        swarmId: 'swarm-1',
        title: 'Pagination Swarm',
        action: 'add',
        createdAt: BASE_TS,
      },
    };
    const statusTool: ACPToolCall = {
      callId: 'c-status',
      toolName: 'swarm',
      title: 'Swarm',
      status: 'completed',
      args: { action: 'status' },
      rawOutput: {
        type: 'swarm_result',
        swarmId: 'swarm-1',
        title: 'Pagination Swarm v2',
        action: 'status',
      },
    };
    const killTool: ACPToolCall = {
      callId: 'c-kill',
      toolName: 'swarm',
      title: 'Swarm',
      status: 'completed',
      args: { action: 'kill', name: 'api' },
      rawOutput: {
        type: 'swarm_result',
        swarmId: 'swarm-1',
        title: 'Pagination Swarm',
        action: 'kill',
      },
    };

    expect(extractSwarmToolInfo(addTool)).toEqual({
      swarmId: 'swarm-1',
      title: 'Pagination Swarm',
      createdAt: BASE_TS,
      toolCallId: 'c-add',
    });
    expect(extractSwarmToolInfo(statusTool)?.swarmId).toBe('swarm-1');
    expect(extractSwarmToolInfo(killTool)).toBeUndefined();

    expect(buildSwarmTabId('sess-1', 'swarm-1')).toBe(
      buildSwarmTabId('sess-1', 'swarm-1'),
    );
    expect(buildSwarmTabId('sess-1', 'swarm-2')).not.toBe(
      buildSwarmTabId('sess-1', 'swarm-1'),
    );

    const tab1 = createSwarmPanelTab(
      {
        id: 'ignored',
        kind: 'swarm',
        title: 'Pagination Swarm',
        turnId: 'c-add',
        swarmId: 'swarm-1',
      },
      'sess-1',
      '/repo',
    )!;
    const tab1Updated = createSwarmPanelTab(
      {
        id: 'ignored-2',
        kind: 'swarm',
        title: 'Pagination Swarm v2',
        turnId: 'c-status',
        swarmId: 'swarm-1',
      },
      'sess-1',
      '/repo',
    )!;
    const tab2 = createSwarmPanelTab(
      {
        id: 'ignored-3',
        kind: 'swarm',
        title: 'Second Swarm',
        turnId: 'c-add-2',
        swarmId: 'swarm-2',
      },
      'sess-1',
      '/repo',
    )!;

    let tabs = upsertSwarmPanelTab([], tab1);
    tabs = upsertSwarmPanelTab(tabs, tab1Updated);
    expect(tabs).toHaveLength(1);
    expect(tabs[0]?.title).toBe('Pagination Swarm v2');

    tabs = upsertSwarmPanelTab(tabs, tab2);
    expect(tabs).toHaveLength(2);

    const serialized = serializePersistedSwarmTab(tabs[0]!);
    const parsed = parsePersistedSwarmTab(
      serialized as unknown as Record<string, unknown>,
      { id: serialized.id, title: serialized.title },
    );
    expect(parsed).toEqual(tabs[0]);
    expect(restoreSwarmTab(parsed!, 'sess-1')).toEqual(tabs[0]);
    expect(restoreSwarmTab(parsed!, 'sess-other')).toBeUndefined();
  });

  it('renders Open Swarm button in interactive ToolGroup (auto_open=false) and hides it in transcript mode', () => {
    const onTurnOutputOpen = vi.fn();
    const addTool: ACPToolCall = {
      callId: 'c-1',
      toolName: 'swarm',
      title: 'Swarm',
      status: 'completed',
      args: { action: 'add' },
      rawOutput: {
        type: 'swarm_result',
        swarmId: 'swarm-alpha',
        title: 'Search Pagination Swarm',
        action: 'add',
      },
    };

    const { rerender } = render(
      <I18nProvider language="en">
        <ToolGroup
          tools={[addTool]}
          workspaceCwd="/repo"
          onTurnOutputOpen={onTurnOutputOpen}
        />
      </I18nProvider>,
    );

    // Must NOT auto-open
    expect(onTurnOutputOpen).not.toHaveBeenCalled();
    const openBtn = screen.getByTestId('open-swarm-action');
    expect(openBtn.textContent).toContain('Open Swarm');
    fireEvent.click(openBtn);

    expect(onTurnOutputOpen).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'swarm',
        swarmId: 'swarm-alpha',
        title: 'Search Pagination Swarm',
        workspaceCwd: '/repo',
      }),
    );

    rerender(
      <I18nProvider language="en">
        <TranscriptRenderModeProvider value="document">
          <ToolGroup
            tools={[addTool]}
            workspaceCwd="/repo"
            onTurnOutputOpen={onTurnOutputOpen}
          />
        </TranscriptRenderModeProvider>
      </I18nProvider>,
    );
    expect(screen.queryByTestId('open-swarm-action')).toBeNull();
  });
});

describe('SwarmPanel (Overview, Board, Members, Graph+Replay, Reconnect)', () => {
  afterEach(() => {
    cleanup();
  });

  it('renders Overview with deduplicated tasks, strict submission vs verification separation, Other thread, and team filter chips', async () => {
    const getSwarm = vi
      .fn<(q?: SwarmSnapshotQuery) => Promise<SwarmSnapshotResponse>>()
      .mockResolvedValue(makeSnapshotResponse());

    // Direct invariant check: submitted-but-unverified is never verified done
    expect(
      isWorkItemVerifiedDone({
        id: 'x',
        title: 't',
        owners: ['api'],
        status: 'done',
        submissionState: 'submitted',
        updatedAt: BASE_TS,
      }),
    ).toBe(false);

    render(
      <I18nProvider language="en">
        <SwarmPanel
          sessionId="sess-1"
          swarmId="swarm-alpha"
          workspaceCwd="/repo"
          connectionStatus="connected"
          messages={[]}
          getSwarm={getSwarm}
        />
      </I18nProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId('swarm-progress-label')).toBeTruthy();
    });

    // 4 deduplicated tasks: w1 (verified passed) + w4 (done, no pending submission) = 2 of 4 done
    // w2 (submitted + verification pending) is strictly NOT counted as verified done!
    expect(screen.getByTestId('swarm-progress-label').textContent).toBe(
      '2 of 4 tasks done',
    );
    expect(screen.getByTestId('swarm-metric-in-review').textContent).toContain(
      '1 in review',
    );
    expect(screen.getByTestId('swarm-running-w2-review').textContent).toBe(
      'Awaiting verification',
    );
    // Ungrouped w4 appears in Other thread
    expect(screen.getByTestId('swarm-thread-__other__')).toBeTruthy();
    // Header tab badges: Board = 5 (head), Members = 4 (coordinator + api + qa + docs; excluding old-helper & monitor)
    expect(screen.getByTestId('swarm-tab-board-head').textContent).toBe('5');
    expect(screen.getByTestId('swarm-tab-members-count').textContent).toBe('4');

    // Expand thread-api and verify w1 was not duplicated
    const apiThreadBtn = screen
      .getByTestId('swarm-thread-thread-api')
      .querySelector('button')!;
    fireEvent.click(apiThreadBtn);
    expect(screen.getAllByTestId('swarm-workitem-w1')).toHaveLength(1);

    // Filter Overview by @qa chip
    fireEvent.click(screen.getByTestId('swarm-team-chip-qa'));
    expect(screen.getByTestId('swarm-progress-label').textContent).toBe(
      '0 of 1 tasks done',
    );
    fireEvent.click(screen.getByTestId('swarm-team-chip-all'));
    expect(screen.getByTestId('swarm-progress-label').textContent).toBe(
      '2 of 4 tasks done',
    );
  });

  it('degrades gracefully when plan is null and keeps header Live even when all tasks are done', async () => {
    const noPlanSnapshot = makeSnapshotResponse({ plan: null });
    const getSwarm = vi
      .fn<(q?: SwarmSnapshotQuery) => Promise<SwarmSnapshotResponse>>()
      .mockResolvedValue(noPlanSnapshot);

    const { rerender } = render(
      <I18nProvider language="en">
        <SwarmPanel
          sessionId="sess-1"
          swarmId="swarm-no-plan"
          workspaceCwd="/repo"
          connectionStatus="connected"
          messages={[]}
          getSwarm={getSwarm}
        />
      </I18nProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId('swarm-no-plan-notice')).toBeTruthy();
    });
    expect(screen.getByTestId('swarm-running-member:api')).toBeTruthy();
    expect(screen.getByTestId('swarm-connection-pill').dataset.health).toBe(
      'live',
    );

    // Now test 100% completed swarm: header connection indicator MUST still be Live!
    const allDonePlan: SwarmPlanFile = {
      schemaVersion: 1,
      goal: 'All finished',
      threads: [{ id: 't1', title: 'Core', workItemIds: ['w1'] }],
      workItems: {
        w1: {
          id: 'w1',
          title: 'Done item',
          owners: ['api'],
          status: 'done',
          submissionState: 'submitted',
          verificationState: 'passed',
          updatedAt: BASE_TS,
        },
      },
      updatedAt: BASE_TS,
    };
    getSwarm.mockResolvedValue(
      makeSnapshotResponse({
        swarm: {
          swarmId: 'swarm-done',
          sessionId: 'sess-1',
          title: 'Finished Swarm',
          createdAt: BASE_TS,
          updatedAt: BASE_TS,
          head: 5,
          revision: 6,
          rosterKey: 'rk-done',
        },
        plan: allDonePlan,
      }),
    );

    rerender(
      <I18nProvider language="en">
        <SwarmPanel
          sessionId="sess-1"
          swarmId="swarm-done"
          workspaceCwd="/repo"
          connectionStatus="connected"
          messages={[]}
          getSwarm={getSwarm}
        />
      </I18nProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId('swarm-progress-label').textContent).toBe(
        '1 of 1 tasks done',
      );
    });
    expect(screen.getByTestId('swarm-connection-pill').dataset.health).toBe(
      'live',
    );
  });

  it('keeps Board tab badge at total head while searching and jumps to #seq references with highlight', async () => {
    const getSwarm = vi
      .fn<(q?: SwarmSnapshotQuery) => Promise<SwarmSnapshotResponse>>()
      .mockResolvedValue(makeSnapshotResponse());

    render(
      <I18nProvider language="en">
        <SwarmPanel
          sessionId="sess-1"
          swarmId="swarm-alpha"
          workspaceCwd="/repo"
          connectionStatus="connected"
          messages={[]}
          getSwarm={getSwarm}
        />
      </I18nProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId('swarm-tab-board-head').textContent).toBe('5');
    });

    fireEvent.click(screen.getByTestId('swarm-tab-board'));
    expect(screen.getByTestId('swarm-board-post-1')).toBeTruthy();
    expect(screen.getByTestId('swarm-board-post-5')).toBeTruthy();

    // Narrow via search — badge MUST remain 5 (total head)
    fireEvent.change(screen.getByTestId('swarm-board-search'), {
      target: { value: 'last-page' },
    });
    expect(screen.queryByTestId('swarm-board-post-1')).toBeNull();
    expect(screen.getByTestId('swarm-board-post-3')).toBeTruthy();
    expect(screen.getByTestId('swarm-tab-board-head').textContent).toBe('5');

    // Click `#1` cross-reference inside post #3 — clears filter and highlights #1
    fireEvent.click(screen.getByTestId('swarm-board-ref-1'));
    await waitFor(() => {
      expect(screen.getByTestId('swarm-board-post-1').dataset.highlighted).toBe(
        'true',
      );
    });
  });

  it('renders 4-tier Members tab with effective count, search, approval badge, and conversation / board navigation', async () => {
    const getSwarm = vi
      .fn<(q?: SwarmSnapshotQuery) => Promise<SwarmSnapshotResponse>>()
      .mockResolvedValue(makeSnapshotResponse());
    const onOpenMemberSession = vi.fn();

    render(
      <I18nProvider language="en">
        <SwarmPanel
          sessionId="sess-1"
          swarmId="swarm-alpha"
          workspaceCwd="/repo"
          connectionStatus="connected"
          messages={[]}
          getSwarm={getSwarm}
          onOpenMemberSession={onOpenMemberSession}
        />
      </I18nProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId('swarm-tab-members-count').textContent).toBe(
        '4',
      );
    });

    fireEvent.click(screen.getByTestId('swarm-tab-members'));
    expect(screen.getByTestId('swarm-tier-coordinator')).toBeTruthy();
    expect(screen.getByTestId('swarm-tier-active')).toBeTruthy();
    expect(screen.getByTestId('swarm-tier-standing-by')).toBeTruthy();
    expect(screen.getByTestId('swarm-member-api-approval')).toBeTruthy();

    // Retired tier is collapsed by default; monitor is excluded
    expect(screen.queryByTestId('swarm-member-old-helper')).toBeNull();
    expect(screen.queryByTestId('swarm-member-monitor')).toBeNull();
    fireEvent.click(screen.getByTestId('swarm-tier-retired-toggle'));
    expect(screen.getByTestId('swarm-member-old-helper')).toBeTruthy();

    // Clicking @api (has conversationId) opens dedicated session
    fireEvent.click(screen.getByTestId('swarm-member-api'));
    expect(onOpenMemberSession).toHaveBeenCalledWith({
      sessionId: 'conv-api',
      workspaceCwd: '/repo',
      label: 'api',
    });

    // Search filters to @qa, keeping tier total count intact
    fireEvent.change(screen.getByTestId('swarm-members-search'), {
      target: { value: 'qa' },
    });
    expect(screen.getByTestId('swarm-member-qa')).toBeTruthy();
    expect(screen.queryByTestId('swarm-member-docs')).toBeNull();

    // Clicking @qa (no conversationId) switches to Board filtered by From=qa
    fireEvent.click(screen.getByTestId('swarm-member-qa'));
    expect(
      (screen.getByTestId('swarm-board-from-filter') as HTMLSelectElement)
        .value,
    ).toBe('qa');
  });

  it('renders Graph Hive + Mentions + Replay with strict dual-Live semantics and @all / Hide inactive toggles', async () => {
    const getSwarm = vi
      .fn<(q?: SwarmSnapshotQuery) => Promise<SwarmSnapshotResponse>>()
      .mockResolvedValue(makeSnapshotResponse());

    // Direct unit check on Mentions aggregation: dedupes duplicate @qa in #4 & drops self-loop @api
    const agg = projectMentionsGraph(makeMembers(), makePosts(), 5, {
      expandAll: false,
      hideInactive: false,
    });
    const apiToQa = agg.edges.find((e) => e.from === 'api' && e.to === 'qa');
    expect(apiToQa?.weight).toBe(1);
    expect(
      agg.edges.find((e) => e.from === 'api' && e.to === 'api'),
    ).toBeUndefined();

    render(
      <I18nProvider language="en">
        <SwarmPanel
          sessionId="sess-1"
          swarmId="swarm-alpha"
          workspaceCwd="/repo"
          connectionStatus="connected"
          messages={[]}
          getSwarm={getSwarm}
        />
      </I18nProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId('swarm-tab-graph')).toBeTruthy();
    });

    fireEvent.click(screen.getByTestId('swarm-tab-graph'));
    // Hive view renders center ratio, thread hexes, waiting-on arrow, and legend
    expect(
      screen.getByTestId('swarm-hive-ratio-__coordinator__').textContent,
    ).toBe('2 of 4 done');
    expect(screen.getByTestId('swarm-hive-hex-thread-api')).toBeTruthy();
    expect(screen.getByTestId('swarm-hive-hex-__other__')).toBeTruthy();
    expect(screen.getByTestId('swarm-hive-waiting-arrow')).toBeTruthy();
    expect(screen.getByTestId('swarm-hive-legend').textContent).toContain(
      'not a task dependency DAG',
    );

    // Click hex to focus its members
    fireEvent.click(screen.getByTestId('swarm-hive-hex-thread-api'));
    expect(screen.getByTestId('swarm-hive-focused-cluster')).toBeTruthy();

    // Switch to Mentions view
    fireEvent.click(screen.getByTestId('swarm-graph-mode-mentions'));
    expect(screen.getByTestId('swarm-mention-edge-api-qa').dataset.weight).toBe(
      '1',
    );
    expect(
      screen.getByTestId('swarm-mention-all-badge-coordinator'),
    ).toBeTruthy();
    // Retired member visible by default
    expect(screen.getByTestId('swarm-mention-node-old-helper')).toBeTruthy();

    // Expand @all draws dashed broadcast edges (e.g. coordinator -> docs)
    expect(
      screen.queryByTestId('swarm-mention-edge-coordinator-docs'),
    ).toBeNull();
    fireEvent.click(screen.getByTestId('swarm-mentions-expand-all'));
    expect(
      screen.getByTestId('swarm-mention-edge-coordinator-docs').dataset.dashed,
    ).toBe('true');

    // Hide inactive removes retired old-helper
    fireEvent.click(screen.getByTestId('swarm-mentions-hide-inactive'));
    expect(screen.queryByTestId('swarm-mention-node-old-helper')).toBeNull();

    // DUAL-LIVE SEMANTICS: stepping back deactivates Graph Live while Header connection stays Live!
    expect(
      screen
        .getByTestId('swarm-graph-live-button')
        .getAttribute('aria-pressed'),
    ).toBe('true');
    fireEvent.click(screen.getByTestId('swarm-replay-prev'));
    expect(
      screen
        .getByTestId('swarm-graph-live-button')
        .getAttribute('aria-pressed'),
    ).toBe('false');
    expect(screen.getByTestId('swarm-connection-pill').dataset.health).toBe(
      'live',
    );
    expect(screen.getByTestId('swarm-replay-preview').textContent).toContain(
      '#4',
    );
    // At cursor #4, coordinator's #5 @all post is not yet included
    expect(
      screen.queryByTestId('swarm-mention-all-badge-coordinator'),
    ).toBeNull();

    // Clicking Graph Live snaps back to head
    fireEvent.click(screen.getByTestId('swarm-graph-live-button'));
    expect(
      screen
        .getByTestId('swarm-graph-live-button')
        .getAttribute('aria-pressed'),
    ).toBe('true');
    expect(
      screen.getByTestId('swarm-mention-all-badge-coordinator'),
    ).toBeTruthy();
  });

  it('preserves last snapshot on disconnect (Reconnecting) and catches up incrementally on reconnect & SSE swarmUpdate', async () => {
    const initial = makeSnapshotResponse();
    const incrementalResponse: SwarmSnapshotDataResponse = {
      ...initial,
      etag: 'etag-2',
      revision: 6,
      head: 6,
      swarm: { ...initial.swarm, head: 6, revision: 6 },
      posts: [
        {
          seq: 6,
          agent: 'qa',
          text: '@coordinator Verified #4 — all tests pass!',
          mentions: ['coordinator'],
          all: false,
          refs: [4],
          kind: 'post',
          ts: BASE_TS + 190_000,
        },
      ],
      incremental: true,
    };

    const getSwarm = vi
      .fn<(q?: SwarmSnapshotQuery) => Promise<SwarmSnapshotResponse>>()
      .mockResolvedValueOnce(initial)
      .mockResolvedValueOnce(incrementalResponse);

    const { rerender } = render(
      <I18nProvider language="en">
        <SwarmPanel
          sessionId="sess-1"
          swarmId="swarm-alpha"
          workspaceCwd="/repo"
          connectionStatus="connected"
          messages={[]}
          getSwarm={getSwarm}
        />
      </I18nProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId('swarm-progress-label').textContent).toBe(
        '2 of 4 tasks done',
      );
    });
    expect(screen.getByTestId('swarm-connection-pill').dataset.health).toBe(
      'live',
    );

    // Disconnect: last snapshot MUST remain visible and header switches to Reconnecting
    rerender(
      <I18nProvider language="en">
        <SwarmPanel
          sessionId="sess-1"
          swarmId="swarm-alpha"
          workspaceCwd="/repo"
          connectionStatus="reconnecting"
          messages={[]}
          getSwarm={getSwarm}
        />
      </I18nProvider>,
    );

    expect(screen.getByTestId('swarm-connection-pill').dataset.health).toBe(
      'reconnecting',
    );
    expect(screen.getByTestId('swarm-stale-banner')).toBeTruthy();
    expect(screen.getByTestId('swarm-progress-label').textContent).toBe(
      '2 of 4 tasks done',
    );

    // Reconnect: automatically catches up with sinceSeq/etag and merges post #6
    rerender(
      <I18nProvider language="en">
        <SwarmPanel
          sessionId="sess-1"
          swarmId="swarm-alpha"
          workspaceCwd="/repo"
          connectionStatus="connected"
          messages={[]}
          getSwarm={getSwarm}
        />
      </I18nProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId('swarm-tab-board-head').textContent).toBe('6');
    });
    expect(screen.getByTestId('swarm-connection-pill').dataset.health).toBe(
      'live',
    );
    expect(getSwarm).toHaveBeenLastCalledWith(
      {
        swarmId: 'swarm-alpha',
        sinceSeq: 5,
        etag: 'etag-1',
        rosterKey: 'rk-1',
      },
      'sess-1',
    );

    // Switch to Board tab: #1..#5 preserved + #6 merged with `New` unread divider
    fireEvent.click(screen.getByTestId('swarm-tab-board'));
    expect(screen.getByTestId('swarm-board-post-1')).toBeTruthy();
    expect(screen.getByTestId('swarm-board-post-6')).toBeTruthy();
    expect(screen.getByTestId('swarm-board-new-divider')).toBeTruthy();

    // SSE swarmUpdate triggers incremental refresh
    getSwarm.mockResolvedValueOnce({
      state: 'live',
      unchanged: true,
      etag: 'etag-2',
      head: 6,
      revision: 6,
      swarmId: 'swarm-alpha',
    });
    rerender(
      <I18nProvider language="en">
        <SwarmPanel
          sessionId="sess-1"
          swarmId="swarm-alpha"
          workspaceCwd="/repo"
          connectionStatus="connected"
          messages={[]}
          swarmUpdate={{
            swarmId: 'swarm-alpha',
            head: 6,
            revision: 6,
            receivedAt: Date.now(),
          }}
          getSwarm={getSwarm}
        />
      </I18nProvider>,
    );

    await waitFor(() => {
      expect(getSwarm).toHaveBeenCalledTimes(3);
    });
    // Unchanged response keeps snapshot & Live status
    expect(screen.getByTestId('swarm-board-post-6')).toBeTruthy();
    expect(screen.getByTestId('swarm-connection-pill').dataset.health).toBe(
      'live',
    );
  });

  it('resets snapshot state cleanly when switching to a different swarmId so stale data is never reused', async () => {
    const first = makeSnapshotResponse();
    const second = makeSnapshotResponse({
      etag: 'etag-b1',
      revision: 1,
      rosterKey: 'rk-b1',
      swarm: {
        swarmId: 'swarm-beta',
        sessionId: 'sess-1',
        title: 'Beta Swarm',
        createdAt: BASE_TS + 200_000,
        updatedAt: BASE_TS + 210_000,
        head: 1,
        revision: 1,
        rosterKey: 'rk-b1',
      },
      posts: [
        {
          seq: 1,
          agent: 'coordinator',
          text: '@api Fresh beta brief',
          mentions: ['api'],
          all: false,
          refs: [],
          kind: 'brief',
          ts: BASE_TS + 205_000,
        },
      ],
      head: 1,
      plan: null,
    });

    const getSwarm = vi
      .fn<(q?: SwarmSnapshotQuery) => Promise<SwarmSnapshotResponse>>()
      .mockResolvedValueOnce(first)
      .mockResolvedValueOnce(second);

    const { rerender } = render(
      <I18nProvider language="en">
        <SwarmPanel
          sessionId="sess-1"
          swarmId="swarm-alpha"
          workspaceCwd="/repo"
          connectionStatus="connected"
          messages={[]}
          getSwarm={getSwarm}
        />
      </I18nProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId('swarm-title').textContent).toBe(
        'Search Pagination Swarm',
      );
    });

    rerender(
      <I18nProvider language="en">
        <SwarmPanel
          sessionId="sess-1"
          swarmId="swarm-beta"
          workspaceCwd="/repo"
          connectionStatus="connected"
          messages={[]}
          getSwarm={getSwarm}
        />
      </I18nProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId('swarm-title').textContent).toBe('Beta Swarm');
    });
    expect(screen.getByTestId('swarm-tab-board-head').textContent).toBe('1');
    // Must request fresh full snapshot for swarm-beta without stale sinceSeq/etag from swarm-alpha
    expect(getSwarm).toHaveBeenLastCalledWith(
      { swarmId: 'swarm-beta' },
      'sess-1',
    );
  });
});
