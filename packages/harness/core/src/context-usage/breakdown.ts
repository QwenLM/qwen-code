/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { parseMcpToolName } from '../mcp/tools/mcp-names.js';
import { limitProjectInstructionHistory } from '../protocol/provider/project-instruction-history.js';
import { normalizeRequestHistory } from '../protocol/provider/request-converter.js';
import type { Message } from '../protocol/transcript/message.js';
import {
  getPlainTextContent,
  isWellFormedAttachmentPayload,
} from '../protocol/transcript/message-utils.js';
import type { ModelStreamMessage } from '../provider/modelStreamRequest.js';
import { MCP_GET_TOOL_NAME } from '../tools/mcp-lazy/constants.js';
import { isRecord } from '../utils/markdownUtils.js';
import {
  formatInstructionReadHint,
  PROJECT_INSTRUCTION_TOTAL_BYTES,
} from '../utils/projectInstructionBudget.js';
import { heuristicTokenCounter, type TokenCounter } from './counter.js';
import type {
  ContextInspectionInput,
  CustomAgentUsageSource,
  MemoryFileScope,
  MemoryFileType,
  MemoryFileUsageItem,
  RawContextBuckets,
  RawUsageItem,
  SkillUsageItem,
  SkillUsageSource,
} from './types.js';

const SKILL_SOURCES = new Set<SkillUsageSource>([
  'built-in',
  'user',
  'project',
  'plugin',
]);

const CUSTOM_AGENT_SOURCES = new Set<CustomAgentUsageSource>([
  'user',
  'project',
  'plugin',
  'flag',
]);

const MEMORY_FILE_TYPES = new Set<MemoryFileType>([
  'instruction',
  'auto_memory',
  'sdk_memory',
]);

const MEMORY_FILE_SCOPES = new Set<MemoryFileScope>([
  'user',
  'project',
  'local',
  'plugin',
  'sdk',
]);

function isSkillUsageSource(value: unknown): value is SkillUsageSource {
  return typeof value === 'string' && SKILL_SOURCES.has(value as SkillUsageSource);
}

function isCustomAgentUsageSource(
  value: unknown,
): value is CustomAgentUsageSource {
  return (
    typeof value === 'string' &&
    CUSTOM_AGENT_SOURCES.has(value as CustomAgentUsageSource)
  );
}

function resolveRelevantMemoryMeta(file: Record<string, unknown>): {
  fileType: MemoryFileType;
  scope: MemoryFileScope;
} {
  const { memoryType, unbudgeted, rule } = file;
  const fallbackScope: MemoryFileScope =
    rule === true ? 'plugin' : unbudgeted === true ? 'local' : 'project';
  if (typeof memoryType === 'string') {
    if (MEMORY_FILE_TYPES.has(memoryType as MemoryFileType)) {
      const fileType = memoryType as MemoryFileType;
      return {
        fileType,
        scope: fileType === 'sdk_memory' ? 'sdk' : fallbackScope,
      };
    }
    if (MEMORY_FILE_SCOPES.has(memoryType as MemoryFileScope)) {
      const scope = memoryType as MemoryFileScope;
      return {
        fileType: scope === 'sdk' ? 'sdk_memory' : 'instruction',
        scope,
      };
    }
  }
  return {
    fileType: 'instruction',
    scope: fallbackScope,
  };
}

/**
 * Breaks a captured session snapshot into raw per-category token weights while
 * peeling catalog attachments, tagged Skill bodies, and dynamic memories out
 * of the conversation stream so nothing is double-counted.
 */
