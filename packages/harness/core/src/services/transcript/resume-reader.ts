/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  sameTranscriptSnapshot,
  snapshotFromStat,
  matchesTranscriptSnapshot,
} from './snapshot.js';
import { runTranscriptSteps } from './cooperative.js';
import * as fs from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import type { Stats } from 'node:fs';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import { isNodeError } from '../../utils/errors.js';
import { runLogger } from '../../utils/runLogger.js';
import { isTranscriptMessage } from '../../protocol/transcript/entry.js';
import type { CompactMetadata } from '../../protocol/transcript/message.js';
import {
  isCompactBoundary,
  isCommittedCompactBoundary,
  isQueuedCommandAttachment,
  recordCompactCommit,
  shouldSkipPersistedMessage,
  type CompactCommit,
} from './compatibility.js';
import {
  buildResumeIndexSteps,
  buildTranscriptIndexSteps,
  type ResumeTranscriptIndex,
  type TranscriptIndex,
} from './index.js';
import { hasReplacementTarget } from './read-compatibility.js';
import { resolveTranscriptResumeFastRead } from '../../config-service/features/transcriptResumeFastRead.js';
import {
  COMPACT_TAIL_THRESHOLD_BYTES,
  type EntryScanner,
  type ScannedTranscriptLine,
  type TranscriptFileSnapshot,
} from './scanner.js';
import {
  ResumeReadError,
  type ResumeReadAttempt,
} from './resume-read-budget.js';
import type {
  ResumeTranscriptReadOptions,
  ResumeTranscriptResult,
} from './repository.js';

interface Position {
  readonly byteOffset: number;
  readonly byteLength: number;
  readonly order: number;
  readonly line: number;
}

/** 全文件 UUID 去重只保留最后位置和会话，不保留已裁掉正文的图信息。 */
interface MessageDescriptor extends Position {
  readonly sessionId: string;
  /** 首遍只读了行首和行尾，正文未经解码。 */
  readonly skimmed?: boolean;
}

/** 边界按物理记录保存；同 UUID 的不同版本可能具有不同提交状态。 */
interface CompactDescriptor extends Position {
  readonly type: 'system';
  readonly uuid: string;
  readonly sessionId: string;
  readonly parentUuid: string | null;
  readonly preserved: boolean;
  readonly segment?: NonNullable<CompactMetadata['preservedSegment']>;
  /** 物理上紧邻本边界之前、兼容层不会跳过的消息行。 */
  readonly previousUuid?: string;
  readonly requiresActiveLeafCommit?: boolean;
}

interface ReplacementPosition extends Position {
  readonly targets: readonly string[];
}

interface Structure {
  readonly messages: Map<string, MessageDescriptor>;
  /** 出现多次的消息 UUID 及其首个物理位置。 */
  readonly repeated: Map<string, number>;
  /** 兼容层在建图前跳过的消息行。 */
  readonly skipped: Set<string>;
  /** 排队命令附件的空父节点也可能由前一条附件补齐，继而影响下一条根消息。 */
  readonly queued: Set<string>;
  previousUuid?: string;
  readonly compacts: CompactDescriptor[];
  readonly metadata: Position[];
  readonly plainLeaves: Map<string, { first: Position; last: Position }>;
  readonly latestMetadata: Map<string, Position>;
  readonly snapshots: Map<string, Position>;
  readonly replacements: ReplacementPosition[];
  readonly commits: Map<string, CompactCommit>;
  marker?: { readonly leafUuid: string | null };
  mixedSession: boolean;
}

type ProjectResume = (
  index: ResumeTranscriptIndex,
  messageUuids: readonly string[],
  retainedEntries: number,
) => Promise<ResumeTranscriptResult>;

