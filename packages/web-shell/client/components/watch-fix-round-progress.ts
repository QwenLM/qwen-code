/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ACPToolCall, Message } from '../adapters/types';
import { isTurnStartMessage } from './artifacts/attach-turn-outputs';
import {
  parseAutofixPrCommand,
  type AutofixPrCommandAction,
} from './messages/autofix-pr-command';
import { getAutofixPrToolView } from './messages/autofix-pr-tool';
import { getMcpAppDisplay } from './messages/McpApp';
import {
  isActiveToolStatus,
  isAskUserQuestionToolName,
  toolContainsCallId,
} from './messages/toolFormatting';
import {
  inspectWatchFixNoChangeTurn,
  isWatchFixCheckCollapseItem,
  parseAutofixPrTickTarget,
  type WatchFixCollapseCompatibleItem,
  type WatchFixCollapseMessageItem,
} from './watch-fix-check-collapse';

export const WATCH_FIX_STAGE_ORDER = [
  'sync',
  'fix',
  'publish',
  'watch',
] as const;

export type WatchFixStageId = (typeof WATCH_FIX_STAGE_ORDER)[number];

export type WatchFixStageStatus =
  | 'pending'
  | 'active'
  | 'completed'
  | 'skipped'
  | 'error';

export interface WatchFixStageProgress {
  id: WatchFixStageId;
  status: WatchFixStageStatus;
}

export type WatchFixRoundStatus =
  | 'running'
  | 'completed'
  | 'needs_human'
  | 'error';

export type WatchFixRoundChip =
  | { kind: 'pushed'; sha: string }
  | { kind: 'threads_resolved'; count: number }
  | { kind: 'replied'; count: number }
  | { kind: 'rerun_ci'; count: number; deferred: boolean }
  | { kind: 'needs_human'; count: number }
  | { kind: 'watching'; everyMinutes?: number }
  | {
      kind: 'watch_stopped';
      state: 'merged' | 'closed' | 'ended' | 'cleaned';
    }
  | { kind: 'blocked'; reason?: string }
  | { kind: 'error'; reason?: string };

export interface WatchFixRoundSummary {
  turnId: string;
  prNumber?: number;
  stages: readonly WatchFixStageProgress[];
  activeStage?: WatchFixStageId;
  roundStatus: WatchFixRoundStatus;
  chips: readonly WatchFixRoundChip[];
  foldedToolCount: number;
  totalToolCount: number;
  hasPendingApproval: boolean;
  hasFailedTool: boolean;
  elapsedMs?: number;
  collapsed: boolean;
  hiddenMessageIdSet: ReadonlySet<string>;
  hiddenToolCallIdSet: ReadonlySet<string>;
}

export interface WatchFixRoundDisplayItem {
  type: 'watch_fix_round';
  key: string;
  watchFixRound: WatchFixRoundSummary;
}

export interface WatchFixParallelAgentsItem {
  type: 'parallel_agents';
  key: string;
  agents: readonly ACPToolCall[];
}

export interface WatchFixRoundTrigger {
  kind: AutofixPrCommandAction | 'tick' | 'after-fix';
  pr?: number;
}

export interface ApplyWatchFixRoundProgressOptions {
  /** Pre-turn-collapse display items so tool payloads remain inspectable. */
  sourceItems: readonly WatchFixCollapseCompatibleItem[];
  enabled: boolean;
  isResponding: boolean;
  pendingApprovalCallId?: string | null;
  overrides?: ReadonlyMap<string, boolean>;
  excludedTurnIds?: ReadonlySet<string>;
}

interface StageAccumulator {
  touched: boolean;
  active: boolean;
  failed: boolean;
  completed: boolean;
}

const AFTER_FIX_HEAD_RE = /^(?:Run\s+)?\/autofix-pr\s+after-fix(?:\s+(.*))?$/i;
const RUN_PREFIX_RE = /^Run\s+/i;
const REPO_PR_RE = /^([^/\s]+\/[^/\s]+)#(\d+)$/;
const PR_NUM_RE = /^#?(\d+)$/;
const PR_URL_PATH_RE = /^\/([^/]+\/[^/]+)\/pull\/(\d+)\/?$/;
const AUTOFIX_TOOL_SEARCH_RE =
  /(?:\b(?:autofix[_-]?pr|cron_(?:list|create|delete))\b|^\s*select:[^\n]*\b(?:autofix_pr|cron_(?:list|create|delete)|agent)\b)/i;
const AUTOFIX_TMP_PATH_RE =
  /(?:^|[/\\])\.qwen[/\\]tmp[/\\]autofix-pr-[^/\\\s]+/i;
const AUTOFIX_BRIEF_RE = /autofix-pr-[^/\\\s]*brief\.md$/i;
const AUTOFIX_PLAN_RE = /autofix-pr-[^/\\\s]*plan\.json$/i;
const CRON_TOOLS = new Set(['cron_list', 'cron_create', 'cron_delete']);
const FILE_TOOLS = new Set(['write_file', 'read_file', 'edit']);
const AGENT_TOOLS = new Set(['agent', 'task']);
const SYNC_COMMANDS = new Set([
  'prepare',
  'schedule',
  'round-begin',
  'sync',
  'snapshot',
  'ci-log',
]);
const FIX_COMMANDS = new Set(['rerun', 'fix-end']);
const PUBLISH_COMMANDS = new Set(['push', 'reply', 'round-finish']);
const WATCH_COMMANDS = new Set(['status', 'cleanup', 'unattended', 'attended']);

