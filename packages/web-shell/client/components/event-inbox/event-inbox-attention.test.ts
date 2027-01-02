// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  DaemonClient,
  DaemonInboxCase,
  DaemonSessionSummary,
  DaemonStatusReportIssue,
} from '@qwen-code/sdk/daemon';
import { getSessionCatalogStore } from '../../session-catalog/session-catalog-store';
import {
  getSessionIdentity,
  type SessionCard,
} from '../overview/overview-model';
import {
  buildCaseWakeContext,
  deriveEventInboxAttention,
  deriveEventInboxAttentionCount,
  useEventInboxAttention,
  useEventInboxAttentionCount,
  useEventInboxBadgeAttentionCount,
  type CaseWakeWorkspaceRef,
  type EventInboxAttentionSession,
} from './event-inbox-attention';
import {
  getCaseEventVersions,
  readCaseWakeMap,
  setCaseWake,
} from './inbox-case-wake';
import {
  ACK_STORAGE_KEY,
  applyAckToEngineState,
  createInitialEventInboxEngineState,
  makeEventInboxId,
  reconcileEventInbox,
  selectTabItems,
  writeInboxAckMap,
} from './event-inbox-model';

function issue(
  overrides: Partial<DaemonStatusReportIssue> = {},
): DaemonStatusReportIssue {
  return {
    code: 'channel_restore_failed',
    severity: 'error',
    message: 'GitHub rate limit exceeded',
    section: 'channels',
    ...overrides,
  };
}

function session(
  overrides: Partial<EventInboxAttentionSession> = {},
): EventInboxAttentionSession {
  return {
    sessionId: 'session-1',
    workspaceCwd: '/tmp/project',
    isWaitingForPermission: false,
    isWaitingForUserQuestion: false,
    ...overrides,
  };
}

describe('manual attention sources', () => {
  it('keeps distinct workspace event IDs and aggregate-only PR watches', () => {
    const permission = session({
      isWaitingForPermission: true,
      isWaitingForUserQuestion: true,
    });
    const question = session({
      workspaceCwd: '/other',
      isWaitingForUserQuestion: true,
    });
    const child = session({
      workspaceCwd: '',
      hasTurnError: true,
      parentSessionId: 'parent',
    });
    const input = {
      sessions: [permission, permission, question, child],
      daemonIssues: [issue(), issue()],
      prWatchNeedsHumanCount: 2.9,
      ackMap: {},
    };
    const manual = deriveEventInboxAttention(input);
    expect(manual.eventIds).toEqual(
      new Set([
        makeEventInboxId(
          getSessionIdentity(permission),
          'permission_requested',
        ),
        makeEventInboxId(getSessionIdentity(question), 'question_asked'),
        makeEventInboxId(getSessionIdentity(child), 'sub_session_failed'),
        makeEventInboxId(
          'daemon-issue:channel_restore_failed:channels',
          'daemon_issue',
        ),
      ]),
    );
    expect(manual.prWatchCount).toBe(2);
    expect(manual.count).toBe(6);
    expect(deriveEventInboxAttentionCount(input)).toBe(manual.count);
  });

  it('exposes standalone actions only while enabled', () => {
    const client = {} as DaemonClient;
    const { result, unmount, rerender } = renderHook(
      (enabled: boolean) =>
        useEventInboxAttention({
          client,
          enabled,
          workspaceCwds: [],
          sessions: [],
          daemonIssues: [],
          standaloneSessions: [
            {
              sessionId: 'solo',
              isWaitingForPermission: true,
            } as DaemonSessionSummary,
          ],
          prWatchNeedsHumanCount: 1,
        }),
      { initialProps: true },
    );
    expect(result.current.eventIds).toEqual(
      new Set([makeEventInboxId('\0solo', 'permission_requested')]),
    );
    expect(result.current.count).toBe(2);
    rerender(false);
    expect(result.current).toEqual({
      eventIds: new Set(),
      count: 0,
      prWatchCount: 0,
    });
    unmount();
  });
});

