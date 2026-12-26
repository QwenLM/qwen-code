/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { RequestError } from '@agentclientprotocol/sdk';
import type {
  ContextUsageCategory,
  ContextUsageReport,
  McpToolUsageItem,
  MemoryFileUsageItem,
  SkillUsageItem,
  SystemToolUsageItem,
} from '@qwen-code/core';
import { normalizeSessionId } from '../session-id.js';

const STATUS_SCHEMA_VERSION = 1;

export interface SessionContextUsageBreakdown {
  systemPrompt: number;
  builtinTools: number;
  mcpTools: number;
  instructionFiles: number;
  memoryFiles: number;
  skills: number;
  messages: number;
  freeSpace: number;
  autocompactBuffer: number;
}

export interface SessionContextUsagePayload {
  modelName: string;
  totalTokens: number;
  contextWindowSize: number;
  breakdown: SessionContextUsageBreakdown;
  builtinTools: Array<{ name: string; tokens: number }>;
  mcpTools: Array<{ name: string; tokens: number }>;
  instructionFiles: Array<{
    path: string;
    tokens: number;
    absolutePath?: string;
  }>;
  memoryFiles: Array<{
    path: string;
    tokens: number;
    absolutePath?: string;
  }>;
  skills: Array<{
    name: string;
    tokens: number;
    loaded?: boolean;
    bodyTokens?: number;
  }>;
  isEstimated: boolean;
  showDetails: boolean;
}

export interface SessionContextUsageHost {
  isLive(sessionId: string): boolean;
  getWorkspaceCwd(sessionId: string): string;
  getWorkspaceRoot(sessionId: string): string;
  getModel(sessionId: string): string;
  getContextWindowSize(sessionId: string): number;
  collectReport(sessionId: string): Promise<ContextUsageReport | undefined>;
  getSdkContextUsage(sessionId: string): Promise<Record<string, unknown>>;
}

export async function handleSessionContextUsage(
  params: Record<string, unknown>,
  host: SessionContextUsageHost,
): Promise<Record<string, unknown>> {
  const rawSessionId = params['sessionId'];
  if (typeof rawSessionId !== 'string' || rawSessionId.length === 0) {
    throw RequestError.invalidParams(undefined, 'Invalid or missing sessionId');
  }
  const sessionId = normalizeSessionId(rawSessionId);
  if (!host.isLive(sessionId)) {
    throw RequestError.invalidParams(
      undefined,
      `Session not found: ${sessionId}`,
    );
  }
  const showDetails = params['detail'] === true;

  let usage: SessionContextUsagePayload;
  try {
    const report = await host.collectReport(sessionId);
    if (report) {
      usage = projectFromReport(report, showDetails);
    } else {
      const sdk = await host.getSdkContextUsage(sessionId);
      usage = projectFromSdk(
        sdk,
        host.getModel(sessionId),
        host.getContextWindowSize(sessionId),
        showDetails,
      );
    }
  } catch {
    try {
      const sdk = await host.getSdkContextUsage(sessionId);
      usage = projectFromSdk(
        sdk,
        host.getModel(sessionId),
        host.getContextWindowSize(sessionId),
        showDetails,
      );
    } catch {
      usage = emptyUsage(
        host.getModel(sessionId),
        host.getContextWindowSize(sessionId),
        showDetails,
      );
    }
  }

  return {
    v: STATUS_SCHEMA_VERSION,
    sessionId,
    workspaceCwd: host.getWorkspaceCwd(sessionId),
    workspaceRoot: host.getWorkspaceRoot(sessionId),
    usage,
    formattedText: formatContextUsageText(usage),
  };
}