function stripControlChars(value: string): string {
  let out = '';
  for (const ch of value) {
    const code = ch.charCodeAt(0);
    if (
      code <= 0x1f ||
      (code >= 0x7f && code <= 0x9f) ||
      code === 0x200e ||
      code === 0x200f ||
      (code >= 0x202a && code <= 0x202e) ||
      (code >= 0x2066 && code <= 0x2069)
    ) {
      continue;
    }
    out += ch;
  }
  return out;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isMessageItem(
  item: WatchFixCollapseCompatibleItem,
): item is WatchFixCollapseMessageItem {
  return item.type === 'message' && 'message' in item;
}

function isParallelAgentsItem(
  item: WatchFixCollapseCompatibleItem,
): item is WatchFixParallelAgentsItem {
  return (
    item.type === 'parallel_agents' &&
    'agents' in item &&
    Array.isArray((item as { agents?: unknown }).agents)
  );
}

export function isWatchFixRoundItem(
  item: WatchFixCollapseCompatibleItem,
): item is WatchFixRoundDisplayItem {
  return item.type === 'watch_fix_round' && 'watchFixRound' in item;
}

function parsePositiveInt(value: unknown): number | null {
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value > 0 ? value : null;
  }
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) {
    const parsed = Number(value.trim());
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
  }
  return null;
}

function parsePrFromToken(token: string): number | undefined {
  try {
    const parsed = new URL(token);
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
      const m = PR_URL_PATH_RE.exec(parsed.pathname);
      const pr = m ? parsePositiveInt(m[2]) : null;
      if (pr !== null) return pr;
    }
  } catch {
    // Not a URL; fall through to repo#pr or #pr forms.
  }
  const repoPr = REPO_PR_RE.exec(token);
  if (repoPr) {
    const pr = parsePositiveInt(repoPr[2]);
    if (pr !== null) return pr;
  }
  const prOnly = PR_NUM_RE.exec(token);
  if (prOnly) {
    const pr = parsePositiveInt(prOnly[1]);
    if (pr !== null) return pr;
  }
  return undefined;
}

function sanitizeInlineText(value: string, maxLen = 48): string | undefined {
  const cleaned = stripControlChars(value).replace(/\s+/g, ' ').trim();
  if (!cleaned) return undefined;
  return cleaned.length > maxLen
    ? `${Array.from(cleaned)
        .slice(0, maxLen - 1)
        .join('')}…`
    : cleaned;
}

function sanitizeShortSha(
  value: string | null | undefined,
): string | undefined {
  if (!value) return undefined;
  const cleaned = stripControlChars(value).trim();
  if (!/^[0-9a-f]{4,40}$/i.test(cleaned)) return undefined;
  return cleaned.slice(0, 7).toLowerCase();
}

export function parseWatchFixRoundTrigger(
  content: string,
): WatchFixRoundTrigger | null {
  const direct = parseAutofixPrCommand(content);
  if (direct) {
    return direct.pr !== undefined
      ? { kind: direct.action, pr: direct.pr }
      : { kind: direct.action };
  }

  const firstLine = content
    .split(/\r?\n/)
    .find((line) => line.trim().length > 0)
    ?.trim();
  if (!firstLine) return null;

  const tick = parseAutofixPrTickTarget(firstLine);
  if (tick) {
    return tick.prNumber !== undefined
      ? { kind: 'tick', pr: tick.prNumber }
      : { kind: 'tick' };
  }

  const afterFix = AFTER_FIX_HEAD_RE.exec(firstLine);
  if (afterFix) {
    const rest = (afterFix[1] ?? '').trim();
    let pr: number | undefined;
    if (rest) {
      for (const token of rest.split(/\s+/)) {
        if (token.startsWith('--')) continue;
        const found = parsePrFromToken(token);
        if (found !== undefined) {
          pr = found;
          break;
        }
      }
    }
    return pr !== undefined ? { kind: 'after-fix', pr } : { kind: 'after-fix' };
  }

  const strippedLine = firstLine.replace(RUN_PREFIX_RE, '').trim();
  if (strippedLine !== content.trim()) {
    const lineCommand = parseAutofixPrCommand(strippedLine);
    if (lineCommand) {
      return lineCommand.pr !== undefined
        ? { kind: lineCommand.action, pr: lineCommand.pr }
        : { kind: lineCommand.action };
    }
  }

  return null;
}

function unwrapToolCall(tool: ACPToolCall): {
  toolName: string;
  args: Record<string, unknown> | undefined;
  unwrappedTool: ACPToolCall;
} {
  if (
    tool.toolName === 'tool_call' &&
    isRecord(tool.args) &&
    typeof tool.args['name'] === 'string'
  ) {
    const args = isRecord(tool.args['arguments'])
      ? tool.args['arguments']
      : undefined;
    return {
      toolName: tool.args['name'],
      args,
      unwrappedTool: {
        ...tool,
        toolName: tool.args['name'],
        ...(args ? { args } : { args: undefined }),
      },
    };
  }
  return { toolName: tool.toolName, args: tool.args, unwrappedTool: tool };
}

function parseJsonObjectString(text: string): Record<string, unknown> | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return null;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function parseToolPayload(tool: ACPToolCall): Record<string, unknown> | null {
  if (tool.rawOutput !== undefined) {
    if (isRecord(tool.rawOutput)) return tool.rawOutput;
    if (typeof tool.rawOutput === 'string') {
      return parseJsonObjectString(tool.rawOutput);
    }
  }
  for (const block of tool.content ?? []) {
    if (
      block.type === 'content' &&
      block.content?.type === 'text' &&
      typeof block.content.text === 'string'
    ) {
      const parsed = parseJsonObjectString(block.content.text);
      if (parsed) return parsed;
    }
  }
  return null;
}

function extractFileToolPath(
  args: Record<string, unknown> | undefined,
  title: string | undefined,
): string | undefined {
  for (const key of ['file_path', 'path', 'absolute_path'] as const) {
    const candidate = args?.[key];
    if (typeof candidate === 'string' && candidate.trim()) {
      return candidate.trim();
    }
  }
  return typeof title === 'string' && title.trim() ? title.trim() : undefined;
}

