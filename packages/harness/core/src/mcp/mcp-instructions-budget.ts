/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * @fileoverview MCP server instructions 与 MCP 工具描述的长度截断及总预算裁剪。
 *
 * - 单 Server instructions 与常驻 MCP 工具描述默认上限 4,096 字符（UTF-16 code units），
 *   按需查询（懒加载 / CodeMode describeTool）的工具描述默认上限 16,384 字符，均可用同一环境变量覆盖。
 * - 单次注入 instructions 整块默认总预算 10,000 字符，超限时按「均分 + 盈余回收」裁剪。
 * - 纯头部按字符长度截断，保护 UTF-16 代理对，截断后缀计入上限内并写 debug 日志。
 */

import {
  ENV_MAX_MCP_DESCRIPTION_LENGTH,
  readBrandEnv,
} from '../config/brand.js';
import { runLogger } from '../utils/runLogger.js';

export const DEFAULT_MAX_MCP_INSTRUCTIONS_LENGTH = 4_096;
export const DEFAULT_MAX_MCP_DESCRIPTION_LENGTH =
  DEFAULT_MAX_MCP_INSTRUCTIONS_LENGTH;
export const DEFAULT_MAX_MCP_DYNAMIC_DESCRIPTION_LENGTH = 16_384;
export const DEFAULT_MAX_MCP_INSTRUCTIONS_TOTAL_LENGTH = 10_000;
export const MCP_INSTRUCTIONS_TRUNCATION_SUFFIX = '\n... [truncated]';
export const MCP_INSTRUCTIONS_DELTA_HEADER =
  '# MCP Server Instructions\n\n' +
  'The following MCP servers have provided instructions for how to use their tools and resources:\n\n';

const POSITIVE_INT_RE = /^[1-9]\d*$/;

export interface McpServerInstructionEntry {
  readonly serverName: string;
  readonly instructions: string;
}

export interface FormatMcpInstructionBlocksOptions {
  readonly perServerLimit?: number;
  readonly totalBudget?: number;
  readonly log?: boolean;
}

export interface FormattedMcpInstructionBlocks {
  readonly serverNames: string[];
  readonly blocks: string[];
}

function parseMaxMcpDescriptionLengthOverride(
  overrideValue?: string,
): number | undefined {
  const raw = overrideValue ?? readBrandEnv(ENV_MAX_MCP_DESCRIPTION_LENGTH);
  const trimmed = raw?.trim();
  if (!trimmed || !POSITIVE_INT_RE.test(trimmed)) {
    return undefined;
  }
  const parsed = Number.parseInt(trimmed, 10);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
}

export function resolveMaxMcpDescriptionLength(overrideValue?: string): number {
  return (
    parseMaxMcpDescriptionLengthOverride(overrideValue) ??
    DEFAULT_MAX_MCP_DESCRIPTION_LENGTH
  );
}

export function resolveMaxMcpDynamicDescriptionLength(
  overrideValue?: string,
): number {
  return (
    parseMaxMcpDescriptionLengthOverride(overrideValue) ??
    DEFAULT_MAX_MCP_DYNAMIC_DESCRIPTION_LENGTH
  );
}

export function resolveMaxMcpInstructionsLength(
  overrideValue?: string,
): number {
  return resolveMaxMcpDescriptionLength(overrideValue);
}

/** 避免切断 UTF-16 代理对。 */
function safeCut(text: string, index: number): number {
  if (index <= 0 || index >= text.length) return index;
  const code = text.charCodeAt(index - 1);
  return code >= 0xd800 && code <= 0xdbff ? index - 1 : index;
}

function truncateMcpText(
  text: string,
  maxLength: number,
): { text: string; truncated: boolean; limit: number } {
  const limit = Math.max(0, Math.floor(maxLength));
  if (text.length <= limit) return { text, truncated: false, limit };
  if (limit === 0) return { text: '', truncated: true, limit };

  const result =
    limit <= MCP_INSTRUCTIONS_TRUNCATION_SUFFIX.length
      ? text.slice(0, safeCut(text, limit))
      : `${text.slice(0, safeCut(text, limit - MCP_INSTRUCTIONS_TRUNCATION_SUFFIX.length))}${MCP_INSTRUCTIONS_TRUNCATION_SUFFIX}`;
  return { text: result, truncated: true, limit };
}

/** 纯头部截断，后缀计入上限内；触发截断时默认记录 debug 日志。 */
export function truncateMcpServerInstructions(
  text: string,
  maxLength: number = resolveMaxMcpInstructionsLength(),
  serverName?: string,
  options?: { readonly log?: boolean },
): { text: string; truncated: boolean } {
  const { text: result, truncated, limit } = truncateMcpText(text, maxLength);
  if (truncated && options?.log !== false) {
    runLogger.log(
      `[MCP Instructions] Server instructions truncated for "${serverName ?? 'unknown'}" from ${text.length} to ${result.length} chars (limit=${limit}).`,
    );
  }
  return { text: result, truncated };
}

/** MCP 工具描述纯头部截断，后缀计入上限内；触发截断时默认记录 debug 日志。 */
export function truncateMcpToolDescription(
  text: string,
  maxLength: number = resolveMaxMcpDescriptionLength(),
  toolLabel?: string,
  options?: { readonly log?: boolean },
): { text: string; truncated: boolean } {
  const { text: result, truncated, limit } = truncateMcpText(text, maxLength);
  if (truncated && options?.log !== false) {
    runLogger.log(
      `[MCP ToolDescription] Tool description truncated for "${toolLabel ?? 'unknown'}" from ${text.length} to ${result.length} chars (limit=${limit}).`,
    );
  }
  return { text: result, truncated };
}

