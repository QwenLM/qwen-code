/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ACPToolCall } from '../../adapters/types';

export const AUTOFIX_PR_TOOL_COMMANDS = [
  'prepare',
  'snapshot',
  'ci-log',
  'push',
  'sync',
  'reply',
  'rerun',
  'round-begin',
  'round-finish',
  'schedule',
  'fix-end',
  'status',
  'cleanup',
  'unattended',
  'attended',
] as const;

export type AutofixPrToolCommand = (typeof AUTOFIX_PR_TOOL_COMMANDS)[number];

const COMMAND_SET: ReadonlySet<string> = new Set(AUTOFIX_PR_TOOL_COMMANDS);

export type AutofixPrRoundAction =
  | 'fix'
  | 'wait'
  | 'stop'
  | 'resync'
  | 'blocked'
  | 'budget'
  | 'skip';

const ROUND_ACTIONS: ReadonlySet<string> = new Set([
  'fix',
  'wait',
  'stop',
  'resync',
  'blocked',
  'budget',
  'skip',
]);

export type AutofixPrRoundFinishPhase =
  | 'done'
  | 'sync'
  | 'push'
  | 'discard'
  | 'reply_failed'
  | 'budget';

const ROUND_FINISH_PHASES: ReadonlySet<string> = new Set([
  'done',
  'sync',
  'push',
  'discard',
  'reply_failed',
  'budget',
]);

export type AutofixPrPushAction = 'resync' | 'stop' | 'budget';

const PUSH_ACTIONS: ReadonlySet<string> = new Set(['resync', 'stop', 'budget']);

export type AutofixPrWatchState =
  | 'needsHuman'
  | 'ended'
  | 'merged'
  | 'closed'
  | 'fixing'
  | 'watching'
  | 'notScheduled'
  | 'missing'
  | 'unreadable';

export type AutofixPrAgentStatus = 'completed' | 'failed' | 'cancelled';

const AGENT_STATUSES: ReadonlySet<string> = new Set([
  'completed',
  'failed',
  'cancelled',
]);

export type AutofixPrResult =
  | {
      kind: 'prepare';
      resumed: boolean;
      tookOver: boolean;
      mode: 'worktree' | 'in_place' | null;
      autonomous: boolean;
    }
  | { kind: 'schedule'; every: number; repliesOff: boolean }
  | {
      kind: 'round-action';
      action: AutofixPrRoundAction;
      eventCount: number | null;
      reason?: string | null;
      autoDiscarded?: boolean;
      dropped?: number | null;
      unpushed?: number | null;
      abandonedFix?: boolean;
      moved?: boolean;
      resyncAttempts?: number;
      syncAction?: 'merge' | null;
      timedOut?: boolean;
    }
  | {
      kind: 'round-finish';
      phase: AutofixPrRoundFinishPhase;
      pushed: boolean;
      adopted: boolean;
      sha: string | null;
      replied: boolean;
      reason: string | null;
      replyErrorCode: string | null;
      replyErrorMessage: string | null;
      discardedChanges: boolean;
      dropped?: number | null;
      reachedMaxPushes?: boolean;
      resolveRetryError?: string | null;
      abandonedFix?: boolean;
      timedOut?: boolean;
    }
  | {
      kind: 'push';
      pushed: boolean;
      adopted?: true;
      action: AutofixPrPushAction | null;
      sha: string | null;
      reason?: string | null;
    }
  | {
      kind: 'sync';
      synced: boolean;
      moved: boolean;
      unpushed: number | null;
      dropped: number | null;
      action: 'merge' | null;
      reason: string | null;
      discardedChanges: boolean;
      abandonedFix?: boolean;
      timedOut?: boolean;
    }
  | {
      kind: 'reply';
      postedCount: number;
      skipped: number;
      resolvedCount: number;
      resolveSkippedCount: number;
    }
  | { kind: 'ci-log'; jobCount: number }
  | {
      kind: 'rerun';
      rerun: boolean;
      deferred: boolean;
      checksCount: number;
      action: 'resync' | null;
      reason: string | null;
    }
  | { kind: 'cleanup'; removed: boolean }
  | {
      kind: 'fix-end';
      agentStatus: AutofixPrAgentStatus | null;
      lostSnapshot: boolean;
    }
  | { kind: 'cancelled' }
  | {
      kind: 'status';
      watchCount: number;
      selected: AutofixPrWatchState | null;
      needsHumanCount: number;
      unreadableCount: number;
    }
  | { kind: 'unattended'; alreadyAllowed: boolean }
  | { kind: 'attended' }
  | { kind: 'error'; code: string | null; message: string | null };

