/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { collectActivePrWatches } from '../routes/session-pr-watches.js';
import { SessionArchiveCoordinator } from '../server/session-archive.js';
import type {
  WorkspaceRuntime,
  WorkspaceSessionOwnerResolution,
} from '../workspace-registry.js';
import { admitSupervisorFollowUp } from './admit-follow-up.js';

vi.mock('../routes/session-pr-watches.js', () => ({
  collectActivePrWatches: vi.fn(),
}));

function fixture() {
  const input = {
    workspaceId: 'secondary',
    sessionId: randomUUID(),
    version: 'v1',
    text: 'continue',
    confirmed: true,
  };
  const live = {
    sessionId: input.sessionId,
    activeWorkState: 'idle',
    hasActivePrompt: false,
    pendingPromptCount: 0,
    pendingInteractionCount: 0,
  };
  const sendPrompt = vi.fn(async () => ({ stopReason: 'end_turn' }));
  const cursor = vi.fn(() => 1);
  const runtime = {
    workspaceId: input.workspaceId,
    workspaceCwd: '/secondary',
    trusted: true,
    bridge: {
      getSessionSummary: () => live,
      getSessionLastEventId: cursor,
      getSessionEventEpoch: () => 'epoch',
      sendPrompt,
    },
  } as unknown as WorkspaceRuntime;
  const owner = vi
    .fn<() => WorkspaceSessionOwnerResolution>()
    .mockReturnValue({ kind: 'found', runtime });
  const currentVersion = vi.fn(async () => input.version);
  const deps = {
    workspaceRegistry: {
      getByWorkspaceId: () => runtime,
      resolveLiveSessionOwner: owner,
    },
    authorized: () => true,
    archiveCoordinator: new SessionArchiveCoordinator(),
    currentVersion,
  };
  const watches = vi
    .mocked(collectActivePrWatches)
    .mockReset()
    .mockResolvedValue(new Map());
  const controller = new AbortController();
  const dispatch = () =>
    admitSupervisorFollowUp(deps, input, controller.signal);
  return {
    input,
    dispatch,
    live,
    sendPrompt,
    cursor,
    runtime,
    owner,
    currentVersion,
    watches,
    controller,
  };
}

describe('Supervisor follow-up admission', () => {
  it('never touches evidence or the bridge before confirmation', async () => {
    const { input, dispatch, sendPrompt, currentVersion, watches } = fixture();
    input.confirmed = false;
    expect(await dispatch()).toBeUndefined();
    expect(currentVersion).not.toHaveBeenCalled();
    expect(watches).not.toHaveBeenCalled();
    expect(sendPrompt).not.toHaveBeenCalled();
  });
  it('rejects stale evidence, unknown watches and active watches', async () => {
    const { input, dispatch, sendPrompt, currentVersion, watches } = fixture();
    currentVersion.mockResolvedValueOnce('v2');
    expect(await dispatch()).toBeUndefined();
    watches.mockResolvedValueOnce(undefined);
    expect(await dispatch()).toBeUndefined();
    watches.mockResolvedValueOnce(
      new Map([[input.sessionId, new Set(['repo#1'])]]),
    );
    expect(await dispatch()).toBeUndefined();
    expect(sendPrompt).not.toHaveBeenCalled();
  });
  it.each([
    { activeWorkState: 'unknown' },
    { hasActivePrompt: true },
    { pendingPromptCount: 1 },
    { pendingInteractionCount: 1 },
    { hasRunningBackgroundTasks: true },
    { backgroundTurn: true },
    { needsContinuation: true },
    { scheduledTaskPending: true },
    { hasTurnError: true },
    { pendingInteractions: [{}] },
    { isWaitingForPermission: true },
    { isWaitingForUserQuestion: true },
    { sessionId: 'other' },
  ])('rechecks live state after asynchronous reads: %o', async (change) => {
    const { live, dispatch, sendPrompt, currentVersion } = fixture();
    currentVersion.mockImplementationOnce(async () => {
      Object.assign(live, change);
      return 'v1';
    });
    expect(await dispatch()).toBeUndefined();
    expect(sendPrompt).not.toHaveBeenCalled();
  });
  it('rejects ownership, event and cancellation races', async () => {
    for (const race of ['owner', 'event', 'cancel']) {
      const {
        owner,
        cursor,
        controller,
        dispatch,
        sendPrompt,
        currentVersion,
      } = fixture();
      currentVersion.mockImplementationOnce(async () => {
        if (race === 'owner') owner.mockReturnValue({ kind: 'unavailable' });
        if (race === 'event') cursor.mockReturnValue(2);
        if (race === 'cancel') controller.abort();
        return 'v1';
      });
      expect(await dispatch()).toBeUndefined();
      expect(sendPrompt).not.toHaveBeenCalled();
    }
  });
  it('uses ordinary prompt admission once per workspace/session/version even for concurrent retries', async () => {
    const { dispatch, input, sendPrompt, currentVersion, watches, runtime } =
      fixture();
    const admissions = await Promise.all([dispatch(), dispatch()]);
    expect(admissions.map((a) => a?.deduplicated).sort()).toEqual([
      false,
      true,
    ]);
    expect(currentVersion).toHaveBeenCalledWith(runtime, input.sessionId);
    expect(watches).toHaveBeenCalledWith('/secondary');
    expect(sendPrompt).toHaveBeenCalledExactlyOnceWith(
      input.sessionId,
      {
        sessionId: input.sessionId,
        prompt: [{ type: 'text', text: input.text }],
      },
      undefined,
      expect.objectContaining({ userPrompt: true }),
    );
  });
});