export function estimateContextBreakdown(
  input: ContextInspectionInput,
  counter: TokenCounter = heuristicTokenCounter,
): RawContextBuckets {
  const systemTools: Array<RawContextBuckets['systemTools'][number]> = [];
  const mcpTools: Array<RawContextBuckets['mcpTools'][number]> = [];
  for (const schema of input.toolSchemas) {
    const { serverName, toolName } = parseMcpToolName(schema.name);
    const rawTokens = counter.countToolSchema(schema);
    if (serverName && toolName) {
      mcpTools.push({
        name: schema.name,
        label: toolName,
        serverKey: serverName,
        serverName: input.mcpServerNames.get(serverName) ?? serverName,
        rawTokens,
      });
    } else {
      systemTools.push({ name: schema.name, label: schema.name, rawTokens });
    }
  }

  const currentAgents = input.customAgents.filter(
    (a): a is { agentType: string; source: CustomAgentUsageSource; renderedLine: string } =>
      isCustomAgentUsageSource(a.source),
  );
  const skills: Array<RawUsageItem<SkillUsageItem>> = input.skillCatalog.map(
    ({ renderedLine, ...meta }) => ({
      ...meta,
      label: meta.name,
      role: 'catalog',
      rawTokens: counter.countText(renderedLine),
    }),
  );
  const memoryFiles: Array<RawUsageItem<MemoryFileUsageItem>> =
    input.prefixMemoryFiles.map(({ renderedText, ...meta }) => ({
      ...meta,
      rawTokens: counter.countText(renderedText),
    }));

  const skillSources = new Map<string, SkillUsageSource>(input.skillSources);
  for (const entry of input.skillCatalog) {
    if (entry.source && !skillSources.has(entry.name)) {
      skillSources.set(entry.name, entry.source);
    }
  }

  // Apply the same project instruction budget pass as normalizeMessagesWithInstructionBudget
  // before peeling dynamic memories, so truncated/omitted/excluded files match model visibility.
  const prefixCount = input.prefixMessages?.length ?? 0;
  const { boundedMessages } = limitProjectInstructionHistory(
    prefixCount > 0
      ? [...input.prefixMessages!, ...input.conversationMessages]
      : input.conversationMessages,
    PROJECT_INSTRUCTION_TOTAL_BYTES,
    input.workingDirectory,
  );
  const remaining = stripAttributedHistory(
    prefixCount > 0 ? boundedMessages.slice(prefixCount) : boundedMessages,
    counter,
    skills,
    skillSources,
    currentAgents,
    memoryFiles,
  );
  const projected = normalizeRequestHistory(remaining, input.projectionOptions);
  const loadedSchemas = findLoadedMcpSchemas(projected);

  return {
    systemPromptTokens: counter.countSystemPrompt(input.systemPrompt),
    systemTools,
    mcpTools,
    mcpInstructions: input.connectedMcpInstructions.map(
      ({ renderedText, ...meta }) => ({
        ...meta,
        label: meta.serverName,
        rawTokens: counter.countText(renderedText),
      }),
    ),
    skills,
    memoryFiles,
    customAgents: currentAgents.map(({ renderedLine, ...meta }) => ({
      ...meta,
      label: meta.agentType,
      rawTokens: counter.countText(renderedLine),
    })),
    deferredSystemTools: input.deferredSystemTools.map(({ name, definition }) => ({
      name,
      label: name,
      rawTokens: counter.countToolSchema(definition),
    })),
    deferredMcpTools: input.deferredMcpTools.map(({ definition, ...meta }) => ({
      ...meta,
      label: parseMcpToolName(meta.name).toolName ?? meta.name,
      rawTokens: counter.countToolSchema(definition),
      isMcpGetCalled: loadedSchemas.has(meta.name),
    })),
    rawMessagesTokens: counter.countProjectedMessages(projected),
  };
}

