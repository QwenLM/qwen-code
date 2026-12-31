/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import type { BigIntStats } from 'node:fs';
import { lstat, opendir, type FileHandle } from 'node:fs/promises';
import { projectUserTranscriptForDisplay } from '@qwen-code/qwen-code-core/utils/transcript-records.js';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import type { BridgeSessionSummary } from '@qwen-code/acp-bridge/bridgeTypes';
import { isWithinRoot } from '@qwen-code/settings/config/path-comparison.js';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import {
  isTurnResultRecordPayload,
  type ChatRecord,
} from '@qwen-code/qwen-code-core/services/chatRecordingService.js';
import { filterToDialog } from '@qwen-code/qwen-code-core/services/sessionRecap.js';
import {
  openNoFollowWithParentIdentity,
  readRangeAsync,
} from '@qwen-code/qwen-code-core/utils/no-follow-open.js';
import {
  DEFAULT_WORKTREE_ROOT_SEGMENTS,
  parseWorktreeRoot,
} from '@qwen-code/qwen-code-core/utils/worktree-root.js';
import { isValidSessionId } from '../support/config/session-id.js';
import {
  redactHandoffText,
  jsonSerializedByteLength,
} from '../managed-local-fork-extractor.js';
import { listWorkspaceSessionsForResponse } from '../server/session-list.js';
import {
  INVALID_WORKTREE_ROOT_SENTINEL,
  resolveRuntimeWorktreeRootSetting,
} from '../server/worktree-root.js';
import type { WorkspaceRuntime } from '../workspace-registry.js';
import { goalBytes, omission, replyBytes, suspect } from './excerpt.js';

export interface SupervisorSnapshot {
  workspaceId: string;
  sessionId: string;
  version: string;
  parentSessionId?: string;
  state: 'human' | 'busy' | 'waiting' | 'idle' | 'error';
  goal?: string;
  lastReply?: string;
  prSignals: string[];
  incomplete: boolean;
  analysisOnly?: true;
}

const PAGE_SIZE = 100;
export const SUPERVISOR_TAIL_BYTES = 64 * 1024;
export const SUPERVISOR_APPEND_OVERLAP_BYTES = 1;

function edge(text: string, budget: number, tail = false) {
  const chars = Array.from(tail ? text.slice(-budget) : text.slice(0, budget));
  if (tail) chars.reverse();
  let length = 0;
  for (const char of chars) {
    budget -= jsonSerializedByteLength(char) - 2;
    if (budget < 0) break;
    length += char.length;
  }
  return tail ? text.slice(text.length - length) : text.slice(0, length);
}

function excerpt(raw: string, limit: number) {
  const text = redactHandoffText(raw).text.trim();
  const bytes = jsonSerializedByteLength(text);
  if (bytes <= limit) return { text, analysisOnly: bytes > 1024 };
  if (suspect(text)) return { text: '', analysisOnly: true };

  const budget = limit - 2 - 2 * omission.length;
  const side = Math.floor(budget / 3);
  const head = edge(text, side);
  const tail = edge(text, side, true);
  const middle = text.slice(head.length, text.length - tail.length);
  const signal =
    /阻塞|受阻|失败|待确认|需要确认|未完成|待审批|block(?:ed|er|ing)|fail(?:ed|ure|ing)|needs? (?:confirmation|approval)|pending approval|error/i.exec(
      middle,
    );
  if (!signal) {
    const half = Math.floor((budget + omission.length) / 2);
    return {
      text: edge(text, half) + omission + edge(text, half, true),
      analysisOnly: true,
    };
  }
  const before = edge(
    middle.slice(0, signal.index),
    Math.floor(side / 3),
    true,
  );
  const after = edge(
    middle.slice(signal.index),
    side - (jsonSerializedByteLength(before) - 2),
  );
  return {
    text:
      head +
      (before.length < signal.index ? omission : '') +
      before +
      after +
      (signal.index + after.length < middle.length ? omission : '') +
      tail,
    analysisOnly: true,
  };
}