/** Full history boundary for consumers that must inspect every persisted branch. */
export async function readBoundedTranscriptIndex<T>(
  filePath: string,
  attempt: ResumeReadAttempt,
  scanner: EntryScanner,
  project: (index: TranscriptIndex) => Promise<T>,
  committedEnd?: TranscriptFileSnapshot,
): Promise<T | null> {
  attempt.check();
  attempt.resetRetained();
  let handle: FileHandle;
  try {
    handle = await fs.open(filePath, 'r');
  } catch (error) {
    if (isNodeError(error) && error.code === 'ENOENT') return null;
    throw error;
  }
  try {
    const stat = await handle.stat();
    // An in-flight physical append may already have extended the file. Only
    // bytes through the writer's last successful batch survive its rollback.
    const trusted = committedEnd && matchesForkBoundary(committedEnd, stat);
    const snapshot = trusted ? committedEnd : snapshotFromStat(stat);
    const checkSnapshot = trusted ? assertForkSnapshot : assertSnapshot;
    const lines: ScannedTranscriptLine[] = [];
    await scanner.consume(
      filePath,
      (line) => {
        attempt.check();
        if (line.decoded.kind !== 'entry') return;
        attempt.recordRetainedLine(
          line.byteLength + 1,
          !isTranscriptMessage(line.decoded.entry),
        );
        lines.push(line);
      },
      { attempt, handle, snapshot },
    );
    await checkSnapshot(filePath, handle, snapshot);
    const index = await runTranscriptSteps(
      buildTranscriptIndexSteps({
        filePath,
        snapshot,
        startOffset: 0,
        endOffset: snapshot.size,
        lines,
        diagnostics: [],
        bytesRead: snapshot.size,
      }),
      attempt,
    );
    const result = await project(index);
    await yieldToEventLoop();
    attempt.check();
    await checkSnapshot(filePath, handle, snapshot);
    attempt.check();
    return result;
  } finally {
    await handle.close();
  }
}

/**
 * Repository 的内部恢复读取；借用一个 descriptor 和一个 attempt，不结束租约。
 * 读取方式取决于文件里有没有候选起点，与文件大小无关。候选起点是形式上能当读取
 * 起点的压缩边界，不代表那次压缩已经写完。没有时单遍读完并复用解码结果；有时首遍
 * 只记位置，读到文件尾确认读取起点，再补读必要的旧记录和起点之后的尾段。
 */