function isAutofixTempFileTool(
  toolName: string,
  args: Record<string, unknown> | undefined,
  title: string | undefined,
): { matched: boolean; path?: string } {
  if (!FILE_TOOLS.has(toolName.toLowerCase())) return { matched: false };
  const filePath = extractFileToolPath(args, title);
  if (!filePath || !AUTOFIX_TMP_PATH_RE.test(filePath)) {
    return { matched: false };
  }
  return { matched: true, path: filePath };
}

function isAutofixToolSearch(
  toolName: string,
  args: Record<string, unknown> | undefined,
): boolean {
  if (toolName.toLowerCase() !== 'tool_search') return false;
  const query = args?.['query'];
  return typeof query === 'string' && AUTOFIX_TOOL_SEARCH_RE.test(query);
}

function isToolPendingApproval(
  tool: ACPToolCall,
  pendingApprovalCallId?: string | null,
): boolean {
  if (!pendingApprovalCallId) return false;
  return (
    tool.toolCallId === pendingApprovalCallId ||
    toolContainsCallId(tool, pendingApprovalCallId)
  );
}

function isToolAttentionFailed(tool: ACPToolCall): boolean {
  return tool.status === 'failed' && tool.wasCancelled !== true;
}

export function isFoldableWatchFixTool(
  tool: ACPToolCall,
  pendingApprovalCallId?: string | null,
): boolean {
  if (isToolPendingApproval(tool, pendingApprovalCallId)) return false;
  if (tool.status === 'pending') return false;
  if (isToolAttentionFailed(tool)) return false;
  if (
    getMcpAppDisplay(tool.rawOutput) !== undefined ||
    (tool.generatedUiToolCallId !== undefined &&
      tool.generatedUiToolCallId !== tool.callId &&
      tool.generatedUiToolCallId !== tool.toolCallId)
  ) {
    return false;
  }

  const { toolName, args } = unwrapToolCall(tool);
  const lower = toolName.toLowerCase();
  if (isAskUserQuestionToolName(lower)) return false;

  if (lower === 'autofix_pr') return true;
  if (isAutofixToolSearch(lower, args)) return true;
  if (CRON_TOOLS.has(lower)) return true;
  if (isAutofixTempFileTool(lower, args, tool.title).matched) return true;
  if (AGENT_TOOLS.has(lower)) {
    // Keep actively running fix subagents visible so users can follow live work;
    // fold settled fix agents into the progress strip when collapsed.
    return !isActiveToolStatus(tool.status);
  }
  return false;
}

function collectToolIds(tool: ACPToolCall, target: Set<string>): void {
  if (tool.callId) target.add(tool.callId);
  if (tool.toolCallId) target.add(tool.toolCallId);
  for (const sub of tool.subTools ?? []) {
    collectToolIds(sub, target);
  }
}

function extractPrFromPayload(
  payload: Record<string, unknown> | null,
): number | undefined {
  if (!payload) return undefined;
  const pr = parsePositiveInt(payload['pr']);
  if (pr !== null) return pr;
  if (typeof payload['url'] === 'string') {
    return parsePrFromToken(payload['url']);
  }
  return undefined;
}

function readNeedsHumanCount(payload: Record<string, unknown> | null): number {
  if (!payload) return 0;
  if (Array.isArray(payload['needsHuman'])) return payload['needsHuman'].length;
  return 0;
}