function stripAttributedHistory(
  messages: readonly Message[],
  counter: TokenCounter,
  skills: Array<RawUsageItem<SkillUsageItem>>,
  skillSources: ReadonlyMap<string, SkillUsageSource>,
  currentAgents: ContextInspectionInput['customAgents'],
  memoryFiles: Array<RawUsageItem<MemoryFileUsageItem>>,
): Message[] {
  const remainingAgents = [...currentAgents];
  const kept: Message[] = [];
  for (const message of messages) {
    if (message.isVirtual) {
      kept.push(message);
      continue;
    }

    if (
      message.type === 'user' &&
      !message.isCompactSummary &&
      message.invokedSkill &&
      typeof message.invokedSkill.name === 'string' &&
      message.invokedSkill.name.length > 0 &&
      (typeof message.message.content === 'string' ||
        message.message.content.every((block) => block.type === 'text'))
    ) {
      const body = getPlainTextContent(message.message.content, '\n\n');
      if (body) {
        const { name } = message.invokedSkill;
        const source = skillSources.get(name);
        skills.push({
          name,
          ...(source ? { source } : {}),
          label: name,
          role: 'loaded',
          rawTokens: counter.countText(body),
        });
        continue;
      }
    }

    if (message.type !== 'attachment') {
      kept.push(message);
      continue;
    }

    const { attachment } = message;
    switch (attachment.type) {
      case 'mcp_instructions_delta':
      case 'skill_listing':
        continue;

      case 'invoked_skills': {
        if (
          message.isCompactSummary ||
          !isWellFormedAttachmentPayload(attachment) ||
          !Array.isArray(attachment['skills'])
        ) {
          kept.push(message);
          continue;
        }
        const stripped = attachment['skills'].map((entry: unknown) => {
          if (!isRecord(entry)) return entry;
          const { name, content, source: entrySource } = entry;
          if (
            typeof name !== 'string' ||
            !name ||
            typeof content !== 'string' ||
            !content
          ) {
            return entry;
          }
          const source = isSkillUsageSource(entrySource)
            ? entrySource
            : skillSources.get(name);
          skills.push({
            name,
            ...(source ? { source } : {}),
            label: name,
            role: 'loaded',
            rawTokens: counter.countText(content),
          });
          // Keep historical reminder wrappers/names in messages; body counted above.
          return { ...entry, content: '' };
        });
        kept.push({ ...message, attachment: { ...attachment, skills: stripped } });
        continue;
      }

      case 'agent_listing_delta': {
        // Peel one exact current custom definition, not every historical version of a name.
        const { addedTypes, addedLines } = attachment;
        if (!Array.isArray(addedTypes) || !Array.isArray(addedLines)) {
          kept.push(message);
          continue;
        }
        const lines = addedLines.filter((line, index) => {
          const match = remainingAgents.findIndex(
            (a) => a.agentType === addedTypes[index] && a.renderedLine === line,
          );
          if (match < 0) return true;
          remainingAgents.splice(match, 1);
          return false;
        });
        // Keep addedTypes: they also render headings, builtins and removal notices.
        kept.push(
          lines.length === addedLines.length
            ? message
            : { ...message, attachment: { ...attachment, addedLines: lines } },
        );
        continue;
      }

      case 'relevant_memories': {
        if (
          message.isCompactSummary ||
          !isWellFormedAttachmentPayload(attachment) ||
          !Array.isArray(attachment['files'])
        ) {
          kept.push(message);
          continue;
        }
        const files = attachment['files'].map((file: unknown) => {
          if (!isRecord(file)) return file;
          const { filePath, content } = file;
          if (
            typeof filePath !== 'string' ||
            typeof content !== 'string' ||
            !content ||
            content === formatInstructionReadHint(filePath, false)
          ) {
            return file;
          }
          const { fileType, scope } = resolveRelevantMemoryMeta(file);
          memoryFiles.push({
            label: filePath.split('/').pop() || filePath,
            path: filePath,
            fileType,
            scope,
            rawTokens: counter.countText(content),
          });
          // Keep the "Memory: <path>" reminder wrapper in messages; body counted above.
          return { ...file, content: '' };
        });
        kept.push({ ...message, attachment: { ...attachment, files } });
        continue;
      }

      default:
        kept.push(message);
    }
  }
  return kept;
}

/** Only paired, retained, successful ordinary mcp_get payloads establish this flag. */
function findLoadedMcpSchemas(messages: readonly ModelStreamMessage[]): Set<string> {
  const loaded = new Set<string>();
  const pendingCalls = new Map<string, string>();
  for (const message of messages) {
    if (message.role === 'assistant') {
      pendingCalls.clear();
      for (const call of message.toolCalls ?? []) {
        if (call.name !== MCP_GET_TOOL_NAME) continue;
        const name = parseJsonObject(call.arguments)?.['toolName'];
        if (typeof name === 'string') pendingCalls.set(call.id, name);
      }
    } else if (message.role === 'tool') {
      const name = pendingCalls.get(message.toolCallId);
      pendingCalls.delete(message.toolCallId);
      if (!name || message.isError) continue;
      const text = getPlainTextContent(message.content);
      // Projection may append reminder siblings to an otherwise intact result.
      const payload = text
        ? parseJsonObject(text.split('\n\n<system-reminder>')[0])
        : undefined;
      if (!payload) continue;
      const { name: resultName, inputSchema, serverName, originalName } = payload;
      if (
        resultName === name &&
        isRecord(inputSchema) &&
        typeof serverName === 'string' &&
        typeof originalName === 'string'
      ) {
        loaded.add(name);
      }
    } else {
      pendingCalls.clear();
    }
  }
  return loaded;
}

function parseJsonObject(text: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(text);
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}