export async function readBoundedTranscript(
  filePath: string,
  options: ResumeTranscriptReadOptions,
  scanner: EntryScanner,
  project: ProjectResume,
): Promise<ResumeTranscriptResult | null> {
  const { attempt, sessionId } = options;
  attempt.check();
  attempt.resetRetained();
  let handle: FileHandle;
  try {
    handle = await fs.open(filePath, 'r');
  } catch (error) {
    if (isNodeError(error) && error.code === 'ENOENT') return null;
    throw error;
  }
  try {
    const snapshot = snapshotFromStat(await handle.stat());
    const historical =
      options.view === 'historical' || !!options.resumeSessionAt;
    // 关闭时禁用保留段裁剪与正文跳读，仍按候选起点决定是否释放正文。
    const fastRead = await resolveTranscriptResumeFastRead();
    const structure: Structure = {
      messages: new Map(),
      repeated: new Map(),
      skipped: new Set(),
      queued: new Set(),
      compacts: [],
      metadata: [],
      latestMetadata: new Map(),
      plainLeaves: new Map(),
      snapshots: new Map(),
      replacements: [],
      commits: new Map(),
      mixedSession: false,
    };
    const diagnosticCounts = { malformed: 0, unknown: 0, 'invalid-shape': 0 };
    const lines: ScannedTranscriptLine[] = [];
    const retain = (line: ScannedTranscriptLine) => {
      attempt.check();
      if (line.decoded.kind !== 'entry') return;
      attempt.recordRetainedLine(
        line.byteLength + 1,
        !isTranscriptMessage(line.decoded.entry),
      );
      lines.push(line);
    };
    const prunable =
      !historical && snapshot.size > COMPACT_TAIL_THRESHOLD_BYTES;
    // 出现候选起点前保留全部已解码记录；从未压缩的文件直接用它们恢复。
    // 出现之后不再保留正文，读完后按位置补读，解码结果随扫描即时释放。
    let held: ScannedTranscriptLine[] | undefined = historical ? undefined : [];
    // 出现压缩边界前不建位置表。
    let indexed = false;
    const onBoundary = async (boundary: {
      parentUuid: string | null;
      compactMetadata?: CompactMetadata;
    }) => {
      if (!indexed) {
        const earlier = held ?? [];
        for (let i = 0; i < earlier.length; i++) {
          if (i > 0 && i % 256 === 0) {
            await yieldToEventLoop();
            attempt.check();
          }
          collectStructure(structure, earlier[i], sessionId);
        }
        indexed = true;
      }
      // 候选起点只按这一行自身能判断的条件认定，认定后释放旧记录；提交凭据、
      // 活动叶等要到文件尾才能确认，届时若没有确认出读取起点，再从头读取。
      const segment = boundary.compactMetadata?.preservedSegment;
      if (
        boundary.parentUuid === null &&
        (!segment ||
          (fastRead.enabled && Array.isArray(segment.messageUuids))) &&
        !structure.mixedSession
      ) {
        held = undefined;
      }
    };
    await scanner.consume(
      filePath,
      (line): void | Promise<void> => {
        attempt.check();
        if (line.decoded.kind !== 'entry') {
          diagnosticCounts[line.decoded.kind]++;
          return;
        }
        if (historical) {
          retain(line);
          return;
        }
        held?.push(line);
        if (indexed) collectStructure(structure, line, sessionId);
        const entry = line.decoded.entry;
        if (prunable && entry.type === 'system' && isCompactBoundary(entry))
          return onBoundary(entry);
      },
      {
        attempt,
        handle,
        snapshot,
        // 不再保留正文后，用户和助手消息只需要 UUID 和会话归属，不必解码正文。
        skim: {
          wanted: () =>
            fastRead.enabled && !historical && held === undefined,
          take: ({ uuid, sessionId: owner, ...position }) => {
            noteMessage(
              structure,
              uuid,
              { ...position, sessionId: owner, skimmed: true },
              sessionId,
            );
            structure.previousUuid = uuid;
          },
        },
      },
    );
    const willReadPassTwo =
      !historical && !(held !== undefined && !indexed);
    if (willReadPassTwo) {
      await assertDescriptorSnapshot(handle, snapshot);
    }
    let safe = historical
      ? undefined
      : selectSafeBoundary(
          structure,
          snapshot,
          sessionId,
          attempt,
          fastRead.enabled,
        );
    // 重复 UUID 的末次跳读记录必须有效，不能让坏行掩盖此前已落盘的消息。
    if (
      safe &&
      !(await decodeAsMessages(
        [
          ...structure.repeated.keys(),
          ...(safe.preserved
            ? [...safe.preserved, safe.boundary.segment!.anchorUuid]
            : []),
        ],
        structure,
        { filePath, scanner, attempt, handle, snapshot },
      ))
    ) {
      safe = undefined;
    }
    const boundary = safe?.boundary;
    let startOffset = boundary?.byteOffset;
    let start = startOffset ?? 0;
    // 若裁剪正文，必须在释放位置表前取出全文件 UUID，供 writer 去重。边界之后的
    // 消息是否有效以第二遍的完整解码为准。
    let fileUuids =
      startOffset !== undefined
        ? Array.from(structure.messages, ([uuid, message]) => ({
            uuid,
            decodedLater: message.byteOffset >= start,
          }))
        : undefined;
    const selectedUuids = new Set<string>();
    const prefix: Position[] = [];
    if (start > 0) {
      for (const [uuid, message] of structure.messages) {
        attempt.check();
        if (message.byteOffset >= start) {
          selectedUuids.add(uuid);
        }
      }
      // 保留段的原记录写在边界之前；它们的快照和内容替换同样需要补读。
      for (const uuid of safe?.preserved ?? []) {
        attempt.check();
        const { byteOffset, byteLength, order, line } =
          structure.messages.get(uuid)!;
        selectedUuids.add(uuid);
        if (byteOffset < start)
          prefix.push({ byteOffset, byteLength, order, line });
      }
      for (const { first, last } of structure.plainLeaves.values()) {
        attempt.check();
        if (first.byteOffset < start) prefix.push(first);
        // If the last value is in the tail, the tail read already includes it.
        if (last !== first && last.byteOffset < start) prefix.push(last);
      }
      for (const position of structure.metadata) {
        attempt.check();
        if (position.byteOffset < start) prefix.push(position);
      }
      for (const position of structure.latestMetadata.values()) {
        attempt.check();
        if (position.byteOffset < start) prefix.push(position);
      }
      for (const [uuid, position] of structure.snapshots) {
        attempt.check();
        if (selectedUuids.has(uuid) && position.byteOffset < start)
          prefix.push(position);
      }
      for (const position of structure.replacements) {
        attempt.check();
        if (
          position.byteOffset < start &&
          position.targets.some((uuid) => selectedUuids.has(uuid))
        ) {
          prefix.push(position);
        }
      }
      prefix.sort((left, right) => left.byteOffset - right.byteOffset);
    }
    if (!safe?.preserved) {
      structure.messages.clear();
      structure.skipped.clear();
    }
    structure.repeated.clear();
    structure.queued.clear();
    structure.compacts.length = 0;
    structure.metadata.length = 0;
    structure.latestMetadata.clear();
    structure.plainLeaves.clear();
    structure.snapshots.clear();
    structure.replacements.length = 0;
    structure.commits.clear();
    selectedUuids.clear();

    let didReadPassTwo = false;
    if (held && start === 0) {
      // 没有出现候选起点，首遍的解码结果都还在：直接复用。
      // order/line 来自首遍，天然处于全文件域。
      for (const line of held) retain(line);
      held = undefined;
    } else if (!historical) {
      // 正文已经释放：按位置补读边界前的必要记录，再读所选起点之后的全部记录。
      // 没有确认出读取起点时起点为 0，即完整读取。
      didReadPassTwo = true;
      held = undefined;
      await readPrefixPositions(prefix, {
        filePath,
        scanner,
        attempt,
        handle,
        snapshot,
        retain,
      });
      await scanner.consume(
        filePath,
        (line) => {
          // 前缀 commit 与尾段边界必须处于同一全文件 order 域。
          retain({ ...line, order: line.order + (boundary?.order ?? 0) });
        },
        {
          attempt,
          handle,
          snapshot,
          startOffset: start,
        },
      );
    }
    prefix.length = 0;
    if (didReadPassTwo) {
      await assertDescriptorSnapshot(handle, snapshot);
    }
    await yieldToEventLoop();
    attempt.check();
    const buildIndex = () =>
      runTranscriptSteps(
        buildResumeIndexSteps({
          filePath,
          snapshot,
          startOffset: start,
          endOffset: snapshot.size,
          lines,
          diagnostics: [],
          bytesRead: snapshot.size,
        }),
        attempt,
      );
    let index: ResumeTranscriptIndex | undefined = await buildIndex();
    if (safe?.preserved) {
      const parents = selectExternalParents(index, structure, safe.clearedBefore, attempt);
      const independent = parents !== undefined &&
        await decodeAsMessages([...parents], structure, {
          filePath, scanner, attempt, handle, snapshot,
        });
      structure.messages.clear();
      structure.skipped.clear();
      if (!independent) {
        // 先释放局部索引引用，避免全量扫描与尾段正文同时驻留内存。
        index = undefined;
        lines.length = 0;
        attempt.resetRetained();
        startOffset = undefined;
        start = 0;
        fileUuids = undefined;
        await scanner.consume(filePath, retain, { attempt, handle, snapshot });
        await assertSnapshot(filePath, handle, snapshot);
        index = await buildIndex();
      }
    }
    await yieldToEventLoop();
    attempt.check();
    const resolvedIndex = index;
    const result = await project(
      resolvedIndex,
      fileUuids
        ? fileUuids
            .filter(
              ({ uuid, decodedLater }) =>
                !decodedLater || resolvedIndex.messagesByUuid.has(uuid),
            )
            .map(({ uuid }) => uuid)
        : Array.from(resolvedIndex.messagesByUuid.keys()),
      lines.length,
    );
    await yieldToEventLoop();
    attempt.check();
    if (
      result.chain.some(
        (message) => message.sessionId && message.sessionId !== sessionId,
      )
    ) {
      throw new ResumeReadError('unsafe');
    }
    attempt.check();
    await assertSnapshot(filePath, handle, snapshot);
    attempt.check();
    runLogger.debug('[transcript.resume.read]', {
      strategy: startOffset === undefined ? 'bounded-full' : 'compact-tail',
      fileBytes: snapshot.size,
      ...attempt.stats,
      diagnosticCounts,
      fastRead,
    });
    return result;
  } finally {
    await handle.close();
  }
}

