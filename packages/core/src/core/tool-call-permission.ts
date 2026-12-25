/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Config } from '../config/config.js';
import type { ModToolCheck, ModToolCheckResult } from '../mods/tool-events.js';
import { canonicalToolName, ToolNames } from '../tools/tool-names.js';
import {
  CONCURRENCY_SAFE_KINDS,
  type AnyDeclarativeTool,
  type AnyToolInvocation,
} from '../tools/tools.js';
import {
  evaluatePermissionFlow,
  type PermissionFlowResult,
} from './permissionFlow.js';

export interface ToolCallPermission {
  flow: PermissionFlowResult;
  modDecision?: ModToolCheckResult;
}

/**
 * Checks a call against the permission rules and the `tool.check` of Mods. A
 * deny by a Mod is part of `flow`.
 */
export async function checkToolCallPermission(options: {
  config: Config;
  callId: string;
  name: string;
  tool: AnyDeclarativeTool;
  invocation: AnyToolInvocation;
  modToolCheck: ModToolCheck | undefined;
  canPrompt: () => boolean;
  signal: AbortSignal;
}): Promise<ToolCallPermission> {
  const { config, name, invocation, modToolCheck, signal } = options;
  const canonicalName = canonicalToolName(name);
  const params = invocation.params as Record<string, unknown>;
  const flow = await evaluatePermissionFlow(
    config,
    invocation,
    canonicalName,
    params,
    signal,
  );
  if (!modToolCheck || signal.aborted) return { flow };

  const isReadOnly =
    canonicalName === ToolNames.SHELL
      ? flow.defaultPermission === 'allow'
      : CONCURRENCY_SAFE_KINDS.has(options.tool.kind);
  const approver = !options.canPrompt()
    ? undefined
    : config.isInteractive() || config.getExperimentalZedIntegration()
      ? 'person'
      : 'host';
  const modDecision = await modToolCheck(
    {
      tool: canonicalName,
      input: structuredClone(params),
      tool_use_id: options.callId,
      ...(approver && { approver }),
      ...(isReadOnly && { isReadOnly: true as const }),
    },
    {
      decision:
        flow.finalPermission === 'default' ? 'ask' : flow.finalPermission,
      ...(flow.denyMessage ? { reason: flow.denyMessage } : {}),
    },
    signal,
  );
  if (signal.aborted) return { flow };
  if (!['allow', 'ask', 'deny'].includes(modDecision.decision)) {
    throw new Error('Invalid Mod tool.check decision.');
  }
  if (flow.finalPermission !== 'deny' && modDecision.decision === 'deny') {
    flow.finalPermission = 'deny';
    flow.denyMessage =
      modDecision.reason?.trim() || `Tool "${name}" is denied by a Mod.`;
  }
  return { flow, modDecision };
}
