/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createSystemMessage,
  createToolResultMessage,
  createUserMessage,
} from '../../protocol/transcript/conversions.js';
import type { AssistantMessage } from '../../protocol/transcript/message.js';
import type {
  Entry,
  TranscriptMessage,
  TranscriptWorktreeSession,
} from '../../protocol/transcript/entry.js';
import { WriterCoordinator } from './append-coordinator.js';
import { nodeTranscriptFileSystem } from './append-channel.js';
import { SessionTranscriptWriter } from './session-writer.js';
import {
  TranscriptRepository,
  createBoundedResumeReadState,
  type ResumeTranscriptResult,
} from './repository.js';
import { readBoundedTranscript } from './resume-reader.js';
import {
  beginResumeRead,
} from './resume-read-budget.js';
import { EntryScanner } from './scanner.js';
import { TranscriptStore } from './store.js';
import { createSessionResumeWriterBinding, type SessionResumeData } from '../sessionResumeData.js';
import {
  installConfigService,
  stopConfigService,
} from '../../config-service/index.js';
import { setConfigHomeDirOverride } from '../../utils/paths.js';

// 隔离日志副作用；scanner、Repository、兼容图和 Writer 均使用真实实现。
vi.mock('../../utils/runLogger.js', () => ({
  runLogger: {
    log: vi.fn(),
    debug: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
  },
}));
vi.mock('../../utils/diagnosticInterceptors.js', () => ({
  emitSessionPhaseFinished: vi.fn(),
}));

const tempDirs: string[] = [];
const sessionId = 'bounded-session';
const cwd = path.resolve(os.tmpdir(), 'bounded-resume-project');

beforeEach(async () => {
  // 读取开关会查用户目录里上次留下的值；测试不读本机的。
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'bounded-resume-home-'));
  tempDirs.push(home);
  setConfigHomeDirOverride(home);
});

afterEach(async () => {
  vi.restoreAllMocks();
  setConfigHomeDirOverride(undefined);
  await stopConfigService();
  await Promise.all(
    tempDirs
      .splice(0)
      .map((dir) => fs.rm(dir, { recursive: true, force: true })),
  );
});

async function tempFile() {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'bounded-resume-'));
  tempDirs.push(directory);
  return path.join(directory, 'session.jsonl');
}

async function append(filePath: string, entries: readonly Entry[]) {
  for (const entry of entries)
    await fs.appendFile(filePath, `${JSON.stringify(entry)}\n`);
}

// These fixtures have finished writing every record before the boundary is captured.
async function committedForkReader(filePath: string, scanner: EntryScanner) {
  const { dev: device, ino: inode, size, mtimeMs, ctimeMs } = await fs.stat(filePath);
  return new TranscriptRepository({
    scanner,
    captureCommittedEnd: async () => ({ device, inode, size, modifiedTimeMs: mtimeMs, changedTimeMs: ctimeMs }),
  });
}

function assistant(uuid: string, text = 'answer'): AssistantMessage {
  return {
    type: 'assistant',
    uuid,
    timestamp: '2026-01-01T00:00:00.000Z',
    message: {
      id: `provider-${uuid}`,
      type: 'message',
      role: 'assistant',
      model: 'test-model',
      stop_reason: 'end_turn',
      stop_sequence: null,
      content: [{ type: 'text', text, citations: null }],
    },
  } as AssistantMessage;
}

/** 真实 Writer 产生断开的 parent、指回旧历史的 logicalParent 和隐式提交。 */
async function ordinaryCompact(
  oldBytes = 1024 * 1024,
  oldCount = 6,
  dependencies = false,
) {
  const filePath = await tempFile();
  const coordinator = new WriterCoordinator({ flushIntervalMs: 0 });
  const writer = new SessionTranscriptWriter({
    channel: await coordinator.acquire(filePath),
    sessionId,
    cwd,
    entrypoint: 'test',
  });
  const boundary = createSystemMessage('compact_boundary', 'compacted');
  const summary = createUserMessage('summary');
  summary.isCompactSummary = true;
  const tail = assistant('tail-answer');
  const worktree: TranscriptWorktreeSession = {
    originalCwd: cwd,
    worktreePath: path.join(cwd, 'checkout'),
    worktreeCwd: path.join(cwd, 'checkout', 'app'),
    worktreeName: 'checkout',
    sessionId,
  };
  try {
    for (let index = 0; index < oldCount; index++) {
      const old = createUserMessage('old prompt');
      old.uuid = `old-${index}`;
      await writer.recordMessages(
        [old, assistant(`old-answer-${index}`, 'x'.repeat(oldBytes))],
        undefined,
        { immediate: true },
      );
    }
    await writer.recordCustomTitle('title');
    await writer.recordAiTitle('ai-title');
    await writer.recordTag('tag');
    await writer.recordWorkspaceDirectories([cwd]);
    await writer.recordRuntimeConfig({ model: 'test-model' });
    if (dependencies) {
      await writer.recordWorktreeState(worktree);
      await writer.recordWorktreeState(null);
      await writer.recordFileHistorySnapshot({
        messageId: summary.uuid,
        snapshot: {
          messageId: summary.uuid,
          timestamp: new Date('2026-01-01'),
          trackedFileBackups: {},
        },
        isSnapshotUpdate: false,
      });
      await writer.recordFileHistorySnapshot({
        messageId: tail.uuid,
        snapshot: {
          messageId: tail.uuid,
          timestamp: new Date('2026-01-01'),
          cwd,
          trackedFileBackups: {},
        },
        isSnapshotUpdate: false,
      });
      await writer.recordContentReplacement([
        {
          messageUuid: tail.uuid,
          blockIndex: 0,
          originalType: 'text',
          stubContent: 'first',
        },
      ]);
    }
    await writer.recordMessages([boundary, summary, tail], undefined, {
      immediate: true,
    });
    if (dependencies) {
      await writer.recordContentReplacement([
        {
          messageUuid: tail.uuid,
          blockIndex: 0,
          originalType: 'text',
          stubContent: 'second',
        },
      ]);
    }
  } finally {
    await writer.close();
    await coordinator.close();
  }
  return { filePath, boundary, summary, tail, worktree };
}

/** 按压缩落盘的顺序写入：保留段的原记录先于边界，提交后再把活动叶选回保留段末尾。 */
async function preservedCompact(continued = true) {
  const filePath = await tempFile();
  const coordinator = new WriterCoordinator({ flushIntervalMs: 0 });
  const writer = new SessionTranscriptWriter({
    channel: await coordinator.acquire(filePath),
    sessionId,
    cwd,
    entrypoint: 'test',
  });
  const kept = [assistant('kept-call'), assistant('kept-answer')];
  const boundary = createSystemMessage('compact_boundary', 'compacted');
  const summary = createUserMessage('summary');
  summary.isCompactSummary = true;
  boundary.compactMetadata = {
    trigger: 'auto',
    preTokens: 1,
    preservedSegment: {
      headUuid: kept[0].uuid,
      anchorUuid: summary.uuid,
      tailUuid: kept[1].uuid,
      messageUuids: kept.map((message) => message.uuid),
    },
  };
  try {
    for (let index = 0; index < 6; index++) {
      const old = createUserMessage('old prompt');
      old.uuid = `old-${index}`;
      await writer.recordMessages(
        [old, assistant(`old-answer-${index}`, 'x'.repeat(1024 * 1024))],
        undefined,
        { immediate: true },
      );
    }
    await writer.recordCustomTitle('title');
    const prompt = createUserMessage('summarized prompt');
    prompt.uuid = 'kept-prompt';
    await writer.recordMessages([prompt, ...kept], undefined, {
      immediate: true,
    });
    await writer.recordFileHistorySnapshot({
      messageId: kept[1].uuid,
      snapshot: {
        messageId: kept[1].uuid,
        timestamp: new Date('2026-01-01'),
        trackedFileBackups: {},
      },
      isSnapshotUpdate: false,
    });
    await writer.recordContentReplacement([
      {
        messageUuid: kept[1].uuid,
        blockIndex: 0,
        originalType: 'text',
        stubContent: 'stub',
      },
    ]);
    await writer.recordMessages([boundary, summary], undefined, {
      immediate: true,
    });
    await writer.recordActiveLeaf(kept[1].uuid, {
      explicit: false,
      durable: true,
    });
    if (continued) {
      await writer.recordMessages([assistant('tail-answer')], undefined, {
        immediate: true,
      });
    }
  } finally {
    await writer.close();
    await coordinator.close();
  }
  return { filePath, boundary, summary };
}

/** ordinaryCompact 之后再走一轮对话和一次已提交的普通压缩；行的布局沿用 writer 写出的原样。 */
async function twoCompactions() {
  const fixture = await ordinaryCompact();
  const rows = (await fs.readFile(fixture.filePath, 'utf8'))
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  const like = (uuid: string) => rows.find((row) => row.uuid === uuid);
  const leaf = (leafUuid: string, extra = {}) => ({
    type: 'active-leaf',
    sessionId,
    leafUuid,
    explicit: false,
    timestamp: 1,
    ...extra,
  });
  await append(fixture.filePath, [
    { ...like('old-0'), uuid: 'prompt-2', parentUuid: fixture.tail.uuid },
    { ...like(fixture.tail.uuid), uuid: 'reply-2', parentUuid: 'prompt-2' },
    leaf('reply-2'),
    { ...like(fixture.boundary.uuid), uuid: 'boundary-2', logicalParentUuid: 'reply-2' },
    { ...like(fixture.summary.uuid), uuid: 'summary-2', parentUuid: 'boundary-2' },
    leaf('summary-2', { compactBoundaryUuid: 'boundary-2' }),
    { ...like(fixture.tail.uuid), uuid: 'tail-2', parentUuid: 'summary-2' },
    leaf('tail-2'),
  ] as Entry[]);
  return fixture;
}

