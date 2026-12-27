/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import {
  prefetchBridgeTranscriptTailUuid,
  withPrimedTranscriptTailUuid,
} from '../prompt-terminal-ledger.js';
import { collectActivePrWatches } from '../routes/session-pr-watches.js';
import {
  admitSessionPrompt,
  type SessionPromptAdmissionDeps,
} from '../routes/session-prompt-admission.js';
import type {
  WorkspaceRegistry,
  WorkspaceRuntime,
} from '../workspace-registry.js';

export async function admitSupervisorFollowUp(
  deps: SessionPromptAdmissionDeps & {
    workspaceRegistry: Pick<
      WorkspaceRegistry,
      'getByWorkspaceId' | 'resolveLiveSessionOwner'
    >;
    authorized: (runtime: WorkspaceRuntime) => boolean;
    currentVersion: (
      runtime: WorkspaceRuntime,
      sessionId: string,
    ) => Promise<string | undefined>;
  },
  input: {
    workspaceId: string;
    sessionId: string;
    version: string;
    text: string;
    confirmed: boolean;
  },
  signal: AbortSignal,
) {
  const { workspaceId, sessionId, version, text } = input;
  if (input.confirmed !== true || !version || !text.trim() || signal.aborted)
    return undefined;
  const registry = deps.workspaceRegistry;
  const runtime = registry.getByWorkspaceId(workspaceId);
  if (!runtime?.trusted || runtime.workspaceId !== workspaceId)
    return undefined;
  const owns = () => {
    const owner = registry.resolveLiveSessionOwner(sessionId);
    return (
      owner.kind === 'found' &&
      owner.runtime === runtime &&
      runtime.trusted &&
      deps.authorized(runtime) &&
      registry.getByWorkspaceId(workspaceId) === runtime
    );
  };
  if (!owns()) return undefined;
  return deps.archiveCoordinator.runSharedMany([sessionId], async () => {
    if (signal.aborted || !owns()) return undefined;
    const { bridge, workspaceCwd } = runtime;
    const epoch = bridge.getSessionEventEpoch(sessionId);
    const cursor = bridge.getSessionLastEventId(sessionId);
    const [tail, watches, latest] = await Promise.all([
      prefetchBridgeTranscriptTailUuid(bridge, sessionId),
      collectActivePrWatches(workspaceCwd),
      deps.currentVersion(runtime, sessionId),
    ]);
    if (
      signal.aborted ||
      !owns() ||
      latest !== version ||
      !watches ||
      watches.has(sessionId) ||
      bridge.getSessionEventEpoch(sessionId) !== epoch ||
      bridge.getSessionLastEventId(sessionId) !== cursor
    )
      return undefined;
    const live = bridge.getSessionSummary(sessionId);
    if (
      live.sessionId !== sessionId ||
      live.activeWorkState !== 'idle' ||
      live.hasActivePrompt !== false ||
      live.pendingPromptCount !== 0 ||
      live.pendingInteractionCount !== 0 ||
      live.hasRunningBackgroundTasks ||
      live.backgroundTurn ||
      live.needsContinuation ||
      live.scheduledTaskPending ||
      live.hasTurnError ||
      live.pendingInteractions?.length ||
      live.isWaitingForPermission ||
      live.isWaitingForUserQuestion
    )
      return undefined;
    const key = createHash('sha256')
      .update(JSON.stringify([workspaceId, sessionId, version]))
      .digest('hex');
    runtime.generationGuard?.assertOpen();
    return withPrimedTranscriptTailUuid(bridge, sessionId, tail, () =>
      admitSessionPrompt(deps, {
        runtime,
        sessionId,
        prompt: [{ type: 'text', text }],
        request: {},
        classification: { channelPrompt: false, requestedChannelPrompt: false },
        idempotencyKey: `supervisor:${key}`,
      }),
    );
  });
}