export interface AutofixPrToolView {
  command: AutofixPrToolCommand;
  pr: number | null;
  result: AutofixPrResult | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function getString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined;
}

function getNonNegativeInt(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0
    ? value
    : null;
}

function isAbandonedFix(value: unknown): boolean {
  return value === true || isRecord(value);
}

function getPositiveInt(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value > 0
    ? value
    : null;
}

function firstNonEmptyLine(text: string): string {
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed) return trimmed;
  }
  return '';
}

function getToolText(tool: ACPToolCall): string {
  for (const block of tool.content ?? []) {
    if (block.type === 'content' && block.content?.text) {
      return block.content.text;
    }
  }
  return typeof tool.rawOutput === 'string' ? tool.rawOutput : '';
}

function parseJsonObject(text: string): Record<string, unknown> | undefined {
  const trimmed = text.trim();
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return undefined;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function isCancellationRefusal(
  code: string | null,
  message: string | null,
): boolean {
  const normalizedCode = code?.trim().toLowerCase();
  if (normalizedCode === 'cancelled' || normalizedCode === 'canceled') {
    return true;
  }
  const text = message?.trim();
  return (
    !!text &&
    (text.startsWith('Tool execution was cancelled.') ||
      text.startsWith('User intentionally cancelled this tool call') ||
      text.startsWith(
        'The tool had already completed; its output was discarded.',
      ) ||
      text.startsWith(
        'The tool had already completed, but its output was discarded when the user interrupted',
      ) ||
      text.startsWith(
        'The user interrupted this tool call to send you a message',
      ) ||
      text.startsWith('Tool call was cancelled before execution.') ||
      text.startsWith('Skipped because a permission request was cancelled'))
  );
}

function parseRefusal(text: string): {
  code: string | null;
  message: string | null;
} {
  const line = firstNonEmptyLine(text);
  const match = /^autofix-pr [a-z-]+ refused: (\{.*\})$/.exec(line);
  if (match) {
    const payload = parseJsonObject(match[1] ?? '');
    if (payload) {
      const code = getString(payload['refused']) ?? null;
      const rawMessage =
        typeof payload['message'] === 'string' ? payload['message'] : '';
      return { code, message: firstNonEmptyLine(rawMessage) || null };
    }
  }
  return { code: null, message: line || null };
}

function parsePrepare(
  payload: Record<string, unknown>,
): AutofixPrResult | null {
  const resumed = payload['resumed'];
  if (typeof resumed !== 'boolean') return null;
  const mode = payload['resolvedWorkspaceMode'];
  return {
    kind: 'prepare',
    resumed,
    tookOver: payload['tookOver'] === true,
    mode: mode === 'worktree' || mode === 'in_place' ? mode : null,
    autonomous: payload['autonomous'] === true,
  };
}

function parseSchedule(
  payload: Record<string, unknown>,
): AutofixPrResult | null {
  const every = getPositiveInt(payload['every']);
  if (every === null) return null;
  return {
    kind: 'schedule',
    every,
    repliesOff: payload['reply'] === false,
  };
}

function parseRoundAction(
  payload: Record<string, unknown>,
): AutofixPrResult | null {
  const action = getString(payload['action']);
  if (!action || !ROUND_ACTIONS.has(action)) return null;
  const eventCount =
    getNonNegativeInt(payload['eventCount']) ??
    (Array.isArray(payload['events'])
      ? payload['events'].length
      : getNonNegativeInt(payload['events']));
  const reason = getString(payload['reason']);
  const dropped = getNonNegativeInt(payload['dropped']);
  const unpushed = getNonNegativeInt(payload['unpushed']);
  const resyncAttempts = getNonNegativeInt(payload['resyncAttempts']);
  const syncAction = getString(payload['syncAction']);
  return {
    kind: 'round-action',
    action: action as AutofixPrRoundAction,
    eventCount,
    ...(reason ? { reason } : {}),
    ...(payload['autoDiscarded'] === true ? { autoDiscarded: true } : {}),
    ...(dropped !== null ? { dropped } : {}),
    ...(unpushed !== null ? { unpushed } : {}),
    ...(isAbandonedFix(payload['abandonedFix']) ? { abandonedFix: true } : {}),
    ...(payload['moved'] === true ? { moved: true } : {}),
    ...(resyncAttempts !== null && resyncAttempts > 1
      ? { resyncAttempts }
      : {}),
    ...(syncAction === 'merge' ? { syncAction: 'merge' as const } : {}),
    ...(payload['timedOut'] === true ? { timedOut: true } : {}),
  };
}

function parseRoundFinish(
  payload: Record<string, unknown>,
): AutofixPrResult | null {
  const phase = getString(payload['phase']);
  if (!phase || !ROUND_FINISH_PHASES.has(phase)) return null;
  const pushed = payload['pushed'];
  const replied = payload['replied'];
  if (typeof pushed !== 'boolean' || typeof replied !== 'boolean') return null;
  let replyErrorCode: string | null = null;
  let replyErrorMessage: string | null = null;
  if (phase === 'reply_failed') {
    const replyError = isRecord(payload['replyError'])
      ? payload['replyError']
      : undefined;
    replyErrorCode = getString(replyError?.['refused']) ?? null;
    const rawMessage = getString(replyError?.['message']) ?? '';
    replyErrorMessage = firstNonEmptyLine(rawMessage) || null;
  }
  const sync = isRecord(payload['sync']) ? payload['sync'] : undefined;
  const dropped = sync ? getNonNegativeInt(sync['dropped']) : null;
  const resolveRetryError = getString(payload['resolveRetryError']);
  return {
    kind: 'round-finish',
    phase: phase as AutofixPrRoundFinishPhase,
    pushed,
    adopted: payload['adopted'] === true,
    sha: getString(payload['sha']) ?? null,
    replied,
    reason: getString(payload['reason']) ?? null,
    replyErrorCode,
    replyErrorMessage,
    discardedChanges: sync?.['discardedChanges'] === true,
    ...(dropped !== null ? { dropped } : {}),
    ...(payload['reachedMaxPushes'] === true ? { reachedMaxPushes: true } : {}),
    ...(resolveRetryError ? { resolveRetryError } : {}),
    ...(sync && isAbandonedFix(sync['abandonedFix'])
      ? { abandonedFix: true }
      : {}),
    ...(sync?.['timedOut'] === true ? { timedOut: true } : {}),
  };
}

function parsePush(payload: Record<string, unknown>): AutofixPrResult | null {
  const pushed = payload['pushed'];
  if (typeof pushed !== 'boolean') return null;
  const action = getString(payload['action']);
  if (action !== undefined && !PUSH_ACTIONS.has(action)) return null;
  const reason = getString(payload['reason']);
  return {
    kind: 'push',
    pushed,
    ...(payload['adopted'] === true ? { adopted: true as const } : {}),
    action: (action as AutofixPrPushAction | undefined) ?? null,
    sha: getString(payload['sha']) ?? null,
    ...(reason ? { reason } : {}),
  };
}

function parseSync(payload: Record<string, unknown>): AutofixPrResult | null {
  const synced = payload['synced'];
  if (typeof synced !== 'boolean') return null;
  const action = getString(payload['action']);
  if (action !== undefined && action !== 'merge') return null;
  return {
    kind: 'sync',
    synced,
    moved: payload['moved'] === true,
    unpushed: getNonNegativeInt(payload['unpushed']),
    dropped: getNonNegativeInt(payload['dropped']),
    action: action === 'merge' ? 'merge' : null,
    reason: getString(payload['reason']) ?? null,
    discardedChanges: payload['discardedChanges'] === true,
    ...(isAbandonedFix(payload['abandonedFix']) ? { abandonedFix: true } : {}),
    ...(payload['timedOut'] === true ? { timedOut: true } : {}),
  };
}

function parseReply(payload: Record<string, unknown>): AutofixPrResult | null {
  if (!Array.isArray(payload['posted'])) return null;
  return {
    kind: 'reply',
    postedCount: payload['posted'].length,
    skipped: getNonNegativeInt(payload['skipped']) ?? 0,
    resolvedCount: Array.isArray(payload['resolvedThreads'])
      ? payload['resolvedThreads'].length
      : 0,
    resolveSkippedCount: Array.isArray(payload['resolveSkipped'])
      ? payload['resolveSkipped'].length
      : 0,
  };
}

function parseCiLog(payload: Record<string, unknown>): AutofixPrResult | null {
  if (!Array.isArray(payload['jobs'])) return null;
  return { kind: 'ci-log', jobCount: payload['jobs'].length };
}

function parseRerun(payload: Record<string, unknown>): AutofixPrResult | null {
  const rerun = payload['rerun'];
  if (typeof rerun !== 'boolean') return null;
  const action = getString(payload['action']);
  if (action !== undefined && action !== 'resync') return null;
  return {
    kind: 'rerun',
    rerun,
    deferred: payload['deferred'] === true,
    checksCount: Array.isArray(payload['checks'])
      ? payload['checks'].length
      : 0,
    action: action === 'resync' ? 'resync' : null,
    reason: getString(payload['reason']) ?? null,
  };
}

function parseCleanup(
  payload: Record<string, unknown>,
): AutofixPrResult | null {
  const removed = payload['removed'];
  if (typeof removed !== 'boolean') return null;
  return { kind: 'cleanup', removed };
}

function parseFixEnd(payload: Record<string, unknown>): AutofixPrResult | null {
  const attempt = getString(payload['attempt']);
  if (payload['lostSnapshot'] === true) {
    return attempt
      ? { kind: 'fix-end', agentStatus: null, lostSnapshot: true }
      : null;
  }
  const brief = getString(payload['brief']);
  const agent = isRecord(payload['agent']) ? payload['agent'] : undefined;
  if (!attempt && !brief && !agent) return null;
  const status = getString(agent?.['status']);
  return {
    kind: 'fix-end',
    agentStatus:
      status && AGENT_STATUSES.has(status)
        ? (status as AutofixPrAgentStatus)
        : null,
    lostSnapshot: false,
  };
}

function parseStatus(
  payload: Record<string, unknown>,
  pr: number | null,
): AutofixPrResult | null {
  const watches = payload['watches'];
  if (!Array.isArray(watches)) return null;
  const unreadable = Array.isArray(payload['unreadable'])
    ? payload['unreadable']
    : [];
  let selected: AutofixPrWatchState | null = null;
  let needsHumanCount = 0;
  if (pr === null) {
    needsHumanCount = watches.reduce((count, item) => {
      if (!isRecord(item) || !Array.isArray(item['needsHuman'])) return count;
      return count + item['needsHuman'].length;
    }, 0);
  }
  if (pr !== null) {
    const entry = watches.find(
      (item) => isRecord(item) && getPositiveInt(item['pr']) === pr,
    );
    const unreadableMatch = unreadable.some(
      (item) => isRecord(item) && getPositiveInt(item['pr']) === pr,
    );
    if (isRecord(entry)) {
      const needsHuman = Array.isArray(entry['needsHuman'])
        ? entry['needsHuman'].length
        : 0;
      const ended = isRecord(entry['ended']);
      const stopped = getString(entry['stopped']);
      const fix = isRecord(entry['fix']) ? entry['fix'] : undefined;
      const watch = entry['watch'];
      if (needsHuman > 0) {
        selected = 'needsHuman';
        needsHumanCount = needsHuman;
      } else if (ended) {
        selected = 'ended';
      } else if (stopped === 'merged') {
        selected = 'merged';
      } else if (stopped === 'closed') {
        selected = 'closed';
      } else if (fix?.['fresh'] === true) {
        selected = 'fixing';
      } else if (watch !== null && watch !== undefined) {
        selected = 'watching';
      } else {
        selected = 'notScheduled';
      }
    } else if (unreadableMatch) {
      selected = 'unreadable';
    } else {
      selected = 'missing';
    }
  }
  return {
    kind: 'status',
    watchCount: watches.length,
    selected,
    needsHumanCount,
    unreadableCount: unreadable.length,
  };
}

function parseResultForCommand(
  command: AutofixPrToolCommand,
  payload: Record<string, unknown>,
  pr: number | null,
): AutofixPrResult | null {
  switch (command) {
    case 'prepare':
      return parsePrepare(payload);
    case 'schedule':
      return parseSchedule(payload);
    case 'round-begin':
    case 'snapshot':
      return parseRoundAction(payload);
    case 'round-finish':
      return parseRoundFinish(payload);
    case 'push':
      return parsePush(payload);
    case 'sync':
      return parseSync(payload);
    case 'reply':
      return parseReply(payload);
    case 'ci-log':
      return parseCiLog(payload);
    case 'rerun':
      return parseRerun(payload);
    case 'cleanup':
      return parseCleanup(payload);
    case 'fix-end':
      return parseFixEnd(payload);
    case 'status':
      return parseStatus(payload, pr);
    case 'unattended':
    case 'attended':
      return null;
  }
}

function parseNativeCommandResult(
  command: 'unattended' | 'attended',
  text: string,
): AutofixPrResult | null {
  const trimmed = text.trim();
  if (command === 'attended') {
    return /^The fix agent of PR #\d+ asks before its commands\b/.test(trimmed)
      ? { kind: 'attended' }
      : null;
  }
  if (trimmed.startsWith('Nothing recorded:')) {
    return { kind: 'unattended', alreadyAllowed: true };
  }
  return /^The fix agent of PR #\d+ runs its commands without asking\b/.test(
    trimmed,
  )
    ? { kind: 'unattended', alreadyAllowed: false }
    : null;
}