/** 记下首遍没有解码正文、只按字节取了字段的消息。 */
function recordSkimmedRows(): string[] {
  const skimmed: string[] = [];
  const consume = EntryScanner.prototype.consume;
  vi.spyOn(EntryScanner.prototype, 'consume').mockImplementation(function (
    this: EntryScanner,
    file,
    visit,
    options,
  ) {
    const { skim } = options;
    return consume.call(
      this,
      file,
      visit,
      skim
        ? {
            ...options,
            skim: {
              wanted: skim.wanted,
              take: (row) => {
                skimmed.push(row.uuid);
                skim.take(row);
              },
            },
          }
        : options,
    );
  });
  return skimmed;
}

/** 模拟 QCS 下发的开关值。 */
function resumeFastRead(value: boolean) {
  installConfigService({
    start: async () => {},
    stop: async () => {},
    getValue: <T>(key: string) =>
      (key === 'transcript_resume_fast_read' ? value : undefined) as T,
    onValueChange: () => () => {},
    onError: () => () => {},
  });
}

async function read(filePath: string) {
  const attempt = await beginResumeRead();
  try {
    const result = await new TranscriptRepository().readForResume(filePath, {
      sessionId,
      attempt,
    });
    return { result, stats: attempt.stats };
  } finally {
    attempt.finish();
  }
}

async function expectFullParity(
  filePath: string,
) {
  const repository = new TranscriptRepository();
  const full = await repository.resolveSession(filePath, { sessionId });
  expect(full).not.toBeNull();
  const expectedState = repository.createResumeReadState(full!, sessionId);
  const attempt = await beginResumeRead();
  try {
    const bounded = await repository.readForResume(filePath, {
      sessionId,
      attempt,
    });
    expect(bounded).not.toBeNull();
    expect(bounded!.messages).toEqual(full!.messages);
    expect(bounded!.chain).toEqual(full!.chain);
    expect(bounded!.metadata).toEqual(full!.index.metadata);
    expect(bounded!.fileHistorySnapshots).toEqual(full!.fileHistorySnapshots);
    expect(bounded!.contentReplacements).toEqual(full!.contentReplacements);
    expect(bounded!.writerState).toEqual(expectedState.writerState);
    expect(bounded!.worktreeStates).toEqual(expectedState.worktreeStates);
    expect(createBoundedResumeReadState(bounded!)).toEqual({
      ...expectedState,
      attempt,
    });
    expect(bounded).not.toHaveProperty('index');
    return bounded!;
  } finally {
    attempt.finish();
  }
}