const MAX_SCAN = 16 * 1024 * 1024;
const MAX_RECORD = 4 * 1024 * 1024;

async function* records(
  file: FileHandle,
  size: number,
  previousSize: number,
  signal?: AbortSignal,
) {
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const fragments: Buffer[] = [];
  let length = 0;
  let end = size;
  const floor = Math.max(0, size - MAX_SCAN);
  while (end > floor) {
    // Include the previous newline: an appended turn may stand on its own.
    const start = Math.max(
      floor,
      end - SUPERVISOR_TAIL_BYTES,
      end > previousSize ? previousSize - SUPERVISOR_APPEND_OVERLAP_BYTES : 0,
    );
    const block = Buffer.alloc(end - start);
    if (
      (await readRangeAsync(file, block, block.length, start, signal)) !==
        block.length ||
      (end === size && block.at(-1) !== 10)
    )
      throw new Error('Incomplete transcript');
    let right = block.length;
    while (right > 0) {
      const left = block.lastIndexOf(10, right - 1) + 1;
      length += right - left;
      if (length > MAX_RECORD) throw new Error('Oversized record');
      fragments.push(block.subarray(left, right));
      if (left || !start) {
        if (length) {
          const bytes =
            fragments.length === 1
              ? fragments[0]
              : Buffer.concat(fragments.reverse(), length);
          const line = decoder.decode(bytes);
          if (line.trim()) yield JSON.parse(line) as ChatRecord;
        }
        fragments.length = length = 0;
      }
      right = left - 1;
    }
    end = start;
  }
  if (floor) throw new Error('Supervisor scan limit');
}

function visibleText(record: ChatRecord, evidence: { analysisOnly: boolean }) {
  const message = record.message;
  const user = record.type === 'user';
  if (
    !message ||
    message.role !== (user ? 'user' : 'model') ||
    (record.provenance !== undefined &&
      record.provenance !== (user ? 'real_user' : 'assistant_output'))
  )
    return '';
  const display = user ? projectUserTranscriptForDisplay(record) : undefined;
  const parts =
    display?.displayText !== undefined
      ? [{ text: display.displayText }]
      : (display?.parts ?? message.parts ?? []).filter(
          (part) =>
            !part.partMetadata &&
            !part.functionCall &&
            !part.functionResponse &&
            !part.inlineData &&
            !part.fileData &&
            !part.executableCode &&
            !part.codeExecutionResult,
        );
  // A shorter projection must not authorize a previously clipped prompt.
  if (
    display?.displayText !== undefined ||
    parts.length !== message.parts?.length
  )
    evidence.analysisOnly = true;
  const text =
    filterToDialog([{ role: message.role, parts }])[0]
      ?.parts?.map((part) => part.text)
      .join('') ?? '';
  return /<\/?(?:qwen:|system-reminder)/i.test(text) ? '' : text;
}

function recordCwdMatchesRow(
  recordCwd: string,
  row: BridgeSessionSummary,
  worktreeRoot?: string,
): boolean {
  if (recordCwd === row.workspaceCwd || recordCwd === row.worktree?.path) {
    return true;
  }
  if (!isAbsolute(recordCwd) || resolve(recordCwd) !== recordCwd) {
    return false;
  }
  if (row.worktree) {
    return isWithinRoot(recordCwd, row.worktree.path);
  }
  if (
    worktreeRoot === INVALID_WORKTREE_ROOT_SENTINEL ||
    !isWithinRoot(recordCwd, row.workspaceCwd) ||
    isWithinRoot(
      recordCwd,
      join(row.workspaceCwd, ...DEFAULT_WORKTREE_ROOT_SEGMENTS),
    )
  ) {
    return false;
  }
  let excludedRoot: string;
  try {
    excludedRoot = join(
      row.workspaceCwd,
      ...parseWorktreeRoot(worktreeRoot).segments,
    );
  } catch {
    return false;
  }
  return !isWithinRoot(recordCwd, excludedRoot);
}

