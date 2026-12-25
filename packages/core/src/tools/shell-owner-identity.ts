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
import type { ChatRecord } from '../services/chatRecordingService.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import { canonicalToolName, ToolNames } from './tool-names.js';

const debugLogger = createDebugLogger('SHELL_OWNER_IDENTITY');

export interface ShellOwnerIdentity {
  ownerAgentId?: string;
  ownerPromptId?: string;
  ownerCallId?: string;
  ownerRecordUuid?: string;
}

function canonicalCallName(functionCall: {
  name?: unknown;
  args?: unknown;
  arguments?: unknown;
}): string | undefined {
  if (typeof functionCall.name !== 'string' || !functionCall.name) {
    return undefined;
  }
  const name = canonicalToolName(functionCall.name);
  if (name.toLowerCase() !== ToolNames.TOOL_CALL) {
    return name.toLowerCase();
  }
  const raw = functionCall.args ?? functionCall.arguments;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const inner = (raw as { name?: unknown }).name;
  return typeof inner === 'string' && inner
    ? canonicalToolName(inner).toLowerCase()
    : undefined;
}

function findDelegatingRecordUuid(
  records: readonly ChatRecord[],
  callId: string,
): string | undefined {
  for (let index = records.length - 1; index >= 0; index--) {
    const record = records[index]!;
    if (record.type !== 'assistant' || typeof record.uuid !== 'string') {
      continue;
    }
    const delegates = (record.message?.parts ?? []).some((part) => {
      const functionCall = part.functionCall;
      if (!functionCall || functionCall.id !== callId) return false;
      const name = canonicalCallName(functionCall);
      return name === ToolNames.AGENT || name === ToolNames.WORKFLOW;
    });
    if (delegates) return record.uuid;
  }
  return undefined;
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

export async function shellOwnerIdentity(
  config: Config,
): Promise<ShellOwnerIdentity> {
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
  let ownerRecordUuid: string | undefined;
  if (ownerCallId) {
    try {
      const records = await config
        .getChatRecordingService?.()
        ?.readActiveTranscriptChain?.();
      if (records) {
        ownerRecordUuid = findDelegatingRecordUuid(records, ownerCallId);
      }
    } catch (error) {
      debugLogger.debug('Could not resolve owner record uuid', error);
    }
  }
  return {
    ownerAgentId,
    ...(ownerPromptId ? { ownerPromptId } : {}),
    ...(ownerCallId ? { ownerCallId } : {}),
    ...(ownerRecordUuid ? { ownerRecordUuid } : {}),
  };
}