describe('deriveEventInboxAttentionCount', () => {
  it('returns zero when there are no actionable signals', () => {
    expect(
      deriveEventInboxAttentionCount({
        sessions: [session(), session({ sessionId: 'session-2' })],
        ackMap: {},
      }),
    ).toBe(0);
  });

  it('counts blocking sessions and dedupes repeated identities', () => {
    const blocked = session({ isWaitingForPermission: true });
    expect(
      deriveEventInboxAttentionCount({
        sessions: [
          blocked,
          { ...blocked },
          session({
            sessionId: 'session-2',
            isWaitingForUserQuestion: true,
          }),
        ],
        ackMap: {},
      }),
    ).toBe(2);
  });

  it('counts unacknowledged turn errors and skips acknowledged fingerprints', () => {
    const error = session({
      sessionId: 'error-session',
      hasTurnError: true,
      updatedAt: '2026-12-17T10:00:00.000Z',
    });
    const ackId = makeEventInboxId(getSessionIdentity(error), 'turn_errored');
    expect(
      deriveEventInboxAttentionCount({ sessions: [error], ackMap: {} }),
    ).toBe(1);
    expect(
      deriveEventInboxAttentionCount({
        sessions: [error],
        ackMap: {
          [ackId]: {
            fingerprint: `err:${error.updatedAt}`,
            ackedAt: 1,
          },
        },
      }),
    ).toBe(0);
    expect(
      deriveEventInboxAttentionCount({
        sessions: [error],
        ackMap: {
          [ackId]: { fingerprint: 'err:stale', ackedAt: 1 },
        },
      }),
    ).toBe(1);
  });

  it('adds daemon issues and PR watches needing human decisions', () => {
    expect(
      deriveEventInboxAttentionCount({
        sessions: [session({ isWaitingForUserQuestion: true })],
        daemonIssues: [
          issue(),
          issue({ code: 'disk_low', section: 'runtime' }),
          issue(),
        ],
        prWatchNeedsHumanCount: 3,
        ackMap: {},
      }),
    ).toBe(6);
  });

  it('drops a daemon issue once the Event Inbox acknowledges its card', () => {
    const issues = [issue()];
    const inbox = reconcileEventInbox(createInitialEventInboxEngineState(), {
      cards: [],
      daemonIssues: issues,
      ackMap: {},
      now: 1,
    });
    const card = selectTabItems(inbox, 'inbox').find(
      (item) => item.kind === 'daemon_issue',
    )!;
    const { ackPatch } = applyAckToEngineState(inbox, [card], 2);
    expect(
      deriveEventInboxAttentionCount({
        sessions: [],
        daemonIssues: issues,
        ackMap: {},
      }),
    ).toBe(1);
    expect(
      deriveEventInboxAttentionCount({
        sessions: [],
        daemonIssues: issues,
        ackMap: ackPatch,
      }),
    ).toBe(0);
    expect(
      deriveEventInboxAttentionCount({
        sessions: [],
        daemonIssues: [issue({ message: 'Rate limit again' })],
        ackMap: ackPatch,
      }),
    ).toBe(1);
  });

  it('acknowledges a failed sub-session only under sub_session_failed', () => {
    const child = session({
      sessionId: 'child',
      parentSessionId: 'parent',
      hasTurnError: true,
      updatedAt: '2026-12-17T10:00:00.000Z',
    });
    const identity = getSessionIdentity(child);
    const fingerprint = `err:${child.updatedAt}`;
    expect(
      deriveEventInboxAttentionCount({
        sessions: [child],
        ackMap: {
          [makeEventInboxId(identity, 'turn_errored')]: {
            fingerprint,
            ackedAt: 1,
          },
        },
      }),
    ).toBe(1);
    expect(
      deriveEventInboxAttentionCount({
        sessions: [child],
        ackMap: {
          [makeEventInboxId(identity, 'sub_session_failed')]: {
            fingerprint,
            ackedAt: 1,
          },
        },
      }),
    ).toBe(0);
  });

  it('matches the inbox turn-error identity and fingerprint when acknowledging', () => {
    const updatedAt = '2026-12-17T10:00:00.000Z';
    const card: SessionCard = {
      sessionId: 'error-session',
      label: 'Errored',
      status: 'error',
      updatedAt,
      isCurrent: false,
      workspaceCwd: '/tmp/project',
      hasActivePrompt: false,
      hasRunningBackgroundTasks: false,
      pendingPromptCount: 0,
      isLive: true,
      hasPrNeedsAction: false,
      hasPrMergedPendingCleanup: false,
    };
    const inbox = reconcileEventInbox(createInitialEventInboxEngineState(), {
      cards: [card],
      daemonIssues: [],
      ackMap: {},
      now: 1,
    });
    const item = selectTabItems(inbox, 'inbox').find(
      (candidate) => candidate.kind === 'turn_errored',
    )!;
    const { ackPatch } = applyAckToEngineState(inbox, [item], 2);
    const error = session({
      sessionId: card.sessionId,
      workspaceCwd: card.workspaceCwd,
      hasTurnError: true,
      updatedAt,
    });
    expect(
      deriveEventInboxAttentionCount({ sessions: [error], ackMap: {} }),
    ).toBe(1);
    expect(
      deriveEventInboxAttentionCount({ sessions: [error], ackMap: ackPatch }),
    ).toBe(0);
  });

  it('ignores completed and running-only sessions', () => {
    expect(
      deriveEventInboxAttentionCount({
        sessions: [
          session({ sessionId: 'done' }),
          session({ sessionId: 'running' }),
        ],
        ackMap: {},
      }),
    ).toBe(0);
  });

  it('keys a standalone turn error on the empty-cwd identity, not a workspace cwd', () => {
    const standalone = session({
      sessionId: 'standalone-1',
      workspaceCwd: '',
      hasTurnError: true,
      updatedAt: '2026-12-17T10:00:00.000Z',
    });
    const standaloneIdentity = getSessionIdentity(standalone);
    expect(standaloneIdentity).toBe('\0standalone-1');
    const fingerprint = `err:${standalone.updatedAt}`;
    expect(
      deriveEventInboxAttentionCount({ sessions: [standalone], ackMap: {} }),
    ).toBe(1);
    // Acknowledging under the inbox's `\0<sessionId>` identity clears it.
    expect(
      deriveEventInboxAttentionCount({
        sessions: [standalone],
        ackMap: {
          [makeEventInboxId(standaloneIdentity, 'turn_errored')]: {
            fingerprint,
            ackedAt: 1,
          },
        },
      }),
    ).toBe(0);
    // An ack written under a workspace cwd must NOT clear the standalone row.
    expect(
      deriveEventInboxAttentionCount({
        sessions: [standalone],
        ackMap: {
          [makeEventInboxId(
            getSessionIdentity({
              sessionId: standalone.sessionId,
              workspaceCwd: '/tmp/project',
            }),
            'turn_errored',
          )]: { fingerprint, ackedAt: 1 },
        },
      }),
    ).toBe(1);
  });

  it('counts a standalone session waiting for permission', () => {
    expect(
      deriveEventInboxAttentionCount({
        sessions: [
          session({
            sessionId: 'standalone-1',
            workspaceCwd: '',
            isWaitingForPermission: true,
          }),
        ],
        ackMap: {},
      }),
    ).toBe(1);
  });
});