async function scan(
  file: FileHandle,
  size: number,
  previousSize: number,
  row: BridgeSessionSummary,
  signal?: AbortSignal,
  worktreeRoot?: string,
) {
  let request: string | undefined;
  let reply: string | undefined;
  let failed: boolean | undefined;
  let terminal: string | undefined;
  let historyPromptId: string | undefined;
  let unfinished = false;
  const long = size > SUPERVISOR_TAIL_BYTES;
  const policy = { analysisOnly: long };
  for await (const record of records(file, size, previousSize, signal)) {
    if (
      record.sessionId !== row.sessionId ||
      !record.cwd ||
      !recordCwdMatchesRow(record.cwd, row, worktreeRoot) ||
      !['system', 'user', 'assistant', 'tool_result'].includes(record.type)
    )
      throw new Error('Unrelated transcript record');
    const result =
      record.subtype === 'turn_result' ? record.systemPayload : undefined;
    if (record.subtype === 'turn_result' && !isTurnResultRecordPayload(result))
      throw new Error('Invalid turn result');
    if (request !== undefined) continue;
    if (
      record.subtype === 'session_clear' ||
      record.subtype === 'rewind' ||
      record.deliveredTurn
    ) {
      request = '';
      reply = '';
    } else if (isTurnResultRecordPayload(result)) {
      failed ??= result.state === 'error';
      if (
        result.state !== 'completed' ||
        result.resultTruncated ||
        terminal !== undefined
      )
        unfinished = true;
      terminal = result.promptId;
      historyPromptId = record.promptId;
    } else if (record.backgroundTurn) {
      continue;
    } else if (record.type === 'tool_result') {
      if (reply === undefined) unfinished = true;
    } else if (
      record.message?.parts?.some((p) => p.functionResponse || p.functionCall)
    ) {
      if (
        record.type === 'user' &&
        record.message.parts.some((p) => !p.functionResponse)
      )
        throw new Error('Ambiguous user record');
      if (record.message.parts.some((p) => p.text)) policy.analysisOnly = true;
      if (reply === undefined) unfinished = true;
    } else if (!record.subtype && record.type === 'user') {
      request = visibleText(record, policy);
      if (
        (historyPromptId &&
          record.promptId &&
          record.promptId !== historyPromptId) ||
        (terminal &&
          record.daemonPromptId &&
          terminal !== record.daemonPromptId)
      )
        reply = '';
      failed ??= false;
    } else if (
      !record.subtype &&
      record.type === 'assistant' &&
      record.message &&
      reply === undefined
    ) {
      reply = visibleText(record, policy);
      failed ??= false;
    }
    if (long && request !== undefined) break;
  }
  return {
    request: excerpt(request ?? '', goalBytes),
    reply: excerpt(request ? (reply ?? '') : '', replyBytes),
    failed: failed ?? false,
    unfinished,
    analysisOnly: policy.analysisOnly,
  };
}

function revision(stat: BigIntStats) {
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');
}

type Evidence = Awaited<ReturnType<typeof scan>> & {
  digest: string;
  identity: string;
  size: number;
};
interface FailedScan {
  digest: string;
  identity: string;
  size: number;
  scanFailed: true;
}
type CachedScan = Evidence | FailedScan;
export type SnapshotCache = Map<string, CachedScan>;

function isFailedScan(scan: CachedScan): scan is FailedScan {
  return 'scanFailed' in scan;
}