export function projectFromReport(
  report: ContextUsageReport,
  showDetails: boolean,
): SessionContextUsagePayload {
  const byId = new Map<string, ContextUsageCategory>();
  for (const category of report.categories) {
    byId.set(category.id, category);
  }

  const systemPrompt = categoryTokens(byId, 'system_prompt');
  const systemToolsCat = byId.get('system_tools');
  const mcpToolsCat = byId.get('mcp_tools');
  const mcpInstructionsCat = byId.get('mcp_instructions');
  const memoryCat = byId.get('memory_files');
  const skillsCat = byId.get('skills');
  const messages = categoryTokens(byId, 'messages');
  const freeSpace = byId.get('free_space')?.tokens ?? report.window.freeTokens;
  const autocompactBuffer =
    byId.get('auto_compact')?.tokens ?? report.autoCompact.bufferTokens;

  const builtinTools = ((systemToolsCat?.items ?? []) as SystemToolUsageItem[])
    .filter((item) => item.tokens > 0)
    .map((item) => ({ name: item.name, tokens: item.tokens }));

  const mcpTools = ((mcpToolsCat?.items ?? []) as McpToolUsageItem[])
    .filter((item) => item.tokens > 0)
    .map((item) => ({ name: item.name, tokens: item.tokens }));

  const instructionFiles: SessionContextUsagePayload['instructionFiles'] = [];
  const memoryFiles: SessionContextUsagePayload['memoryFiles'] = [];
  let instructionTokens = 0;
  let autoMemoryTokens = 0;
  for (const item of (memoryCat?.items ?? []) as MemoryFileUsageItem[]) {
    const entry = {
      path: item.path ?? item.label,
      tokens: item.tokens,
      ...(item.path ? { absolutePath: item.path } : {}),
    };
    if (item.fileType === 'instruction') {
      instructionFiles.push(entry);
      instructionTokens += item.tokens;
    } else {
      memoryFiles.push(entry);
      autoMemoryTokens += item.tokens;
    }
  }
  if (instructionFiles.length === 0 && memoryFiles.length === 0 && memoryCat) {
    autoMemoryTokens = memoryCat.tokens;
  }

  const skillsMap = new Map<
    string,
    { name: string; tokens: number; loaded?: boolean; bodyTokens?: number }
  >();
  for (const item of (skillsCat?.items ?? []) as SkillUsageItem[]) {
    const existing = skillsMap.get(item.name);
    if (!existing) {
      skillsMap.set(item.name, {
        name: item.name,
        tokens: item.tokens,
        ...(item.role === 'loaded'
          ? { loaded: true, bodyTokens: item.tokens }
          : {}),
      });
    } else {
      existing.tokens += item.tokens;
      if (item.role === 'loaded') {
        existing.loaded = true;
        existing.bodyTokens = (existing.bodyTokens ?? 0) + item.tokens;
      }
    }
  }

  return {
    modelName: report.model || 'unknown',
    totalTokens: report.window.usedTokens,
    contextWindowSize: report.window.sizeTokens,
    breakdown: {
      systemPrompt,
      builtinTools: systemToolsCat?.tokens ?? 0,
      mcpTools: (mcpToolsCat?.tokens ?? 0) + (mcpInstructionsCat?.tokens ?? 0),
      instructionFiles: instructionTokens,
      memoryFiles: autoMemoryTokens,
      skills: skillsCat?.tokens ?? 0,
      messages,
      freeSpace,
      autocompactBuffer,
    },
    builtinTools,
    mcpTools,
    instructionFiles,
    memoryFiles,
    skills: [...skillsMap.values()],
    isEstimated: false,
    showDetails,
  };
}

export function projectFromSdk(
  sdk: Record<string, unknown>,
  fallbackModel: string,
  contextWindowSize: number,
  showDetails: boolean,
): SessionContextUsagePayload {
  const modelName =
    typeof sdk['model'] === 'string' && sdk['model']
      ? sdk['model']
      : fallbackModel || 'unknown';
  const windowSize =
    Number.isFinite(contextWindowSize) && contextWindowSize > 0
      ? contextWindowSize
      : 0;
  const ctxWindow = sdk['contextWindow'] as
    | { usedPercentage?: unknown }
    | undefined;
  const usedPct = finitePercent(ctxWindow?.usedPercentage);
  const totalTokens = pctToTokens(usedPct, windowSize);

  const catPct = new Map<string, number>();
  if (Array.isArray(sdk['categories'])) {
    for (const entry of sdk['categories']) {
      if (entry && typeof entry === 'object') {
        const type = (entry as { type?: unknown }).type;
        const pct = finitePercent(
          (entry as { percentage?: unknown }).percentage,
        );
        if (typeof type === 'string') catPct.set(type, pct);
      }
    }
  }

  const skillsObj = sdk['skills'] as
    | {
        items?: Array<{
          name?: unknown;
          percentageOfContext?: unknown;
        }>;
      }
    | undefined;
  const skills: SessionContextUsagePayload['skills'] = [];
  if (Array.isArray(skillsObj?.items)) {
    for (const item of skillsObj.items) {
      if (typeof item?.name === 'string') {
        skills.push({
          name: item.name,
          tokens: pctToTokens(
            finitePercent(item.percentageOfContext),
            windowSize,
          ),
        });
      }
    }
  }

  const systemPrompt = pctToTokens(
    catPct.get('system_prompt') ?? 0,
    windowSize,
  );
  const builtinTools = pctToTokens(catPct.get('system_tools') ?? 0, windowSize);
  const mcpTools = pctToTokens(
    (catPct.get('mcp_tools') ?? 0) + (catPct.get('mcp_instructions') ?? 0),
    windowSize,
  );
  const memoryFiles = pctToTokens(catPct.get('memory_files') ?? 0, windowSize);
  const skillTokens = pctToTokens(catPct.get('skills') ?? 0, windowSize);
  const messages = pctToTokens(catPct.get('messages') ?? 0, windowSize);
  const autocompactBuffer = pctToTokens(
    catPct.get('auto_compact') ?? 0,
    windowSize,
  );
  const freeSpace = catPct.has('free_space')
    ? pctToTokens(catPct.get('free_space') ?? 0, windowSize)
    : Math.max(0, windowSize - totalTokens - autocompactBuffer);

  return {
    modelName,
    totalTokens,
    contextWindowSize: windowSize,
    breakdown: {
      systemPrompt,
      builtinTools,
      mcpTools,
      instructionFiles: 0,
      memoryFiles,
      skills: skillTokens,
      messages,
      freeSpace,
      autocompactBuffer,
    },
    builtinTools: [],
    mcpTools: [],
    instructionFiles: [],
    memoryFiles: [],
    skills,
    isEstimated: true,
    showDetails,
  };
}