describe('case wake context and sidebar badge parity', () => {
  afterEach(() => {
    cleanup();
    window.localStorage.clear();
    vi.useRealTimers();
  });

  const workspaces: CaseWakeWorkspaceRef[] = [
    { id: 'alpha', cwd: '/repo/alpha', trusted: true, primary: true },
  ];

  it.each(['C:\\repo', '/repo/'])(
    'counts a pending permission only once across sidebar and catalog for %s',
    async (workspaceCwd) => {
      const sessions = [
        {
          sessionId: 'waiting',
          workspaceCwd,
          updatedAt: '2026-12-17T10:00:00.000Z',
          isWaitingForPermission: true,
        },
      ];
      const client = {
        listWorkspaceSessionsPage: async () => ({ sessions }),
      } as unknown as DaemonClient;
      await getSessionCatalogStore(client).loadOnce({
        routeKind: 'legacy',
        workspaceCwd,
        options: { sourceType: 'default' },
      });
      const { result } = renderHook(() =>
        useEventInboxAttentionCount({
          enabled: true,
          client,
          workspaceCwds: [workspaceCwd],
          sessions,
          daemonIssues: [],
          prWatchNeedsHumanCount: 0,
        }),
      );
      expect(result.current).toBe(1);
    },
  );

  function wakeCase(overrides: Partial<DaemonInboxCase> = {}): DaemonInboxCase {
    return {
      id: 'case-wake',
      workspaceId: 'alpha',
      correlationKey: 'pr:1',
      sessionId: 'session-1',
      eventRefs: [{ id: 'e1', version: 'v1' }],
      policyIds: ['p1'],
      state: 'awaiting_user',
      title: 'Wake case',
      summary: '',
      revision: 7,
      attempts: 0,
      createdAt: 1,
      updatedAt: 2,
      ...overrides,
    };
  }

  function wakeClient(responses: DaemonInboxCase[][]) {
    let index = 0;
    const listInboxCases = vi.fn(async () => ({
      items: responses[Math.min(index++, responses.length - 1)] ?? [],
    }));
    const getInboxAgentStatus = vi.fn(async () => ({
      mode: 'assist',
      queued: 0,
      running: 0,
      callsLastHour: 0,
      createdLastDay: 0,
    }));
    return {
      client: {
        getInboxAgentStatus,
        listInboxCases,
      } as unknown as DaemonClient,
      listInboxCases,
    };
  }

  function prSession(state: 'waiting' | 'action' | 'unknown', key = 'run-1') {
    return session({
      workspaceCwd: '/repo/alpha',
      prs: [
        {
          number: 77,
          url: 'https://github.com/org/repo/pull/77',
          state: 'open',
          activity: {
            checks: 'failing',
            failingChecksTotal: 1,
            observedAt: '2026-12-25T10:00:00.000Z',
            headSha: 'a'.repeat(40),
            inboxAttention: {
              complete: state !== 'unknown',
              headSha: 'a'.repeat(40),
              observedAt: '2026-12-25T10:00:00.000Z',
              validUntil: '2026-12-25T10:10:00.000Z',
              reasons: [{ kind: 'ci', key, state, evidence: 'checks_failed' }],
            },
          },
        },
      ],
    });
  }

  it('does not let the sidebar overwrite a newer catalog observation of the same PR', () => {
    const client = {} as DaemonClient;
    const row = prSession('action');
    const fresh = {
      ...row,
      prs: row.prs?.map((pr) => ({
        ...pr,
        activity: {
          observedAt: '2026-12-25T10:01:00Z',
          checks: 'passing' as const,
        },
      })),
    };
    const spy = vi
      .spyOn(getSessionCatalogStore(client), 'peekWorkspaceSessions')
      .mockReturnValue([fresh as DaemonSessionSummary]);
    try {
      const { result } = renderHook(() =>
        useEventInboxAttentionCount({
          client,
          enabled: true,
          workspaces,
          workspaceCwds: ['/repo/alpha'],
          sessions: [row as DaemonSessionSummary],
          daemonIssues: [],
          prWatchNeedsHumanCount: 0,
        }),
      );
      expect(result.current).toBe(0);
    } finally {
      spy.mockRestore();
    }
  });

  it('counts the second binding even when the first has a handled baseline', () => {
    const row = prSession('action');
    const first = row.prs![0];
    const second = {
      ...first,
      number: 78,
      url: 'https://github.com/org/repo/pull/78',
    };
    const sessions = [{ ...row, prs: [first, second] }];
    expect(deriveEventInboxAttentionCount({ sessions, ackMap: {} })).toBe(2);
    const original = deriveEventInboxAttention({ sessions: [row], ackMap: {} });
    const expanded = deriveEventInboxAttention({ sessions, ackMap: {} });
    expect(original.prAlerts?.size).toBe(1);
    expect(expanded.prAlerts?.size).toBe(2);
    for (const [key, owner] of original.prAlerts!)
      expect(expanded.prAlerts?.get(key)).toBe(owner);
    expect(
      deriveEventInboxAttentionCount({
        sessions,
        ackMap: {
          other: {
            fingerprint: 'prior',
            ackedAt: 1,
            correlationKey: '["/repo/alpha","pr","github.com/org/repo#77"]',
            handledKeys: ['ci:run-1'],
          },
        },
      }),
    ).toBe(1);
  });

  it('prioritizes an unresolved thread on another PR over a waiting review', () => {
    const row = prSession('waiting');
    const [first] = row.prs!;
    const second = {
      ...first,
      number: 78,
      url: 'https://github.com/org/repo/pull/78',
      activity: {
        observedAt: '2026-12-25T10:00:00Z',
        unresolvedReviewThreads: 1,
      },
    };
    for (const prs of [
      [first, second],
      [second, first],
    ]) {
      expect(
        deriveEventInboxAttentionCount({
          sessions: [{ ...row, prs }],
          ackMap: {},
        }),
      ).toBe(1);
    }
  });

  it('updates closed-panel PR attention and honors problem ACKs across sibling sessions', () => {
    const client = {} as DaemonClient;
    const { result, rerender } = renderHook(
      (row: EventInboxAttentionSession) =>
        useEventInboxBadgeAttentionCount({
          client,
          enabled: true,
          workspaces,
          workspaceCwds: ['/repo/alpha'],
          sessions: [
            row,
            { ...row, sessionId: 'sibling' },
            { ...prSession('action'), workspaceCwd: '/other' },
          ] as DaemonSessionSummary[],
          daemonIssues: [],
          prWatchNeedsHumanCount: 0,
        }),
      { initialProps: prSession('waiting') },
    );
    expect(result.current).toBe(0);
    rerender(prSession('unknown'));
    expect(result.current).toBe(0);
    rerender(prSession('action'));
    expect(result.current).toBe(1);
    act(() =>
      writeInboxAckMap({
        other: {
          fingerprint: 'old',
          ackedAt: 1,
          correlationKey: '["/repo/alpha","pr","github.com/org/repo#77"]',
          handledKeys: ['ci:run-1'],
        },
      }),
    );
    expect(result.current).toBe(0);
    rerender(prSession('action', 'run-2'));
    expect(result.current).toBe(1);
  });

  it('merges a session, watch and waiting case but keeps permissions and separate watch decisions', async () => {
    const { client } = wakeClient([
      [wakeCase({ correlationKey: '["alpha","pr","github.com/org/repo",77]' })],
    ]);
    const { result } = renderHook(() =>
      useEventInboxBadgeAttentionCount({
        client,
        enabled: true,
        workspaces,
        workspaceCwds: ['/repo/alpha'],
        sessions: [
          {
            ...prSession('action'),
            isWaitingForPermission: true,
          } as DaemonSessionSummary,
        ],
        daemonIssues: [],
        prWatchNeedsHumanCount: 2,
        prWatchIndex: new Map([
          [
            'github.com/org/repo#77',
            { needsHumanCount: 2, workspaceCwd: '/repo/alpha' },
          ],
        ]),
      }),
    );
    await act(async () => {});
    expect(result.current).toBe(3);
  });

  it('treats activeWorkState and background work as busy like live work', () => {
    const context = buildCaseWakeContext({
      workspaces,
      sessions: [
        {
          sessionId: 'active-work',
          workspaceCwd: '/repo/alpha',
          hasActivePrompt: false,
          activeWorkState: 'active',
          hasRunningBackgroundTasks: true,
        },
        {
          sessionId: 'background-only',
          workspaceCwd: '/repo/alpha',
          hasActivePrompt: false,
          activeWorkState: 'idle',
          hasRunningBackgroundTasks: true,
        },
        {
          sessionId: 'plain-idle',
          workspaceCwd: '/repo/alpha',
          hasActivePrompt: false,
          activeWorkState: 'idle',
          hasRunningBackgroundTasks: false,
        },
      ],
    });
    expect(context.getSessionStatus?.('alpha', 'active-work')).toBe('busy');
    expect(context.getSessionStatus?.('alpha', 'background-only')).toBe('busy');
    expect(context.getSessionStatus?.('alpha', 'plain-idle')).toBe('idle');
  });

  it('uses trusted live-state rows even when absent from loaded catalog pages', () => {
    const store = {
      peekWorkspaceSessions: () => [],
      hasLiveSessions: (cwd: string) => cwd === '/repo/alpha',
      getLiveSessions: (cwd: string) =>
        cwd === '/repo/alpha'
          ? [
              {
                sessionId: 'live-only',
                clientCount: 1,
                hasActivePrompt: false,
                activeWorkState: 'active',
                hasRunningBackgroundTasks: true,
                isWaitingForPermission: false,
                isWaitingForUserQuestion: false,
              },
            ]
          : [],
    } as unknown as ReturnType<typeof getSessionCatalogStore>;
    const context = buildCaseWakeContext({
      workspaces,
      sessions: [],
      store,
      workspaceCwds: ['/repo/alpha'],
    });
    expect(context.getSessionStatus?.('alpha', 'live-only')).toBe('busy');
    expect(context.getSessionStatus?.('alpha', 'absent')).toBe('missing');
    expect(context.getSessionStatus?.('beta', 'live-only')).toBe('unknown');
  });

  it('reports unknown session status until workspace data is loaded', () => {
    const store = {
      peekWorkspaceSessions: () => [],
      hasLiveSessions: () => false,
      getLiveSessions: () => [],
    } as unknown as ReturnType<typeof getSessionCatalogStore>;
    const context = buildCaseWakeContext({
      workspaces,
      sessions: [],
      store,
      workspaceCwds: ['/repo/alpha'],
    });
    expect(context.getSessionStatus?.('alpha', 'absent')).toBe('unknown');
  });

  it('refreshes a pending case-updated reminder in the mounted sidebar badge hook', async () => {
    vi.useFakeTimers();
    const revision7 = wakeCase({ revision: 7 });
    const revision8 = wakeCase({ revision: 8, updatedAt: 3 });
    setCaseWake(
      revision7,
      {
        kind: 'case_updated',
        updatedAt: revision7.updatedAt,
        eventVersions: getCaseEventVersions(revision7),
      },
      10_000,
    );
    const { client, listInboxCases } = wakeClient([[revision7], [revision8]]);
    const { result } = renderHook(() =>
      useEventInboxBadgeAttentionCount({
        client,
        enabled: true,
        workspaces,
        workspaceCwds: ['/repo/alpha'],
        sessions: [],
        daemonIssues: [],
        prWatchNeedsHumanCount: 0,
      }),
    );
    await act(async () => {});
    expect(result.current).toBe(0);
    expect(listInboxCases).toHaveBeenCalledTimes(1);

    await act(async () => {
      vi.advanceTimersByTime(30_000);
    });
    await act(async () => {});
    expect(listInboxCases).toHaveBeenCalledTimes(2);
    expect(result.current).toBe(1);
  });

  it('clears an idle wake so a later busy session cannot hide the badge again', async () => {
    const idleCase = wakeCase({ revision: 7 });
    setCaseWake(
      idleCase,
      {
        kind: 'session_idle',
        sessionId: 'session-1',
        workspaceId: 'alpha',
      },
      10_000,
    );
    const { client } = wakeClient([[idleCase]]);
    const busy = [
      {
        sessionId: 'session-1',
        workspaceCwd: '/repo/alpha',
        hasActivePrompt: true,
      },
    ];
    const idle = [
      {
        sessionId: 'session-1',
        workspaceCwd: '/repo/alpha',
        hasActivePrompt: false,
      },
    ];
    const { result, rerender } = renderHook(
      (sessions: typeof busy) =>
        useEventInboxBadgeAttentionCount({
          client,
          enabled: true,
          workspaces,
          workspaceCwds: ['/repo/alpha'],
          sessions,
          daemonIssues: [],
          prWatchNeedsHumanCount: 0,
        }),
      { initialProps: busy },
    );
    await act(async () => {});
    expect(result.current).toBe(0);

    rerender(idle);
    await act(async () => {});
    expect(result.current).toBe(1);
    expect(readCaseWakeMap()).toEqual({});

    rerender(busy);
    await act(async () => {});
    expect(result.current).toBe(1);
  });
});