export function analyzeWatchFixRound(
  turnItems: readonly WatchFixCollapseCompatibleItem[],
  options: {
    isActiveTurn?: boolean;
    pendingApprovalCallId?: string | null;
  } = {},
): WatchFixRoundSummary | null {
  if (turnItems.length < 2) return null;
  const head = turnItems[0];
  if (!head || !isMessageItem(head) || head.message.role !== 'user') {
    return null;
  }
  const trigger = parseWatchFixRoundTrigger(head.message.content);
  if (!trigger) return null;

  const isActiveTurn = options.isActiveTurn === true;

  // Exclude single completed quiet wait checks (no actual action taken).
  if (
    !isActiveTurn &&
    inspectWatchFixNoChangeTurn(turnItems, {
      pendingApprovalCallId: options.pendingApprovalCallId,
    }) !== null
  ) {
    return null;
  }

  const tools: ACPToolCall[] = [];
  let firstTimestamp = head.message.timestamp;
  let lastTimestamp = head.message.timestamp;

  const recordTimestamp = (ts: number | undefined) => {
    if (ts === undefined) return;
    if (firstTimestamp === undefined || ts < firstTimestamp)
      firstTimestamp = ts;
    if (lastTimestamp === undefined || ts > lastTimestamp) lastTimestamp = ts;
  };

  for (let i = 1; i < turnItems.length; i += 1) {
    const item = turnItems[i]!;
    if (isParallelAgentsItem(item)) {
      for (const agent of item.agents) {
        tools.push(agent);
      }
      continue;
    }
    if (!isMessageItem(item)) continue;
    recordTimestamp(item.message.timestamp);
    if (item.message.role === 'tool_group') {
      for (const tool of item.message.tools) {
        tools.push(tool);
      }
    }
  }

  if (tools.length === 0) return null;

  let hasAutofixPrTool = false;
  let hasActiveAutofixToolSearch = false;

  const acc: Record<WatchFixStageId, StageAccumulator> = {
    sync: { touched: false, active: false, failed: false, completed: false },
    fix: { touched: false, active: false, failed: false, completed: false },
    publish: { touched: false, active: false, failed: false, completed: false },
    watch: { touched: false, active: false, failed: false, completed: false },
  };

  const markStage = (stageId: WatchFixStageId, tool: ACPToolCall) => {
    const target = acc[stageId];
    target.touched = true;
    if (isActiveToolStatus(tool.status) && tool.wasCancelled !== true) {
      target.active = true;
    } else if (isToolAttentionFailed(tool)) {
      target.failed = true;
    } else if (tool.status === 'completed') {
      target.completed = true;
    }
  };

  let prNumber: number | undefined = trigger.pr;
  let pushedSha: string | undefined;
  let resolvedThreadsFromReply = 0;
  let resolvedThreadsFromFinish = 0;
  let postedRepliesFromReply = 0;
  let postedRepliesFromFinish = 0;
  let repliedFlag = false;
  let rerunInfo: { count: number; deferred: boolean } | undefined;
  let needsHumanCount = 0;
  let watchActive = false;
  let watchEveryMinutes: number | undefined;
  let watchStopped: 'merged' | 'closed' | 'ended' | 'cleaned' | undefined;
  let blockedReason: string | undefined;
  let errorReason: string | undefined;
  let roundActionRequestsFix = false;
  let hasPendingApproval = false;
  let hasFailedTool = false;
  let foldedToolCount = 0;

  for (const tool of tools) {
    if (isToolPendingApproval(tool, options.pendingApprovalCallId)) {
      hasPendingApproval = true;
    }
    if (isToolAttentionFailed(tool)) {
      hasFailedTool = true;
    }
    if (isFoldableWatchFixTool(tool, options.pendingApprovalCallId)) {
      foldedToolCount += 1;
    }

    const { toolName, args, unwrappedTool } = unwrapToolCall(tool);
    const lower = toolName.toLowerCase();

    if (lower === 'autofix_pr') {
      hasAutofixPrTool = true;
      const view = getAutofixPrToolView(unwrappedTool);
      const payload = parseToolPayload(unwrappedTool);
      const cmd =
        view?.command ??
        (typeof args?.['command'] === 'string'
          ? args['command'].trim()
          : undefined);

      if (prNumber === undefined) {
        prNumber =
          view?.pr ??
          parsePositiveInt(args?.['pr']) ??
          extractPrFromPayload(payload);
      }

      if (cmd && SYNC_COMMANDS.has(cmd)) {
        markStage('sync', tool);
      } else if (cmd && FIX_COMMANDS.has(cmd)) {
        markStage('fix', tool);
      } else if (cmd && PUBLISH_COMMANDS.has(cmd)) {
        markStage('publish', tool);
      } else if (cmd && WATCH_COMMANDS.has(cmd)) {
        markStage('watch', tool);
      } else {
        markStage('sync', tool);
      }

      const payloadNeedsHuman = readNeedsHumanCount(payload);
      if (payloadNeedsHuman > needsHumanCount) {
        needsHumanCount = payloadNeedsHuman;
      }

      const res = view?.result;
      if (res) {
        switch (res.kind) {
          case 'schedule':
            watchActive = true;
            watchEveryMinutes = res.every;
            watchStopped = undefined;
            if (tool.status === 'completed') {
              acc.watch.touched = true;
              acc.watch.completed = true;
            }
            break;
          case 'round-action':
            if (res.action === 'fix') {
              roundActionRequestsFix = true;
            } else if (res.action === 'blocked' || res.action === 'budget') {
              blockedReason =
                sanitizeInlineText(res.reason ?? res.action) ?? res.action;
            } else if (res.action === 'stop' && res.reason) {
              const r = res.reason.toLowerCase();
              if (r.includes('merged')) watchStopped = 'merged';
              else if (r.includes('closed')) watchStopped = 'closed';
            }
            break;
          case 'push':
            if (res.pushed) {
              pushedSha = sanitizeShortSha(res.sha) ?? pushedSha;
            } else if (res.action === 'stop' || res.action === 'budget') {
              acc.publish.failed = true;
              blockedReason =
                sanitizeInlineText(res.reason ?? res.action) ?? res.action;
            }
            break;
          case 'reply':
            resolvedThreadsFromReply += res.resolvedCount;
            postedRepliesFromReply += res.postedCount;
            if (res.postedCount > 0 || res.resolvedCount > 0) {
              repliedFlag = true;
            }
            break;
          case 'round-finish': {
            if (res.pushed || res.adopted) {
              pushedSha = sanitizeShortSha(res.sha) ?? pushedSha;
            }
            if (res.replied) repliedFlag = true;
            if (payload) {
              if (Array.isArray(payload['resolvedThreads'])) {
                resolvedThreadsFromFinish += payload['resolvedThreads'].length;
              } else if (
                isRecord(payload['reply']) &&
                Array.isArray(payload['reply']['resolvedThreads'])
              ) {
                resolvedThreadsFromFinish +=
                  payload['reply']['resolvedThreads'].length;
              }
              if (Array.isArray(payload['posted'])) {
                postedRepliesFromFinish += payload['posted'].length;
              } else if (
                isRecord(payload['reply']) &&
                Array.isArray(payload['reply']['posted'])
              ) {
                postedRepliesFromFinish += payload['reply']['posted'].length;
              }
              if (res.phase === 'done') {
                if (payload['watchActive'] === true) {
                  watchActive = true;
                  watchStopped = undefined;
                  acc.watch.touched = true;
                } else if (payload['watchActive'] === false) {
                  watchActive = false;
                }
              }
            }
            if (
              res.phase === 'done' &&
              isRecord(args) &&
              isRecord(args['plan_data']) &&
              Array.isArray(args['plan_data']['needsHuman'])
            ) {
              const planNeedsHuman = args['plan_data']['needsHuman'].filter(
                (entry): entry is string =>
                  typeof entry === 'string' && entry.trim().length > 0,
              ).length;
              if (planNeedsHuman > needsHumanCount) {
                needsHumanCount = planNeedsHuman;
              }
            }
            if (res.phase === 'reply_failed') {
              acc.publish.failed = true;
              errorReason =
                sanitizeInlineText(
                  res.replyErrorCode ?? res.replyErrorMessage ?? 'reply_failed',
                ) ?? 'reply_failed';
            } else if (res.phase === 'budget') {
              acc.publish.failed = true;
              blockedReason = sanitizeInlineText(res.reason ?? 'budget');
            } else if (
              res.phase === 'sync' ||
              res.phase === 'push' ||
              res.phase === 'discard'
            ) {
              acc.publish.failed = true;
              blockedReason =
                sanitizeInlineText(res.reason ?? res.phase) ?? res.phase;
            } else if (res.resolveRetryError) {
              acc.publish.failed = true;
              errorReason = sanitizeInlineText(res.resolveRetryError);
            }
            break;
          }
          case 'fix-end':
            if (
              res.lostSnapshot ||
              res.agentStatus === 'failed' ||
              res.agentStatus === 'cancelled'
            ) {
              acc.fix.failed = true;
              errorReason =
                sanitizeInlineText(
                  res.lostSnapshot
                    ? 'lost_snapshot'
                    : (res.agentStatus ?? 'fix_failed'),
                ) ?? 'fix_failed';
            }
            break;
          case 'rerun':
            if (res.rerun || res.deferred) {
              rerunInfo = {
                count: (rerunInfo?.count ?? 0) + res.checksCount,
                deferred: rerunInfo?.deferred === true || res.deferred,
              };
            }
            break;
          case 'status':
            if (res.needsHumanCount > needsHumanCount) {
              needsHumanCount = res.needsHumanCount;
            }
            if (res.selected === 'watching' || res.selected === 'fixing') {
              watchActive = true;
              watchStopped = undefined;
            } else if (
              res.selected === 'merged' ||
              res.selected === 'closed' ||
              res.selected === 'ended'
            ) {
              watchActive = false;
              watchStopped = res.selected;
            }
            break;
          case 'cleanup':
            if (res.removed) {
              watchActive = false;
              watchStopped = 'cleaned';
            }
            break;
          case 'error':
            errorReason =
              sanitizeInlineText(res.code ?? res.message ?? 'failed') ??
              errorReason;
            break;
          default:
            break;
        }
      }
      continue;
    }

    if (isAutofixToolSearch(lower, args)) {
      if (isActiveToolStatus(tool.status)) hasActiveAutofixToolSearch = true;
      markStage('sync', tool);
      continue;
    }

    if (CRON_TOOLS.has(lower)) {
      if (lower === 'cron_create') {
        markStage('watch', tool);
        if (tool.status === 'completed') {
          watchActive = true;
          watchStopped = undefined;
        }
      } else if (lower === 'cron_delete') {
        markStage('watch', tool);
        if (tool.status === 'completed') {
          watchActive = false;
          watchStopped = 'ended';
        }
      } else {
        // cron_list is typically an initial check before scheduling or status inspection
        markStage(
          acc.publish.touched || acc.watch.touched ? 'watch' : 'sync',
          tool,
        );
      }
      continue;
    }

    const tmpFile = isAutofixTempFileTool(lower, args, tool.title);
    if (tmpFile.matched) {
      if (tmpFile.path && AUTOFIX_PLAN_RE.test(tmpFile.path)) {
        markStage('publish', tool);
      } else if (tmpFile.path && AUTOFIX_BRIEF_RE.test(tmpFile.path)) {
        markStage('fix', tool);
      } else {
        markStage(acc.fix.touched ? 'fix' : 'sync', tool);
      }
      continue;
    }

    if (AGENT_TOOLS.has(lower)) {
      markStage('fix', tool);
      continue;
    }
  }

  // Must have at least one real autofix_pr tool call (or an actively running
  // tool_search for autofix_pr while the turn is still streaming).
  if (!hasAutofixPrTool && !(isActiveTurn && hasActiveAutofixToolSearch)) {
    return null;
  }

  let lastTouchedIdx = -1;
  for (let i = 0; i < WATCH_FIX_STAGE_ORDER.length; i += 1) {
    if (acc[WATCH_FIX_STAGE_ORDER[i]!].touched) lastTouchedIdx = i;
  }

  const stages: WatchFixStageProgress[] = WATCH_FIX_STAGE_ORDER.map(
    (id, index) => {
      const state = acc[id];
      if (state.active) return { id, status: 'active' };
      if (state.failed) return { id, status: 'error' };
      if (state.touched) return { id, status: 'completed' };
      if (index < lastTouchedIdx) return { id, status: 'skipped' };
      return { id, status: 'pending' };
    },
  );

  // If the turn is still streaming between tool calls with no stage currently
  // marked active, highlight the in-flight stage so users see live progress.
  if (
    isActiveTurn &&
    !hasFailedTool &&
    !stages.some((stage) => stage.status === 'active')
  ) {
    if (roundActionRequestsFix && !acc.fix.touched) {
      stages[1] = { id: 'fix', status: 'active' };
    } else if (lastTouchedIdx >= 0) {
      const stageId = WATCH_FIX_STAGE_ORDER[lastTouchedIdx]!;
      stages[lastTouchedIdx] = { id: stageId, status: 'active' };
    } else {
      stages[0] = { id: 'sync', status: 'active' };
    }
  }

  const activeStage = stages.find((stage) => stage.status === 'active')?.id;
  const hasStageError = stages.some((stage) => stage.status === 'error');

  let roundStatus: WatchFixRoundStatus = 'completed';
  if (activeStage || isActiveTurn) {
    roundStatus = 'running';
  } else if (hasStageError || hasFailedTool) {
    roundStatus = 'error';
  } else if (needsHumanCount > 0 || blockedReason !== undefined) {
    roundStatus = 'needs_human';
  }

  const chips: WatchFixRoundChip[] = [];
  if (pushedSha) {
    chips.push({ kind: 'pushed', sha: pushedSha });
  }
  const resolvedThreads = Math.max(
    resolvedThreadsFromReply,
    resolvedThreadsFromFinish,
  );
  const postedReplies = Math.max(
    postedRepliesFromReply,
    postedRepliesFromFinish,
  );
  if (resolvedThreads > 0) {
    chips.push({ kind: 'threads_resolved', count: resolvedThreads });
  } else if (postedReplies > 0) {
    chips.push({ kind: 'replied', count: postedReplies });
  } else if (repliedFlag) {
    chips.push({ kind: 'replied', count: 0 });
  }
  if (rerunInfo) {
    chips.push({
      kind: 'rerun_ci',
      count: rerunInfo.count,
      deferred: rerunInfo.deferred,
    });
  }
  if (needsHumanCount > 0) {
    chips.push({ kind: 'needs_human', count: needsHumanCount });
  }
  if (blockedReason !== undefined) {
    chips.push({ kind: 'blocked', reason: blockedReason });
  } else if (hasStageError || hasFailedTool) {
    chips.push({
      kind: 'error',
      ...(errorReason ? { reason: errorReason } : {}),
    });
  }
  if (watchStopped) {
    chips.push({ kind: 'watch_stopped', state: watchStopped });
  } else if (watchActive) {
    chips.push({
      kind: 'watching',
      ...(watchEveryMinutes !== undefined
        ? { everyMinutes: watchEveryMinutes }
        : {}),
    });
  }

  const elapsedMs =
    firstTimestamp !== undefined &&
    lastTimestamp !== undefined &&
    lastTimestamp > firstTimestamp
      ? lastTimestamp - firstTimestamp
      : undefined;

  return {
    turnId: head.message.id,
    ...(prNumber !== undefined ? { prNumber } : {}),
    stages,
    ...(activeStage ? { activeStage } : {}),
    roundStatus,
    chips,
    foldedToolCount,
    totalToolCount: tools.length,
    hasPendingApproval,
    hasFailedTool,
    ...(elapsedMs !== undefined ? { elapsedMs } : {}),
    collapsed: true,
    hiddenMessageIdSet: new Set<string>(),
    hiddenToolCallIdSet: new Set<string>(),
  };
}

