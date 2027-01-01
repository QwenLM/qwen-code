/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ComponentProps } from 'react';
import type { ACPToolCall } from '../../adapters/types';
import { I18nProvider } from '../../i18n';
import { TranscriptRenderModeProvider } from '../../transcriptRenderMode';
import { ToolGroup } from '../messages/ToolGroup';
import { SwarmProgressProvider, SwarmChatProgress } from './SwarmChatProgress';
import { SwarmPanel } from './SwarmPanel';
import {
  buildSwarmTabId,
  extractSwarmToolInfo,
  isWorkItemVerifiedDone,
  mergeSwarmSnapshot,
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
  SwarmDreamConsolidationResult,
  SwarmMemberRecord,
  SwarmPlanFile,
  SwarmSnapshotDataResponse,
  SwarmSnapshotQuery,
  SwarmSnapshotResponse,
  SwarmUsageLedger,
  SwarmWorkItem,
} from './swarm-types';

const T0 = 1_770_000_000_000;

const mkMember = (
  name: string,
  o: Partial<SwarmMemberRecord> = {},
): SwarmMemberRecord => ({
  name,
  role: 'worker',
  addedBy: 'coordinator',
  agentId: `worker-${name}`,
  model: 'qwen3-coder',
  workspaceMode: 'inherit',
  workspacePath: '/repo',
  state: 'waiting',
  postsCount: 0,
  lastPostSeq: 0,
  lastReadSeq: 5,
  lastNudgedSeq: 5,
  createdAt: T0,
  ...o,
});

const mkPost = (
  seq: number,
  agent: string,
  text: string,
  o: Partial<SwarmBoardMessage> = {},
): SwarmBoardMessage => ({
  seq,
  agent,
  text,
  mentions: [],
  all: false,
  refs: [],
  kind: 'post',
  ts: T0 + seq * 30_000,
  ...o,
});

const mkWork = (
  id: string,
  title: string,
  owner: string,
  o: Partial<SwarmWorkItem> = {},
): SwarmWorkItem => ({
  id,
  title,
  owners: [owner],
  status: 'done',
  updatedAt: T0 + 60_000,
  ...o,
});

const makeMembers = (): SwarmMemberRecord[] => [
  mkMember('coordinator', {
    role: 'coordinator',
    agentId: 'coord-1',
    model: 'qwen3-max',
    postsCount: 2,
    lastPostSeq: 5,
  }),
  mkMember('api', {
    agentId: 'conv-api',
    sessionId: 'conv-api',
    conversationId: 'conv-api',
    workspaceMode: 'share',
    workspacePath: '/repo/.worktrees/api',
    state: 'working',
    activity: 'Implementing cursor pagination',
    awaitingApproval: true,
    waitingOn: ['qa'],
    postsCount: 2,
    lastPostSeq: 4,
  }),
  mkMember('qa', { role: 'verifier', postsCount: 1, lastPostSeq: 3 }),
  mkMember('docs', {
    conversationId: 'swarm-alpha-docs-123',
    workspaceMode: 'branch',
    state: 'stopped',
  }),
  mkMember('old-helper', {
    addedBy: 'api',
    state: 'killed',
    postsCount: 1,
    lastPostSeq: 2,
    killedAt: T0 + 50_000,
  }),
  mkMember('monitor', { role: 'monitor', model: undefined }),
];

const makePosts = (): SwarmBoardMessage[] => [
  mkPost(1, 'coordinator', '@api Build pagination', {
    mentions: ['api'],
    kind: 'brief',
  }),
  mkPost(2, 'old-helper', '@api Found legacy cursor', {
    mentions: ['api'],
    refs: [1],
  }),
  mkPost(3, 'qa', '@api Verify last-page from #1 #2, ignore `#3`', {
    mentions: ['api'],
    refs: [1, 2],
  }),
  mkPost(4, 'api', '@qa @qa Ready, see #3. ' + 'x'.repeat(340), {
    mentions: ['qa', 'qa', 'api'],
    refs: [3],
  }),
  mkPost(5, 'coordinator', '@all Sync: waiting on QA #4', {
    all: true,
    refs: [4],
  }),
];

const makePlan = (): SwarmPlanFile => ({
  schemaVersion: 1,
  goal: 'Ship cursor pagination',
  goalSummary: 'Replace offset pagination',
  threads: [
    { id: 'thread-api', title: 'Search API', workItemIds: ['w1', 'w1', 'w2'] },
    { id: 'thread-qa', title: 'Integration QA', workItemIds: ['w3'] },
  ],
  workItems: {
    w1: mkWork('w1', 'Cursor encoder', 'api', {
      submissionState: 'submitted',
      verificationState: 'passed',
    }),
    w2: mkWork('w2', 'Last-page fix', 'api', {
      submissionState: 'submitted',
      verificationState: 'pending',
    }),
    w3: mkWork('w3', 'Regression QA', 'qa', { status: 'running' }),
    w4: mkWork('w4', 'Release notes', 'docs'),
  },
  updatedAt: T0 + 150_000,
});