describe('useEventInboxAttentionCount storage event filtering', () => {
  afterEach(() => {
    cleanup();
    writeInboxAckMap({});
    window.localStorage.clear();
  });

  it('ignores unrelated storage keys, refreshes on ACK_STORAGE_KEY, and refreshes on a cross-tab clear', () => {
    const client = {} as DaemonClient;
    const failed = {
      sessionId: 'cross-tab',
      workspaceCwd: '/tmp/project',
      hasTurnError: true,
      updatedAt: '2026-12-17T10:00:00.000Z',
    } as DaemonSessionSummary;
    const workspaceCwds = ['/tmp/project'];
    const sessions = [failed];
    const daemonIssues: readonly DaemonStatusReportIssue[] = [];
    const { result } = renderHook(() =>
      useEventInboxAttentionCount({
        client,
        enabled: true,
        workspaceCwds,
        sessions,
        daemonIssues,
        prWatchNeedsHumanCount: 0,
      }),
    );
    expect(result.current).toBe(1);

    const store = getSessionCatalogStore(client);
    const peekSpy = vi.spyOn(store, 'peekWorkspaceSessions');
    try {
      act(() => {
        window.dispatchEvent(
          new StorageEvent('storage', { key: 'unrelated-pref-key' }),
        );
      });
      expect(peekSpy).not.toHaveBeenCalled();

      window.localStorage.setItem(
        ACK_STORAGE_KEY,
        JSON.stringify({
          [makeEventInboxId(
            getSessionIdentity({
              sessionId: failed.sessionId,
              workspaceCwd: failed.workspaceCwd,
            }),
            'turn_errored',
          )]: { fingerprint: `err:${failed.updatedAt}`, ackedAt: 1 },
        }),
      );
      act(() => {
        window.dispatchEvent(
          new StorageEvent('storage', { key: ACK_STORAGE_KEY }),
        );
      });
      expect(peekSpy).toHaveBeenCalledTimes(1);
      expect(result.current).toBe(0);

      // Another tab clearing storage reports `key: null`; the badge must
      // re-read rather than keep advertising the acked state.
      window.localStorage.removeItem(ACK_STORAGE_KEY);
      act(() => {
        window.dispatchEvent(new StorageEvent('storage', { key: null }));
      });
      expect(peekSpy).toHaveBeenCalledTimes(2);
      expect(result.current).toBe(1);
    } finally {
      peekSpy.mockRestore();
    }
  });
});