function splitTurns(
  items: readonly WatchFixCollapseCompatibleItem[],
): Array<{ start: number; end: number; turnId: string }> {
  const turns: Array<{ start: number; end: number; turnId: string }> = [];
  let activeStart = -1;
  let activeTurnId = '';
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i]!;
    if (isMessageItem(item) && isTurnStartMessage(item.message)) {
      if (activeStart >= 0) {
        turns.push({ start: activeStart, end: i, turnId: activeTurnId });
      }
      activeStart = i;
      activeTurnId = item.message.id;
    }
  }
  if (activeStart >= 0) {
    turns.push({
      start: activeStart,
      end: items.length,
      turnId: activeTurnId,
    });
  }
  return turns;
}

function attachPreservedTurnCollapse<T extends WatchFixCollapseCompatibleItem>(
  item: T,
  turnCollapseByAssistantId: ReadonlyMap<string, unknown>,
): T {
  if (!isMessageItem(item) || item.message.role !== 'assistant') return item;
  const preserved = turnCollapseByAssistantId.get(item.message.id);
  if (!preserved) return item;
  return { ...item, turnCollapse: preserved };
}

export function applyWatchFixRoundProgress<
  T extends WatchFixCollapseCompatibleItem,
>(items: T[], options: ApplyWatchFixRoundProgressOptions): T[] {
  if (
    !options.enabled ||
    items.length === 0 ||
    options.sourceItems.length === 0
  ) {
    return items;
  }

  // Mutual exclusion: turns belonging to a WatchFixCheckCollapseRow group
  // (whether collapsed or expanded) are owned by check-collapse.
  const checkCollapsedTurnIds = new Set<string>();
  for (const item of items) {
    if (isWatchFixCheckCollapseItem(item)) {
      for (const id of item.watchFixCheckCollapse.turnIds) {
        checkCollapsedTurnIds.add(id);
      }
    }
  }

  const sourceTurns = splitTurns(options.sourceItems);
  if (sourceTurns.length === 0) return items;
  const sourceTurnById = new Map<
    string,
    { start: number; end: number; index: number }
  >();
  for (let i = 0; i < sourceTurns.length; i += 1) {
    const turn = sourceTurns[i]!;
    sourceTurnById.set(turn.turnId, {
      start: turn.start,
      end: turn.end,
      index: i,
    });
  }

  const postTurns = splitTurns(items);
  if (postTurns.length === 0) return items;

  const result: T[] = [];
  let cursor = 0;
  let changed = false;

  for (const postTurn of postTurns) {
    while (cursor < postTurn.start) {
      result.push(items[cursor]!);
      cursor += 1;
    }

    const sourceTurn = sourceTurnById.get(postTurn.turnId);
    if (
      !sourceTurn ||
      checkCollapsedTurnIds.has(postTurn.turnId) ||
      options.excludedTurnIds?.has(postTurn.turnId)
    ) {
      for (let i = postTurn.start; i < postTurn.end; i += 1) {
        result.push(items[i]!);
      }
      cursor = postTurn.end;
      continue;
    }

    const sourceSlice = options.sourceItems.slice(
      sourceTurn.start,
      sourceTurn.end,
    ) as T[];
    const isActiveTurn =
      options.isResponding && sourceTurn.index === sourceTurns.length - 1;
    const summary = analyzeWatchFixRound(sourceSlice, {
      isActiveTurn,
      pendingApprovalCallId: options.pendingApprovalCallId,
    });

    if (!summary) {
      for (let i = postTurn.start; i < postTurn.end; i += 1) {
        result.push(items[i]!);
      }
      cursor = postTurn.end;
      continue;
    }

    changed = true;
    const expanded = options.overrides?.get(postTurn.turnId) === true;
    const collapsed = !expanded;

    // Collect turn_outputs, preserved collapse rows, and assistant turnCollapse
    // metrics from the post-collapse slice.
    const sourceCollapseKeys = new Set<string>();
    for (const srcItem of sourceSlice) {
      if (
        srcItem.type === 'watch_fix_check_collapse' ||
        srcItem.type === 'background_round_collapse'
      ) {
        sourceCollapseKeys.add(`${srcItem.type}:${String(srcItem.key ?? '')}`);
      }
    }

    const postOutputs: T[] = [];
    const preservedBgCollapses: T[] = [];
    const preservedCheckCollapses: T[] = [];
    const bgCollapseAtMessageId = new Map<string, T>();
    const bgHiddenMessageIds = new Set<string>();
    const turnCollapseByAssistantId = new Map<string, unknown>();
    for (let i = postTurn.start + 1; i < postTurn.end; i += 1) {
      const postItem = items[i]!;
      if (postItem.type === 'turn_outputs') {
        postOutputs.push(postItem);
      } else if (
        postItem.type === 'background_round_collapse' &&
        !sourceCollapseKeys.has(
          `background_round_collapse:${String(postItem.key ?? '')}`,
        )
      ) {
        preservedBgCollapses.push(postItem);
        const bgSummary = (
          postItem as {
            backgroundRoundCollapse?: {
              groupId?: string;
              collapsed?: boolean;
              hiddenMessageIds?: readonly string[];
              hiddenMessageIdSet?: ReadonlySet<string>;
            };
          }
        ).backgroundRoundCollapse;
        const anchorId = bgSummary?.groupId ?? bgSummary?.hiddenMessageIds?.[0];
        if (anchorId && !bgCollapseAtMessageId.has(anchorId)) {
          bgCollapseAtMessageId.set(anchorId, postItem);
        }
        if (bgSummary?.collapsed !== false) {
          if (bgSummary?.hiddenMessageIdSet) {
            for (const id of bgSummary.hiddenMessageIdSet) {
              bgHiddenMessageIds.add(id);
            }
          } else if (bgSummary?.hiddenMessageIds) {
            for (const id of bgSummary.hiddenMessageIds) {
              bgHiddenMessageIds.add(id);
            }
          }
        }
      } else if (
        postItem.type === 'watch_fix_check_collapse' &&
        !sourceCollapseKeys.has(
          `watch_fix_check_collapse:${String(postItem.key ?? '')}`,
        )
      ) {
        preservedCheckCollapses.push(postItem);
      } else if (
        isMessageItem(postItem) &&
        postItem.message.role === 'assistant' &&
        'turnCollapse' in postItem &&
        (postItem as { turnCollapse?: unknown }).turnCollapse !== undefined
      ) {
        turnCollapseByAssistantId.set(
          postItem.message.id,
          (postItem as { turnCollapse?: unknown }).turnCollapse,
        );
      }
    }

    // 1. Keep the user trigger message (already summarized by AutofixPrCommandMessage).
    result.push(items[postTurn.start]!);

    const hiddenMessageIds = new Set<string>();
    const hiddenToolCallIds = new Set<string>();
    const emittedBgCollapses = new Set<T>();
    const bodyItems: T[] = [];
    let actualFoldedTools = 0;

    if (!collapsed) {
      for (let i = 1; i < sourceSlice.length; i += 1) {
        const srcItem = sourceSlice[i]!;
        if (postOutputs.length > 0 && srcItem.type === 'turn_outputs') continue;
        if (isMessageItem(srcItem)) {
          const anchoredBg = bgCollapseAtMessageId.get(srcItem.message.id);
          if (anchoredBg && !emittedBgCollapses.has(anchoredBg)) {
            emittedBgCollapses.add(anchoredBg);
            bodyItems.push(anchoredBg);
          }
          if (bgHiddenMessageIds.has(srcItem.message.id)) continue;
        }
        bodyItems.push(
          attachPreservedTurnCollapse(srcItem, turnCollapseByAssistantId),
        );
      }
    } else {
      for (let i = 1; i < sourceSlice.length; i += 1) {
        const srcItem = sourceSlice[i]!;
        if (postOutputs.length > 0 && srcItem.type === 'turn_outputs') continue;
        if (isMessageItem(srcItem)) {
          const anchoredBg = bgCollapseAtMessageId.get(srcItem.message.id);
          if (anchoredBg && !emittedBgCollapses.has(anchoredBg)) {
            emittedBgCollapses.add(anchoredBg);
            bodyItems.push(anchoredBg);
          }
          if (bgHiddenMessageIds.has(srcItem.message.id)) continue;
        }
        if (isParallelAgentsItem(srcItem)) {
          const visibleAgents: ACPToolCall[] = [];
          const hiddenAgents: ACPToolCall[] = [];
          for (const agent of srcItem.agents) {
            if (isFoldableWatchFixTool(agent, options.pendingApprovalCallId)) {
              hiddenAgents.push(agent);
            } else {
              visibleAgents.push(agent);
            }
          }
          if (hiddenAgents.length === 0) {
            bodyItems.push(srcItem);
          } else {
            for (const agent of hiddenAgents) {
              collectToolIds(agent, hiddenToolCallIds);
              actualFoldedTools += 1;
            }
            if (visibleAgents.length > 0) {
              bodyItems.push({
                ...srcItem,
                agents: visibleAgents,
              } as T);
            }
          }
          continue;
        }

        if (!isMessageItem(srcItem)) {
          bodyItems.push(srcItem);
          continue;
        }

        const msg = srcItem.message;
        if (msg.role === 'assistant' || msg.role === 'system') {
          bodyItems.push(
            attachPreservedTurnCollapse(srcItem, turnCollapseByAssistantId),
          );
          continue;
        }

        if (msg.role === 'thinking') {
          if (summary.foldedToolCount > 0) {
            hiddenMessageIds.add(msg.id);
            continue;
          }
          bodyItems.push(srcItem);
          continue;
        }

        if (msg.role === 'tool_group') {
          const visibleTools: ACPToolCall[] = [];
          const hiddenTools: ACPToolCall[] = [];
          for (const tool of msg.tools) {
            if (isFoldableWatchFixTool(tool, options.pendingApprovalCallId)) {
              hiddenTools.push(tool);
            } else {
              visibleTools.push(tool);
            }
          }
          if (hiddenTools.length === 0) {
            bodyItems.push(srcItem);
          } else if (visibleTools.length === 0) {
            hiddenMessageIds.add(msg.id);
            for (const tool of hiddenTools) {
              collectToolIds(tool, hiddenToolCallIds);
              actualFoldedTools += 1;
            }
          } else {
            for (const tool of hiddenTools) {
              collectToolIds(tool, hiddenToolCallIds);
              actualFoldedTools += 1;
            }
            const filteredMsg: Message = {
              ...msg,
              tools: visibleTools,
            };
            bodyItems.push({
              ...srcItem,
              message: filteredMsg,
            } as T);
          }
          continue;
        }

        bodyItems.push(srcItem);
      }
    }

    const roundItem: WatchFixRoundDisplayItem = {
      type: 'watch_fix_round',
      key: postTurn.turnId,
      watchFixRound: {
        ...summary,
        foldedToolCount: collapsed
          ? actualFoldedTools
          : summary.foldedToolCount,
        collapsed,
        hiddenMessageIdSet: hiddenMessageIds,
        hiddenToolCallIdSet: hiddenToolCallIds,
      },
    };
    result.push(roundItem as unknown as T);
    for (const bodyItem of bodyItems) {
      result.push(bodyItem);
    }
    for (const outputItem of postOutputs) {
      result.push(outputItem);
    }
    for (const bgItem of preservedBgCollapses) {
      if (!emittedBgCollapses.has(bgItem)) {
        result.push(bgItem);
      }
    }
    for (const checkItem of preservedCheckCollapses) {
      result.push(checkItem);
    }

    cursor = postTurn.end;
  }

  while (cursor < items.length) {
    result.push(items[cursor]!);
    cursor += 1;
  }

  return changed ? result : items;
}