function makeSnapshot(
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
      createdAt: T0,
      updatedAt: T0 + 150_000,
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

function renderPanel({
  language = 'en',
  ...props
}: Partial<ComponentProps<typeof SwarmPanel>> & {
  getSwarm: (q?: SwarmSnapshotQuery) => Promise<SwarmSnapshotResponse>;
  language?: ComponentProps<typeof I18nProvider>['language'];
}) {
  const fullProps: ComponentProps<typeof SwarmPanel> = {
    sessionId: 'sess-1',
    swarmId: 'swarm-alpha',
    workspaceCwd: '/repo',
    connectionStatus: 'connected',
    messages: [],
    ...props,
  };
  const view = render(
    <I18nProvider language={language}>
      <SwarmPanel {...fullProps} />
    </I18nProvider>,
  );
  return {
    ...view,
    rerenderPanel: (next: Partial<ComponentProps<typeof SwarmPanel>>) =>
      view.rerender(
        <I18nProvider language={language}>
          <SwarmPanel {...fullProps} {...next} />
        </I18nProvider>,
      ),
  };
}

const mkSwarmTool = (
  callId: string,
  action: string,
  swarmId = 'swarm-1',
  title = 'Pagination Swarm',
): ACPToolCall => ({
  callId,
  toolName: 'swarm',
  title: 'Swarm',
  status: 'completed',
  args: { action },
  rawOutput: { type: 'swarm_result', swarmId, title, action, createdAt: T0 },
});

describe('Swarm entry extraction, tab deduplication & persistence', () => {
  afterEach(cleanup);

  it('extracts add/status calls, ignores kill, and deduplicates by (sessionId, swarmId)', () => {
    expect(extractSwarmToolInfo(mkSwarmTool('c-add', 'add'))).toEqual({
      swarmId: 'swarm-1',
      title: 'Pagination Swarm',
      createdAt: T0,
      toolCallId: 'c-add',
    });
    expect(extractSwarmToolInfo(mkSwarmTool('c-st', 'status'))?.swarmId).toBe(
      'swarm-1',
    );
    expect(extractSwarmToolInfo(mkSwarmTool('c-k', 'kill'))).toBeUndefined();
    expect(buildSwarmTabId('sess-1', 'swarm-1')).not.toBe(
      buildSwarmTabId('sess-1', 'swarm-2'),
    );

    const mkTab = (id: string, title: string, swarmId: string) =>
      createSwarmPanelTab(
        { id, kind: 'swarm', title, turnId: id, swarmId },
        'sess-1',
        '/repo',
      )!;
    let tabs = upsertSwarmPanelTab(
      upsertSwarmPanelTab([], mkTab('1', 'V1', 'swarm-1')),
      mkTab('2', 'V2', 'swarm-1'),
    );
    expect(tabs).toHaveLength(1);
    expect(tabs[0]?.title).toBe('V2');
    tabs = upsertSwarmPanelTab(tabs, mkTab('3', 'S2', 'swarm-2'));
    expect(tabs).toHaveLength(2);

    const ser = serializePersistedSwarmTab(tabs[0]!);
    const parsed = parsePersistedSwarmTab(
      ser as unknown as Record<string, unknown>,
      { id: ser.id, title: ser.title },
    );
    expect(restoreSwarmTab(parsed!, 'sess-1')).toEqual(tabs[0]);
    expect(restoreSwarmTab(parsed!, 'sess-other')).toBeUndefined();
  });

  it('renders Open Swarm button in interactive ToolGroup and hides it in transcript mode', () => {
    const onTurnOutputOpen = vi.fn();
    const addTool = mkSwarmTool(
      'c-1',
      'add',
      'swarm-alpha',
      'Search Pagination Swarm',
    );
    const group = (
      <ToolGroup
        tools={[addTool]}
        workspaceCwd="/repo"
        onTurnOutputOpen={onTurnOutputOpen}
      />
    );
    const { rerender } = render(
      <I18nProvider language="en">
        <SwarmProgressProvider enabled>{group}</SwarmProgressProvider>
      </I18nProvider>,
    );
    expect(onTurnOutputOpen).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('open-swarm-action'));
    expect(onTurnOutputOpen).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'swarm',
        swarmId: 'swarm-alpha',
        workspaceCwd: '/repo',
      }),
    );
    rerender(
      <I18nProvider language="en">
        <SwarmProgressProvider enabled={false}>{group}</SwarmProgressProvider>
      </I18nProvider>,
    );
    expect(screen.queryByTestId('open-swarm-action')).toBeNull();
    rerender(
      <I18nProvider language="en">
        <SwarmProgressProvider enabled>
          <TranscriptRenderModeProvider value="document">
            {group}
          </TranscriptRenderModeProvider>
        </SwarmProgressProvider>
      </I18nProvider>,
    );
    expect(screen.queryByTestId('open-swarm-action')).toBeNull();
  });
});