export function formatContextUsageText(
  usage: SessionContextUsagePayload,
): string {
  const { modelName, totalTokens, contextWindowSize, breakdown } = usage;
  const lines = [
    '## Context Usage',
    '',
    `Model: ${modelName}  Context window: ${fmtTokens(contextWindowSize)} tokens`,
    '',
  ];
  if (totalTokens === 0) {
    lines.push('*No API response yet. Send a message to see actual usage.*');
  } else {
    lines.push(fmtRow('Used', totalTokens, contextWindowSize));
    lines.push(fmtRow('Free', breakdown.freeSpace, contextWindowSize));
    lines.push('');
    lines.push('**Usage by category**');
    lines.push(
      fmtRow('System prompt', breakdown.systemPrompt, contextWindowSize),
    );
    lines.push(
      fmtRow('Built-in tools', breakdown.builtinTools, contextWindowSize),
    );
    lines.push(fmtRow('MCP tools', breakdown.mcpTools, contextWindowSize));
    lines.push(
      fmtRow(
        'Instruction files',
        breakdown.instructionFiles,
        contextWindowSize,
      ),
    );
    lines.push(
      fmtRow('Memory files', breakdown.memoryFiles, contextWindowSize),
    );
    lines.push(fmtRow('Skills', breakdown.skills, contextWindowSize));
    lines.push(fmtRow('Messages', breakdown.messages, contextWindowSize));
    if (breakdown.autocompactBuffer > 0) {
      lines.push(
        fmtRow(
          'Autocompact buffer',
          breakdown.autocompactBuffer,
          contextWindowSize,
        ),
      );
    }
  }
  return lines.join('\n');
}

function emptyUsage(
  modelName: string,
  contextWindowSize: number,
  showDetails: boolean,
): SessionContextUsagePayload {
  const windowSize =
    Number.isFinite(contextWindowSize) && contextWindowSize > 0
      ? contextWindowSize
      : 0;
  return {
    modelName: modelName || 'unknown',
    totalTokens: 0,
    contextWindowSize: windowSize,
    breakdown: {
      systemPrompt: 0,
      builtinTools: 0,
      mcpTools: 0,
      instructionFiles: 0,
      memoryFiles: 0,
      skills: 0,
      messages: 0,
      freeSpace: windowSize,
      autocompactBuffer: 0,
    },
    builtinTools: [],
    mcpTools: [],
    instructionFiles: [],
    memoryFiles: [],
    skills: [],
    isEstimated: true,
    showDetails,
  };
}

function categoryTokens(
  byId: ReadonlyMap<string, ContextUsageCategory>,
  id: string,
): number {
  return byId.get(id)?.tokens ?? 0;
}

function finitePercent(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? value
    : 0;
}

function pctToTokens(pct: number, windowSize: number): number {
  if (windowSize <= 0 || pct <= 0) return 0;
  return Math.round((pct / 100) * windowSize);
}

function fmtTokens(tokens: number): string {
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M`;
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(1)}k`;
  return String(tokens);
}

function fmtRow(label: string, tokens: number, windowSize: number): string {
  const pct = windowSize > 0 ? ((tokens / windowSize) * 100).toFixed(1) : '0.0';
  return `  ${label}: ${fmtTokens(tokens)} (${pct}%)`;
}