function collectStructure(
  structure: Structure,
  line: ScannedTranscriptLine,
  sessionId: string,
): void {
  if (line.decoded.kind !== 'entry') return;
  const entry = line.decoded.entry;
  const position: Position = {
    byteOffset: line.byteOffset,
    byteLength: line.byteLength,
    order: line.order,
    line: line.line,
  };
  if (isTranscriptMessage(entry)) {
    noteMessage(
      structure,
      entry.uuid,
      { ...position, sessionId: entry.sessionId },
      sessionId,
    );
    if (isCompactBoundary(entry)) {
      const segment = entry.compactMetadata?.preservedSegment;
      structure.compacts.push({
        ...position,
        type: 'system',
        uuid: entry.uuid,
        sessionId: entry.sessionId,
        parentUuid: entry.parentUuid,
        preserved: !!segment,
        ...(segment ? { segment } : {}),
        previousUuid: structure.previousUuid,
        requiresActiveLeafCommit: entry.requiresActiveLeafCommit,
      });
    }
    if (shouldSkipPersistedMessage(entry)) {
      structure.skipped.add(entry.uuid);
    } else {
      structure.previousUuid = entry.uuid;
      if (isQueuedCommandAttachment(entry)) structure.queued.add(entry.uuid);
    }
  } else if (entry.type === 'file-history-snapshot') {
    structure.snapshots.set(entry.messageId, position);
  } else if (entry.type === 'content-replacement') {
    const targets: string[] = [];
    for (const replacement of entry.replacements) {
      if (!hasReplacementTarget(replacement)) continue;
      targets.push(replacement.messageUuid);
    }
    structure.replacements.push({ ...position, targets });
  } else if (entry.type === 'active-leaf') {
    if (entry.sessionId === sessionId)
      structure.marker = { leafUuid: entry.leafUuid };
    if (
      entry.explicit ||
      entry.rewound ||
      entry.compactBoundaryUuid !== undefined
    ) {
      structure.metadata.push(position);
      recordCompactCommit(entry, line.order, structure.commits);
    } else {
      // 首条决定 activeLeaves 的迭代顺序，末条决定最终选中值。
      const pair = structure.plainLeaves.get(entry.sessionId);
      if (pair) {
        pair.last = position;
      } else {
        structure.plainLeaves.set(entry.sessionId, {
          first: position,
          last: position,
        });
      }
    }
  } else if (entry.type === 'worktree-state') {
    structure.metadata.push(position);
  } else {
    const key =
      entry.type === 'summary'
        ? `summary:${entry.leafUuid}`
        : `${entry.type}:${entry.sessionId}`;
    structure.latestMetadata.set(key, position);
  }
}

