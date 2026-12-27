/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * @fileoverview MCP instructions delta attachment generator.
 *
 * 已连接且带非空 instructions 的 MCP Server 通过增量附件注入，
 * 单 Server 默认上限 4,096 字符（支持环境变量覆盖），单次注入整块默认总预算 10,000 字符。
 */

import {
  type AttachmentToolUseContext,
  type AttachmentExternalContext,
  McpInstructionsDeltaAttachment,
} from '../types.js';
import {
  formatMcpInstructionBlocks,
  resolveMaxMcpInstructionsLength,
  resolveMcpInstructionsDeltaBudget,
} from '../../mcp/mcp-instructions-budget.js';
import { runLogger } from '../../utils/runLogger.js';

export function getMcpInstructionsDeltaAttachments(
  ctx: AttachmentToolUseContext,
  externalContext?: AttachmentExternalContext,
): McpInstructionsDeltaAttachment[] {
  const mcpManager = externalContext?.mcpClientManager;
  if (!mcpManager) return [];

  const serverInfos = mcpManager.getConnectedServerInstructions();
  const announced = ctx.announcedMcpInstructionServers;

  const currentWithInstructions = new Map<string, string>();
  const connectedNames = new Set<string>();
  for (const info of serverInfos) {
    connectedNames.add(info.serverName);
    if (info.instructions?.trim()) {
      currentWithInstructions.set(info.serverName, info.instructions);
    }
  }

  const removedNames = [...announced]
    .filter((name) => !connectedNames.has(name))
    .sort();

  const addedEntries: Array<{ serverName: string; instructions: string }> = [];
  for (const [serverName, instructions] of currentWithInstructions) {
    if (!announced.has(serverName)) {
      addedEntries.push({ serverName, instructions });
    }
  }

  const perServerLimit = resolveMaxMcpInstructionsLength();
  const formatted = formatMcpInstructionBlocks(addedEntries, {
    perServerLimit,
    totalBudget: resolveMcpInstructionsDeltaBudget(
      addedEntries,
      perServerLimit,
    ),
  });
  if (formatted.serverNames.length === 0 && removedNames.length === 0) {
    return [];
  }

  for (const name of formatted.serverNames) {
    announced.add(name);
  }
  for (const name of removedNames) {
    announced.delete(name);
  }

  runLogger.log(
    `[MCP InstructionsDelta] Delta emitted — ` +
      `added: [${formatted.serverNames.join(', ')}], ` +
      `removed: [${removedNames.join(', ')}]`,
  );

  return [
    new McpInstructionsDeltaAttachment({
      type: 'mcp_instructions_delta',
      addedNames: formatted.serverNames,
      addedBlocks: formatted.serverNames.length > 0 ? formatted.blocks : [],
      removedNames,
    }),
  ];
}

/**
 * Compact 后清空已公告标记，使下一轮重新公告当前仍连接的 MCP Server instructions。
 */
export function resetMcpInstructionsDeltaState(
  ctx: AttachmentToolUseContext,
): void {
  runLogger.log(
    `[MCP InstructionsDelta] Reset — clearing ${ctx.announcedMcpInstructionServers.size} announced.`,
  );
  ctx.announcedMcpInstructionServers.clear();
}
