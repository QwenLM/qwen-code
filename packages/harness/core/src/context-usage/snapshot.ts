/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Config } from '../config/config.js';
import type { SystemPrompt } from '../prompts/types.js';
import type { Message } from '../protocol/transcript/message.js';
import type { NormalizeMessagesForAPIOptions } from '../protocol/provider/request-converter.js';
import type { ModelStreamTool } from '../provider/modelStreamRequest.js';
import type { ToolRegistry } from '../tools/tool-registry.js';
import { getPolicyFilteredAgentListing } from '../attachments/generators/agent-generators.js';
import { AgentListingDeltaAttachment } from '../attachments/models/agent-attachments.js';
import {
  formatMcpInstructionBlocks,
  resolveMaxMcpDescriptionLength,
  resolveMaxMcpInstructionsLength,
  resolveMcpInstructionsDeltaBudget,
  truncateMcpToolDescription,
} from '../mcp/mcp-instructions-budget.js';
import { DiscoveredMCPTool } from '../mcp/tools/mcp-tool.js';
import {
  formatSkillListingEntries,
  type SkillListingConfig,
} from '../attachments/generators/skill-generators.js';
import { normalizeMcpSegment, parseMcpToolName } from '../mcp/tools/mcp-names.js';
import { getStartupMemoryEntries } from '../prompts/context-injection.js';
import { buildModelStreamTools } from '../qoder/tools/function-declarations.js';
import { MCP_CALL_TOOL_NAME } from '../tools/mcp-lazy/constants.js';
import { isRecord } from '../utils/markdownUtils.js';
import { getModelVisibleSkillsForTools } from '../workflows/index.js';
import type {
  ContextInspectionInput,
  SkillUsageSource,
} from './types.js';

export interface CaptureContextInspectionParams {
  readonly config: Config;
  readonly model: string;
  readonly registry: ToolRegistry;
  readonly systemPrompt: SystemPrompt;
  readonly toolSchemas: readonly ModelStreamTool[];
  readonly projectionOptions: NormalizeMessagesForAPIOptions;
  readonly skillConfig?: SkillListingConfig;
  readonly prefixMessages: readonly Message[];
  readonly workingDirectory?: string;
  readonly conversationMessages: readonly Message[];
}

/**
 * Synchronously collects a read-only breakdown snapshot from live host registries
 * using the same formatters as the model-request path.
 */
export function captureContextInspectionInput(
  params: CaptureContextInspectionParams,
): ContextInspectionInput {
  const { config, model, registry, toolSchemas } = params;
  const mcpManager = config.getSessionMcpManager();
  const declaredNames = new Set(toolSchemas.map((tool) => tool.name));
  const mcpServerNames = collectMcpServerNames(mcpManager);
  const { deferredSystemTools, deferredMcpTools } = collectDeferredTools({
    model,
    registry,
    declaredNames,
    mcpManager,
    mcpServerNames,
  });

  const visibleSkills =
    getModelVisibleSkillsForTools(config, [...declaredNames], {
      isMainSession: true,
    }) ?? [];
  const skillSources = collectSkillSources(config, visibleSkills);

  return {
    systemPrompt: params.systemPrompt,
    toolSchemas,
    projectionOptions: params.projectionOptions,
    mcpServerNames,
    connectedMcpInstructions: collectActiveMcpInstructions(
      params.conversationMessages,
      mcpManager,
    ),
    deferredSystemTools,
    deferredMcpTools,
    skillCatalog: formatSkillListingEntries(visibleSkills, params.skillConfig).map(
      (entry) => {
        const source = entry.source ?? skillSources.get(entry.name);
        return {
          name: entry.name,
          ...(source ? { source } : {}),
          renderedLine: entry.renderedLine,
        };
      },
    ),
    skillSources,
    customAgents: collectCustomAgents(config, registry, model),
    prefixMemoryFiles: getStartupMemoryEntries(config),
    prefixMessages: params.prefixMessages,
    workingDirectory: params.workingDirectory,
    conversationMessages: params.conversationMessages,
  };
}

