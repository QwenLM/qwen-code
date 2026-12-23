/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ACPToolCall, Message } from '../adapters/types';
import { isAutomaticTriggerSource } from '../utils/automatic-trigger';
import { isTurnStartMessage } from './artifacts/attach-turn-outputs';

export interface WatchFixCheckCollapseSummary {
  groupId: string;
  turnIds: readonly string[];
  checkCount: number;
  prNumber: number;
  repo: string;
  host: string;
  prKey: string;
  firstTimestamp?: number;
  lastTimestamp?: number;
  collapsed: boolean;
  hiddenMessageIdSet: ReadonlySet<string>;
  hiddenToolCallIdSet: ReadonlySet<string>;
}

export interface WatchFixCheckCollapseDisplayItem {
  type: 'watch_fix_check_collapse';
  key: string;
  watchFixCheckCollapse: WatchFixCheckCollapseSummary;
}

export interface WatchFixCollapseMessageItem {
  type: 'message';
  key: string;
  message: Message;
}

export interface WatchFixCollapseTurnItem {
  type: 'turn_collapse';
  key: string;
  turnCollapse: {
    turnId: string;
    liveStartedAt?: number;
  };
}

export type WatchFixCollapseCompatibleItem =
  | WatchFixCollapseMessageItem
  | WatchFixCollapseTurnItem
  | WatchFixCheckCollapseDisplayItem
  | { type: string; key: string };

export interface ApplyWatchFixCheckCollapseOptions {
  /** Pre-turn-collapse display items so hidden tool_group payloads remain inspectable. */
  sourceItems: readonly WatchFixCollapseCompatibleItem[];
  enabled: boolean;
  isResponding: boolean;
  pendingApprovalCallId?: string | null;
  overrides?: ReadonlyMap<string, boolean>;
  excludedTurnIds?: ReadonlySet<string>;
  minRunLength?: number;
}

interface ParsedTickTarget {
  prNumber?: number;
  repo?: string;
  host?: string;
}

interface VerifiedNoChangeCheck {
  prKey: string;
  prNumber: number;
  repo: string;
  host: string;
  headSha: string;
}

interface QualifiedWatchFixTurn {
  turnId: string;
  prKey: string;
  prNumber: number;
  repo: string;
  host: string;
  headSha: string;
  firstTimestamp?: number;
  lastTimestamp?: number;
  messageIds: readonly string[];
  toolCallIds: readonly string[];
}