function noteMessage(
  structure: Structure,
  uuid: string,
  message: MessageDescriptor,
  sessionId: string,
): void {
  const earlier = structure.messages.get(uuid);
  if (earlier && !structure.repeated.has(uuid))
    structure.repeated.set(uuid, earlier.byteOffset);
  structure.messages.set(uuid, message);
  if (message.sessionId !== sessionId) structure.mixedSession = true;
}

const PREFIX_COALESCE_GAP_BYTES = 16 * 1024;
const PREFIX_COALESCE_TOTAL_GAP_BUDGET_BYTES = 48 * 1024;
const PREFIX_COALESCE_MAX_SPAN_BYTES = 48 * 1024;
const PREFIX_READ_CONCURRENCY = 8;

interface CoalescedPrefixSpan {
  readonly first: number;
  readonly end: number;
  readonly startOffset: number;
  readonly endOffset: number;
}

function buildPrefixSpans(
  prefix: readonly Position[],
  fileSize: number,
  attempt: ResumeReadAttempt,
): CoalescedPrefixSpan[] {
  const spans: CoalescedPrefixSpan[] = [];
  let usedGapBytes = 0;
  for (let first = 0; first < prefix.length; ) {
    attempt.check();
    const startOffset = prefix[first].byteOffset;
    let endOffset = Math.min(
      fileSize,
      startOffset + prefix[first].byteLength + 1,
    );
    let end = first + 1;
    while (end < prefix.length) {
      attempt.check();
      const nextStart = prefix[end].byteOffset;
      const nextEnd = Math.min(fileSize, nextStart + prefix[end].byteLength + 1);
      const gap = nextStart - endOffset;
      const nextSpanBytes = nextEnd - startOffset;
      // 物理紧邻的保留记录始终合并，不消耗间隙预算。
      if (gap <= 0) {
        endOffset = Math.max(endOffset, nextEnd);
        end++;
        continue;
      }
      if (
        gap <= PREFIX_COALESCE_GAP_BYTES &&
        usedGapBytes + gap <= PREFIX_COALESCE_TOTAL_GAP_BUDGET_BYTES &&
        nextSpanBytes <= PREFIX_COALESCE_MAX_SPAN_BYTES
      ) {
        usedGapBytes += gap;
        endOffset = nextEnd;
        end++;
        continue;
      }
      break;
    }
    spans.push({ first, end, startOffset, endOffset });
    first = end;
  }
  return spans;
}