async function readTail(
  chats: string,
  row: BridgeSessionSummary,
  previous?: CachedScan,
  signal?: AbortSignal,
  worktreeRoot?: string,
): Promise<CachedScan | undefined> {
  const path = join(chats, `${row.sessionId}.jsonl`);
  try {
    const file = await openNoFollowWithParentIdentity(path, {
      nonBlocking: true,
    });
    try {
      const current = await file.stat({ bigint: true });
      const size = Number(current.size);
      if (
        !current.isFile() ||
        current.nlink !== 1n ||
        !current.ino ||
        !Number.isSafeInteger(size)
      )
        return;
      const identity = JSON.stringify([
        path,
        row.workspaceCwd,
        row.worktree?.path,
        worktreeRoot,
        String(current.dev),
        String(current.ino),
      ]);
      const digest = revision(current);
      const prior = previous?.identity === identity ? previous : undefined;
      let entry: CachedScan;
      if (prior?.digest === digest) {
        entry = prior;
      } else {
        try {
          entry = {
            identity,
            digest,
            size,
            ...(await scan(
              file,
              size,
              prior && !isFailedScan(prior) ? prior.size : 0,
              row,
              signal,
              worktreeRoot,
            )),
          };
        } catch {
          if (signal?.aborted) return;
          const latest = await lstat(path, { bigint: true }).catch(
            () => undefined,
          );
          if (
            !latest ||
            !latest.isFile() ||
            latest.nlink !== 1n ||
            revision(latest) !== digest
          )
            return;
          return { scanFailed: true, identity, digest, size };
        }
      }
      const latest = await lstat(path, { bigint: true });
      if (
        !latest.isFile() ||
        latest.nlink !== 1n ||
        revision(latest) !== digest
      )
        return;
      return entry;
    } finally {
      await file.close();
    }
  } catch {
    // A missing, partial or invalid transcript must not reuse stale dialogue.
    return;
  }
}

function state(
  row: BridgeSessionSummary,
  failed: boolean,
): SupervisorSnapshot['state'] {
  if (
    row.isWaitingForPermission ||
    row.isWaitingForUserQuestion ||
    row.pendingInteractionCount ||
    row.pendingInteractions?.length
  )
    return 'human';
  if (row.hasActivePrompt || row.pendingPromptCount) return 'busy';
  if (row.hasTurnError ?? failed) return 'error';
  if (
    row.hasRunningBackgroundTasks ||
    row.backgroundTurn ||
    row.scheduledTaskPending ||
    row.needsContinuation
  )
    return 'waiting';
  return row.activeWorkState === 'active' ? 'busy' : 'idle';
}

function project(
  workspaceId: string,
  row: BridgeSessionSummary,
  evidence: Evidence | undefined,
  degraded: boolean,
): SupervisorSnapshot {
  const goal = row.goal
    ? excerpt(row.goal.objective, goalBytes)
    : evidence?.request;
  const reply = evidence?.reply;
  const prs = row.prs?.slice(-10) ?? [];
  const prSignals = prs.map((pr) => {
    const a = pr.activity;
    return [
      `#${pr.number}`,
      pr.state,
      pr.role ?? pr.source,
      a?.checks,
      a?.mergeable,
      a?.mergeStateStatus,
      a?.reviewDecision,
      a?.isDraft && 'draft',
      a?.unresolvedReviewThreads && `threads:${a.unresolvedReviewThreads}`,
    ]
      .filter(Boolean)
      .join(' ');
  });
  const data = {
    workspaceId,
    sessionId: row.sessionId,
    ...(row.parentSessionId && isValidSessionId(row.parentSessionId)
      ? { parentSessionId: row.parentSessionId }
      : {}),
    state: state(row, evidence?.failed ?? false),
    ...(goal?.text ? { goal: goal.text } : {}),
    ...(reply?.text ? { lastReply: reply.text } : {}),
    prSignals,
    ...(evidence?.analysisOnly ||
    evidence?.request.analysisOnly ||
    goal?.analysisOnly ||
    reply?.analysisOnly
      ? { analysisOnly: true as const }
      : {}),
    incomplete:
      degraded ||
      !evidence?.request.text ||
      evidence.unfinished ||
      !goal?.text ||
      !reply?.text ||
      row.activeWorkState === 'unknown' ||
      (row.prs?.length ?? 0) > prs.length ||
      prs.some((pr) => !pr.state || (pr.state === 'open' && !pr.activity)),
  };
  const version = createHash('sha256')
    .update(
      JSON.stringify([
        data,
        evidence?.identity,
        evidence?.digest,
        row.goal?.status,
        row.goal?.objective,
        row.hasActivePrompt,
        row.pendingPromptCount,
        row.hasTurnError,
        row.pendingInteractionCount,
        row.scheduledTaskPending,
        row.needsContinuation,
        row.isWaitingForPermission,
        row.isWaitingForUserQuestion,
        row.hasRunningBackgroundTasks,
        row.activeWorkState,
        prs.map((pr) => [
          pr.url,
          pr.activity?.headSha,
          pr.activity?.latestComment?.id,
        ]),
      ]),
    )
    .digest('hex');
  return { ...data, version };
}

