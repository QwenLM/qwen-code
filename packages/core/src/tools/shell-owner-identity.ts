/**
 * @license
 * Copyright 2026 Qwen Team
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

function preservesTurnPromptId(record: ChatRecord): boolean {
  if (
    record.subtype === 'mid_turn_user_message' ||
    record.subtype === 'agent_mention' ||
    record.subtype === 'agent_message' ||
    record.subtype === 'realtime_message'
  ) {
    return true;
  }
  return (
    record.subtype === 'notification' &&
    record.deliveredTurn !== true &&
    record.teammateTurn !== true
  );
}

function findDelegatingRecordUuid(
  records: readonly ChatRecord[],
  callId: string,
  ownerPromptId?: string,
): string | undefined {
  let activePromptId: string | undefined;
  let fallback: string | undefined;
  for (const record of records) {
    if (record.type === 'user') {
      if (typeof record.promptId === 'string') {
        activePromptId = record.promptId;
      } else if (!preservesTurnPromptId(record)) {
        activePromptId = undefined;
      }
    }
    const deliveryPayload = record.systemPayload as
      | { deliveredTurn?: unknown }
      | undefined;
    if (
      record.type === 'system' &&
      record.subtype === 'background_notification_delivery' &&
      deliveryPayload?.deliveredTurn === true
    ) {
      activePromptId = undefined;
    }
    if (record.type !== 'assistant' || typeof record.uuid !== 'string') {
      continue;
    }
    const delegates = (record.message?.parts ?? []).some((part) => {
      const functionCall = part.functionCall;
      if (!functionCall || functionCall.id !== callId) return false;
      const name = canonicalCallName(functionCall);
      return name === ToolNames.AGENT || name === ToolNames.WORKFLOW;
    });
    if (!delegates) continue;
    const promptId =
      record.promptId ?? record.backgroundTurn?.turnId ?? activePromptId;
    fallback = record.uuid;
    if (ownerPromptId && promptId === ownerPromptId) return record.uuid;
  }
  return fallback;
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

export function shellOwnerIdentityBase(config: Config): ShellOwnerIdentity {
  const ownerAgentId = getCurrentAgentId();
  if (!ownerAgentId) return {};
  let ownerPromptId: string | undefined;
  let ownerCallId: string | undefined;
  try {
    const sessionId = config.getSessionId();
    try {
      ownerPromptId = getAgentLaunchPromptId(sessionId);
    } catch (error) {
      debugLogger.debug('Could not resolve owner prompt id', error);
    }
    try {
      const projectDir =
        typeof config.storage.getProjectDir === 'function'
          ? config.storage.getProjectDir()
          : undefined;
      if (projectDir) {
        ownerCallId = resolveRootAgentCallId(
          projectDir,
          sessionId,
          ownerAgentId,
        );
      }
    } catch (error) {
      debugLogger.debug('Could not resolve owner call id', error);
    }
  } catch (error) {
    debugLogger.debug('Could not resolve shell owner identity', error);
  }
  return {
    ownerAgentId,
    ...(ownerPromptId ? { ownerPromptId } : {}),
    ...(ownerCallId ? { ownerCallId } : {}),
  };
}

export async function shellOwnerIdentity(
  config: Config,
  owner: ShellOwnerIdentity = shellOwnerIdentityBase(config),
): Promise<ShellOwnerIdentity> {
  if (!owner.ownerCallId) return owner;
  try {
    const records = await config
      .getChatRecordingService?.()
      ?.readActiveTranscriptChain?.();
    if (records) {
      const ownerRecordUuid = findDelegatingRecordUuid(
        records,
        owner.ownerCallId,
        owner.ownerPromptId,
      );
      if (ownerRecordUuid) return { ...owner, ownerRecordUuid };
    }
  } catch (error) {
    debugLogger.debug('Could not resolve owner record uuid', error);
  }
  return owner;
}