/**
 * 合并邻近元数据区间并按有界并发调用 `scanner.consume`（底层基于位置读 pread），
 * 仅挑出 `prefix` 中命中的偏移记录并按全文件 order 递增留存，大幅收敛离散元数据的串行读盘轮次。
 */
async function readPrefixPositions(
  prefix: readonly Position[],
  context: {
    filePath: string;
    scanner: EntryScanner;
    attempt: ResumeReadAttempt;
    handle: FileHandle;
    snapshot: TranscriptFileSnapshot;
    retain: (line: ScannedTranscriptLine) => void;
  },
): Promise<void> {
  if (prefix.length === 0) return;
  const { filePath, scanner, attempt, handle, snapshot, retain } = context;
  const spans = buildPrefixSpans(prefix, snapshot.size, attempt);

  for (
    let batchStart = 0;
    batchStart < spans.length;
    batchStart += PREFIX_READ_CONCURRENCY
  ) {
    attempt.check();
    const batch = spans.slice(batchStart, batchStart + PREFIX_READ_CONCURRENCY);
    const batchLines = await Promise.all(
      batch.map(async (span) => {
        const matched: ScannedTranscriptLine[] = [];
        let current = span.first;
        await scanner.consume(
          filePath,
          (line) => {
            while (
              current < span.end &&
              prefix[current].byteOffset < line.byteOffset
            ) {
              current++;
            }
            if (
              current < span.end &&
              prefix[current].byteOffset === line.byteOffset
            ) {
              matched.push({ ...line, ...prefix[current++] });
            }
          },
          {
            attempt,
            handle,
            snapshot,
            startOffset: span.startOffset,
            endOffset: span.endOffset,
          },
        );
        if (matched.length !== span.end - span.first) {
          throw new ResumeReadError('snapshot');
        }
        return matched;
      }),
    );

    for (const spanLines of batchLines) {
      for (const line of spanLines) {
        retain(line);
      }
    }
    await yieldToEventLoop();
    attempt.check();
  }
}

/** 只确认首遍未解码的行；已解码的行在首遍就校验过了。 */
async function decodeAsMessages(
  uuids: readonly string[],
  structure: Structure,
  source: {
    filePath: string;
    scanner: EntryScanner;
    attempt: ResumeReadAttempt;
    handle: FileHandle;
    snapshot: TranscriptFileSnapshot;
  },
): Promise<boolean> {
  const { filePath, scanner, ...read } = source;
  const rows = [...new Set(uuids)]
    .map((uuid) => {
      const row = structure.messages.get(uuid);
      return row?.skimmed ? { uuid, row } : undefined;
    })
    .filter(
      (item): item is { uuid: string; row: MessageDescriptor } =>
        item !== undefined,
    )
    .sort((left, right) => left.row.byteOffset - right.row.byteOffset);
  for (let first = 0; first < rows.length; ) {
    let end = first + 1;
    let endOffset =
      rows[first].row.byteOffset + rows[first].row.byteLength + 1;
    while (end < rows.length && rows[end].row.byteOffset === endOffset) {
      read.attempt.check();
      endOffset += rows[end].row.byteLength + 1;
      end++;
    }
    let current = first;
    let allValid = true;
    await scanner.consume(
      filePath,
      ({ decoded }) => {
        const expected = rows[current++];
        if (
          !expected ||
          decoded.kind !== 'entry' ||
          !isTranscriptMessage(decoded.entry) ||
          decoded.entry.uuid !== expected.uuid
        ) {
          allValid = false;
        }
      },
      {
        ...read,
        startOffset: rows[first].row.byteOffset,
        endOffset: Math.min(read.snapshot.size, endOffset),
      },
    );
    if (!allValid || current !== end) return false;
    first = end;
  }
  return true;
}