describe('bounded transcript resume', () => {
  it('旧元数据异常不阻断 compact-tail，仍只保留小尾段并保留全文件 UUID', async () => {
    const fixture = await ordinaryCompact();
    const original = await fs.readFile(fixture.filePath, 'utf8');
    const prefix = [
      {
        type: 'file-history-snapshot',
        messageId: fixture.tail.uuid,
        isSnapshotUpdate: false,
        snapshot: {},
      },
      {
        type: 'content-replacement',
        sessionId,
        replacements: [
          null,
          {
            messageUuid: fixture.tail.uuid,
            blockIndex: 0,
            originalType: 'text',
            stubContent: 'stub',
          },
        ],
      },
    ].map((entry) => JSON.stringify(entry)).join('\n') + '\n';
    await fs.writeFile(fixture.filePath, prefix + original);
    const { result, stats } = await read(fixture.filePath);
    expect(result?.messages.map((message) => message.uuid)).toContain(
      fixture.tail.uuid,
    );
    expect(result?.writerState.messageUuids).toContain('old-0');
    expect(result?.fileHistorySnapshots).toEqual([]);
    expect(result?.contentReplacements.get(sessionId)).toHaveLength(1);
    expect(stats.retainedBytes).toBeLessThan(64 * 1024);
    expect(await fs.readFile(fixture.filePath, 'utf8')).toBe(prefix + original);
  });

  it.each(['combined bytes', 'nested items', 'small'] as const)(
    'can resume and append after CodeMode and Wait results with %s',
    async (size) => {
      const filePath = await tempFile();
      const coordinator = new WriterCoordinator({ flushIntervalMs: 0 });
      const openWriter = async () =>
        new SessionTranscriptWriter({
          channel: await coordinator.acquire(filePath),
          sessionId,
          cwd,
          entrypoint: 'test',
        });
      const payload =
        size === 'combined bytes'
          ? '界'.repeat(1_400_000)
          : size === 'nested items'
            ? Array(26_000).fill(0)
            : 'detail';
      const calls = [false, true].map((is_error, index) => ({
        name: 'Read',
        callId: 'call-' + index,
        status: is_error ? 'error' : 'completed',
        hostResult: { is_error, content: 'output', tool_use_result: payload },
      }));
      const code = {
        type: 'tool_result' as const,
        tool_use_id: 'script',
        is_error: false,
        content: 'model output',
        toolUseResult: {
          type: 'code_mode',
          callsMode: 'delta',
          rootToolUseId: 'exec',
          calls,
        },
      };
      const other = {
        type: 'tool_result' as const,
        tool_use_id: 'plain',
        content: 'ok',
        is_error: false,
        toolUseResult: { value: 9 },
      };
      const grouped = size === 'nested items';
      const parent = assistant('parent');
      const message = createToolResultMessage(
        grouped ? [code, other] : [code],
        parent.uuid,
      );
      let writer = await openWriter();
      try {
        await writer.recordMessages(
          [createUserMessage('start'), parent, message],
          undefined,
          { immediate: true },
        );
        await writer.close();
        const { result } = await read(filePath);
        const restored = result!.messages.find(
          (item) => item.uuid === message.uuid,
        );
        expect(restored?.type).toBe('user');
        if (restored?.type !== 'user') throw new Error('Missing tool result');
        expect(restored.message.content).toEqual(message.message.content);
        const saved = grouped
          ? (restored.toolUseResult as unknown[])
          : [restored.toolUseResult];
        const savedCalls =
          size === 'small'
            ? calls
            : calls.map((call) => ({
                ...call,
                hostResult: {
                  content: 'Tool output omitted from history.',
                  is_error: call.hostResult.is_error,
                },
              }));
        expect(saved[0]).toEqual({ ...code.toolUseResult, calls: savedCalls });
        if (grouped) expect(saved[1]).toEqual(other.toolUseResult);
        expect(calls[0].hostResult.tool_use_result).toBe(payload);
        writer = await openWriter();
        writer.initializeExistingTranscript(
          result!.writerState.messageUuids,
          result!.writerState.mainParentUuid,
        );
        const next = createUserMessage('continue');
        await writer.recordMessages([next], undefined, { immediate: true });
        const continued = (await read(filePath)).result!;
        expect(continued.chain.at(-1)).toMatchObject({
          uuid: next.uuid,
          parentUuid: message.uuid,
        });
      } finally {
        await writer.close();
        await coordinator.close();
      }
    },
  );

  it('fork 在 flush 后恢复超过原 64 MiB 上限的完整历史', async () => {
    const { filePath, tail } = await ordinaryCompact(1024 ** 2, 65);
    const scanner = new EntryScanner();
    const consume = vi.spyOn(scanner, 'consume');
    const repository = new TranscriptRepository({
      scanner,
      beforeStrongRead: async () => {
        await append(filePath, [
          { type: 'custom-title', sessionId, customTitle: 'flushed title' },
        ]);
      },
    });
    expect((await fs.stat(filePath)).size).toBeGreaterThan(64 * 1024 ** 2);
    const result = await repository.readForFork(filePath, sessionId);
    expect(result?.chain).toHaveLength(133);
    expect(result?.chain[0].uuid).toBe('old-0');
    expect(result?.chain.at(-1)?.uuid).toBe(tail.uuid);
    expect(result?.metadata.customTitles.get(sessionId)).toBe('flushed title');
    expect(consume).toHaveBeenCalled();
    const next = await beginResumeRead({ signal: AbortSignal.timeout(1000) });
    next.finish();
  });

  it('不同会话的恢复与 fork 可同时持有读取名额并读取各自的历史', async () => {
    const sourceA = await ordinaryCompact(32, 2);
    const sourceB = await tempFile();
    const otherId = 'other-session';
    await append(sourceB, [{
      ...assistant('other-message'),
      sessionId: otherId,
      parentUuid: null,
      isSidechain: false,
      cwd,
      userType: 'external',
      version: '1',
    }]);
    const flush = vi.fn(async () => {});
    const attemptA = await beginResumeRead();
    try {
      const [resumed, forked] = await Promise.all([
        new TranscriptRepository().readForResume(sourceA.filePath, {
          sessionId,
          attempt: attemptA,
        }),
        new TranscriptRepository({ beforeStrongRead: flush }).readForFork(
          sourceB,
          otherId,
        ),
      ]);
      expect(resumed?.chain.at(-1)?.uuid).toBe(sourceA.tail.uuid);
      expect(forked?.chain.at(-1)?.uuid).toBe('other-message');
      expect(flush).toHaveBeenCalledWith(sourceB);
    } finally {
      attemptA.finish();
    }
  });

  it('fork 读取期间源会话追加消息时仍返回初始范围内的完整历史', async () => {
    const { filePath, tail } = await ordinaryCompact(32, 2, true);
    const scanner = new EntryScanner();
    const repository = await committedForkReader(filePath, scanner);
    const expected = await repository.resolveSession(filePath, {
      sessionId,
      view: 'historical',
    });
    expect(expected).not.toBeNull();
    const initialSize = (await fs.stat(filePath)).size;
    const next: TranscriptMessage = {
      ...createUserMessage('concurrent input'),
      parentUuid: tail.uuid,
      isSidechain: false,
      sessionId,
      cwd,
      userType: 'external',
      version: '1.0.0',
    };
    const appendMessages = () =>
      append(filePath, [
        next,
        {
          type: 'active-leaf',
          sessionId,
          leafUuid: next.uuid,
          explicit: false,
          timestamp: Date.now(),
        },
      ]);
    const consume = scanner.consume.bind(scanner);
    const scans = vi.spyOn(scanner, 'consume').mockImplementation(async (...args) => {
      const result = await consume(...args);
      await appendMessages();
      return result;
    });

    const result = await repository.readForFork(filePath, sessionId);
    expect(scans).toHaveBeenCalledTimes(1);
    expect(scans.mock.calls[0][2].attempt.stats.bytesRead).toBe(initialSize);
    expect((await fs.stat(filePath)).size).toBeGreaterThan(initialSize);
    expect(result).toEqual({
      chain: expected!.chain,
      metadata: expected!.index.metadata,
      fileHistorySnapshots: expected!.fileHistorySnapshots,
      contentReplacements: expected!.contentReplacements,
    });
  });

  it('fork 源文件不存在时返回 null 而不是空历史', async () => {
    const filePath = await tempFile();
    await expect(
      new TranscriptRepository().readForFork(filePath, sessionId),
    ).resolves.toBeNull();
  });

  it('fork 开始时尚未写完整的消息不会进入侧聊', async () => {
    const { filePath, tail } = await ordinaryCompact(32, 2);
    const scanner = new EntryScanner();
    const repository = await committedForkReader(filePath, scanner);
    const expected = await repository.readForFork(filePath, sessionId);
    const next = {
      ...createUserMessage('正在写入'),
      parentUuid: tail.uuid,
      sessionId,
      isSidechain: false,
      cwd,
      userType: 'external',
      version: '1',
    };
    const record = Buffer.from(JSON.stringify(next) + '\n');
    const split = record.indexOf('正在写入') + 1;
    await fs.appendFile(filePath, record.subarray(0, split));
    const consume = scanner.consume.bind(scanner);
    vi.spyOn(scanner, 'consume').mockImplementationOnce(async (...args) => {
      // 文件大小已经固定，此时父会话补齐半个 UTF-8 字符和剩余的 JSON。
      await fs.appendFile(filePath, record.subarray(split));
      return consume(...args);
    });
    expect(expected?.chain.at(-1)?.uuid).toBe(tail.uuid);
    expect(await repository.readForFork(filePath, sessionId)).toEqual(expected);
    expect(scanner.consume).toHaveBeenCalledTimes(1);
  });

  it('父 writer 的未提交批次已经写到磁盘时，fork 仍读到上个成功批次为止', async () => {
    const { filePath, tail } = await ordinaryCompact(32, 2);
    let failBatch = false;
    let markVisible!: () => void;
    let allowRollback!: () => void;
    const visible = new Promise<void>((resolve) => { markVisible = resolve; });
    const gate = new Promise<void>((resolve) => { allowRollback = resolve; });
    const coordinator = new WriterCoordinator({
      flushIntervalMs: 0,
      fileSystem: {
        ...nodeTranscriptFileSystem,
        realpath: fs.realpath,
        async appendFile(...args) {
          await nodeTranscriptFileSystem.appendFile(...args);
          if (failBatch) {
            markVisible();
            await gate;
            throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
          }
        },
      },
    });
    const store = new TranscriptStore({ coordinator });
    const channel = await coordinator.acquire(filePath);
    const title = (customTitle: string) => ({ type: 'custom-title' as const, sessionId, customTitle });
    let failure: Promise<unknown> | undefined;
    try {
      await channel.append([title('committed')]);
      const committedSize = (await fs.stat(filePath)).size;
      const capture = coordinator.captureCommittedEnd.bind(coordinator);
      vi.spyOn(coordinator, 'captureCommittedEnd').mockImplementationOnce(async (file) => {
        const end = await capture(file);
        // Start the next physical write just after fork's flush, before it opens the file.
        failBatch = true;
        failure = channel.append([title('uncommitted')]).catch((error: unknown) => error);
        await visible;
        return end;
      });
      const fork = await store.repository().readForFork(filePath, sessionId);
      expect((await fs.stat(filePath)).size).toBeGreaterThan(committedSize);
      expect(fork?.chain.at(-1)?.uuid).toBe(tail.uuid);
      expect(fork?.metadata.customTitles.get(sessionId)).toBe('committed');
      allowRollback();
      expect(await failure).toMatchObject({ code: 'ENOSPC' });
      expect((await fs.stat(filePath)).size).toBe(committedSize);
      failBatch = false;
      await channel.append([title('next')]);
      expect((await store.repository().readForFork(filePath, sessionId))?.metadata.customTitles.get(sessionId)).toBe('next');
    } finally {
      allowRollback();
      await failure;
      await channel.release();
      await store.close();
    }
  });

  it('无父 writer 时，跨两个读取块回滚并重写的消息只能返回完整的新版本', async () => {
    const filePath = await tempFile();
    const header = JSON.stringify({ type: 'custom-title', sessionId, customTitle: 'base' }) + '\n';
    const makeMessage = (text: string) => ({
      ...createUserMessage(text.repeat(192 * 1024)), uuid: 'm1',
      sessionId, parentUuid: null, isSidechain: false, cwd, userType: 'external', version: '1',
    });
    const replacement = makeMessage('B');
    await fs.writeFile(filePath, header + JSON.stringify(makeMessage('A')) + '\n');
    const scanner = new EntryScanner({ chunkBytes: 64 * 1024 });
    const consume = scanner.consume.bind(scanner);
    const scans = vi.spyOn(scanner, 'consume').mockImplementationOnce((file, visit, options) =>
      consume(file, async (line) => {
        if (line.order === 0) {
          // The first 64 KiB already contain the beginning of A in the read buffer.
          await fs.truncate(file, Buffer.byteLength(header));
          await fs.appendFile(file, JSON.stringify(replacement) + '\n' + header);
        }
        return visit(line);
      }, options),
    );
    const fork = await new TranscriptRepository({ scanner }).readForFork(filePath, sessionId);
    expect(fork?.chain).toHaveLength(1);
    expect(fork?.chain[0]).toMatchObject({ uuid: 'm1', message: replacement.message });
    expect(scans).toHaveBeenCalledTimes(2);
  });

  it('fork 拒绝路径被替换，即使旧文件已增长且新文件内容完全相同', async () => {
    const { filePath } = await ordinaryCompact(32, 2);
    const scanner = new EntryScanner();
    const repository = await committedForkReader(filePath, scanner);
    const consume = scanner.consume.bind(scanner);
    const scan = vi.spyOn(scanner, 'consume').mockImplementation(async (...args) => {
      const result = await consume(...args);
      await fs.appendFile(filePath, '\n');
      const replacement = filePath + '.replacement';
      await fs.copyFile(filePath, replacement);
      await fs.rename(replacement, filePath);
      return result;
    });
    await expect(
      repository.readForFork(filePath, sessionId),
    ).rejects.toMatchObject({ reason: 'snapshot' });
    expect(scan).toHaveBeenCalledTimes(2);
  });

  it('fork 读取 256 MiB 以上的完整历史仍只读一遍', async () => {
    const { filePath, tail } = await ordinaryCompact(4 * 1024 ** 2, 64);
    const initialSize = (await fs.stat(filePath)).size;
    expect(initialSize).toBeGreaterThan(256 * 1024 ** 2);
    const scanner = new EntryScanner();
    const consume = scanner.consume.bind(scanner);
    const spy = vi.spyOn(scanner, 'consume').mockImplementation(async (...args) => {
      const result = await consume(...args);
      await append(filePath, [{ type: 'custom-title', sessionId, customTitle: 'later' }]);
      return result;
    });
    const repository = await committedForkReader(filePath, scanner);
    const result = await repository.readForFork(filePath, sessionId);
    expect(result?.chain).toHaveLength(131);
    expect(result?.chain[0].uuid).toBe('old-0');
    expect(result?.chain.at(-1)?.uuid).toBe(tail.uuid);
    expect(result?.metadata.customTitles.get(sessionId)).toBe('title');
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls[0][2].attempt.stats.bytesRead).toBe(initialSize);
  }, 30_000);

  it.each(['wrong-selection', 'mixed-ancestry'] as const)(
    'fork 拒绝与源会话不匹配的历史：%s',
    async (scenario) => {
      const { filePath } = await ordinaryCompact(32, 2);
      if (scenario === 'mixed-ancestry') {
        const entries = (await fs.readFile(filePath, 'utf8'))
          .split('\n')
          .filter(Boolean)
          .map((line) => {
            const entry = JSON.parse(line);
            if (entry.uuid === 'old-0') entry.sessionId = 'foreign-session';
            return JSON.stringify(entry);
          });
        await fs.writeFile(filePath, entries.join('\n') + '\n');
      }
      await expect(
        new TranscriptRepository().readForFork(
          filePath,
          scenario === 'wrong-selection' ? 'different-selection' : sessionId,
        ),
      ).rejects.toMatchObject({ reason: 'unsafe' });
    },
  );

  it('resumes and appends to history above 64 MiB without a compact boundary', async () => {
    const filePath = await tempFile();
    const coordinator = new WriterCoordinator({ flushIntervalMs: 0 });
    const writer = new SessionTranscriptWriter({
      channel: await coordinator.acquire(filePath),
      sessionId,
      cwd,
      entrypoint: 'test',
    });
    try {
      for (let i = 0; i < 65; i++) {
        await writer.recordMessages(
          [createUserMessage('x'.repeat(1024 ** 2))],
          undefined,
          { immediate: true },
        );
      }
      const size = (await fs.stat(filePath)).size;
      expect(size).toBeGreaterThan(64 * 1024 ** 2);
      const { result, stats } = await read(filePath);
      const first = result!;
      // 从未压缩的历史不需要位置表，也不需要第二遍。
      expect(stats.bytesRead).toBe(size);
      expect(first.chain).toHaveLength(65);
      expect(first.writerState.messageUuids).toHaveLength(65);
      const tail = createUserMessage('continued');
      await writer.recordMessages([tail], undefined, { immediate: true });
      const second = (await read(filePath)).result!;
      expect(second.chain).toHaveLength(66);
      expect(second.chain.at(-1)).toMatchObject({
        uuid: tail.uuid,
        parentUuid: first.chain.at(-1)!.uuid,
      });
    } finally {
      await writer.close();
      await coordinator.close();
    }
  });

  it('前缀元数据之间的旧正文不被重新读取，保留 compact_boundary 字面值', async () => {
    const { filePath, boundary } = await ordinaryCompact();
    const source = await fs.readFile(filePath, 'utf8');
    const title = source.split('\n').find((line) => line.includes('"custom-title"'))!;
    const metadata = JSON.parse(title);
    metadata.customTitle = 'literal "compact_boundary"';
    // 把标题移到旧正文前，制造两个不相邻的保留范围。
    const moved = JSON.stringify(metadata) + '\n' + source.split('\n').filter((line) => !line || JSON.parse(line).type !== 'custom-title').join('\n');
    await fs.writeFile(filePath, moved);
    const boundaryOffset = Buffer.byteLength(
      moved.slice(0, moved.lastIndexOf('\n', moved.indexOf(boundary.uuid)) + 1),
    );
    const consume = vi.spyOn(EntryScanner.prototype, 'consume');
    const result = await expectFullParity(filePath);
    const [firstPass, ...rereads] = consume.mock.calls.map(([, , options]) => options);
    expect(firstPass.startOffset).toBeUndefined();
    const prefixReads = rereads.filter(({ endOffset }) => endOffset !== undefined);
    expect(prefixReads.length).toBeGreaterThan(1);
    expect(prefixReads[0].endOffset).toBe(Buffer.byteLength(JSON.stringify(metadata)) + 1);
    expect(prefixReads.every(({ startOffset, endOffset }) => endOffset! - startOffset! < 64 * 1024)).toBe(true);
    // 首遍之后只补读边界前的小范围和边界之后的尾段。
    expect(
      rereads
        .filter(({ endOffset }) => endOffset === undefined)
        .map(({ startOffset }) => startOffset),
    ).toEqual([boundaryOffset]);
    expect(result.metadata.customTitles.get(sessionId)).toBe('literal "compact_boundary"');
  });

  it.each(['uncommitted', 'rewind'] as const)(
    '最新边界到文件尾才确认不能用（%s）时，改从上一个可用边界或文件头读取',
    async (scenario) => {
      const fixture = await ordinaryCompact();
      const source = await fs.readFile(fixture.filePath, 'utf8');
      const committedOffset = Buffer.byteLength(
        source.slice(
          0,
          source.lastIndexOf('\n', source.indexOf(fixture.boundary.uuid)) + 1,
        ),
      );
      const full = await new TranscriptRepository().resolveSession(
        fixture.filePath,
        { sessionId },
      );
      await append(fixture.filePath, [
        scenario === 'uncommitted'
          ? ({
              ...full!.chain[0],
              uuid: 'uncommitted-boundary',
              requiresActiveLeafCommit: true,
            } as TranscriptMessage)
          : {
              type: 'active-leaf',
              sessionId,
              leafUuid: 'old-answer-5',
              explicit: true,
              timestamp: 1,
            },
      ]);
      const consume = vi.spyOn(EntryScanner.prototype, 'consume');
      const result = await expectFullParity(fixture.filePath);
      const rereads = consume.mock.calls
        .map(([, , options]) => options)
        .filter(
          ({ startOffset, endOffset }) =>
            startOffset !== undefined && endOffset === undefined,
        );
      // 未提交的边界退回上一个已提交边界；跨边界回退则需要完整历史。
      expect(rereads.map(({ startOffset }) => startOffset)).toEqual([
        scenario === 'uncommitted' ? committedOffset : 0,
      ]);
      expect(
        result.retainedMessageCount < result.writerState.messageUuids.length,
      ).toBe(scenario === 'uncommitted');
    },
  );

  it('出现候选起点后，首遍对用户和助手消息只取 UUID 和会话归属，结果与完整读取一致', async () => {
    const fixture = await twoCompactions();
    const skimmed = recordSkimmedRows();
    const result = await expectFullParity(fixture.filePath);
    expect(result.chain.map((message) => message.uuid)).toEqual([
      'boundary-2',
      'summary-2',
      'tail-2',
    ]);
    // 第一个边界之前的记录还留在内存里，照常解码；之后的消息行不再解码正文。
    expect(skimmed).toEqual([
      fixture.summary.uuid,
      fixture.tail.uuid,
      'prompt-2',
      'reply-2',
      'summary-2',
      'tail-2',
    ]);
    expect(result.writerState.messageUuids).toEqual(
      expect.arrayContaining(['old-0', 'reply-2']),
    );
  });

  it('开关关闭后首遍逐行解码，普通边界的文件仍从边界读取', async () => {
    resumeFastRead(false);
    const fixture = await twoCompactions();
    const skimmed = recordSkimmedRows();
    const result = await expectFullParity(fixture.filePath);
    expect(skimmed).toEqual([]);
    expect(result.chain[0].uuid).toBe('boundary-2');
    expect(result.retainedMessageCount).toBeLessThan(
      result.writerState.messageUuids.length,
    );
  });

  it('开关关闭后保留段边界的文件回到完整读取', async () => {
    resumeFastRead(false);
    const fixture = await preservedCompact();
    const result = await expectFullParity(fixture.filePath);
    expect(result.retainedMessageCount).toBe(
      result.writerState.messageUuids.length,
    );
  });

  it('保留行在首遍未解码、实际又无法解码时回到完整读取', async () => {
    const fixture = await preservedCompact();
    const lines = (await fs.readFile(fixture.filePath, 'utf8'))
      .split('\n')
      .filter(Boolean);
    const rows = lines.map((line) => JSON.parse(line));
    // 在保留行之前放一个已提交的普通边界，保留行因此落在不再解码正文的区间里。
    lines.splice(
      rows.findIndex((row) => row.uuid === 'old-answer-0') + 1,
      0,
      JSON.stringify({
        ...rows.find((row) => row.subtype === 'compact_boundary'),
        uuid: 'earlier-boundary',
        logicalParentUuid: 'old-answer-0',
        compactMetadata: { trigger: 'auto', preTokens: 1 },
        requiresActiveLeafCommit: true,
      }),
      JSON.stringify({
        type: 'active-leaf',
        sessionId,
        leafUuid: 'earlier-boundary',
        explicit: false,
        compactBoundaryUuid: 'earlier-boundary',
        timestamp: 1,
      }),
    );
    const kept = lines.findIndex((line) => line.includes('"uuid":"kept-call"'));
    // 行首和行尾完好，正文少一个引号。
    lines[kept] = lines[kept].replace('"role":"assistant"', '"role":"assistant');
    await fs.writeFile(fixture.filePath, lines.join('\n') + '\n');
    const result = await expectFullParity(fixture.filePath);
    expect(result.retainedMessageCount).toBe(
      result.writerState.messageUuids.length,
    );
  });

  it('保留段边界被同 UUID 的普通消息覆盖时回到完整读取', async () => {
    const fixture = await preservedCompact();
    const override: Entry = {
      ...createUserMessage('override boundary'),
      uuid: fixture.boundary.uuid,
      parentUuid: 'old-answer-0',
      isSidechain: false,
      cwd,
      sessionId,
      userType: 'external',
      version: 'test',
    };
    const activeLeaf: Entry = {
      type: 'active-leaf',
      sessionId,
      leafUuid: fixture.summary.uuid,
      explicit: true,
      timestamp: Date.now(),
    };
    await append(fixture.filePath, [override, activeLeaf]);

    const result = await expectFullParity(fixture.filePath);
    expect(result.retainedMessageCount).toBe(
      result.writerState.messageUuids.length,
    );
    const chainUuids = result.chain.map(({ uuid }) => uuid);
    expect(chainUuids).toContain('old-0');
    expect(chainUuids).toContain('old-answer-0');
    expect(chainUuids).toContain(fixture.boundary.uuid);
    expect(chainUuids).toContain(fixture.summary.uuid);
  });

  it.each(['torn', 'old-0'])('尾段损坏行 %s 不新增去重 UUID，也不抹除已有有效记录', async (uuid) => {
    const fixture = await ordinaryCompact();
    const tail = (await fs.readFile(fixture.filePath, 'utf8'))
      .split('\n')
      .find((line) => line.includes(`"uuid":"${fixture.tail.uuid}"`))!;
    await fs.appendFile(
      fixture.filePath,
      tail
        .replace(fixture.tail.uuid, uuid)
        .replace('"role":"assistant"', '"role":"assistant') + '\n',
    );
    const result = await expectFullParity(fixture.filePath);
    expect(result.writerState.messageUuids).toContain('old-0');
    expect(result.writerState.messageUuids).not.toContain('torn');
  });

  it.each([
    { unknownRows: 1, pruned: false },
    { unknownRows: 96, pruned: true },
  ])(
    'skips unknown and malformed rows and preserves UUIDs (pruned=$pruned)',
    async ({ unknownRows, pruned }) => {
      const { filePath } = await ordinaryCompact(16, 1);
      const original = await fs.readFile(filePath, 'utf8');
      const split = original.indexOf('\n') + 1;
      const unknown = JSON.stringify({
        type: 'extension',
        text: 'x'.repeat(64 * 1024),
      });
      const skipped = (unknown + '\n').repeat(unknownRows) + '{bad\n';
      await fs.writeFile(
        filePath,
        original.slice(0, split) + skipped + original.slice(split),
      );
      const attempt = await beginResumeRead();
      try {
        await readBoundedTranscript(
          filePath,
          { sessionId, attempt },
          new EntryScanner(),
          async (index, messageUuids) => {
            expect(index.messagesByUuid.has('old-0')).toBe(!pruned);
            expect(index.messagesByUuid.has('tail-answer')).toBe(true);
            expect(messageUuids).toContain('old-0');
            return { chain: [] } as unknown as ResumeTranscriptResult;
          },
        );
        // 被跳过的行不会让读取器再扫一遍文件；裁剪时只多读边界前的少量元数据。
        const extra =
          attempt.stats.bytesRead - (await fs.stat(filePath)).size;
        expect(extra).toBeGreaterThanOrEqual(0);
        expect(extra).toBeLessThan(pruned ? 64 * 1024 : 1);
      } finally {
        attempt.finish();
      }
    },
  );

  it('folds ordinary leaf rows and preserves selection order, rewinds and commits', async () => {
    const { filePath } = await ordinaryCompact();
    const leaf = (id: string, time: number, extra = {}) => ({
      type: 'active-leaf',
      sessionId: id,
      explicit: false,
      leafUuid: null,
      timestamp: time,
      ...extra,
    });
    const prefix = [
      leaf('other', 1),
      leaf('third', 2),
      leaf('other', 3),
      leaf('other', 4, { explicit: true }),
      leaf('other', 5, { rewound: true }),
      leaf('other', 6, { compactBoundaryUuid: 'old-boundary' }),
      leaf('other', 7),
    ];
    const original = await fs.readFile(filePath);
    await fs.writeFile(
      filePath,
      Buffer.concat([
        Buffer.from(
          prefix.map((entry) => JSON.stringify(entry) + '\n').join(''),
        ),
        original,
      ]),
    );
    const bounded = await expectFullParity(filePath);
    expect([...bounded.metadata.activeLeaves.keys()]).toEqual([
      'other',
      'third',
      sessionId,
    ]);
    const attempt = await beginResumeRead();
    try {
      await readBoundedTranscript(
        filePath,
        { sessionId, attempt },
        new EntryScanner(),
        async (index) => {
          expect(
            index.entriesInFileOrder.flatMap(({ entry }) =>
              entry.type === 'active-leaf' && entry.sessionId === 'other'
                ? [entry.timestamp]
                : [],
            ),
          ).toEqual([1, 4, 5, 6, 7]);
          return { chain: [] } as unknown as ResumeTranscriptResult;
        },
      );
    } finally {
      attempt.finish();
    }
  });

  it('preserves a historical resume point and reapplies it when Writer snapshot refreshes', async () => {
    const fixture = await ordinaryCompact(16, 2, true);
    const attempt = await beginResumeRead();
    const store = new TranscriptStore();
    try {
      const candidate = await store.repository().readForResume(fixture.filePath, {
        sessionId,
        attempt,
        resumeSessionAt: 'old-answer-0',
      });
      expect(candidate).not.toBeNull();
      expect(attempt.stats.bytesRead).toBe(candidate!.snapshot.size);
      const data: SessionResumeData = {
        sessionId,
        sessionPath: fixture.filePath,
        messages: [...candidate!.messages],
        fileHistorySnapshots: [...candidate!.fileHistorySnapshots],
        directories: [cwd],
        originalCwd: cwd,
        transcriptReadState: createBoundedResumeReadState(candidate!),
        resumeAttempt: attempt,
      };
      expect(data.messages.at(-1)?.uuid).toBe('old-answer-0');
      // 只截断对话；文件回滚仍需要恢复点之后的历史快照。
      expect(
        data.fileHistorySnapshots?.map((snapshot) => snapshot.messageId),
      ).toEqual([fixture.tail.uuid]);
      expect(data.transcriptReadState?.writerState.messageUuids).toContain(fixture.tail.uuid);
      const binding = createSessionResumeWriterBinding(data, cwd)!;
      await append(fixture.filePath, [{ type: 'custom-title', sessionId, customTitle: 'updated' }]);
      const writer = await store.acquireSessionWriter({
        filePath: fixture.filePath, sessionId, cwd, entrypoint: 'test',
        coldResume: { attempt }, resume: binding,
      });
      expect(data.messages.at(-1)?.uuid).toBe('old-answer-0');
      expect(data.transcriptReadState?.writerState.mainParentUuid).toBe('old-answer-0');
      expect(data.customTitle).toBe('updated');
      expect(
        data.fileHistorySnapshots?.map((snapshot) => snapshot.messageId),
      ).toEqual([fixture.tail.uuid]);
      expect(attempt.stats.snapshotRetries).toBe(1);
      const next = createUserMessage('continue selected history');
      next.uuid = 'after-selected-point';
      await writer.recordMessages([next]);
      await writer.flush();
      const index = await store.repository().loadIndex(fixture.filePath);
      expect(index?.messagesByUuid.get(next.uuid)?.parentUuid).toBe('old-answer-0');
      await writer.close();
    } finally {
      attempt.finish();
      await store.close();
    }
  });

  it('真实普通 compact 的 logicalParent 不拒绝快路径，恢复事实与 full 一致', async () => {
    const fixture = await ordinaryCompact(undefined, undefined, true);
    const bounded = await expectFullParity(fixture.filePath);
    expect(bounded.retainedMessageCount).toBeLessThan(
      bounded.writerState.messageUuids.length,
    );
    expect(bounded.chain[0]).toMatchObject({
      uuid: fixture.boundary.uuid,
      parentUuid: null,
      logicalParentUuid: 'old-answer-5',
    });
    expect(bounded.originalCwd).toBe(cwd);
    expect(bounded.metadata.worktreeSessions.get(sessionId)).toBeNull();
    expect(
      bounded.fileHistorySnapshots.map((snapshot) => snapshot.messageId),
    ).toEqual([fixture.tail.uuid]);
    expect(
      bounded.contentReplacements
        .get(sessionId)
        ?.map((replacement) => replacement.stubContent),
    ).toEqual(['first', 'second']);
  });

  it('真实冷恢复 Writer 用全文件 UUID 去重旧消息，新消息接到持久化尾', async () => {
    const fixture = await ordinaryCompact();
    const store = new TranscriptStore();
    const attempt = await beginResumeRead();
    try {
      const result = await store.repository().readForResume(fixture.filePath, {
        sessionId,
        attempt,
      });
      const writer = await store.acquireSessionWriter({
        filePath: fixture.filePath,
        sessionId,
        cwd,
        entrypoint: 'test',
        coldResume: { attempt },
        resume: {
          state: createBoundedResumeReadState(result!),
          onRefresh: () => () => undefined,
        },
      });
      const replay = createUserMessage('replayed old message');
      replay.uuid = 'old-0';
      const next = createUserMessage('continue');
      next.uuid = 'continued-message';
      // Writer 接收消息序列：重放旧 UUID 后附当前链，parent 由该序列决定。
      await writer.recordMessages([replay, ...result!.messages, next], undefined, {
        immediate: true,
      });
      const index = await store.repository().loadIndex(fixture.filePath);
      expect(
        index!.entriesInFileOrder.filter(
          ({ entry }) => 'uuid' in entry && entry.uuid === replay.uuid,
        ),
      ).toHaveLength(1);
      expect(index!.messagesByUuid.get(next.uuid)?.parentUuid).toBe(
        fixture.tail.uuid,
      );
      await writer.close();
    } finally {
      attempt.finish();
      await store.close();
    }
  });

  it('没有 compact 及阈值内普通 compact 保持完整链和 UUID 顺序', async () => {
    const fixture = await ordinaryCompact(32, 2);
    const bounded = await expectFullParity(fixture.filePath);
    expect(bounded.retainedMessageCount).toBe(
      bounded.writerState.messageUuids.length,
    );
    const filePath = await tempFile();
    const message: TranscriptMessage = {
      ...createUserMessage('plain'),
      sessionId,
      parentUuid: null,
      isSidechain: false,
      cwd,
      userType: 'external',
      version: 'test',
    };
    await append(filePath, [message]);
    await expectFullParity(filePath);
  });

  it('旧正文增大而结构和尾段固定时，保留记录的字节数不随历史文本增长', async () => {
    const smaller = await ordinaryCompact(1024 * 1024, 6);
    const larger = await ordinaryCompact(2 * 1024 * 1024, 6);
    const a = await read(smaller.filePath);
    const b = await read(larger.filePath);
    expect(a.result!.retainedMessageCount).toBe(3);
    expect(b.result!.retainedMessageCount).toBe(3);
    expect(a.stats.retainedBytes).toBeLessThan(64 * 1024);
    expect(b.stats.retainedBytes).toBeLessThan(64 * 1024);
    expect(b.stats.retainedBytes).toBe(a.stats.retainedBytes);
    expect(b.stats.bytesRead).toBeGreaterThan(a.stats.bytesRead);
  });

  it.each(['rewind', 'preserved', 'mixed-session'] as const)(
    '%s 无法从压缩边界恢复时回到完整读取，并校验所选链的会话 ID',
    async (scenario) => {
      const fixture = await ordinaryCompact();
      const full = await new TranscriptRepository().resolveSession(
        fixture.filePath,
        { sessionId },
      );
      const entries: Entry[] =
        scenario === 'rewind'
          ? [
              {
                type: 'active-leaf',
                sessionId,
                leafUuid: 'old-answer-5',
                explicit: true,
                timestamp: 1,
              },
            ]
          : scenario === 'preserved'
            ? [
                {
                  ...full!.chain[0],
                  uuid: 'preserved-boundary',
                  compactMetadata: {
                    trigger: 'manual',
                    preTokens: 1,
                    preservedSegment: {
                      headUuid: 'old-0',
                      tailUuid: 'old-answer-5',
                      anchorUuid: fixture.summary.uuid,
                    },
                  },
                } as TranscriptMessage,
              ]
            : [
                {
                  ...full!.chain.at(-1)!,
                  uuid: 'other-session',
                  sessionId: 'other-session',
                },
              ];
      await append(fixture.filePath, entries);
      if (scenario === 'mixed-session') {
        await expect(read(fixture.filePath)).rejects.toMatchObject({ reason: 'unsafe' });
        return;
      }
      const result = await expectFullParity(fixture.filePath);
      expect(result.retainedMessageCount).toBe(result.writerState.messageUuids.length);
    },
  );

  it.each([{ continued: true }, { continued: false }])(
    '保留段边界只读保留行和边界之后的记录 (续聊=$continued)',
    async ({ continued }) => {
      const fixture = await preservedCompact(continued);
      const result = await expectFullParity(fixture.filePath);
      expect(result.chain.map((message) => message.uuid)).toEqual([
        fixture.boundary.uuid,
        fixture.summary.uuid,
        'kept-call',
        'kept-answer',
        ...(continued ? ['tail-answer'] : []),
      ]);
      expect(result.writerState.mainParentUuid).toBe(
        continued ? 'tail-answer' : 'kept-answer',
      );
      // 边界前只载入保留段的两条原记录，全文件 UUID 仍交给 writer 去重。
      expect(result.retainedMessageCount).toBe(continued ? 5 : 4);
      expect(result.writerState.messageUuids).toContain('old-0');
      expect(result.fileHistorySnapshots).toHaveLength(1);
      expect(result.contentReplacements.get(sessionId)).toHaveLength(1);
      const { stats } = await read(fixture.filePath);
      expect(stats.retainedBytes).toBeLessThan(64 * 1024);
    },
  );

  it.each([
    'unknown-row',
    'legacy-segment',
    'repeated-row',
    'anchor-before-boundary',
    'queued-command',
    'chained-queued-commands',
    'preserved-queued-command',
  ] as const)(
    '保留段 %s 无法按位置裁剪时回到完整读取',
    async (scenario) => {
      const fixture = await preservedCompact();
      const lines = (await fs.readFile(fixture.filePath, 'utf8'))
        .split('\n')
        .filter(Boolean);
      const rows = lines.map((line) => JSON.parse(line));
      const at = rows.findIndex((row) => row.subtype === 'compact_boundary');
      const segment = rows[at].compactMetadata.preservedSegment;
      if (scenario === 'unknown-row') {
        segment.messageUuids.splice(1, 0, 'missing-row');
        lines[at] = JSON.stringify(rows[at]);
      } else if (scenario === 'legacy-segment') {
        delete segment.messageUuids;
        lines[at] = JSON.stringify(rows[at]);
      } else if (scenario === 'repeated-row') {
        // 被摘要的旧记录在边界后又出现一次。
        lines.push(lines[rows.findIndex((row) => row.uuid === 'kept-prompt')]);
      } else if (scenario === 'anchor-before-boundary') {
        const anchorAt = rows.findIndex((row) => row.uuid === segment.anchorUuid);
        const [anchor] = lines.splice(anchorAt, 1);
        lines.splice(at, 0, anchor);
      } else {
        const { message: _message, ...shape } = rows.find(
          (row) => row.uuid === 'kept-answer',
        );
        const queued = {
          ...shape,
          type: 'attachment',
          uuid: 'queued',
          attachment: { type: 'queued_command', prompt: 'queued' },
        };
        if (scenario === 'preserved-queued-command') {
          const keptAt = rows.findIndex((row) => row.uuid === 'kept-answer');
          lines.splice(
            keptAt,
            1,
            JSON.stringify({ ...queued, parentUuid: 'kept-prompt' }),
            JSON.stringify({ ...queued, uuid: 'kept-answer', parentUuid: null }),
          );
        } else {
          lines.splice(at, 0, JSON.stringify(queued));
          if (scenario === 'chained-queued-commands') {
            lines.splice(
              at + 1,
              0,
              JSON.stringify({ ...queued, uuid: 'queued-next', parentUuid: null }),
            );
          }
        }
      }
      await fs.writeFile(fixture.filePath, lines.join('\n') + '\n');
      const result = await expectFullParity(fixture.filePath);
      expect(result.retainedMessageCount).toBe(
        result.writerState.messageUuids.length,
      );
    },
  );

  it.each(['shadowed-uuid', 'discarded-provider'] as const)(
    '保留段的 %s 父引用修复依赖旧记录时与完整读取一致',
    async (scenario) => {
      const fixture = await preservedCompact();
      const rows = (await fs.readFile(fixture.filePath, 'utf8'))
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line));
      const old = rows.find((row) => row.uuid === 'old-0');
      const kept = rows.find((row) => row.uuid === 'kept-call');
      const tail = rows.find((row) => row.uuid === 'tail-answer');
      old.message.id = 'legacy-provider';
      if (scenario === 'shadowed-uuid') kept.message.id = old.uuid;
      tail.parentUuid = scenario === 'shadowed-uuid' ? old.uuid : old.message.id;
      for (const [index, row] of rows.entries()) {
        if (typeof row.timestamp === 'string') {
          row.timestamp = new Date(Date.UTC(2026, 0, 1) + index * 100).toISOString();
        }
      }
      await fs.writeFile(fixture.filePath, rows.map((row) => JSON.stringify(row)).join('\n') + '\n');
      const result = await expectFullParity(fixture.filePath);
      expect(result.chain.map((message) => message.uuid)).toEqual([
        fixture.boundary.uuid,
        fixture.summary.uuid,
        'tail-answer',
      ]);
    },
  );

  it.each(['duplicate', 'cross-parent', 'provider-parent'] as const)(
    '%s 的旧正文已被普通 compact 裁掉，尾段复用 full 兼容投影',
    async (scenario) => {
      const fixture = await ordinaryCompact();
      const full = await new TranscriptRepository().resolveSession(
        fixture.filePath,
        { sessionId },
      );
      const tail = full!.chain.at(-1)!;
      const child: TranscriptMessage = scenario === 'duplicate'
        ? { ...tail, uuid: 'old-0' }
        : scenario === 'cross-parent'
          ? { ...tail, uuid: 'cross-parent', parentUuid: 'old-answer-5' }
          : {
              ...tail,
              uuid: 'provider-child',
              parentUuid: `provider-${fixture.tail.uuid}`,
              message: assistant('old-answer-5').message,
            } as TranscriptMessage;
      await append(fixture.filePath, [
        child,
        {
          type: 'active-leaf',
          sessionId,
          leafUuid: child.uuid,
          explicit: true,
          timestamp: 1,
        },
      ]);
      const bounded = await expectFullParity(fixture.filePath);
      expect(bounded.chain.at(-1)?.uuid).toBe(child.uuid);
      expect(bounded.retainedMessageCount).toBeLessThan(
        bounded.writerState.messageUuids.length,
      );
    },
  );

  it('不安全小文件使用受限 full，与旧路径分支语义对拍', async () => {
    const fixture = await ordinaryCompact(32, 2);
    await append(fixture.filePath, [
      {
        type: 'active-leaf',
        sessionId,
        leafUuid: 'old-answer-1',
        explicit: true,
        timestamp: 1,
      },
    ]);
    await expectFullParity(fixture.filePath);
  });

  it('交错 compact 提交按边界 UUID 独立追踪，不能单槽 pending 覆盖', async () => {
    const fixture = await ordinaryCompact();
    const full = await new TranscriptRepository().resolveSession(
      fixture.filePath,
      { sessionId },
    );
    const base = full!.chain[0];
    await append(fixture.filePath, [
      { ...base, uuid: 'committed', logicalParentUuid: fixture.tail.uuid },
      { ...base, uuid: 'uncommitted', logicalParentUuid: 'committed' },
      { ...full!.chain[1], uuid: 'committed-summary', parentUuid: 'committed' },
      {
        type: 'active-leaf',
        sessionId,
        leafUuid: 'committed-summary',
        explicit: false,
        compactBoundaryUuid: 'committed',
        timestamp: 1,
      },
    ]);
    const bounded = await expectFullParity(fixture.filePath);
    expect(bounded.chain[0].uuid).toBe('committed');
    expect(bounded.retainedMessageCount).toBeLessThan(
      bounded.writerState.messageUuids.length,
    );
  });

  it('同 UUID 较早边界已提交、较晚未提交时按物理记录选择截点', async () => {
    const fixture = await ordinaryCompact();
    const full = await new TranscriptRepository().resolveSession(
      fixture.filePath,
      { sessionId },
    );
    const boundary = { ...full!.chain[0], uuid: 'repeated-boundary' };
    const summary = {
      ...full!.chain[1],
      uuid: 'repeated-summary',
      parentUuid: boundary.uuid,
    };
    await append(fixture.filePath, [
      boundary,
      summary,
      {
        type: 'active-leaf',
        sessionId,
        leafUuid: summary.uuid,
        explicit: false,
        compactBoundaryUuid: boundary.uuid,
        timestamp: 1,
      },
      { ...boundary, content: 'later uncommitted boundary' } as TranscriptMessage,
    ]);
    const bounded = await expectFullParity(fixture.filePath);
    expect(bounded.chain[0]).toMatchObject({
      uuid: boundary.uuid,
      content: 'later uncommitted boundary',
    });
    expect(bounded.retainedMessageCount).toBe(2);
  });

  it('截点前的同 UUID 提交不能因尾段 order 重置而提交截点后的边界', async () => {
    const fixture = await ordinaryCompact();
    const repository = new TranscriptRepository();
    const full = await repository.resolveSession(fixture.filePath, { sessionId });
    const boundary = { ...full!.chain[0], uuid: 'pre-cut-boundary' };
    const offset = full!.index.entriesInFileOrder.find(
      ({ entry }) => 'uuid' in entry && entry.uuid === fixture.boundary.uuid,
    )!.byteOffset;
    const content = await fs.readFile(fixture.filePath);
    const records: Entry[] = [
      boundary,
      {
        type: 'active-leaf',
        sessionId,
        leafUuid: boundary.uuid,
        explicit: false,
        compactBoundaryUuid: boundary.uuid,
        timestamp: 1,
      },
    ];
    await fs.writeFile(fixture.filePath, Buffer.concat([
      content.subarray(0, offset),
      Buffer.from(records.map((entry) => `${JSON.stringify(entry)}\n`).join('')),
      content.subarray(offset),
    ]));
    await append(fixture.filePath, [boundary]);
    const bounded = await expectFullParity(fixture.filePath);
    expect(bounded.chain[0].uuid).toBe(fixture.boundary.uuid);
  });

  it('显式空 leaf 保留合法空链但不丢 Writer 全历史 UUID', async () => {
    const fixture = await ordinaryCompact();
    await append(fixture.filePath, [
      {
        type: 'active-leaf',
        sessionId,
        leafUuid: null,
        explicit: true,
        timestamp: 1,
      },
    ]);
    const bounded = await expectFullParity(fixture.filePath);
    expect(bounded.messages).toEqual([]);
    expect(bounded.writerState.mainParentUuid).toBeNull();
    expect(bounded.writerState.messageUuids).toContain('old-0');
  });

  it('未完成 tool_use 被运行态过滤，但 Writer parent 仍来自持久化链', async () => {
    const fixture = await ordinaryCompact();
    const full = await new TranscriptRepository().resolveSession(
      fixture.filePath,
      { sessionId },
    );
    const tool = assistant('pending-tool');
    tool.message.stop_reason = 'tool_use';
    tool.message.content = [
      { type: 'tool_use', id: 'unresolved', name: 'test', input: {} },
    ];
    await append(fixture.filePath, [
      {
        ...full!.chain.at(-1)!,
        ...tool,
        parentUuid: fixture.tail.uuid,
      },
      {
        type: 'active-leaf',
        sessionId,
        leafUuid: tool.uuid,
        explicit: false,
        timestamp: 1,
      },
    ]);
    const bounded = await expectFullParity(fixture.filePath);
    expect(bounded.runtimeTailUuid).toBe(fixture.tail.uuid);
    expect(bounded.writerState.mainParentUuid).toBe(tool.uuid);
  });

  it('尾段内部重复 UUID 保留最后内容和全文件首次插入顺序', async () => {
    const fixture = await ordinaryCompact();
    const full = await new TranscriptRepository().resolveSession(
      fixture.filePath,
      { sessionId },
    );
    await append(fixture.filePath, [
      {
        ...full!.chain.at(-1)!,
        message: assistant(fixture.tail.uuid, 'updated answer').message,
      } as TranscriptMessage,
    ]);
    const bounded = await expectFullParity(fixture.filePath);
    expect(bounded.messages.at(-1)).toMatchObject({
      uuid: fixture.tail.uuid,
      message: {
        content: [{ type: 'text', text: 'updated answer', citations: null }],
      },
    });
    expect(bounded.writerState.messageUuids.at(-1)).toBe(fixture.tail.uuid);
  });

  it('快照最终版本在截点后更新时胜出，不重新选读旧快照', async () => {
    const fixture = await ordinaryCompact(undefined, undefined, true);
    const timestamp = new Date('2026-02-01');
    await append(fixture.filePath, [
      {
        type: 'file-history-snapshot',
        messageId: fixture.tail.uuid,
        isSnapshotUpdate: true,
        snapshot: {
          messageId: fixture.tail.uuid,
          timestamp,
          cwd,
          trackedFileBackups: {
            'file.txt': {
              backupFileName: 'backup',
              version: 2,
              backupTime: timestamp,
            },
          },
        },
      },
    ]);
    const bounded = await expectFullParity(fixture.filePath);
    expect(
      bounded.fileHistorySnapshots[0].trackedFileBackups['file.txt'].version,
    ).toBe(2);
  });

  it('隐式 compact commit 的 session 不匹配时不采用快路径', async () => {
    const fixture = await ordinaryCompact();
    await append(fixture.filePath, [
      {
        type: 'active-leaf',
        sessionId: 'other-session',
        leafUuid: fixture.tail.uuid,
        explicit: false,
        compactBoundaryUuid: fixture.boundary.uuid,
        timestamp: 1,
      },
    ]);
    const result = await expectFullParity(fixture.filePath);
    expect(result.retainedMessageCount).toBe(result.writerState.messageUuids.length);
  });

  it('指定 session 与可投影链不匹配时不会忽略调用方选择', async () => {
    const fixture = await ordinaryCompact(32, 2);
    const attempt = await beginResumeRead();
    try {
      await expect(
        new TranscriptRepository().readForResume(fixture.filePath, {
          sessionId: 'different-selection',
          attempt,
        }),
      ).rejects.toMatchObject({ reason: 'unsafe' });
    } finally {
      attempt.finish();
    }
  });

  it('恢复含大量嵌套内容块的历史', async () => {
    const filePath = await tempFile();
    const messages = 120;
    const blockCount = 147;
    for (let index = 0; index < messages; index++) {
      const content = Array.from({ length: blockCount }, (_, block) => ({
        type: 'text' as const,
        text: `content-${index}-${block}`,
        citations: null,
      }));
      const entry: Entry = {
        ...assistant(`nested-${index}`),
        parentUuid: index === 0 ? null : `nested-${index - 1}`,
        isSidechain: false,
        cwd,
        sessionId,
        userType: 'external',
        version: 'test',
      };
      entry.message.content = content;
      await append(filePath, [entry]);
    }
    const { result } = await read(filePath);
    expect(result!.chain).toHaveLength(messages);
  });

  it('读取中取消不发布迟到结果，名额可用于后续读取', async () => {
    const fixture = await ordinaryCompact(1024, 2);
    const controller = new AbortController();
    const scanner = new EntryScanner({ chunkBytes: 256 });
    const consume = scanner.consume.bind(scanner);
    vi.spyOn(scanner, 'consume').mockImplementation(
      (filePath, visitor, options) =>
        consume(
          filePath,
          async (line) => {
            await visitor(line);
            controller.abort();
          },
          options,
        ),
    );
    const attempt = await beginResumeRead({ signal: controller.signal });
    try {
      await expect(
        new TranscriptRepository({ scanner }).readForResume(fixture.filePath, {
          sessionId,
          attempt,
        }),
      ).rejects.toMatchObject({ reason: 'cancelled' });
    } finally {
      attempt.finish();
    }
    expect((await read(fixture.filePath)).result).not.toBeNull();
  });

  it.each(['once', 'always'] as const)(
    '真实路径替换 %s：一次变化重读成功，持续变化有限拒绝',
    async (scenario) => {
      const fixture = await ordinaryCompact(32, 2);
      const content = await fs.readFile(fixture.filePath);
      const scanner = new EntryScanner();
      const consume = scanner.consume.bind(scanner);
      let replacements = 0;
      vi.spyOn(scanner, 'consume').mockImplementation(
        async (filePath, visitor, options) => {
          const snapshot = await consume(filePath, visitor, options);
          if (scenario === 'always' || replacements === 0) {
            const replacementPath = path.join(
              path.dirname(filePath), 'replacement.jsonl',
            );
            const title: Entry = {
              type: 'custom-title', sessionId, customTitle: 'replacement',
            };
            await fs.writeFile(replacementPath, Buffer.concat([
              content,
              Buffer.from(`${JSON.stringify(title)}\n`),
            ]));
            await fs.rename(replacementPath, filePath);
            replacements++;
          }
          return snapshot;
        },
      );
      const attempt = await beginResumeRead();
      try {
        const reading = new TranscriptRepository({ scanner }).readForResume(
          fixture.filePath,
          { sessionId, attempt },
        );
        if (scenario === 'once') {
          const result = await reading;
          const full = await new TranscriptRepository().resolveSession(
            fixture.filePath, { sessionId },
          );
          expect(result!.messages).toEqual(full!.messages);
          expect(result!.writerState).toEqual(
            new TranscriptRepository().createResumeReadState(full!, sessionId).writerState,
          );
          expect(result!.metadata.customTitles.get(sessionId)).toBe('replacement');
        } else {
          await expect(reading).rejects.toMatchObject({ reason: 'snapshot' });
          expect(replacements).toBe(2);
        }
        expect(attempt.stats.snapshotRetries).toBe(1);
      } finally {
        attempt.finish();
      }
      expect((await read(fixture.filePath)).result).not.toBeNull();
    },
  );

  it('原 descriptor 内容持续变化时也不能混用两个阶段的 snapshot', async () => {
    const fixture = await ordinaryCompact(32, 2);
    const scanner = new EntryScanner();
    const consume = scanner.consume.bind(scanner);
    vi.spyOn(scanner, 'consume').mockImplementation(
      async (filePath, visitor, options) => {
        const snapshot = await consume(filePath, visitor, options);
        await fs.appendFile(filePath, '\n');
        return snapshot;
      },
    );
    const attempt = await beginResumeRead();
    try {
      await expect(
        new TranscriptRepository({ scanner }).readForResume(fixture.filePath, {
          sessionId,
          attempt,
        }),
      ).rejects.toMatchObject({ reason: 'snapshot' });
      expect(attempt.stats.snapshotRetries).toBe(1);
    } finally {
      attempt.finish();
    }
  });

  it('同大小原地改写按 snapshot 失败，不混用两阶段内容', async () => {
    const fixture = await ordinaryCompact(32, 2);
    const scanner = new EntryScanner();
    const consume = scanner.consume.bind(scanner);
    vi.spyOn(scanner, 'consume').mockImplementation(
      async (filePath, visitor, options) => {
        const snapshot = await consume(filePath, visitor, options);
        const original = await fs.readFile(filePath);
        const rewritten = Buffer.from(original);
        const index = rewritten.indexOf(Buffer.from('old-0'));
        expect(index).toBeGreaterThanOrEqual(0);
        rewritten[index] = 'O'.charCodeAt(0);
        await fs.writeFile(filePath, rewritten);
        const future = new Date(Date.now() + 2_000);
        await fs.utimes(filePath, future, future);
        return snapshot;
      },
    );
    const attempt = await beginResumeRead();
    try {
      await expect(
        new TranscriptRepository({ scanner }).readForResume(fixture.filePath, {
          sessionId,
          attempt,
        }),
      ).rejects.toMatchObject({ reason: 'snapshot' });
      expect(attempt.stats.snapshotRetries).toBe(1);
    } finally {
      attempt.finish();
    }
  });

  it('compact boundary 的 parentUuid 非空时禁用尾段快路径', async () => {
    const fixture = await ordinaryCompact(32, 2);
    const lines = (await fs.readFile(fixture.filePath, 'utf8'))
      .split('\n')
      .filter(Boolean);
    const rewritten = lines.map((line) => {
      const entry = JSON.parse(line) as Entry & { parentUuid?: string | null };
      if (entry.type === 'system' && entry.subtype === 'compact_boundary') {
        entry.parentUuid = 'old-answer-0';
      }
      return JSON.stringify(entry);
    });
    await fs.writeFile(fixture.filePath, `${rewritten.join('\n')}\n`);

    const bounded = await expectFullParity(fixture.filePath);
    // 快路径会裁掉截点前正文；退回完整读取时保留条数与全历史种子一致。
    expect(bounded.retainedMessageCount).toBe(
      bounded.writerState.messageUuids.length,
    );
  });

  it('多次 compact 仍以最新物理根边界走尾段快路径', async () => {
    const filePath = await tempFile();
    const coordinator = new WriterCoordinator({ flushIntervalMs: 0 });
    const writer = new SessionTranscriptWriter({
      channel: await coordinator.acquire(filePath),
      sessionId,
      cwd,
      entrypoint: 'test',
    });
    const firstBoundary = createSystemMessage('compact_boundary', 'compacted-1');
    const firstSummary = createUserMessage('summary-1');
    firstSummary.isCompactSummary = true;
    const firstTail = assistant('tail-1');
    const between = createUserMessage('between compactions');
    between.uuid = 'between';
    const betweenAnswer = assistant('between-answer');
    const secondBoundary = createSystemMessage(
      'compact_boundary',
      'compacted-2',
    );
    const secondSummary = createUserMessage('summary-2');
    secondSummary.isCompactSummary = true;
    const secondTail = assistant('tail-2');
    try {
      for (let index = 0; index < 6; index++) {
        const old = createUserMessage('old prompt');
        old.uuid = `old-${index}`;
        await writer.recordMessages(
          [old, assistant(`old-answer-${index}`, 'x'.repeat(1024 * 1024))],
          undefined,
          { immediate: true },
        );
      }
      await writer.recordMessages(
        [firstBoundary, firstSummary, firstTail],
        undefined,
        { immediate: true },
      );
      await writer.recordMessages([between, betweenAnswer], undefined, {
        immediate: true,
      });
      await writer.recordMessages(
        [secondBoundary, secondSummary, secondTail],
        undefined,
        { immediate: true },
      );
    } finally {
      await writer.close();
      await coordinator.close();
    }

    const bounded = await expectFullParity(filePath);
    expect(bounded.chain[0]).toMatchObject({
      uuid: secondBoundary.uuid,
      parentUuid: null,
      logicalParentUuid: betweenAnswer.uuid,
    });
    expect(bounded.retainedMessageCount).toBeLessThan(
      bounded.writerState.messageUuids.length,
    );
    const uuids = bounded.messages.map(({ uuid }) => uuid);
    expect(uuids).toEqual(
      expect.arrayContaining([secondSummary.uuid, secondTail.uuid]),
    );
    expect(uuids).not.toContain(firstTail.uuid);
  });

  it('离散前缀元数据邻近合并补读并收敛快照重复打开，恢复结果与完整读取一致', async () => {
    const filePath = await tempFile();
    const coordinator = new WriterCoordinator({ flushIntervalMs: 0 });
    const writer = new SessionTranscriptWriter({
      channel: await coordinator.acquire(filePath),
      sessionId,
      cwd,
      entrypoint: 'test',
    });
    const boundary = createSystemMessage('compact_boundary', 'compacted');
    const summary = createUserMessage('summary');
    summary.isCompactSummary = true;
    const tail = assistant('tail-answer');

    try {
      // 先写入超过 5 MiB 的历史正文使文件满足 compact-tail 条件。
      for (let index = 0; index < 6; index++) {
        const old = createUserMessage('old prompt');
        old.uuid = `old-${index}`;
        await writer.recordMessages(
          [old, assistant(`old-answer-${index}`, 'x'.repeat(1024 * 1024))],
          undefined,
          { immediate: true },
        );
      }
      // 模拟真实长会话：40 轮小消息之间穿插不同 leafUuid 的 summary 元数据（非物理紧邻）。
      for (let turn = 0; turn < 40; turn++) {
        const msg = createUserMessage(`short turn ${turn}`);
        msg.uuid = `short-turn-${turn}`;
        await writer.recordMessages([msg, assistant(`short-reply-${turn}`, 'ok')], undefined, {
          immediate: true,
        });
        await append(filePath, [
          {
            type: 'summary',
            summary: `turn summary ${turn}`,
            leafUuid: msg.uuid,
          } as Entry,
        ]);
      }
      await writer.recordCustomTitle('coalesced-title');
      await writer.recordMessages([boundary, summary, tail], undefined, {
        immediate: true,
      });
    } finally {
      await writer.close();
      await coordinator.close();
    }

    const full = await new TranscriptRepository().resolveSession(filePath, {
      sessionId,
    });
    expect(full).not.toBeNull();
    const expectedState = new TranscriptRepository().createResumeReadState(
      full!,
      sessionId,
    );

    const consume = vi.spyOn(EntryScanner.prototype, 'consume');
    const attempt = await beginResumeRead();
    try {
      const bounded = await new TranscriptRepository().readForResume(filePath, {
        sessionId,
        attempt,
      });
      expect(bounded).not.toBeNull();
      expect(bounded!.messages).toEqual(full!.messages);
      expect(bounded!.metadata).toEqual(full!.index.metadata);
      expect(bounded!.writerState).toEqual(expectedState.writerState);

      const callOptions = consume.mock.calls.map(([, , options]) => options);
      const [, ...rereads] = callOptions;
      const prefixReads = rereads.filter(
        ({ endOffset }) => endOffset !== undefined,
      );
      // 40+ 条非物理紧邻元数据经 8 KiB 间隙合并后，扫描区间数应显著低于逐条读取。
      expect(prefixReads.length).toBeLessThan(10);
      // 全程两阶段扫描复用同一个已打开的 FileHandle。
      expect(new Set(callOptions.map((opt) => opt.handle)).size).toBe(1);
    } finally {
      attempt.finish();
    }
  });
});
