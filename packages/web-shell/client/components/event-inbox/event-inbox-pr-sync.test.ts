// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  DaemonClient,
  DaemonInboxCase,
  DaemonSessionSummary,
  DaemonWorkspaceCapability,
} from '@qwen-code/sdk/daemon';
import { normalizePrUrlKey } from '../../utils/autofixPrWatches';
import {
  makeEventInboxId,
  readInboxAckMap,
  writeInboxAckMap,
} from './event-inbox-model';
import {
  buildInboxPrCorrelationKey,
  syncSessionPrHandledInEventInbox,
  syncWorkspacePrHandledInEventInbox,
} from './event-inbox-pr-sync';
import { useInboxDecisionSnapshot } from './use-inbox-decision-snapshot';

const PR_URL = 'https://www.github.com/Acme/Repo/pull/42';
const HEAD_SHA = 'a'.repeat(40);
const WORKSPACES: readonly DaemonWorkspaceCapability[] = [
  { id: 'ws-a', cwd: '/repo-a', primary: true, trusted: true },
  { id: 'ws-b', cwd: '/repo-b', primary: false, trusted: true },
];

function makeSession(
  overrides: Partial<DaemonSessionSummary> = {},
): DaemonSessionSummary {
  return {
    sessionId: 'sess-1',
    workspaceCwd: '/repo-a',
    displayName: 'Fix PR session',
    updatedAt: '2026-12-25T10:00:00Z',
    clientCount: 1,
    hasActivePrompt: false,
    prs: [
      {
        number: 42,
        url: PR_URL,
        state: 'open',
        activity: {
          headSha: HEAD_SHA,
          observedAt: '2026-12-25T10:00:00Z',
          checks: 'failing',
          failingChecksTotal: 2,
        },
      },
    ],
    ...overrides,
  };
}

function makeCase(overrides: Partial<DaemonInboxCase> = {}): DaemonInboxCase {
  return {
    id: 'case-42',
    workspaceId: 'ws-a',
    correlationKey: JSON.stringify(['ws-a', 'pr', 'github.com/acme/repo', 42]),
    state: 'awaiting_user',
    revision: 3,
    title: 'PR #42 CI failing',
    summary: 'CI checks failed',
    eventRefs: [{ id: 'ev-42', version: 'v1' }],
    createdAt: 1_000,
    updatedAt: 2_000,
    ...overrides,
  };
}

afterEach(() => {
  writeInboxAckMap({});
});