/**
 * 统计当前上下文中实际占用的 MCP Server instructions：
 * - 会话已有消息时，仅扫描最后一个压缩边界（`compact_boundary` / `isCompactSummary`）之后保留的
 *   `mcp_instructions_delta.addedBlocks`，与分批连接实际交付文本一致，且不重复计入压缩前旧附件；
 * - 首轮发送前（`conversationMessages` 为空）按即将注入的首批预算预估，保持首屏 `/context` 可见。
 */
function collectActiveMcpInstructions(
  conversationMessages: readonly Message[],
  mcpManager: ReturnType<Config['getSessionMcpManager']>,
): ContextInspectionInput['connectedMcpInstructions'] {
  if (conversationMessages.length === 0) {
    const rawConnected = mcpManager?.getConnectedServerInstructions() ?? [];
    const perServerLimit = resolveMaxMcpInstructionsLength();
    const formatted = formatMcpInstructionBlocks(rawConnected, {
      perServerLimit,
      totalBudget: resolveMcpInstructionsDeltaBudget(
        rawConnected,
        perServerLimit,
      ),
      log: false,
    });
    return formatted.serverNames.map((serverName, index) => ({
      serverKey: normalizeMcpSegment(serverName),
      serverName,
      renderedText: formatted.blocks[index] ?? '',
    }));
  }

  let startIndex = 0;
  for (let i = conversationMessages.length - 1; i >= 0; i--) {
    const msg = conversationMessages[i];
    if (
      (msg.type === 'system' && msg.subtype === 'compact_boundary') ||
      msg.isCompactSummary === true
    ) {
      startIndex = i + 1;
      break;
    }
  }

  const byServer = new Map<string, string[]>();
  for (let i = startIndex; i < conversationMessages.length; i++) {
    const msg = conversationMessages[i];
    if (msg.type !== 'attachment' || !isRecord(msg.attachment)) continue;
    if (msg.attachment['type'] !== 'mcp_instructions_delta') continue;
    const rawBlocks = msg.attachment['addedBlocks'];
    if (!Array.isArray(rawBlocks) || rawBlocks.length === 0) continue;
    const rawNames = Array.isArray(msg.attachment['addedNames'])
      ? msg.attachment['addedNames']
      : [];

    let lastServerInDelta: string | undefined;
    for (let idx = 0; idx < rawBlocks.length; idx++) {
      const block = rawBlocks[idx];
      if (typeof block !== 'string' || !block) continue;
      const explicitName =
        typeof rawNames[idx] === 'string' && rawNames[idx]
          ? (rawNames[idx] as string)
          : undefined;
      const parsedName =
        explicitName ?? block.match(/^## ([^\n]+)\n/)?.[1]?.trim();
      if (parsedName) {
        const list = byServer.get(parsedName);
        if (list) list.push(block);
        else byServer.set(parsedName, [block]);
        lastServerInDelta = parsedName;
      } else if (lastServerInDelta) {
        // 极端多 Server 省略时的尾部提示行归入同批最后一项，保证剥离字节守恒
        byServer.get(lastServerInDelta)!.push(block);
      }
    }
  }

  return [...byServer.entries()].map(([serverName, blocks]) => ({
    serverKey: normalizeMcpSegment(serverName),
    serverName,
    renderedText: blocks.join('\n\n'),
  }));
}

function collectSkillSources(
  config: Config,
  visibleSkills: ReadonlyArray<{
    name: string;
    source?: SkillUsageSource;
    isBuiltin?: boolean;
  }>,
): Map<string, SkillUsageSource> {
  const sources = new Map<string, SkillUsageSource>();
  const allSkills = [
    ...(config.getSkillManager?.()?.getAllSkills?.() ?? []),
    ...visibleSkills,
  ];
  for (const skill of allSkills) {
    const source: SkillUsageSource | undefined =
      skill.source ?? (skill.isBuiltin ? 'built-in' : undefined);
    if (source && !sources.has(skill.name)) {
      sources.set(skill.name, source);
    }
  }
  return sources;
}

function collectMcpServerNames(
  mcpManager: ReturnType<Config['getSessionMcpManager']>,
): Map<string, string> {
  const mcpServerNames = new Map<string, string>();
  for (const name of Object.keys(mcpManager?.getMcpServers() ?? {})) {
    mcpServerNames.set(normalizeMcpSegment(name), name);
  }
  for (const tool of mcpManager?.getLazyDiscoveredMcpTools() ?? []) {
    const key =
      parseMcpToolName(tool.qualifiedName).serverName ??
      normalizeMcpSegment(tool.serverName);
    mcpServerNames.set(key, tool.serverName);
  }
  return mcpServerNames;
}

function collectDeferredTools(params: {
  model: string;
  registry: ToolRegistry;
  declaredNames: ReadonlySet<string>;
  mcpManager: ReturnType<Config['getSessionMcpManager']>;
  mcpServerNames: ReadonlyMap<string, string>;
}): Pick<ContextInspectionInput, 'deferredSystemTools' | 'deferredMcpTools'> {
  const { model, registry, declaredNames, mcpManager, mcpServerNames } = params;
  const toolView = registry.getToolView(model);
  const deferredSystemTools: Array<
    ContextInspectionInput['deferredSystemTools'][number]
  > = [];
  const deferredMcpByName = new Map<
    string,
    ContextInspectionInput['deferredMcpTools'][number]
  >();
  if (!toolView) {
    return { deferredSystemTools, deferredMcpTools: [] };
  }

  // Registered tools reached indirectly (CodeMode deferred or mcp_call meta).
  for (const [name, exposure] of toolView.exposure) {
    if (declaredNames.has(name)) continue;
    const serverKey = parseMcpToolName(name).serverName;
    if (exposure !== 'deferred' && !(serverKey && exposure === 'meta')) continue;
    const tool = toolView.scriptTools.get(name);
    if (!tool) continue;
    const [definition] = buildModelStreamTools([
      { ...tool.getSchema(model), name },
    ]);
    if (serverKey) {
      deferredMcpByName.set(name, {
        name,
        serverKey,
        serverName: mcpServerNames.get(serverKey) ?? serverKey,
        definition,
      });
    } else {
      deferredSystemTools.push({ name, definition });
    }
  }

  // Unregistered lazy MCP catalog (reachable via mcp_call when CodeMode is off).
  if (!toolView.codeMode && declaredNames.has(MCP_CALL_TOOL_NAME)) {
    const upfrontLimit = resolveMaxMcpDescriptionLength();
    for (const tool of mcpManager?.getLazyDiscoveredMcpTools() ?? []) {
      const name = tool.qualifiedName;
      if (declaredNames.has(name) || toolView.exposure.has(name)) continue;
      const serverKey =
        parseMcpToolName(name).serverName ??
        normalizeMcpSegment(tool.serverName);
      const description =
        tool.tool instanceof DiscoveredMCPTool
          ? (tool.tool.getSchema(model).description ?? '')
          : truncateMcpToolDescription(
              tool.description ?? '',
              upfrontLimit,
              name,
              { log: false },
            ).text;
      deferredMcpByName.set(name, {
        name,
        serverKey,
        serverName: tool.serverName,
        definition: {
          name,
          description,
          parameters: isRecord(tool.inputSchema) ? tool.inputSchema : {},
        },
      });
    }
  }

  return {
    deferredSystemTools,
    deferredMcpTools: [...deferredMcpByName.values()],
  };
}

function collectCustomAgents(
  config: Config,
  registry: ToolRegistry,
  model: string,
): Array<ContextInspectionInput['customAgents'][number]> {
  const agentRegistry = config.getAgentRegistry();
  const customAgents: Array<ContextInspectionInput['customAgents'][number]> =
    [];
  for (const agent of getPolicyFilteredAgentListing({
    toolRegistry: registry,
    agentRegistry,
    effectiveModel: model,
  }) ?? []) {
    const source = agentRegistry?.getDefinition(agent.name)?.metadata?.source;
    if (source && source !== 'built-in') {
      customAgents.push({
        agentType: agent.name,
        source,
        renderedLine: AgentListingDeltaAttachment.formatLine(
          agent.name,
          agent.description,
        ),
      });
    }
  }
  return customAgents;
}