function selectSafeBoundary(
  structure: Structure,
  snapshot: TranscriptFileSnapshot,
  sessionId: string,
  attempt: ResumeReadAttempt,
  preservedTail: boolean,
):
  | {
      boundary: CompactDescriptor;
      preserved?: ReadonlySet<string>;
      clearedBefore: number;
    }
  | undefined {
  if (snapshot.size <= COMPACT_TAIL_THRESHOLD_BYTES || structure.mixedSession)
    return undefined;
  let boundary: CompactDescriptor | undefined;
  for (const candidate of structure.compacts) {
    attempt.check();
    if (
      !candidate.preserved &&
      candidate.sessionId === sessionId &&
      isCommittedCompactBoundary(candidate, candidate.order, structure.commits)
    )
      boundary = candidate;
  }
  // 最新边界带保留段时，兼容层只留保留段的原记录和边界之后的内容；此前最近的
  // 已提交普通边界仍会先清空它之前的记录，保留行必须位于其后。
  const latest = structure.compacts.at(-1);
  const clearedBefore = boundary?.byteOffset ?? -1;
  let preserved: ReadonlySet<string> | undefined;
  if (preservedTail && latest?.preserved) {
    preserved = selectPreservedRows(
      structure,
      latest,
      clearedBefore,
    );
    if (!preserved) return undefined;
    boundary = latest;
  }
  // Writer 每次 compact 都写物理根边界（parentUuid=null，旧父节点保存在
  // logicalParentUuid），多次 compact 的会话最新边界同样是根；带父节点的边界
  // 不能当读取起点，退回受限全读。
  if (!boundary || boundary.parentUuid !== null) return undefined;
  const start = boundary.byteOffset;
  for (const candidate of structure.compacts) {
    attempt.check();
    if (
      candidate !== boundary &&
      candidate.byteOffset >= start &&
      candidate.preserved
    )
      return undefined;
  }
  // collectResumeMessages 在普通截点清空旧正文，parent/provider 修复只消费尾段；
  // 不在这里重新证明已经被兼容层裁掉的图，全文件 UUID 种子仍独立保留。
  const leaf = structure.marker?.leafUuid;
  if (leaf) {
    const target = structure.messages.get(leaf);
    if (
      !target ||
      target.sessionId !== sessionId ||
      (target.byteOffset < start && !preserved?.has(leaf))
    )
      return undefined;
  }
  return { boundary, preserved, clearedBefore };
}

/**
 * 按兼容层重连保留段的同一组条件预检；任一条件无法由位置表证明时返回 undefined，
 * 由调用方退回完整读取。
 */