function hiddenRecordsMatch(
  hiddenMessageIdSet: ReadonlySet<string>,
  hiddenToolCallIdSet: ReadonlySet<string>,
  records: readonly string[] | undefined,
  recordSourceItems: readonly WatchFixCollapseCompatibleItem[] | undefined,
): boolean {
  if (!records?.length || !recordSourceItems) return true;
  for (const item of recordSourceItems) {
    if (!isMessageItem(item)) continue;
    const msg = item.message;
    if (
      hiddenMessageIdSet.has(msg.id) &&
      msg.sourceRecordIds?.some((id) => records.includes(id))
    ) {
      return true;
    }
    if (
      msg.role === 'tool_group' &&
      msg.tools.some(
        (tool) =>
          (hiddenMessageIdSet.has(msg.id) ||
            hiddenToolCallIdSet.has(tool.callId) ||
            (tool.toolCallId !== undefined &&
              hiddenToolCallIdSet.has(tool.toolCallId))) &&
          tool.sourceRecordIds?.some((id) => records.includes(id)),
      )
    ) {
      return true;
    }
  }
  return false;
}

export function findCollapsedWatchFixRoundTurnId(
  items: readonly WatchFixCollapseCompatibleItem[],
  messageId: string,
  callId?: string,
  records?: readonly string[],
  recordSourceItems?: readonly WatchFixCollapseCompatibleItem[],
): string | null {
  const collapsedRounds = items.filter(
    (item): item is WatchFixRoundDisplayItem =>
      isWatchFixRoundItem(item) && item.watchFixRound.collapsed,
  );
  for (const item of collapsedRounds) {
    const { turnId, hiddenMessageIdSet, hiddenToolCallIdSet } =
      item.watchFixRound;
    if (
      messageId &&
      hiddenMessageIdSet.has(messageId) &&
      hiddenRecordsMatch(
        hiddenMessageIdSet,
        hiddenToolCallIdSet,
        records,
        recordSourceItems,
      )
    ) {
      return turnId;
    }
  }
  for (const item of collapsedRounds) {
    const { turnId, hiddenMessageIdSet, hiddenToolCallIdSet } =
      item.watchFixRound;
    if (
      callId &&
      hiddenToolCallIdSet.has(callId) &&
      hiddenRecordsMatch(
        hiddenMessageIdSet,
        hiddenToolCallIdSet,
        records,
        recordSourceItems,
      )
    ) {
      return turnId;
    }
  }
  if (records?.length && recordSourceItems) {
    for (const item of collapsedRounds) {
      const { turnId, hiddenMessageIdSet, hiddenToolCallIdSet } =
        item.watchFixRound;
      if (
        hiddenRecordsMatch(
          hiddenMessageIdSet,
          hiddenToolCallIdSet,
          records,
          recordSourceItems,
        )
      ) {
        return turnId;
      }
    }
  }
  return null;
}
