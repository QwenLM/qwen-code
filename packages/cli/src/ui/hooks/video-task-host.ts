/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ToolArtifact } from '@qwen-code/qwen-code-core/tools/tools.js';
import { createDebugLogger } from '@qwen-code/qwen-code-core/utils/debugLogger.js';
import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import type { VideoTaskHost } from '@qwen-code/qwen-code-core/services/video-task-manager.js';
import { getSessionTurnRecordHint } from '@qwen-code/qwen-code-core/services/session-turn-state.js';

const debug = createDebugLogger('CLI_ARTIFACTS');
const sessions = new WeakMap<
  Config,
  ReturnType<typeof createArtifactSession>
>();

function createArtifactSession(config: Config) {
  function recorderFor(sessionId: string) {
    const recorder = config.getChatRecordingService();
    if (
      !recorder ||
      !config.isTrustedFolder() ||
      config.getSessionId() !== sessionId
    )
      throw new Error('Video session unavailable');
    return recorder;
  }

  async function restore(sessionId: string) {
    const recorder = recorderFor(sessionId);
    await recorder.flush();
    const data = await config.getSessionService().loadSession(sessionId);
    if (!data || data.historyGaps?.length)
      throw new Error('Cannot restore video session');
    const { SessionArtifactStore, isArtifactRestoreFailureWarning } =
      await import('@qwen-code/acp-bridge/sessionArtifacts');
    const store = new SessionArtifactStore({
      sessionId,
      workspaceCwd: config.storage.getProjectRoot(),
      videoOutputCwd: () => config.getTargetDir(),
      persistence: {
        recordEvent: (payload) =>
          recorderFor(sessionId).recordSessionArtifactEvent(payload),
        recordSnapshot: (payload) =>
          recorderFor(sessionId).recordSessionArtifactSnapshot(payload),
      },
    });
    const warnings = await store.restore(data.artifactSnapshot);
    if (warnings.some(isArtifactRestoreFailureWarning))
      throw new Error('Incomplete artifact journal');
    const notified = new Set<string>();
    for (const record of data.conversation.messages) {
      const id = getSessionTurnRecordHint(
        record,
        sessionId,
      ).backgroundNotificationTaskId;
      if (id) notified.add(id);
    }
    return { store, notified };
  }

  // A TUI Config survives /resume. Never let a late callback reuse another
  // session's artifact journal or start a second writer for the same session.
  let current: { id: string; data: ReturnType<typeof restore> } | undefined;
  function session(id: string) {
    recorderFor(id);
    if (current?.id !== id) {
      const data = restore(id);
      current = { id, data };
      void data.catch(() => {
        if (current?.data === data) current = undefined;
      });
    }
    return current.data;
  }

  return { session, recorderFor };
}

export async function publishCliArtifacts(
  config: Config,
  calls: ReadonlyArray<{
    status: string;
    request: { callId: string; name: string; prompt_id?: string };
    response?: { artifacts?: ToolArtifact[] };
  }>,
): Promise<void> {
  const host = sessions.get(config);
  if (!host) return;
  const inputs = calls.flatMap(({ status, request, response }) =>
    status !== 'success'
      ? []
      : (response?.artifacts ?? [])
          .filter(
            (a) => a.workspacePath && (!a.storage || a.storage === 'workspace'),
          )
          .map((a) => ({
            ...a,
            source: 'tool' as const,
            toolName: request.name,
            toolCallId: request.callId,
            turnId: request.prompt_id,
          })),
  );
  if (!inputs.length || !config.canUseLocalArtifacts()) return;
  try {
    const id = config.getSessionId();
    const { store } = await host.session(id);
    host.recorderFor(id);
    await store.upsertMany(inputs, { persistenceStrict: true });
  } catch (error) {
    debug.warn('Could not register workspace artifacts', error);
  }
}

export function createCliVideoHost(
  config: Config,
  show: (key: string, message: string) => void,
): VideoTaskHost {
  const host = createArtifactSession(config);
  sessions.set(config, host);
  const { session, recorderFor } = host;
  return {
    async publish(input) {
      const { store } = await session(input.sessionId);
      recorderFor(input.sessionId);
      const receipt = await store.publishVideoArtifact({ ...input });
      return receipt.artifactId;
    },
    async notify(task, event, message, taskId) {
      const { notified } = await session(task.sessionId);
      if (notified.has(taskId)) return;
      const recorder = recorderFor(task.sessionId);
      if (
        task.outputs.some((o) => o.role === 'video' && o.state === 'registered')
      ) {
        message += '\nBrowse files with /artifacts.';
      }
      await recorder.recordNotificationStrict([{ text: message }], message, {
        kind: 'video',
        status: event,
        taskId,
        toolUseId: task.toolCallId,
      });
      notified.add(taskId);
      if (config.getSessionId() === task.sessionId) show(taskId, message);
    },
  };
}
