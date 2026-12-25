/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Config } from '../config/config.js';
import { getAgentMetaPath, readAgentMeta } from '../agents/agent-transcript.js';
import {
  getAgentLaunchPromptId,
  getCurrentAgentId,
} from '../agents/runtime/agent-context.js';

export interface ShellOwnerIdentity {
  ownerAgentId?: string;
  ownerPromptId?: string;
  ownerCallId?: string;
}

function resolveRootAgentCallId(
  projectDir: string,
  sessionId: string,
  agentId: string,
): string | undefined {
  let current: string | undefined = agentId;
  const visited = new Set<string>();
  while (current && !visited.has(current)) {
    visited.add(current);
    const meta = readAgentMeta(
      getAgentMetaPath(projectDir, sessionId, current),
    );
    if (
      !meta ||
      meta.agentId !== current ||
      meta.parentSessionId !== sessionId
    ) {
      return undefined;
    }
    if (meta.parentAgentId === null) {
      return typeof meta.toolUseId === 'string' && meta.toolUseId
        ? meta.toolUseId
        : undefined;
    }
    if (typeof meta.parentAgentId !== 'string' || !meta.parentAgentId) {
      return undefined;
    }
    current = meta.parentAgentId;
  }
  return undefined;
}

export function shellOwnerIdentity(config: Config): ShellOwnerIdentity {
  const ownerAgentId = getCurrentAgentId();
  if (!ownerAgentId) return {};
  const sessionId = config.getSessionId();
  const ownerPromptId = getAgentLaunchPromptId(sessionId);
  const projectDir =
    typeof config.storage.getProjectDir === 'function'
      ? config.storage.getProjectDir()
      : undefined;
  const ownerCallId =
    ownerPromptId && projectDir
      ? resolveRootAgentCallId(projectDir, sessionId, ownerAgentId)
      : undefined;
  return {
    ownerAgentId,
    ...(ownerPromptId ? { ownerPromptId } : {}),
    ...(ownerCallId ? { ownerCallId } : {}),
  };
}