export async function readSelectedSnapshot(
  workspaceId: string,
  chats: string,
  row: BridgeSessionSummary,
  cache?: SnapshotCache,
  signal?: AbortSignal,
  worktreeRoot?: string,
): Promise<SupervisorSnapshot> {
  const cached = await readTail(
    chats,
    row,
    cache?.get(row.sessionId),
    signal,
    worktreeRoot,
  );
  const evidence = cached && !isFailedScan(cached) ? cached : undefined;
  if (cache) {
    cache.delete(row.sessionId);
    if (cached) cache.set(row.sessionId, cached);
    if (cache.size > PAGE_SIZE) cache.delete(cache.keys().next().value!);
  }
  return project(workspaceId, row, evidence, false);
}

export function createSupervisorSnapshotCollector(runtime: WorkspaceRuntime) {
  let cache = new Map<string, CachedScan>();
  return async (cursor?: string) => {
    const {
      workspaceId,
      workspaceCwd,
      sessionRuntimeBaseDir: runtimeBaseDir,
      bridge,
      generationGuard,
    } = runtime;
    generationGuard?.assertOpen();
    if (
      !runtime.trusted ||
      !workspaceId ||
      !isAbsolute(workspaceCwd) ||
      !isAbsolute(runtimeBaseDir)
    )
      throw new Error('Expected a trusted workspace runtime');
    const projectDir = new Storage(
      workspaceCwd,
      runtimeBaseDir,
    ).getProjectDir();
    const chats = join(projectDir, 'chats');
    for (const dir of [dirname(projectDir), projectDir, chats]) {
      const stat = await lstat(dir).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error;
      });
      if (!stat) break;
      if (!stat.isDirectory())
        throw new Error('Invalid workspace session directory');
      if (dir !== chats) continue;
      // Catalog enrichment follows sidecar links before returning rows.
      let count = 0;
      for await (const entry of await opendir(chats)) {
        if (++count > 50_000) throw new Error('Session catalog too large');
        if (!entry.isFile() && /\.jsonl?$/i.test(entry.name))
          throw new Error('Unsafe session catalog entry');
      }
    }
    generationGuard?.assertOpen();
    const worktreeRoot = resolveRuntimeWorktreeRootSetting(runtime);
    const page = await listWorkspaceSessionsForResponse(
      bridge,
      workspaceCwd,
      { size: PAGE_SIZE, cursor, archiveState: 'active' },
      {
        runtimeBaseDir,
        worktreeRoot,
        paginateMerged: true,
        allowSidecarWrite: false,
      },
    );
    const snapshots: SupervisorSnapshot[] = [];
    const next = new Map<string, CachedScan>();
    for (const row of page.sessions.slice(0, PAGE_SIZE)) {
      generationGuard?.assertOpen();
      if (
        row.workspaceCwd !== workspaceCwd ||
        row.isArchived ||
        !isValidSessionId(row.sessionId)
      )
        continue;
      const cached = await readTail(
        chats,
        row,
        cache.get(row.sessionId),
        undefined,
        worktreeRoot,
      );
      if (cached) next.set(row.sessionId, cached);
      const evidence = cached && !isFailedScan(cached) ? cached : undefined;
      snapshots.push(
        project(workspaceId, row, evidence, !!page.liveMergeFailed),
      );
    }
    generationGuard?.assertOpen();
    cache = next;
    return {
      snapshots,
      nextCursor: page.nextCursor,
      truncated: !!page.truncated || page.sessions.length > PAGE_SIZE,
    };
  };
}