const DEFAULT_MIN_RUN_LENGTH = 2;
const REPO_RE = /^[^/\s]+\/[^/\s]+$/;
const TICK_HEAD_RE = /^(?:Run\s+)?\/autofix-pr\s+tick(?:\s+(.*))?$/i;
const REPO_PR_RE = /^([^/\s]+\/[^/\s]+)#(\d+)$/;
const PR_NUM_RE = /^#?(\d+)$/;
const PR_URL_PATH_RE = /^\/([^/]+\/[^/]+)\/pull\/(\d+)\/?$/;
const AUTOFIX_PR_QUERY_RE = /\bautofix_pr\b/i;
const QUIET_REPLY_RE =
  /^(?:(?:check #\d+: )?(?:CI pending(?:, no new events)?|no (?:new events|changes))|CI 运行中，无新事件|无新变化|无变化)[.。]?$/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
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

function isZeroOrAbsent(value: unknown): boolean {
  return value === undefined || value === 0;
}

function isEmptyRecordOrAbsent(value: unknown): boolean {
  return (
    value === undefined || (isRecord(value) && Object.keys(value).length === 0)
  );
}

function isEmptyArrayOrAbsent(value: unknown): boolean {
  return value === undefined || (Array.isArray(value) && value.length === 0);
}

function parsePrUrl(
  value: unknown,
): { host: string; repo: string; prNumber: number } | null {
  if (typeof value !== 'string') return null;
  let parsed: URL;
  try {
    parsed = new URL(value.trim());
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
  if (!parsed.hostname) return null;
  const match = PR_URL_PATH_RE.exec(parsed.pathname);
  if (!match) return null;
  const prNumber = parsePositiveInt(match[2]);
  if (prNumber === null) return null;
  return {
    host: parsed.hostname.toLowerCase(),
    repo: match[1]!,
    prNumber,
  };
}

function makePrKey(host: string, repo: string, prNumber: number): string {
  return `${host.toLowerCase()}/${repo.toLowerCase()}#${prNumber}`;
}

export function parseAutofixPrTickTarget(
  content: string,
): ParsedTickTarget | null {
  const firstLine = content
    .split(/\r?\n/)
    .find((line) => line.trim().length > 0)
    ?.trim();
  if (!firstLine) return null;
  const match = TICK_HEAD_RE.exec(firstLine);
  if (!match) return null;

  const rest = (match[1] ?? '').trim();
  if (!rest) return {};

  const tokens = rest.split(/\s+/);
  let target: ParsedTickTarget | undefined;
  let flagRepo: string | undefined;
  let flagHost: string | undefined;
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]!;
    if (token === '--') return null;
    const lower = token.toLowerCase();
    if (token.startsWith('--')) {
      if (lower === '--repo') {
        if (i + 1 >= tokens.length) return null;
        flagRepo = tokens[i + 1]!;
        i += 1;
      } else if (lower.startsWith('--repo=')) {
        flagRepo = token.slice('--repo='.length);
      } else if (lower === '--host') {
        if (i + 1 >= tokens.length) return null;
        flagHost = tokens[i + 1]!;
        i += 1;
      } else if (lower.startsWith('--host=')) {
        flagHost = token.slice('--host='.length);
      } else if (lower === '--task') {
        if (i + 1 >= tokens.length) return null;
        i += 1;
      } else if (
        !lower.startsWith('--task=') &&
        lower !== '--autonomous' &&
        lower !== '--in-place' &&
        lower !== '--no-reply' &&
        lower !== '--no-resolve'
      ) {
        return null;
      }
      continue;
    }
    if (target) return null;
    const urlTarget = parsePrUrl(token);
    if (urlTarget) {
      target = urlTarget;
      continue;
    }
    const repoPr = REPO_PR_RE.exec(token);
    if (repoPr) {
      const prNumber = parsePositiveInt(repoPr[2]);
      if (prNumber === null) return null;
      target = { repo: repoPr[1]!, prNumber };
      continue;
    }
    const prOnly = PR_NUM_RE.exec(token);
    if (prOnly) {
      const prNumber = parsePositiveInt(prOnly[1]);
      if (prNumber === null) return null;
      target = { prNumber };
      continue;
    }
    return null;
  }

  const merged: ParsedTickTarget = { ...(target ?? {}) };
  if (flagRepo !== undefined) {
    if (
      merged.repo !== undefined &&
      merged.repo.toLowerCase() !== flagRepo.toLowerCase()
    ) {
      return null;
    }
    merged.repo = flagRepo;
  }
  if (flagHost !== undefined) {
    if (
      merged.host !== undefined &&
      merged.host.toLowerCase() !== flagHost.toLowerCase()
    ) {
      return null;
    }
    merged.host = flagHost;
  }
  return merged;
}

function unwrapToolCall(tool: ACPToolCall): {
  toolName: string;
  args: Record<string, unknown> | undefined;
} {
  if (
    tool.toolName === 'tool_call' &&
    isRecord(tool.args) &&
    typeof tool.args['name'] === 'string'
  ) {
    return {
      toolName: tool.args['name'],
      args: isRecord(tool.args['arguments'])
        ? tool.args['arguments']
        : undefined,
    };
  }
  return { toolName: tool.toolName, args: tool.args };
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

function parseToolStructuredPayload(
  tool: ACPToolCall,
): Record<string, unknown> | null {
  if (tool.rawOutput !== undefined) {
    if (isRecord(tool.rawOutput)) return tool.rawOutput;
    if (typeof tool.rawOutput === 'string') {
      return parseJsonObjectString(tool.rawOutput);
    }
    return null;
  }
  if (!Array.isArray(tool.content) || tool.content.length !== 1) return null;
  const block = tool.content[0];
  if (
    block &&
    block.type === 'content' &&
    block.content &&
    block.content.type === 'text' &&
    typeof block.content.text === 'string'
  ) {
    return parseJsonObjectString(block.content.text);
  }
  return null;
}

function matchesOptionalArgIdentity(
  args: Record<string, unknown> | undefined,
  prNumber: number,
  repo: string,
  host: string,
): boolean {
  if (!args) return true;
  if (args['pr'] !== undefined && parsePositiveInt(args['pr']) !== prNumber) {
    return false;
  }
  if (
    args['repo'] !== undefined &&
    (typeof args['repo'] !== 'string' ||
      args['repo'].trim().toLowerCase() !== repo.toLowerCase())
  ) {
    return false;
  }
  if (
    args['host'] !== undefined &&
    (typeof args['host'] !== 'string' ||
      args['host'].trim().toLowerCase() !== host.toLowerCase())
  ) {
    return false;
  }
  return true;
}

function isOnlyBenignWaitEventTypes(
  eventTypes: unknown,
  eventCount: number,
): boolean {
  if (!Array.isArray(eventTypes)) return false;
  for (const entry of eventTypes) {
    if (entry !== 'ci_pending') return false;
  }
  if (eventCount === 0) return eventTypes.length === 0;
  return eventTypes.length > 0;
}

function parseRoundBeginNoChange(
  payload: Record<string, unknown>,
  args: Record<string, unknown> | undefined,
): VerifiedNoChangeCheck | null {
  if (args?.['discard'] === true) return null;
  if (payload['action'] !== 'wait') return null;
  if (
    payload['refused'] !== undefined ||
    payload['reason'] !== undefined ||
    payload['syncAction'] !== undefined
  ) {
    return null;
  }
  if (payload['synced'] !== true || payload['moved'] !== false) return null;
  if (
    payload['autoDiscarded'] === true ||
    !isZeroOrAbsent(payload['dropped']) ||
    !isZeroOrAbsent(payload['unpushed']) ||
    payload['abandonedFix'] !== undefined
  ) {
    return null;
  }
  if (
    payload['resyncAttempts'] !== undefined &&
    (typeof payload['resyncAttempts'] !== 'number' ||
      payload['resyncAttempts'] > 1)
  ) {
    return null;
  }
  if (
    payload['proactiveAuditDue'] === true ||
    payload['lagging'] === true ||
    payload['baseBehind'] === true ||
    payload['preparedHere'] === false
  ) {
    return null;
  }
  const autoCompress = payload['autoCompressRecommended'];
  if (isRecord(autoCompress) && autoCompress['recommended'] === true) {
    return null;
  }
  if (
    !isEmptyArrayOrAbsent(payload['truncated']) ||
    !isZeroOrAbsent(payload['eventsOmitted']) ||
    !isEmptyRecordOrAbsent(payload['ciLogs']) ||
    !isEmptyArrayOrAbsent(payload['ciNoiseHints'])
  ) {
    return null;
  }

  const eventCount = payload['eventCount'];
  if (
    typeof eventCount !== 'number' ||
    !Number.isSafeInteger(eventCount) ||
    eventCount < 0
  ) {
    return null;
  }
  if (!isOnlyBenignWaitEventTypes(payload['eventTypes'], eventCount)) {
    return null;
  }
  const events = payload['events'];
  if (!Array.isArray(events) || events.length !== eventCount) return null;
  for (const event of events) {
    if (!isRecord(event) || event['type'] !== 'ci_pending') return null;
  }

  const prNumber = parsePositiveInt(payload['pr']);
  const repo =
    typeof payload['repo'] === 'string' ? payload['repo'].trim() : '';
  const host =
    typeof payload['host'] === 'string'
      ? payload['host'].trim().toLowerCase()
      : '';
  const headSha =
    typeof payload['headSha'] === 'string' ? payload['headSha'].trim() : '';
  if (
    prNumber === null ||
    !REPO_RE.test(repo) ||
    !host ||
    /\s/.test(host) ||
    !headSha
  ) {
    return null;
  }
  if (payload['url'] !== undefined) {
    const parsedUrl = parsePrUrl(payload['url']);
    if (
      !parsedUrl ||
      parsedUrl.prNumber !== prNumber ||
      parsedUrl.host !== host ||
      parsedUrl.repo.toLowerCase() !== repo.toLowerCase()
    ) {
      return null;
    }
  }
  if (!matchesOptionalArgIdentity(args, prNumber, repo, host)) return null;

  return {
    prKey: makePrKey(host, repo, prNumber),
    prNumber,
    repo,
    host,
    headSha,
  };
}

function parseSnapshotNoChange(
  payload: Record<string, unknown>,
  args: Record<string, unknown> | undefined,
): VerifiedNoChangeCheck | null {
  if (payload['action'] !== 'wait') return null;
  if (
    payload['refused'] !== undefined ||
    payload['reason'] !== undefined ||
    payload['lagging'] === true ||
    payload['baseBehind'] === true
  ) {
    return null;
  }
  if (
    !Array.isArray(payload['truncated']) ||
    payload['truncated'].length !== 0
  ) {
    return null;
  }
  const eventCount = payload['events'];
  if (
    typeof eventCount !== 'number' ||
    !Number.isSafeInteger(eventCount) ||
    eventCount < 0
  ) {
    return null;
  }
  if (!isOnlyBenignWaitEventTypes(payload['eventTypes'], eventCount)) {
    return null;
  }
  const headSha =
    typeof payload['headSha'] === 'string' ? payload['headSha'].trim() : '';
  const parsedUrl = parsePrUrl(payload['url']);
  if (!headSha || !parsedUrl) return null;
  if (
    !matchesOptionalArgIdentity(
      args,
      parsedUrl.prNumber,
      parsedUrl.repo,
      parsedUrl.host,
    )
  ) {
    return null;
  }
  return {
    prKey: makePrKey(parsedUrl.host, parsedUrl.repo, parsedUrl.prNumber),
    prNumber: parsedUrl.prNumber,
    repo: parsedUrl.repo,
    host: parsedUrl.host,
    headSha,
  };
}

function parseCleanNoOpSyncHeadSha(
  payload: Record<string, unknown>,
  args: Record<string, unknown> | undefined,
): string | null {
  if (args?.['discard'] === true) return null;
  if (payload['synced'] !== true || payload['moved'] !== false) return null;
  if (
    payload['action'] !== undefined ||
    payload['reason'] !== undefined ||
    payload['refused'] !== undefined ||
    !isZeroOrAbsent(payload['dropped']) ||
    payload['discardedChanges'] === true ||
    !isZeroOrAbsent(payload['unpushed']) ||
    payload['abandonedFix'] !== undefined ||
    payload['timedOut'] === true
  ) {
    return null;
  }
  const headSha =
    typeof payload['headSha'] === 'string' ? payload['headSha'].trim() : '';
  return headSha || null;
}

function isCompletedStandaloneTool(
  tool: ACPToolCall,
  pendingApprovalCallId?: string | null,
): boolean {
  if (tool.status !== 'completed') return false;
  if (tool.wasCancelled === true) return false;
  if (tool.backgroundResultPending === true) return false;
  if (tool.executionMode === 'background') return false;
  if (tool.parentToolCallId) return false;
  if (tool.agentPath) return false;
  if (
    tool.generatedUiToolCallId &&
    tool.generatedUiToolCallId !== tool.callId &&
    tool.generatedUiToolCallId !== tool.toolCallId
  )
    return false;
  if (tool.subTools?.length) return false;
  if (tool.subContent) return false;
  const managedResult = tool.toolResult;
  if (
    managedResult &&
    (managedResult.execution_status !== 'success' ||
      managedResult.capture_status === 'partial' ||
      managedResult.capture_status === 'unavailable' ||
      managedResult.delivery_status !== 'committed')
  ) {
    return false;
  }
  if (
    pendingApprovalCallId &&
    (tool.callId === pendingApprovalCallId ||
      tool.toolCallId === pendingApprovalCallId)
  ) {
    return false;
  }
  return true;
}

function isMessageItem(
  item: WatchFixCollapseCompatibleItem,
): item is WatchFixCollapseMessageItem {
  return item.type === 'message' && 'message' in item;
}

function isTurnCollapseItem(
  item: WatchFixCollapseCompatibleItem,
): item is WatchFixCollapseTurnItem {
  return item.type === 'turn_collapse' && 'turnCollapse' in item;
}

export function isWatchFixCheckCollapseItem(
  item: WatchFixCollapseCompatibleItem,
): item is WatchFixCheckCollapseDisplayItem {
  return (
    item.type === 'watch_fix_check_collapse' && 'watchFixCheckCollapse' in item
  );
}

export function inspectWatchFixNoChangeTurn(
  turnItems: readonly WatchFixCollapseCompatibleItem[],
  options: {
    pendingApprovalCallId?: string | null;
  } = {},
): QualifiedWatchFixTurn | null {
  if (turnItems.length < 2) return null;
  const head = turnItems[0];
  if (!head || !isMessageItem(head)) return null;
  const headMsg = head.message;
  if (headMsg.role !== 'user') return null;
  if (!isAutomaticTriggerSource(headMsg.source)) return null;
  if (
    headMsg.images?.length ||
    headMsg.files?.length ||
    headMsg.inputAnnotations?.length ||
    headMsg.sentFrom ||
    headMsg.agentMessage ||
    headMsg.backgroundTurn ||
    headMsg.localCommandId ||
    headMsg.author
  ) {
    return null;
  }

  const tickTarget = parseAutofixPrTickTarget(headMsg.content);
  if (!tickTarget) return null;

  const messageIds: string[] = [headMsg.id];
  const toolCallIds: string[] = [];
  let firstTimestamp = headMsg.timestamp;
  let lastTimestamp = headMsg.timestamp;
  let verifiedCheck: VerifiedNoChangeCheck | null = null;
  let firstVerifiedCheckIndex = -1;
  const assistantMessages: Array<{ index: number; content: string }> = [];
  const syncArgsList: Array<Record<string, unknown> | undefined> = [];
  const syncHeadShas: string[] = [];

  for (let i = 1; i < turnItems.length; i += 1) {
    const item = turnItems[i]!;
    if (!isMessageItem(item)) return null;
    const msg = item.message;
    if (msg.backgroundTurn || msg.localCommandId || msg.author) return null;
    messageIds.push(msg.id);
    if (msg.timestamp !== undefined) {
      if (firstTimestamp === undefined || msg.timestamp < firstTimestamp) {
        firstTimestamp = msg.timestamp;
      }
      if (lastTimestamp === undefined || msg.timestamp > lastTimestamp) {
        lastTimestamp = msg.timestamp;
      }
    }

    if (msg.role === 'thinking') {
      if (msg.isStreaming === true || msg.parentToolCallId) return null;
      continue;
    }

    if (msg.role === 'assistant') {
      if (
        msg.isStreaming === true ||
        msg.parentToolCallId ||
        msg.reportedArtifacts?.length ||
        msg.agentMessage ||
        msg.branchRecordId ||
        Boolean(msg.source)
      ) {
        return null;
      }
      if (typeof msg.content !== 'string') return null;
      assistantMessages.push({ index: i, content: msg.content.trim() });
      continue;
    }

    if (msg.role !== 'tool_group') return null;
    if (msg.tools.length === 0) return null;
    if (
      msg.thoughts?.some(
        (thought) => thought.isStreaming === true || !!thought.parentToolCallId,
      )
    ) {
      return null;
    }

    for (const tool of msg.tools) {
      if (!isCompletedStandaloneTool(tool, options.pendingApprovalCallId)) {
        return null;
      }
      if (tool.callId) toolCallIds.push(tool.callId);
      if (tool.toolCallId && tool.toolCallId !== tool.callId) {
        toolCallIds.push(tool.toolCallId);
      }

      const { toolName, args } = unwrapToolCall(tool);
      if (toolName === 'tool_search') {
        if (
          !args ||
          typeof args['query'] !== 'string' ||
          !AUTOFIX_PR_QUERY_RE.test(args['query'])
        ) {
          return null;
        }
        continue;
      }

      if (toolName !== 'autofix_pr' || !args) return null;
      const command = args['command'];
      const payload = parseToolStructuredPayload(tool);
      if (!payload) return null;

      if (command === 'sync') {
        const syncHeadSha = parseCleanNoOpSyncHeadSha(payload, args);
        if (!syncHeadSha) return null;
        syncHeadShas.push(syncHeadSha);
        syncArgsList.push(args);
        continue;
      }

      let check: VerifiedNoChangeCheck | null = null;
      if (command === 'round-begin') {
        check = parseRoundBeginNoChange(payload, args);
      } else if (command === 'snapshot') {
        check = parseSnapshotNoChange(payload, args);
      } else {
        return null;
      }
      if (!check) return null;

      if (
        verifiedCheck &&
        (verifiedCheck.prKey !== check.prKey ||
          verifiedCheck.headSha !== check.headSha)
      ) {
        return null;
      }
      verifiedCheck = check;
      if (firstVerifiedCheckIndex < 0) firstVerifiedCheckIndex = i;
    }
  }

  if (!verifiedCheck) return null;
  if (
    assistantMessages.some(
      ({ index, content }) =>
        index > firstVerifiedCheckIndex &&
        content &&
        !QUIET_REPLY_RE.test(content),
    )
  ) {
    return null;
  }

  if (syncHeadShas.some((headSha) => headSha !== verifiedCheck.headSha)) {
    return null;
  }
  for (const syncArgs of syncArgsList) {
    if (
      !matchesOptionalArgIdentity(
        syncArgs,
        verifiedCheck.prNumber,
        verifiedCheck.repo,
        verifiedCheck.host,
      )
    ) {
      return null;
    }
  }

  if (
    tickTarget.prNumber !== undefined &&
    tickTarget.prNumber !== verifiedCheck.prNumber
  ) {
    return null;
  }
  if (
    tickTarget.repo !== undefined &&
    tickTarget.repo.toLowerCase() !== verifiedCheck.repo.toLowerCase()
  ) {
    return null;
  }
  if (
    tickTarget.host !== undefined &&
    tickTarget.host.toLowerCase() !== verifiedCheck.host.toLowerCase()
  ) {
    return null;
  }

  return {
    turnId: headMsg.id,
    prKey: verifiedCheck.prKey,
    prNumber: verifiedCheck.prNumber,
    repo: verifiedCheck.repo,
    host: verifiedCheck.host,
    headSha: verifiedCheck.headSha,
    ...(firstTimestamp !== undefined ? { firstTimestamp } : {}),
    ...(lastTimestamp !== undefined ? { lastTimestamp } : {}),
    messageIds,
    toolCallIds,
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

function isPostCollapseSliceSafe(
  items: readonly WatchFixCollapseCompatibleItem[],
  start: number,
  end: number,
  turnId: string,
): boolean {
  const head = items[start];
  if (
    !head ||
    !isMessageItem(head) ||
    head.message.role !== 'user' ||
    head.message.id !== turnId
  ) {
    return false;
  }
  for (let i = start + 1; i < end; i += 1) {
    const item = items[i]!;
    if (isTurnCollapseItem(item)) {
      if (
        item.turnCollapse.turnId !== turnId ||
        item.turnCollapse.liveStartedAt !== undefined
      ) {
        return false;
      }
      continue;
    }
    if (!isMessageItem(item)) return false;
    const { role } = item.message;
    if (role !== 'thinking' && role !== 'tool_group' && role !== 'assistant') {
      return false;
    }
  }
  return true;
}

function resolveGroupCollapsed(
  groupId: string,
  turnIds: readonly string[],
  overrides?: ReadonlyMap<string, boolean>,
): boolean {
  if (!overrides || overrides.size === 0) return true;
  if (overrides.has(groupId)) return overrides.get(groupId) !== true;
  for (const id of turnIds) {
    if (overrides.get(id) === true) return false;
  }
  return true;
}

export function applyWatchFixCheckCollapse<
  T extends WatchFixCollapseCompatibleItem,
>(items: T[], options: ApplyWatchFixCheckCollapseOptions): T[] {
  if (
    !options.enabled ||
    items.length === 0 ||
    options.sourceItems.length === 0
  ) {
    return items;
  }
  const minRunLength = options.minRunLength ?? DEFAULT_MIN_RUN_LENGTH;
  const sourceTurns = splitTurns(options.sourceItems);
  if (sourceTurns.length < minRunLength) return items;

  const qualifiedByTurnId = new Map<string, QualifiedWatchFixTurn>();
  for (let i = 0; i < sourceTurns.length; i += 1) {
    const turn = sourceTurns[i]!;
    if (options.isResponding && i === sourceTurns.length - 1) continue;
    if (options.excludedTurnIds?.has(turn.turnId)) continue;
    const slice = options.sourceItems.slice(turn.start, turn.end);
    const qualified = inspectWatchFixNoChangeTurn(slice, {
      pendingApprovalCallId: options.pendingApprovalCallId,
    });
    if (qualified) qualifiedByTurnId.set(turn.turnId, qualified);
  }
  if (qualifiedByTurnId.size < minRunLength) return items;

  const postTurns = splitTurns(items);
  interface MatchedRunTurn {
    start: number;
    end: number;
    info: QualifiedWatchFixTurn;
  }
  const runs: MatchedRunTurn[][] = [];
  let currentRun: MatchedRunTurn[] = [];
  const flushRun = () => {
    if (currentRun.length >= minRunLength) runs.push(currentRun);
    currentRun = [];
  };

  for (const postTurn of postTurns) {
    const qualified = qualifiedByTurnId.get(postTurn.turnId);
    if (
      !qualified ||
      !isPostCollapseSliceSafe(
        items,
        postTurn.start,
        postTurn.end,
        postTurn.turnId,
      )
    ) {
      flushRun();
      continue;
    }
    const prev = currentRun[currentRun.length - 1];
    if (
      prev &&
      (prev.end !== postTurn.start ||
        prev.info.prKey !== qualified.prKey ||
        prev.info.headSha !== qualified.headSha)
    ) {
      flushRun();
    }
    currentRun.push({
      start: postTurn.start,
      end: postTurn.end,
      info: qualified,
    });
  }
  flushRun();

  if (runs.length === 0) return items;

  const result: T[] = [];
  let cursor = 0;
  for (const run of runs) {
    const runStart = run[0]!.start;
    const runEnd = run[run.length - 1]!.end;
    while (cursor < runStart) {
      result.push(items[cursor]!);
      cursor += 1;
    }

    const first = run[0]!.info;
    const groupId = first.turnId;
    const turnIds = run.map((entry) => entry.info.turnId);
    const hiddenMessageIds = new Set<string>();
    const hiddenToolCallIds = new Set<string>();
    let firstTimestamp: number | undefined;
    let lastTimestamp: number | undefined;
    for (const entry of run) {
      for (const id of entry.info.messageIds) hiddenMessageIds.add(id);
      for (const callId of entry.info.toolCallIds) {
        hiddenToolCallIds.add(callId);
      }
      if (entry.info.firstTimestamp !== undefined) {
        if (
          firstTimestamp === undefined ||
          entry.info.firstTimestamp < firstTimestamp
        ) {
          firstTimestamp = entry.info.firstTimestamp;
        }
      }
      if (entry.info.lastTimestamp !== undefined) {
        if (
          lastTimestamp === undefined ||
          entry.info.lastTimestamp > lastTimestamp
        ) {
          lastTimestamp = entry.info.lastTimestamp;
        }
      }
    }

    const collapsed = resolveGroupCollapsed(
      groupId,
      turnIds,
      options.overrides,
    );
    const collapseItem: WatchFixCheckCollapseDisplayItem = {
      type: 'watch_fix_check_collapse',
      key: groupId,
      watchFixCheckCollapse: {
        groupId,
        turnIds,
        checkCount: run.length,
        prNumber: first.prNumber,
        repo: first.repo,
        host: first.host,
        prKey: first.prKey,
        ...(firstTimestamp !== undefined ? { firstTimestamp } : {}),
        ...(lastTimestamp !== undefined ? { lastTimestamp } : {}),
        collapsed,
        hiddenMessageIdSet: hiddenMessageIds,
        hiddenToolCallIdSet: hiddenToolCallIds,
      },
    };
    result.push(collapseItem as unknown as T);
    if (!collapsed) {
      for (let i = runStart; i < runEnd; i += 1) {
        result.push(items[i]!);
      }
    }
    cursor = runEnd;
  }

  while (cursor < items.length) {
    result.push(items[cursor]!);
    cursor += 1;
  }

  return result;
}

function hiddenRecordsMatch(
  hiddenMessageIdSet: ReadonlySet<string>,
  records: readonly string[] | undefined,
  recordSourceItems: readonly WatchFixCollapseCompatibleItem[] | undefined,
): boolean {
  if (!records?.length || !recordSourceItems) return true;
  for (const item of recordSourceItems) {
    if (!isMessageItem(item)) continue;
    if (!hiddenMessageIdSet.has(item.message.id)) continue;
    if (item.message.sourceRecordIds?.some((id) => records.includes(id))) {
      return true;
    }
    if (
      item.message.role === 'tool_group' &&
      item.message.tools.some((tool) =>
        tool.sourceRecordIds?.some((id) => records.includes(id)),
      )
    ) {
      return true;
    }
  }
  return false;
}

export function findCollapsedWatchFixCheckGroupId(
  items: readonly WatchFixCollapseCompatibleItem[],
  messageId: string,
  callId?: string,
  records?: readonly string[],
  recordSourceItems?: readonly WatchFixCollapseCompatibleItem[],
): string | null {
  const collapsedSummaries = items.filter(
    (item): item is WatchFixCheckCollapseDisplayItem =>
      isWatchFixCheckCollapseItem(item) && item.watchFixCheckCollapse.collapsed,
  );
  for (const item of collapsedSummaries) {
    const { groupId, hiddenMessageIdSet } = item.watchFixCheckCollapse;
    if (
      messageId &&
      hiddenMessageIdSet.has(messageId) &&
      hiddenRecordsMatch(hiddenMessageIdSet, records, recordSourceItems)
    ) {
      return groupId;
    }
  }
  for (const item of collapsedSummaries) {
    const { groupId, hiddenMessageIdSet, hiddenToolCallIdSet } =
      item.watchFixCheckCollapse;
    if (
      callId &&
      hiddenToolCallIdSet.has(callId) &&
      hiddenRecordsMatch(hiddenMessageIdSet, records, recordSourceItems)
    ) {
      return groupId;
    }
  }
  if (records?.length && recordSourceItems) {
    for (const item of collapsedSummaries) {
      if (
        hiddenRecordsMatch(
          item.watchFixCheckCollapse.hiddenMessageIdSet,
          records,
          recordSourceItems,
        )
      ) {
        return item.watchFixCheckCollapse.groupId;
      }
    }
  }
  return null;
}

export function buildWatchFixExcludedTurnIds(
  historicalEdgeTurns?: ReadonlySet<string>,
  paginatedExpandedTurns?: ReadonlySet<string>,
  firstUserId?: string,
): ReadonlySet<string> | undefined {
  if (
    !historicalEdgeTurns?.size &&
    !paginatedExpandedTurns?.size &&
    !firstUserId
  ) {
    return undefined;
  }
  const excluded = new Set<string>();
  if (historicalEdgeTurns) {
    for (const id of historicalEdgeTurns) excluded.add(id);
  }
  if (paginatedExpandedTurns) {
    for (const id of paginatedExpandedTurns) excluded.add(id);
  }
  if (firstUserId) excluded.add(firstUserId);
  return excluded;
}

export function toggleWatchFixCheckOverride(
  prev: ReadonlyMap<string, boolean>,
  groupId: string,
  nextExpanded: boolean,
  turnIds: readonly string[],
): ReadonlyMap<string, boolean> {
  const next = new Map(prev);
  const targets = turnIds.length > 0 ? turnIds : [groupId];
  next.set(groupId, nextExpanded);
  for (const id of targets) next.set(id, nextExpanded);
  return next;
}

export function expandWatchFixCheckOverride(
  prev: ReadonlyMap<string, boolean>,
  groupId: string,
): ReadonlyMap<string, boolean> {
  if (prev.get(groupId) === true) return prev;
  const next = new Map(prev);
  next.set(groupId, true);
  return next;
}