describe('SwarmPanel (Overview, Board, Members, Graph+Replay, Reconnect)', () => {
  it('keeps a private draft private when its only recipient leaves, then shows read-only history', async () => {
    const post = vi.fn();
    const direct = vi.fn();
    const getSwarm = vi
      .fn()
      .mockResolvedValueOnce(
        makeSnapshot({
          posts: [],
          members: [
            mkMember('api', {
              state: 'stopped',
              canReceiveDirectMessage: true,
            }),
            mkMember('offline', {
              state: 'stopped',
              canReceiveDirectMessage: false,
            }),
          ],
        }),
      )
      .mockResolvedValueOnce(
        makeSnapshot({
          posts: [mkPost(1, 'coordinator', 'Update')],
          members: [],
        }),
      )
      .mockResolvedValueOnce(makeSnapshot({ state: 'persisted' }));
    const { rerenderPanel } = renderPanel({
      getSwarm,
      navigation: { tab: 'board' },
      onPostBoardMessage: post,
      onSendDirectMessage: direct,
    });
    const recipients = await screen.findByTestId<HTMLSelectElement>(
      'swarm-composer-target',
    );
    expect(Array.from(recipients.options, (option) => option.value)).toEqual([
      '',
      'api',
    ]);
    fireEvent.change(recipients, {
      target: { value: 'api' },
    });
    const input = screen.getByTestId(
      'swarm-composer-input',
    ) as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: 'For API only' } });
    fireEvent.click(screen.getByTestId('swarm-refresh-button'));
    await screen.findByTestId('swarm-board-new-divider');
    expect(input.value).toBe('For API only');
    expect(screen.getByRole('alert').textContent).toContain('recipient');
    expect(
      screen.getByTestId('swarm-composer-send').hasAttribute('disabled'),
    ).toBe(true);
    fireEvent.submit(screen.getByTestId('swarm-board-composer'));
    expect(post).not.toHaveBeenCalled();
    expect(direct).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('swarm-tab-graph'));
    rerenderPanel({ navigation: { tab: 'board' } });
    expect(
      (await screen.findByTestId<HTMLTextAreaElement>('swarm-composer-input'))
        .value,
    ).toBe('For API only');
    expect(
      (screen.getByTestId('swarm-composer-target') as HTMLSelectElement).value,
    ).toBe('api');
    fireEvent.click(screen.getByTestId('swarm-refresh-button'));
    await screen.findByText('History · Read only');
    expect(screen.queryByTestId('swarm-board-composer')).toBeNull();
  });
  afterEach(cleanup);

  it('shares one snapshot with chat and distinguishes blocked work from running work', async () => {
    const plan = makePlan();
    plan.workItems['w3'] = mkWork('w3', 'Regression QA', 'qa', {
      status: 'blocked',
      blockedReason: 'Waiting for a test account',
      submissionState: 'submitted',
    });
    const getSwarm = vi.fn().mockResolvedValue(makeSnapshot({ plan }));
    const sessionId = 'sess-1';
    const swarmId = 'swarm-alpha';
    render(
      <I18nProvider language="en">
        <SwarmProgressProvider
          enabled
          sessionId={sessionId}
          panelId={buildSwarmTabId(sessionId, swarmId)}
        >
          <SwarmChatProgress sessionId={sessionId} swarmId={swarmId} />
          <SwarmChatProgress sessionId="another" swarmId={swarmId} />
          <SwarmPanel
            sessionId={sessionId}
            swarmId={swarmId}
            connectionStatus="connected"
            messages={[]}
            getSwarm={getSwarm}
          />
        </SwarmProgressProvider>
      </I18nProvider>,
    );
    const progress = await screen.findByTestId('swarm-chat-progress');
    expect(progress.textContent).toContain('3 workers');
    expect(progress.textContent).toContain('2 of 4 tasks done');
    expect(progress.textContent).toContain('@qa Blocked');
    expect(progress.textContent).not.toContain('@old-helper');
    expect(getSwarm).toHaveBeenCalledOnce();
    const blocked = screen.getByTestId('swarm-running-w3');
    expect(blocked.dataset.tone).toBe('attention');
    expect(blocked.textContent).toContain('Blocked');
    expect(blocked.textContent).toContain('Waiting for a test account');
    expect(screen.getByTestId('swarm-metric-blocked').textContent).toBe(
      '1 blocked',
    );
  });

  it('parks polling in history and resumes on a live update for the same swarm', async () => {
    vi.useFakeTimers();
    try {
      const getSwarm = vi
        .fn()
        .mockResolvedValueOnce(makeSnapshot({ state: 'persisted' }))
        .mockResolvedValue(makeSnapshot());
      const { rerenderPanel } = renderPanel({ getSwarm });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(8100);
      });
      expect(getSwarm).toHaveBeenCalledOnce();
      rerenderPanel({
        swarmUpdate: { swarmId: 'swarm-alpha', receivedAt: 12 },
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(getSwarm).toHaveBeenCalledTimes(2);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(4000);
      });
      expect(getSwarm).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it('renders Overview with deduplicated tasks, verification separation, Other thread, and team filter', async () => {
    expect(
      isWorkItemVerifiedDone(
        mkWork('x', 't', 'api', { submissionState: 'submitted' }),
      ),
    ).toBe(false);

    renderPanel({ getSwarm: vi.fn().mockResolvedValue(makeSnapshot()) });
    await waitFor(() =>
      expect(screen.getByTestId('swarm-progress-label').textContent).toBe(
        '2 of 4 tasks done',
      ),
    );
    expect(screen.getByTestId('swarm-metric-in-review').textContent).toContain(
      '1 in review',
    );
    expect(screen.getByTestId('swarm-running-w2-review').textContent).toBe(
      'Awaiting verification',
    );
    expect(screen.getByTestId('swarm-thread-__other__')).toBeTruthy();
    const overviewTab = screen.getByTestId('swarm-tab-overview');
    const tabPanel = document.getElementById(
      overviewTab.getAttribute('aria-controls') ?? '',
    );
    expect(tabPanel?.getAttribute('role')).toBe('tabpanel');
    expect(tabPanel?.getAttribute('aria-labelledby')).toBe(overviewTab.id);
    expect(screen.getByTestId('swarm-tab-board-head').textContent).toBe('5');
    expect(screen.getByTestId('swarm-tab-members-count').textContent).toBe('4');

    fireEvent.click(
      screen.getByTestId('swarm-thread-thread-api').querySelector('button')!,
    );
    expect(screen.getAllByTestId('swarm-workitem-w1')).toHaveLength(1);
    fireEvent.click(screen.getByTestId('swarm-team-chip-qa'));
    expect(screen.getByTestId('swarm-progress-label').textContent).toBe(
      '0 of 1 tasks done',
    );
    fireEvent.click(screen.getByTestId('swarm-team-chip-all'));
    expect(screen.getByTestId('swarm-progress-label').textContent).toBe(
      '2 of 4 tasks done',
    );
  });

  it('degrades gracefully when plan is null and keeps header Live when all tasks are done', async () => {
    const doneSnap = makeSnapshot({
      swarm: {
        ...makeSnapshot().swarm,
        swarmId: 'swarm-done',
        title: 'Finished Swarm',
        revision: 6,
      },
      plan: {
        schemaVersion: 1,
        goal: 'All finished',
        threads: [{ id: 't1', title: 'Core', workItemIds: ['w1'] }],
        workItems: {
          w1: mkWork('w1', 'Done item', 'api', {
            submissionState: 'submitted',
            verificationState: 'passed',
          }),
        },
        updatedAt: T0,
      },
    });
    const getSwarm = vi
      .fn<(q?: SwarmSnapshotQuery) => Promise<SwarmSnapshotResponse>>()
      .mockResolvedValueOnce(makeSnapshot({ plan: null }))
      .mockResolvedValueOnce(
        makeSnapshot({ plan: { ...makePlan(), threads: [], workItems: {} } }),
      )
      .mockResolvedValueOnce(doneSnap);

    const { rerenderPanel } = renderPanel({ getSwarm });
    await waitFor(() =>
      expect(screen.getByTestId('swarm-no-plan-notice')).toBeTruthy(),
    );
    expect(screen.getByTestId('swarm-running-member:api')).toBeTruthy();
    expect(screen.getByTestId('swarm-connection-pill').dataset.health).toBe(
      'live',
    );

    await act(async () => {
      fireEvent.click(screen.getByTestId('swarm-refresh-button'));
    });
    expect(screen.queryByTestId('swarm-progress-label')).toBeNull();
    expect(screen.getByTestId('swarm-running-member:api')).toBeTruthy();
    rerenderPanel({ swarmId: 'swarm-done' });
    await waitFor(() =>
      expect(screen.getByTestId('swarm-progress-label').textContent).toBe(
        '1 of 1 tasks done',
      ),
    );
    expect(screen.getByTestId('swarm-connection-pill').dataset.health).toBe(
      'live',
    );
  });

  it('keeps Board tab badge at total head while searching and jumps to #seq references', async () => {
    renderPanel({ getSwarm: vi.fn().mockResolvedValue(makeSnapshot()) });
    await waitFor(() =>
      expect(screen.getByTestId('swarm-tab-board-head').textContent).toBe('5'),
    );
    fireEvent.click(screen.getByTestId('swarm-tab-board'));
    fireEvent.change(screen.getByTestId('swarm-board-search'), {
      target: { value: 'last-page' },
    });
    expect(screen.queryByTestId('swarm-board-post-1')).toBeNull();
    expect(screen.getByTestId('swarm-board-post-3')).toBeTruthy();
    expect(screen.getByTestId('swarm-tab-board-head').textContent).toBe('5');
    expect(screen.queryByTestId('swarm-board-ref-3')).toBeNull();

    fireEvent.click(screen.getByTestId('swarm-board-ref-1'));
    await waitFor(() =>
      expect(screen.getByTestId('swarm-board-post-1').dataset.highlighted).toBe(
        'true',
      ),
    );
  });

  it('clips a multi-line Board post to the line limit until Show more', async () => {
    const eightLines = Array.from(
      { length: 8 },
      (_, i) => `LINE_${i + 1}`,
    ).join('\n');
    renderPanel({
      getSwarm: vi
        .fn()
        .mockResolvedValue(
          makeSnapshot({ posts: [mkPost(1, 'api', eightLines)] }),
        ),
    });
    await waitFor(() =>
      expect(screen.getByTestId('swarm-tab-board-head').textContent).toBe('1'),
    );
    fireEvent.click(screen.getByTestId('swarm-tab-board'));
    expect(screen.getByTestId('swarm-board-post-1').textContent).toContain(
      'LINE_6',
    );
    expect(screen.getByTestId('swarm-board-post-1').textContent).not.toContain(
      'LINE_7',
    );

    fireEvent.click(screen.getByText('Show more'));
    expect(screen.getByTestId('swarm-board-post-1').textContent).toContain(
      'LINE_8',
    );
  });

  it('renders 4-tier Members tab, skips synthetic swarm-* conversationIds, and routes sessions vs board fallback', async () => {
    const onOpenMemberSession = vi.fn();
    renderPanel({
      getSwarm: vi.fn().mockResolvedValue(makeSnapshot()),
      onOpenMemberSession,
    });
    await waitFor(() =>
      expect(screen.getByTestId('swarm-tab-members-count').textContent).toBe(
        '4',
      ),
    );

    fireEvent.click(screen.getByTestId('swarm-tab-members'));
    expect(screen.getByTestId('swarm-tier-coordinator')).toBeTruthy();
    expect(screen.getByTestId('swarm-tier-active')).toBeTruthy();
    expect(screen.getByTestId('swarm-tier-standing-by')).toBeTruthy();
    expect(screen.getByTestId('swarm-member-api-approval')).toBeTruthy();
    expect(screen.queryByTestId('swarm-member-old-helper')).toBeNull();
    expect(screen.queryByTestId('swarm-member-monitor')).toBeNull();

    fireEvent.click(screen.getByTestId('swarm-tier-retired-toggle'));
    expect(screen.getByTestId('swarm-member-old-helper')).toBeTruthy();

    fireEvent.click(screen.getByTestId('swarm-member-api'));
    expect(onOpenMemberSession).toHaveBeenCalledWith({
      sessionId: 'conv-api',
      workspaceCwd: '/repo',
      label: 'api',
    });

    // Synthetic swarm-* conversationId falls back to Board filter instead of calling onOpenMemberSession
    onOpenMemberSession.mockClear();
    fireEvent.click(screen.getByTestId('swarm-member-docs'));
    expect(onOpenMemberSession).not.toHaveBeenCalled();
    expect(
      (screen.getByTestId('swarm-board-from-filter') as HTMLSelectElement)
        .value,
    ).toBe('docs');

    fireEvent.click(screen.getByTestId('swarm-tab-members'));
    fireEvent.change(screen.getByTestId('swarm-members-search'), {
      target: { value: 'qa' },
    });
    expect(screen.queryByTestId('swarm-member-docs')).toBeNull();
    expect(screen.queryByTestId('swarm-tier-retired')).toBeNull();
    fireEvent.click(screen.getByTestId('swarm-member-qa'));
    expect(
      (screen.getByTestId('swarm-board-from-filter') as HTMLSelectElement)
        .value,
    ).toBe('qa');
  });

  it('renders Graph Hive + Mentions + Replay with dual-Live semantics', async () => {
    const agg = projectMentionsGraph(makeMembers(), makePosts(), 5, {
      expandAll: false,
      hideInactive: false,
    });
    expect(
      agg.edges.find((e) => e.from === 'api' && e.to === 'qa')?.weight,
    ).toBe(1);
    expect(
      agg.edges.find((e) => e.from === 'api' && e.to === 'api'),
    ).toBeUndefined();

    const onOpenMemberSession = vi.fn();
    renderPanel({
      getSwarm: vi.fn().mockResolvedValue(makeSnapshot()),
      onOpenMemberSession,
    });
    await waitFor(() =>
      expect(screen.getByTestId('swarm-tab-graph')).toBeTruthy(),
    );

    fireEvent.click(screen.getByTestId('swarm-tab-graph'));
    expect(
      screen.getByTestId('swarm-hive-ratio-__coordinator__').textContent,
    ).toBe('2 of 4 done');
    expect(screen.getByTestId('swarm-hive-waiting-arrow')).toBeTruthy();
    expect(screen.getByTestId('swarm-hive-legend').textContent).toContain(
      'not a task dependency DAG',
    );
    const cluster = screen
      .getByTestId('swarm-hive-hex-thread-api')
      .querySelector('[role=button]')!;
    expect(cluster.getAttribute('tabindex')).toBe('0');
    fireEvent.keyDown(cluster, { key: 'Enter' });
    expect(screen.getByTestId('swarm-hive-focused-cluster')).toBeTruthy();

    fireEvent.click(screen.getByTestId('swarm-graph-mode-mentions'));
    const member = screen.getByTestId('swarm-mention-node-api');
    expect(member.getAttribute('aria-label')).toBe('api');
    fireEvent.keyDown(member, { key: ' ' });
    expect(onOpenMemberSession).toHaveBeenCalledWith({
      sessionId: 'conv-api',
      workspaceCwd: '/repo',
      label: 'api',
    });
    expect(screen.getByTestId('swarm-mention-edge-api-qa').dataset.weight).toBe(
      '1',
    );
    expect(screen.getByTestId('swarm-mention-node-old-helper')).toBeTruthy();
    fireEvent.click(screen.getByTestId('swarm-mentions-expand-all'));
    expect(
      screen.getByTestId('swarm-mention-edge-coordinator-docs').dataset.dashed,
    ).toBe('true');
    fireEvent.click(screen.getByTestId('swarm-mentions-hide-inactive'));
    expect(screen.queryByTestId('swarm-mention-node-old-helper')).toBeNull();

    fireEvent.click(screen.getByTestId('swarm-replay-prev'));
    expect(
      screen
        .getByTestId('swarm-graph-live-button')
        .getAttribute('aria-pressed'),
    ).toBe('false');
    expect(screen.getByTestId('swarm-connection-pill').dataset.health).toBe(
      'live',
    );
    expect(
      screen.queryByTestId('swarm-mention-all-badge-coordinator'),
    ).toBeNull();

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

  it('localizes the Hive center hex and the replay slider label in zh-CN', async () => {
    renderPanel({
      language: 'zh-CN',
      getSwarm: vi.fn().mockResolvedValue(makeSnapshot()),
    });
    await waitFor(() =>
      expect(screen.getByTestId('swarm-tab-graph')).toBeTruthy(),
    );
    fireEvent.click(screen.getByTestId('swarm-tab-graph'));
    expect(
      screen.getByTestId('swarm-hive-hex-__coordinator__').textContent,
    ).toContain('协调者');
    expect(
      screen.getByTestId('swarm-replay-slider').getAttribute('aria-label'),
    ).toBe('回放游标');
  });

  it('preserves snapshot on disconnect, catches up incrementally on reconnect/SSE, and resets on swarmId change', async () => {
    const initial = makeSnapshot();
    const inc: SwarmSnapshotDataResponse = {
      ...initial,
      etag: 'etag-2',
      revision: 6,
      head: 6,
      swarm: { ...initial.swarm, head: 6, revision: 6 },
      posts: [
        mkPost(6, 'qa', '@coordinator Verified #4', {
          mentions: ['coordinator'],
          refs: [4],
        }),
      ],
      incremental: true,
    };
    const beta = makeSnapshot({
      etag: 'etag-b1',
      revision: 1,
      rosterKey: 'rk-b1',
      swarm: {
        ...initial.swarm,
        swarmId: 'swarm-beta',
        title: 'Beta Swarm',
        head: 1,
        revision: 1,
        rosterKey: 'rk-b1',
      },
      posts: [mkPost(1, 'coordinator', '@api Beta', { mentions: ['api'] })],
      head: 1,
      plan: null,
    });
    const getSwarm = vi
      .fn<(q?: SwarmSnapshotQuery) => Promise<SwarmSnapshotResponse>>()
      .mockResolvedValueOnce(initial)
      .mockResolvedValueOnce(inc)
      .mockResolvedValueOnce({
        state: 'live',
        unchanged: true,
        etag: 'etag-2',
        head: 6,
        revision: 6,
        swarmId: 'swarm-alpha',
      })
      .mockResolvedValueOnce(beta);

    const { rerenderPanel } = renderPanel({ getSwarm });
    await waitFor(() =>
      expect(screen.getByTestId('swarm-progress-label').textContent).toBe(
        '2 of 4 tasks done',
      ),
    );

    rerenderPanel({ connectionStatus: 'reconnecting' });
    expect(screen.getByTestId('swarm-connection-pill').dataset.health).toBe(
      'reconnecting',
    );
    expect(screen.getByTestId('swarm-stale-banner')).toBeTruthy();

    rerenderPanel({ connectionStatus: 'connected' });
    await waitFor(() =>
      expect(screen.getByTestId('swarm-tab-board-head').textContent).toBe('6'),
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
    fireEvent.click(screen.getByTestId('swarm-tab-board'));
    expect(screen.getByTestId('swarm-board-new-divider')).toBeTruthy();

    rerenderPanel({
      swarmUpdate: {
        swarmId: 'swarm-alpha',
        head: 6,
        revision: 6,
        receivedAt: Date.now(),
      },
    });
    await waitFor(() => expect(getSwarm).toHaveBeenCalledTimes(3));
    expect(screen.getByTestId('swarm-connection-pill').dataset.health).toBe(
      'live',
    );

    rerenderPanel({ swarmId: 'swarm-beta', swarmUpdate: undefined });
    await waitFor(() =>
      expect(screen.getByTestId('swarm-title').textContent).toBe('Beta Swarm'),
    );
    expect(getSwarm).toHaveBeenLastCalledWith(
      { swarmId: 'swarm-beta' },
      'sess-1',
    );
  });

  it('preserves code indentation and focus when posting with Enter', async () => {
    let release!: () => void;
    const post = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    renderPanel({
      getSwarm: vi.fn().mockResolvedValue(makeSnapshot()),
      navigation: { tab: 'board' },
      onPostBoardMessage: post,
    });
    const input = await screen.findByTestId<HTMLTextAreaElement>(
      'swarm-composer-input',
    );
    const example = '    @all #1\n\nNext step';
    fireEvent.change(input, { target: { value: example } });
    input.focus();
    fireEvent.keyDown(input, { key: 'Enter', shiftKey: true });
    fireEvent.keyDown(input, { key: 'Enter', isComposing: true });
    expect(post).not.toHaveBeenCalled();
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(post).toHaveBeenCalledWith(example));

    // A focused control that becomes disabled drops focus to <body>, so the
    // caret would be gone for the message the user types next.
    expect(input.disabled).toBe(false);
    expect(input.readOnly).toBe(true);
    expect(document.activeElement).toBe(input);

    release();
    await waitFor(() => expect(input.readOnly).toBe(false));
  });

  it('keeps replay stepping while live refreshes rebuild the posts array', async () => {
    const getSwarm = vi
      .fn()
      .mockResolvedValueOnce(makeSnapshot())
      .mockResolvedValue(makeSnapshot({ etag: 'etag-2' }));
    const { rerenderPanel } = renderPanel({ getSwarm });
    await waitFor(() =>
      expect(screen.getByTestId('swarm-tab-graph')).toBeTruthy(),
    );
    fireEvent.click(screen.getByTestId('swarm-tab-graph'));
    fireEvent.change(screen.getByTestId('swarm-replay-slider'), {
      target: { value: '1' },
    });
    const cursor = () =>
      (screen.getByTestId('swarm-replay-slider') as HTMLInputElement).value;
    expect(cursor()).toBe('1');
    fireEvent.click(screen.getByTestId('swarm-replay-play'));

    // One pacing step is 900ms; every SSE-driven refresh below lands inside
    // that window and rebuilds `posts` with a new array identity.
    for (let i = 0; i < 6; i++) {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 250));
        rerenderPanel({
          swarmUpdate: {
            swarmId: 'swarm-alpha',
            head: 5,
            revision: 6 + i,
            receivedAt: Date.now(),
          },
        });
      });
    }
    await waitFor(() => expect(cursor()).toBe('2'), {
      timeout: 400,
      interval: 20,
    });
  });
});