/**
 * 计算 `mcp_instructions_delta` 除去顶层 Header 后的正文+标题总预算：
 * 默认 `10,000 - Header.length`；若用户通过环境变量将单条上限调高超过默认总预算，
 * 至少保底容纳「单条上限 + 首项标题开销」，避免单条显式放宽后仍被默认总预算或自身标题压回。
 */
export function resolveMcpInstructionsDeltaBudget(
  entries: readonly McpServerInstructionEntry[],
  perServerLimit: number = resolveMaxMcpInstructionsLength(),
): number {
  const defaultPayloadBudget =
    DEFAULT_MAX_MCP_INSTRUCTIONS_TOTAL_LENGTH -
    MCP_INSTRUCTIONS_DELTA_HEADER.length;
  let maxHeadingOverhead = 0;
  for (const entry of entries) {
    if (entry.instructions.trim().length > 0) {
      maxHeadingOverhead = Math.max(
        maxHeadingOverhead,
        `## ${entry.serverName}\n`.length,
      );
    }
  }
  return Math.max(defaultPayloadBudget, perServerLimit + maxHeadingOverhead);
}

/** 单 Server 截断 + 单次总预算均分与盈余回收。 */
export function formatMcpInstructionBlocks(
  entries: readonly McpServerInstructionEntry[],
  options: FormatMcpInstructionBlocksOptions = {},
): FormattedMcpInstructionBlocks {
  const perServerLimit =
    options.perServerLimit ?? resolveMaxMcpInstructionsLength();
  const totalBudget =
    options.totalBudget ??
    resolveMcpInstructionsDeltaBudget(entries, perServerLimit);

  const sorted = [...entries]
    .filter((e) => e.instructions.trim().length > 0)
    .sort((a, b) => a.serverName.localeCompare(b.serverName));
  if (sorted.length === 0) return { serverNames: [], blocks: [] };

  const items = sorted.map((entry) => ({
    serverName: entry.serverName,
    heading: `## ${entry.serverName}`,
    rawBody: entry.instructions,
    cap: Math.min(entry.instructions.length, perServerLimit),
  }));

  const minBodyForItem = (cap: number): number =>
    Math.min(cap, MCP_INSTRUCTIONS_TRUNCATION_SUFFIX.length + 1);
  const calcOverhead = (subset: typeof items): number =>
    subset.reduce((sum, item) => sum + item.heading.length + 1, 0) +
    Math.max(0, subset.length - 1) * 2;
  const minRequiredForAll =
    calcOverhead(items) +
    items.reduce((sum, item) => sum + minBodyForItem(item.cap), 0);

  let activeItems = items;
  let omittedFooter: string | undefined;
  let effectiveBudget = totalBudget;

  if (minRequiredForAll > totalBudget) {
    // 总预算不足以同时容纳全部 Server 的基础正文时，只保留能放入当前预算的前缀项；
    // 被省略的 Server 不进入返回值 serverNames，避免未交付说明被误标为已交付。
    const totalServers = items.length;
    let chosenCount = 0;
    for (let k = items.length - 1; k >= 1; k--) {
      const candidate = items.slice(0, k);
      const omittedCount = totalServers - k;
      const footer = `... ${omittedCount} server(s) omitted due to instructions budget`;
      const minNeeded =
        calcOverhead(candidate) +
        candidate.reduce((sum, item) => sum + minBodyForItem(item.cap), 0) +
        2 +
        footer.length;
      if (minNeeded <= totalBudget) {
        chosenCount = k;
        omittedFooter = footer;
        effectiveBudget = totalBudget - 2 - footer.length;
        break;
      }
    }

    if (chosenCount === 0) {
      // 连 1 项加省略提示都放不下时，尝试不带省略提示仅交付第 1 项（至少保留 1 字符正文）
      if (items[0].heading.length + 2 <= totalBudget) {
        chosenCount = 1;
        effectiveBudget = totalBudget;
      } else {
        const summary = `... ${totalServers} server(s) omitted due to instructions budget: ${sorted.map((e) => e.serverName).join(', ')}`;
        return {
          serverNames: [],
          blocks: [
            truncateMcpServerInstructions(summary, totalBudget, 'summary', {
              log: options.log,
            }).text,
          ],
        };
      }
    }
    activeItems = items.slice(0, chosenCount);
  }

  const overhead = calcOverhead(activeItems);
  const totalBodyLen = activeItems.reduce((sum, item) => sum + item.cap, 0);

  if (overhead + totalBodyLen > effectiveBudget) {
    // 均分 + 盈余回收：先算每项最终配额，再对原始正文只做一次截断，避免二次截断污染后缀
    let remaining = Math.max(0, effectiveBudget - overhead);
    const byLenAsc = [...activeItems].sort((a, b) => a.cap - b.cap);
    for (let i = 0; i < byLenAsc.length; i++) {
      const left = byLenAsc.length - i;
      const fair = Math.floor(remaining / left);
      if (byLenAsc[i].cap <= fair) {
        remaining -= byLenAsc[i].cap;
      } else {
        let extra = remaining % left;
        for (let j = i; j < byLenAsc.length; j++) {
          byLenAsc[j].cap = fair + (extra > 0 ? 1 : 0);
          if (extra > 0) extra--;
        }
        break;
      }
    }
  }

  const blocks = activeItems.map((item) => {
    const body = truncateMcpServerInstructions(
      item.rawBody,
      item.cap,
      item.serverName,
      { log: options.log },
    ).text;
    return `${item.heading}\n${body}`;
  });
  if (omittedFooter) {
    blocks.push(omittedFooter);
  }

  return {
    serverNames: activeItems.map((item) => item.serverName),
    blocks,
  };
}