function selectPreservedRows(
  structure: Structure,
  boundary: CompactDescriptor,
  clearedBefore: number,
): ReadonlySet<string> | undefined {
  const segment = boundary.segment;
  const ordered = segment?.messageUuids;
  if (
    !segment ||
    !Array.isArray(ordered) ||
    ordered[0] !== segment.headUuid ||
    ordered.at(-1) !== segment.tailUuid ||
    structure.repeated.has(boundary.uuid)
  )
    return undefined;
  const start = boundary.byteOffset;
  const find = (uuid: unknown) => {
    if (typeof uuid !== 'string' || structure.skipped.has(uuid))
      return undefined;
    const row = structure.messages.get(uuid);
    return row && row.byteOffset > clearedBefore ? row : undefined;
  };
  const anchor = find(segment.anchorUuid);
  if (!anchor || anchor.byteOffset < start) return undefined;
  const preserved = new Set<string>();
  let lastBefore: string | undefined;
  let lastBeforeOffset = -1;
  for (const uuid of ordered) {
    const row = find(uuid);
    if (
      !row ||
      preserved.has(uuid) ||
      uuid === segment.anchorUuid ||
      structure.repeated.has(uuid)
    )
      return undefined;
    preserved.add(uuid);
    if (row.byteOffset < start && row.byteOffset > lastBeforeOffset) {
      lastBefore = uuid;
      lastBeforeOffset = row.byteOffset;
    }
  }
  // 完整读取按 UUID 首次出现的位置裁剪；跨边界重复的记录在两种读取中去留不同。
  for (const [uuid, firstOffset] of structure.repeated) {
    if (firstOffset < start && structure.messages.get(uuid)!.byteOffset >= start)
      return undefined;
  }
  // 即使前驱 UUID 相同，排队附件仍可能依赖被裁掉的旧行修复父节点。
  const before = boundary.previousUuid;
  const isQueued = (uuid: string | undefined) =>
    uuid !== undefined && structure.queued.has(uuid);
  if (isQueued(before) || isQueued(lastBefore)) return undefined;
  if (
    before !== undefined &&
    structure.repeated.has(before) &&
    structure.queued.size > 0
  )
    return undefined;
  return preserved;
}

function selectExternalParents(
  index: ResumeTranscriptIndex,
  structure: Structure,
  clearedBefore: number,
  attempt: ResumeReadAttempt,
): ReadonlySet<string> | undefined {
  const providerIds = new Set<string>();
  for (const message of index.messagesByUuid.values()) {
    attempt.check();
    if (message.type !== 'user' && message.type !== 'assistant') continue;
    const id = 'id' in message.message ? message.message.id : undefined;
    if (typeof id === 'string' && id.length > 0) providerIds.add(id);
  }
  const parents = new Set<string>();
  for (const message of index.messagesByUuid.values()) {
    attempt.check();
    if (shouldSkipPersistedMessage(message)) continue;
    for (const parent of [message.parentUuid, message.logicalParentUuid]) {
      if (!parent) continue;
      const retained = index.messagesByUuid.get(parent);
      if (retained && !shouldSkipPersistedMessage(retained)) continue;
      const original = structure.messages.get(parent);
      // 原 UUID 缺失或与 provider ID 冲突时，裁剪会改变旧父引用的修复结果。
      if (
        !original ||
        original.byteOffset < clearedBefore ||
        structure.skipped.has(parent) ||
        providerIds.has(parent)
      ) return undefined;
      parents.add(parent);
    }
  }
  return parents;
}

async function assertDescriptorSnapshot(
  handle: FileHandle,
  snapshot: TranscriptFileSnapshot,
): Promise<void> {
  if (!sameTranscriptSnapshot(snapshot, await handle.stat())) {
    throw new ResumeReadError('snapshot');
  }
}

async function assertSnapshot(
  filePath: string,
  handle: FileHandle,
  snapshot: TranscriptFileSnapshot,
): Promise<void> {
  await assertDescriptorSnapshot(handle, snapshot);
  if (!(await matchesTranscriptSnapshot(filePath, snapshot))) {
    throw new ResumeReadError('snapshot');
  }
}

function matchesForkBoundary(snapshot: TranscriptFileSnapshot, stat: Stats): boolean {
  return sameTranscriptSnapshot(snapshot, stat) || (
    stat.dev === snapshot.device && stat.ino === snapshot.inode && stat.size > snapshot.size
  );
}

async function assertForkSnapshot(
  filePath: string,
  handle: FileHandle,
  snapshot: TranscriptFileSnapshot,
): Promise<void> {
  function check(stat: Stats): void {
    if (!matchesForkBoundary(snapshot, stat)) {
      throw new ResumeReadError('snapshot');
    }
  }

  check(await handle.stat());
  // Reopen the path to detect replacement while the reader holds the original file.
  let current: FileHandle;
  try {
    current = await fs.open(filePath, 'r');
  } catch (error) {
    if (isNodeError(error) && error.code === 'ENOENT') {
      throw new ResumeReadError('snapshot');
    }
    throw error;
  }
  try {
    check(await current.stat());
  } finally {
    await current.close();
  }
}