describe('SwarmPanel Wave 1–3 UI (Budget, Open FAILs, Dream, Evidence Board, Member Badges)', () => {
  afterEach(cleanup);

  const makeWaveUsage = (
    overrides: Partial<SwarmUsageLedger> = {},
  ): SwarmUsageLedger => ({
    schemaVersion: 1,
    budgetTokens: 20_000,
    totalOutputTokens: 17_200,
    workflowOutputTokens: 5_200,
    memberOutputTokens: 12_000,
    memberTokensByName: {
      coordinator: 3_500,
      api: 8_500,
      qa: 0,
    },
    workflowRuns: [
      {
        runId: 'wf-lint',
        title: 'Batch lint sweep',
        itemCount: 12,
        dispatchedCount: 12,
        outputTokens: 3_400,
        status: 'completed',
        startedAt: T0,
        completedAt: T0 + 15_000,
      },
      {
        runId: 'wf-audit',
        title: 'Security audit',
        itemCount: 8,
        dispatchedCount: 5,
        outputTokens: 1_800,
        status: 'budget_exceeded',
        startedAt: T0 + 20_000,
        error: 'Team output budget exhausted',
      },
    ],
    updatedAt: T0 + 25_000,
    ...overrides,
  });

  const makeWavePosts = (): SwarmBoardMessage[] => [
    mkPost(1, 'coordinator', '@api Investigate token pagination edge case', {
      mentions: ['api'],
      kind: 'brief',
    }),
    mkPost(2, 'qa', '@api Token cursor drops trailing item on empty page', {
      mentions: ['api'],
      messageType: 'fail',
      scope: 'packages/api/cursor.ts',
      basis: 'vitest cursor.test.ts:42 expected 3 items, received 2',
    }),
    mkPost(3, 'api', '@qa Confirmed off-by-one boundary in slice helper', {
      mentions: ['qa'],
      messageType: 'fact',
      scope: 'packages/api/slice.ts',
      basis: 'packages/api/slice.ts:18 uses <= instead of <',
    }),
    mkPost(4, 'api', '@qa Fixed slice boundary and added regression test', {
      mentions: ['qa'],
      refs: [2, 3],
      messageType: 'patch_summary',
      scope: 'packages/api/cursor.ts',
      basis: 'vitest cursor.test.ts passed (14/14)',
      resolvesFailSeqs: [2],
      attachmentPath: '/repo/.qwen/swarms/swarm-alpha/attachments/post-4.txt',
    }),
    mkPost(5, 'qa', '@api Retry backoff overflows timeout under 429 burst', {
      mentions: ['api'],
      messageType: 'fail',
      scope: 'packages/api/retry.ts',
      basis: 'vitest retry.test.ts:88 timeout after 5000ms',
    }),
  ];

  const makeDream = (
    overrides: Partial<SwarmDreamConsolidationResult> = {},
  ): SwarmDreamConsolidationResult => ({
    schemaVersion: 1,
    swarmId: 'swarm-alpha',
    status: 'merged',
    entryCount: 3,
    writtenFiles: ['.qwen/team-memory/cursor-boundary.md'],
    skippedDuplicateCount: 1,
    rejectedInvalidCount: 0,
    rejectedSecretCount: 0,
    mergedCommitSha: 'abcdef1234567890',
    startedAt: T0 + 100_000,
    completedAt: T0 + 105_000,
    ...overrides,
  });

  it('renders Overview Team Budget & Workflows, Open FAILs jump to Board, and Offline Dream states', async () => {
    const initialSnap = makeSnapshot({
      posts: makeWavePosts(),
      usage: makeWaveUsage(),
      dream: makeDream(),
    });
    const conflictSnap = makeSnapshot({
      etag: 'etag-conflict',
      revision: 6,
      posts: makeWavePosts(),
      usage: makeWaveUsage({
        totalOutputTokens: 21_500,
        budgetTokens: 20_000,
      }),
      dream: makeDream({
        status: 'conflict',
        entryCount: 2,
        mergedCommitSha: undefined,
        reason: 'Merge conflict in .qwen/team-memory/index.md',
      }),
    });

    const getSwarm = vi
      .fn<(q?: SwarmSnapshotQuery) => Promise<SwarmSnapshotResponse>>()
      .mockResolvedValueOnce(initialSnap)
      .mockResolvedValueOnce(conflictSnap);

    renderPanel({ getSwarm });

    const usageCard = await screen.findByTestId('swarm-usage-card');
    expect(usageCard.textContent).toContain('17.2k / 20k tokens');
    expect(usageCard.textContent).toContain('86%');
    expect(usageCard.textContent).toContain('Members 12k');
    expect(usageCard.textContent).toContain('Workflows 5.2k');
    expect(screen.getByTestId('swarm-usage-progress').dataset.tone).toBe(
      'attention',
    );
    expect(
      screen.getByTestId('swarm-workflow-run-wf-lint').textContent,
    ).toContain('12/12 items');
    expect(
      screen.getByTestId('swarm-workflow-run-wf-lint').textContent,
    ).toContain('Completed');
    expect(
      screen.getByTestId('swarm-workflow-run-wf-audit').textContent,
    ).toContain('5/8 items');
    expect(
      screen.getByTestId('swarm-workflow-run-wf-audit').textContent,
    ).toContain('Budget exceeded');

    // Only unresolved FAIL (#5) appears in Open FAILs; resolved #2 is excluded
    const openFailsCard = screen.getByTestId('swarm-open-fails-card');
    expect(openFailsCard.textContent).toContain('Open FAILs (1)');
    expect(screen.queryByTestId('swarm-open-fail-2')).toBeNull();
    const openFailRow = screen.getByTestId('swarm-open-fail-5');
    expect(openFailRow.textContent).toContain('#5');
    expect(openFailRow.textContent).toContain('packages/api/retry.ts');

    // Merged Dream card shows short 8-char SHA and omits error detail
    const dreamCard = screen.getByTestId('swarm-dream-card');
    expect(dreamCard.textContent).toContain('3 entries distilled');
    expect(screen.getByTestId('swarm-dream-status').textContent).toBe('Merged');
    expect(screen.getByTestId('swarm-dream-sha').textContent).toBe('abcdef12');
    expect(screen.queryByTestId('swarm-dream-detail')).toBeNull();

    // Refresh to over-budget (>=100%) + conflict dream state
    fireEvent.click(screen.getByTestId('swarm-refresh-button'));
    await waitFor(() =>
      expect(screen.getByTestId('swarm-dream-status').textContent).toBe(
        'Conflict',
      ),
    );
    expect(screen.getByTestId('swarm-usage-progress').dataset.tone).toBe(
      'error',
    );
    expect(screen.queryByTestId('swarm-dream-sha')).toBeNull();
    expect(screen.getByTestId('swarm-dream-detail').textContent).toContain(
      'Merge conflict in .qwen/team-memory/index.md',
    );

    // Clicking Open FAIL jumps to Board tab and highlights post #5
    fireEvent.click(screen.getByTestId('swarm-open-fail-5'));
    await waitFor(() =>
      expect(screen.getByTestId('swarm-board-post-5').dataset.highlighted).toBe(
        'true',
      ),
    );
  });

  it('renders Board FACT/FAIL/RESOLVED/PATCH badges, scope, basis, attachment, resolves jump, and type/provenance filters', async () => {
    renderPanel({
      getSwarm: vi
        .fn()
        .mockResolvedValue(makeSnapshot({ posts: makeWavePosts() })),
      navigation: { tab: 'board' },
    });

    await screen.findByTestId('swarm-board-post-5');

    // Resolved FAIL (#2) vs open FAIL (#5) vs FACT (#3) vs PATCH (#4)
    const fail2Type = screen.getByTestId('swarm-post-2-type');
    expect(fail2Type.textContent).toBe('FAIL');
    expect(fail2Type.dataset.messageType).toBe('fail');
    expect(screen.getByTestId('swarm-post-2-resolved').textContent).toBe(
      'RESOLVED',
    );
    expect(screen.getByTestId('swarm-board-post-2').dataset.failResolved).toBe(
      'true',
    );

    const fact3Type = screen.getByTestId('swarm-post-3-type');
    expect(fact3Type.textContent).toBe('FACT');
    expect(fact3Type.dataset.messageType).toBe('fact');
    expect(screen.getByTestId('swarm-post-3-scope').textContent).toBe(
      'packages/api/slice.ts',
    );
    expect(screen.getByTestId('swarm-post-3-basis').textContent).toContain(
      'packages/api/slice.ts:18 uses <= instead of <',
    );

    const patch4Type = screen.getByTestId('swarm-post-4-type');
    expect(patch4Type.textContent).toBe('PATCH');
    expect(patch4Type.dataset.messageType).toBe('patch_summary');
    const attachment4 = screen.getByTestId('swarm-post-4-attachment');
    expect(attachment4.textContent).toContain('post-4.txt');
    expect(attachment4.getAttribute('title')).toBe(
      '/repo/.qwen/swarms/swarm-alpha/attachments/post-4.txt',
    );

    const fail5Type = screen.getByTestId('swarm-post-5-type');
    expect(fail5Type.textContent).toBe('FAIL');
    expect(screen.queryByTestId('swarm-post-5-resolved')).toBeNull();
    expect(
      screen.getByTestId('swarm-board-post-5').dataset.failResolved,
    ).toBeUndefined();

    // Filter by message type: patch_summary shows only #4
    const typeFilter = screen.getByTestId<HTMLSelectElement>(
      'swarm-board-type-filter',
    );
    fireEvent.change(typeFilter, { target: { value: 'patch_summary' } });
    expect(screen.queryByTestId('swarm-board-post-2')).toBeNull();
    expect(screen.queryByTestId('swarm-board-post-3')).toBeNull();
    expect(screen.getByTestId('swarm-board-post-4')).toBeTruthy();

    // Clicking "Resolves #2" clears the type filter and jumps/highlights #2
    fireEvent.click(screen.getByTestId('swarm-post-4-resolves-2'));
    await waitFor(() =>
      expect(screen.getByTestId('swarm-board-post-2').dataset.highlighted).toBe(
        'true',
      ),
    );
    expect(typeFilter.value).toBe('');

    // Search matches post.scope and post.basis
    const searchInput = screen.getByTestId('swarm-board-search');
    fireEvent.change(searchInput, { target: { value: 'slice.ts' } });
    expect(screen.getByTestId('swarm-board-post-3')).toBeTruthy();
    expect(screen.queryByTestId('swarm-board-post-5')).toBeNull();

    fireEvent.change(searchInput, { target: { value: 'retry.test.ts:88' } });
    expect(screen.getByTestId('swarm-board-post-5')).toBeTruthy();
    expect(screen.queryByTestId('swarm-board-post-3')).toBeNull();
  });

  it('bounds a long post basis with the same collapse gate as the body', async () => {
    const longBasis = [
      'vitest cursor.test.ts:42 expected 3 items',
      'TRACE_LINE '.repeat(60),
    ].join('\n');
    renderPanel({
      getSwarm: vi.fn().mockResolvedValue(
        makeSnapshot({
          posts: [mkPost(1, 'api', 'Short body', { basis: longBasis })],
        }),
      ),
      navigation: { tab: 'board' },
    });
    await screen.findByTestId('swarm-board-post-1');

    // The body is short, so the basis alone must offer the collapse control.
    const basis = screen.getByTestId('swarm-post-1-basis');
    expect(basis.textContent).toContain('vitest cursor.test.ts:42');
    expect(basis.textContent).not.toContain('TRACE_LINE');

    fireEvent.click(screen.getByText('Show more'));
    expect(screen.getByTestId('swarm-post-1-basis').textContent).toContain(
      'TRACE_LINE',
    );
  });

  it('renders Members reasoningEffort, forkedFrom, resetCount, and per-member token badges', async () => {
    const members = makeMembers().map((m) =>
      m.name === 'api'
        ? {
            ...m,
            reasoningEffort: 'high' as const,
            forkedFrom: 'coordinator',
            resetCount: 2,
          }
        : m.name === 'qa'
          ? {
              ...m,
              reasoningEffort: 'medium' as const,
              resetCount: 0,
            }
          : m,
    );
    renderPanel({
      getSwarm: vi.fn().mockResolvedValue(
        makeSnapshot({
          members,
          usage: makeWaveUsage(),
        }),
      ),
      navigation: { tab: 'members' },
    });

    expect(
      (await screen.findByTestId('swarm-member-api-effort')).textContent,
    ).toBe('effort: High');
    expect(screen.getByTestId('swarm-member-api-forked').textContent).toBe(
      'forked from @coordinator',
    );
    expect(screen.getByTestId('swarm-member-api-resets').textContent).toBe(
      '2 resets',
    );
    expect(screen.getByTestId('swarm-member-api-tokens').textContent).toBe(
      '8.5k tok',
    );
    expect(
      screen.getByTestId('swarm-member-coordinator-tokens').textContent,
    ).toBe('3.5k tok');

    // Zero resets / zero tokens / absent forkedFrom are cleanly omitted
    expect(screen.getByTestId('swarm-member-qa-effort').textContent).toBe(
      'effort: Medium',
    );
    expect(screen.queryByTestId('swarm-member-qa-forked')).toBeNull();
    expect(screen.queryByTestId('swarm-member-qa-resets')).toBeNull();
    expect(screen.queryByTestId('swarm-member-qa-tokens')).toBeNull();
  });

  it('preserves usage and dream across incremental snapshot merges and stays clean on legacy snapshots', async () => {
    const full = mergeSwarmSnapshot(
      null,
      makeSnapshot({
        usage: makeWaveUsage(),
        dream: makeDream(),
      }),
    );
    expect(full?.usage?.totalOutputTokens).toBe(17_200);
    expect(full?.dream?.mergedCommitSha).toBe('abcdef1234567890');

    const incrementalMerged = mergeSwarmSnapshot(
      full,
      makeSnapshot({
        etag: 'etag-2',
        revision: 6,
        head: 6,
        incremental: true,
        posts: [mkPost(6, 'qa', '@coordinator Done')],
      }),
    );
    expect(incrementalMerged?.usage?.totalOutputTokens).toBe(17_200);
    expect(incrementalMerged?.dream?.mergedCommitSha).toBe('abcdef1234567890');

    // Legacy snapshot without Wave 1-3 fields renders zero new empty cards/filters/badges
    renderPanel({ getSwarm: vi.fn().mockResolvedValue(makeSnapshot()) });
    await screen.findByTestId('swarm-goal-card');
    expect(screen.queryByTestId('swarm-open-fails-card')).toBeNull();
    expect(screen.queryByTestId('swarm-usage-card')).toBeNull();
    expect(screen.queryByTestId('swarm-dream-card')).toBeNull();

    fireEvent.click(screen.getByTestId('swarm-tab-board'));
    await screen.findByTestId('swarm-board-list');
    expect(screen.queryByTestId('swarm-board-type-filter')).toBeNull();
    expect(screen.queryByTestId('swarm-post-1-type')).toBeNull();
    expect(screen.queryByTestId('swarm-post-1-attachment')).toBeNull();

    fireEvent.click(screen.getByTestId('swarm-tab-members'));
    await screen.findByTestId('swarm-member-api');
    expect(screen.queryByTestId('swarm-member-api-effort')).toBeNull();
    expect(screen.queryByTestId('swarm-member-api-forked')).toBeNull();
    expect(screen.queryByTestId('swarm-member-api-resets')).toBeNull();
    expect(screen.queryByTestId('swarm-member-api-tokens')).toBeNull();
  });
});