describe('event-inbox-pr-sync', () => {
  it('normalizes PR correlation keys to match backend pr-evidence format', () => {
    expect(buildInboxPrCorrelationKey('ws-a', PR_URL)).toBe(
      JSON.stringify(['ws-a', 'pr', 'github.com/acme/repo', 42]),
    );
    expect(buildInboxPrCorrelationKey('ws-a', 'not-a-pr')).toBeUndefined();
  });

  it('acks local Event Inbox synchronously and cancels only matching waiting workspace cases', async () => {
    const waitingCase = makeCase({ id: 'case-match', revision: 4 });
    const otherWorkspace = makeCase({
      id: 'case-other-ws',
      workspaceId: 'ws-b',
      correlationKey: JSON.stringify([
        'ws-b',
        'pr',
        'github.com/acme/repo',
        42,
      ]),
    });
    const runningCase = makeCase({ id: 'case-running', state: 'running' });
    const archiveCase = makeCase({
      id: 'case-archive',
      decision: {
        id: 'dec-archive',
        action: 'archive_session',
        reason: 'merged',
        expectedOutcome: 'archived',
        settingsRevision: 1,
      },
    });

    const cancelledCase: DaemonInboxCase = {
      ...waitingCase,
      state: 'cancelled',
      revision: 5,
    };
    const listInboxCases = vi.fn<DaemonClient['listInboxCases']>(async () => ({
      items: [waitingCase, otherWorkspace, runningCase, archiveCase],
    }));
    const decideInboxCase = vi.fn<DaemonClient['decideInboxCase']>(
      async () => cancelledCase,
    );
    const client = {
      listInboxCases,
      decideInboxCase,
    } as unknown as DaemonClient;

    const cancelled = await syncSessionPrHandledInEventInbox({
      session: makeSession(),
      prUrl: PR_URL,
      client,
      workspaces: WORKSPACES,
      now: 12_345,
    });

    expect(cancelled).toBe(1);
    const expectedId = makeEventInboxId('/repo-a\0sess-1', 'pr_attention');
    expect(readInboxAckMap()[expectedId]).toEqual({
      fingerprint: `pr:${normalizePrUrlKey(PR_URL)}:failingCi:2:${HEAD_SHA}`,
      ackedAt: 12_345,
    });
    expect(decideInboxCase).toHaveBeenCalledTimes(1);
    expect(decideInboxCase).toHaveBeenCalledWith('case-match', {
      revision: 4,
      choice: 'cancel',
    });
  });

  it('retries once on 409 conflict using getInboxCase before cancelling', async () => {
    const stale = makeCase({ id: 'case-race', revision: 2 });
    const fresh = makeCase({ id: 'case-race', revision: 3 });
    const cancelledCase = {
      ...fresh,
      state: 'cancelled' as const,
      revision: 4,
    };
    const conflict = Object.assign(new Error('conflict'), { status: 409 });

    const decideInboxCase = vi
      .fn<DaemonClient['decideInboxCase']>()
      .mockRejectedValueOnce(conflict)
      .mockResolvedValueOnce(cancelledCase);
    const getInboxCase = vi.fn<DaemonClient['getInboxCase']>(async () => ({
      case: fresh,
      history: [],
      feedback: [],
      intents: [],
    }));
    const client = {
      listInboxCases: vi.fn(async () => ({ items: [stale] })),
      decideInboxCase,
      getInboxCase,
    } as unknown as DaemonClient;

    const cancelled = await syncSessionPrHandledInEventInbox({
      session: makeSession(),
      prUrl: PR_URL,
      client,
      workspaces: WORKSPACES,
      skipLocalAck: true,
    });

    expect(cancelled).toBe(1);
    expect(getInboxCase).toHaveBeenCalledWith('case-race');
    expect(decideInboxCase).toHaveBeenNthCalledWith(1, 'case-race', {
      revision: 2,
      choice: 'cancel',
    });
    expect(decideInboxCase).toHaveBeenNthCalledWith(2, 'case-race', {
      revision: 3,
      choice: 'cancel',
    });
  });

  it('skips backend calls when inbox agent is already known unavailable', async () => {
    const listInboxCases = vi.fn<DaemonClient['listInboxCases']>();
    const decideInboxCase = vi.fn<DaemonClient['decideInboxCase']>();
    const getInboxAgentStatus = vi.fn<DaemonClient['getInboxAgentStatus']>(
      async () => ({
        mode: 'off',
        enabled: false,
        revision: 1,
        workspaceIds: [],
        availableWorkspaceIds: [],
      }),
    );
    const client = {
      getInboxAgentStatus,
      listInboxCases,
      decideInboxCase,
    } as unknown as DaemonClient;

    const { result, unmount } = renderHook(() =>
      useInboxDecisionSnapshot(client, 'scope-1'),
    );
    await vi.waitFor(() => expect(result.current.reason).toBe('off'));
    try {
      const cancelled = await syncSessionPrHandledInEventInbox({
        session: makeSession(),
        prUrl: PR_URL,
        client,
        workspaces: WORKSPACES,
      });
      expect(cancelled).toBe(0);
      expect(listInboxCases).not.toHaveBeenCalled();
      expect(decideInboxCase).not.toHaveBeenCalled();
    } finally {
      unmount();
    }
  });

  it('acks all matching workspace sessions in syncWorkspacePrHandledInEventInbox without crossing workspaces', async () => {
    const s1 = makeSession({ sessionId: 's1', workspaceCwd: '/repo-a' });
    const s2 = makeSession({ sessionId: 's2', workspaceCwd: '/repo-a' });
    const otherWs = makeSession({ sessionId: 's3', workspaceCwd: '/repo-b' });
    const waiting = makeCase({ id: 'case-ws-a', revision: 1 });
    const decideInboxCase = vi.fn<DaemonClient['decideInboxCase']>(
      async () => ({ ...waiting, state: 'cancelled', revision: 2 }),
    );
    const client = {
      listInboxCases: vi.fn(async () => ({ items: [waiting] })),
      decideInboxCase,
    } as unknown as DaemonClient;

    const cancelled = await syncWorkspacePrHandledInEventInbox({
      sessions: [s1, s2, otherWs],
      workspaceCwd: '/repo-a',
      prUrl: PR_URL,
      client,
      workspaces: WORKSPACES,
      now: 5_000,
    });

    expect(cancelled).toBe(1);
    const acks = readInboxAckMap();
    expect(acks[makeEventInboxId('/repo-a\0s1', 'pr_attention')]).toBeDefined();
    expect(acks[makeEventInboxId('/repo-a\0s2', 'pr_attention')]).toBeDefined();
    expect(
      acks[makeEventInboxId('/repo-b\0s3', 'pr_attention')],
    ).toBeUndefined();
    expect(decideInboxCase).toHaveBeenCalledTimes(1);
  });
});
