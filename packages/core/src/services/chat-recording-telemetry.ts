/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { RootAgentToolOwnerResolver } from '../agents/agent-transcript.js';
import { getAgentLaunchPromptId } from '../agents/runtime/agent-context.js';
import { rootOwnedTelemetrySubagentId } from '../utils/message-group-deletion.js';
import type { UiTelemetryRecordPayload } from './chatRecordingService.js';
import { slimUiTelemetryEventForPersistence } from './ui-telemetry-persistence-slim.js';

export function buildUiTelemetryPayload(
  uiEvent: UiTelemetryRecordPayload['uiEvent'],
  sessionId: string,
  resolveOwner: RootAgentToolOwnerResolver,
): UiTelemetryRecordPayload {
  const subagentId = rootOwnedTelemetrySubagentId(uiEvent);
  const launchPromptId = subagentId
    ? getAgentLaunchPromptId(sessionId)
    : undefined;
  const rootOwner =
    subagentId && !launchPromptId ? resolveOwner(subagentId) : undefined;
  const rootAgentPromptId = launchPromptId ?? rootOwner?.promptId;
  const rootAgentToolUseId = rootOwner?.callId;
  return {
    uiEvent: slimUiTelemetryEventForPersistence(uiEvent),
    ...(rootAgentPromptId ? { rootAgentPromptId } : {}),
    ...(rootAgentToolUseId ? { rootAgentToolUseId } : {}),
    ...(rootOwner?.legacyLaunchId
      ? { rootAgentLegacyLaunchId: rootOwner.legacyLaunchId }
      : {}),
  };
}