export function getAutofixPrToolView(
  tool: ACPToolCall,
): AutofixPrToolView | undefined {
  if (tool.toolName.toLowerCase() !== 'autofix_pr') return undefined;
  if (!isRecord(tool.args)) return undefined;
  const command = getString(tool.args['command']);
  if (!command || !COMMAND_SET.has(command)) return undefined;
  const knownCommand = command as AutofixPrToolCommand;
  const pr = getPositiveInt(tool.args['pr']);
  const text = getToolText(tool);

  if (tool.wasCancelled === true) {
    return { command: knownCommand, pr, result: { kind: 'cancelled' } };
  }
  if (tool.status === 'failed') {
    const refusal = parseRefusal(text);
    if (isCancellationRefusal(refusal.code, refusal.message)) {
      return { command: knownCommand, pr, result: { kind: 'cancelled' } };
    }
    return {
      command: knownCommand,
      pr,
      result: { kind: 'error', ...refusal },
    };
  }
  if (tool.status !== 'completed') {
    return { command: knownCommand, pr, result: null };
  }
  if (knownCommand === 'unattended' || knownCommand === 'attended') {
    return {
      command: knownCommand,
      pr,
      result: parseNativeCommandResult(knownCommand, text),
    };
  }
  const payload = parseJsonObject(text);
  if (!payload) return { command: knownCommand, pr, result: null };
  return {
    command: knownCommand,
    pr,
    result: parseResultForCommand(knownCommand, payload, pr),
  };
}
