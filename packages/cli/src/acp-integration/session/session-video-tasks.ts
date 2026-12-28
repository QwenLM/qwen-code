/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import type { AgentSideConnection } from '@agentclientprotocol/sdk';
import { PUBLISH_VIDEO_ARTIFACT_METHOD } from '@qwen-code/acp-protocol/child/methods.js';
import { resolveVideoAttachment } from '../../runtime/session-attachments-root.js';
import { requestDaemon } from '../child-protocol.js';
import type { Session } from './Session.js';
export function hasLiveVideoTasks(config: Config): boolean {
  return (
    config
      .getVideoTaskManager?.()
      .list()
      .some((task) => task.active) ?? false
  );
}

export function attachVideoTasks(
  session: Session,
  client: AgentSideConnection,
  changed: () => void,
  unavailable: () => boolean,
) {
  const config = session.getConfig();
  return config.getVideoTaskManager?.().setHost({
    changed,
    resolveAttachment: (id, ref) => resolveVideoAttachment(config, id, ref),
    publish: async (input) => {
      if (
        unavailable() ||
        input.sessionId !== session.sessionId ||
        !config.isTrustedFolder()
      )
        throw new Error('Video session unavailable');
      const reply = await requestDaemon(client, PUBLISH_VIDEO_ARTIFACT_METHOD, {
        ...input,
        turnId: session.getRewindDaemonPromptId(input.turnId) ?? input.turnId,
      });
      if (reply.accepted !== true || typeof reply.artifactId !== 'string')
        throw new Error('Video artifact publication deferred');
      return reply.artifactId;
    },
    notify: async (task, event, message, taskId) => {
      if (task.sessionId !== session.sessionId)
        throw new Error('Video session changed');
      const result = await session.enqueueBackgroundNotification({
        displayText: message,
        modelText: message,
        taskId,
        kind: 'video',
        status: event,
        toolUseId: task.toolCallId,
      });
      if (!result.accepted) throw new Error('Video notification deferred');
    },
  });
}
