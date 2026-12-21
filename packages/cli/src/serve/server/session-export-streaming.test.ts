/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { SessionTranscriptTooLargeError } from '@qwen-code/qwen-code-core/services/session-transcript-reader.js';
import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import { resolveSessionScanner } from '@qwen-code/qwen-code-core/services/session-scanner.js';
import {
  iterateJsonChunks,
  iterateJsonlChunks,
  iterateMarkdownChunks,
  toJson,
  toJsonl,
  toMarkdown,
  type ExportSessionData,
} from '@qwen-code/serve/support/ui/utils/export/index.js';
import {
  ARCHIVED_EXPORT_MAX_TRANSCRIPT_BYTES,
  exportSessionTranscript,
  writeSessionExportBody,
  type SessionExportFormat,
  type SessionExportResult,
} from './session-export.js';

const hasRustBinary = resolveSessionScanner() !== undefined;
const describeWithBinary = hasRustBinary ? describe : describe.skip;

function extractHtmlDocument(html: string): Record<string, unknown> {
  const match = html.match(
    /<script[^>]*id="transcript-document"[^>]*>([\s\S]*?)<\/script>/,
  );
  expect(match).not.toBeNull();
  const parsed = JSON.parse(match![1]!) as Record<string, unknown>;
  const metadata = parsed['metadata'] as Record<string, unknown> | undefined;
  if (metadata && typeof metadata['exportedAt'] === 'string') {
    metadata['exportedAt'] = '<NORMALIZED>';
  }
  return parsed;
}

function normalizeJsonValue(value: unknown): unknown {
  if (!value || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(normalizeJsonValue);
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (key === 'exportTime' && typeof entry === 'string') {
      out[key] = '<NORMALIZED>';
    } else if (
      key === 'toolCall' &&
      entry &&
      typeof entry === 'object' &&
      !Array.isArray(entry)
    ) {
      const copy = { ...(entry as Record<string, unknown>) };
      if (typeof copy['timestamp'] === 'number') {
        copy['timestamp'] = 0;
      }
      out[key] = copy;
    } else {
      out[key] = normalizeJsonValue(entry);
    }
  }
  return out;
}

function writeRealisticTranscript(
  runtimeBaseDir: string,
  workspaceCwd: string,
  sessionId: string,
  archiveState: 'active' | 'archived' = 'active',
  extraTailLine?: string,
): string {
  const storage = new Storage(workspaceCwd, runtimeBaseDir);
  const dir =
    archiveState === 'archived'
      ? path.join(storage.getProjectDir(), 'chats', 'archive')
      : path.join(storage.getProjectDir(), 'chats');
  fs.mkdirSync(dir, { recursive: true });
  const filePath = path.join(dir, `${sessionId}.jsonl`);
  const records = [
    // Index 0 droppable internal system record (retains cwd & gitBranch for metadata)
    JSON.stringify({
      uuid: 'r0',
      parentUuid: null,
      sessionId,
      timestamp: '2026-12-09T00:00:00.000Z',
      type: 'system',
      subtype: 'session_source',
      cwd: workspaceCwd,
      gitBranch: 'feat/export-stream',
      version: '0.29.6',
      provenance: 'internal',
      systemPayload: { sourceType: 'default' },
    }),
    JSON.stringify({
      uuid: 'r1',
      parentUuid: 'r0',
      sessionId,
      timestamp: '2026-12-09T00:00:01.000Z',
      type: 'user',
      cwd: workspaceCwd,
      gitBranch: 'feat/export-stream',
      message: {
        role: 'user',
        parts: [{ text: 'Edit src/app.ts\u2028with line sep\u2029done' }],
      },
    }),
    // Off-chain abandoned branch
    JSON.stringify({
      uuid: 'rewound-1',
      parentUuid: 'r1',
      sessionId,
      timestamp: '2026-12-09T00:00:02.000Z',
      type: 'assistant',
      model: 'qwen-abandoned',
      message: { role: 'model', parts: [{ text: 'discarded branch' }] },
    }),
    // Heavy internal system records on active chain (must be dropped and counted)
    JSON.stringify({
      uuid: 'sys-attr',
      parentUuid: 'r1',
      sessionId,
      timestamp: '2026-12-09T00:00:03.000Z',
      type: 'system',
      subtype: 'attribution_snapshot',
      systemPayload: { blob: 'x'.repeat(4096) },
    }),
    JSON.stringify({
      uuid: 'sys-tel',
      parentUuid: 'sys-attr',
      sessionId,
      timestamp: '2026-12-09T00:00:04.000Z',
      type: 'system',
      subtype: 'ui_telemetry',
      systemPayload: { uiEvent: { 'event.name': 'api_response' } },
    }),
    JSON.stringify({
      uuid: 'sys-fhs',
      parentUuid: 'sys-tel',
      sessionId,
      timestamp: '2026-12-09T00:00:05.000Z',
      type: 'system',
      subtype: 'file_history_snapshot',
      systemPayload: { files: [] },
    }),
    // Visible notification system record
    JSON.stringify({
      uuid: 'sys-notif',
      parentUuid: 'sys-fhs',
      sessionId,
      timestamp: '2026-12-09T00:00:06.000Z',
      type: 'system',
      subtype: 'notification',
      systemPayload: { displayText: 'Background build finished.' },
    }),
    // Assistant with tool call + usageMetadata + contextWindowSize
    JSON.stringify({
      uuid: 'r2',
      parentUuid: 'sys-notif',
      sessionId,
      timestamp: '2026-12-09T00:00:07.000Z',
      type: 'assistant',
      cwd: workspaceCwd,
      gitBranch: 'feat/export-stream',
      model: 'qwen3-coder',
      contextWindowSize: 128000,
      usageMetadata: {
        promptTokenCount: 1000,
        candidatesTokenCount: 250,
        totalTokenCount: 1250,
      },
      message: {
        role: 'model',
        parts: [
          { thought: true, text: 'Planning the edit.' },
          { text: 'Updating the file now.' },
          {
            functionCall: {
              id: 'call-1',
              name: 'edit',
              args: { file_path: path.join(workspaceCwd, 'src/app.ts') },
            },
          },
        ],
      },
    }),
    // Tool result with diffStat & artifacts
    JSON.stringify({
      uuid: 'r3',
      parentUuid: 'r2',
      sessionId,
      timestamp: '2026-12-09T00:00:08.000Z',
      type: 'tool_result',
      toolCallResult: {
        callId: 'call-1',
        resultDisplay: {
          fileName: 'app.ts',
          originalContent: 'old\n',
          newContent: 'new1\nnew2\n',
          diffStat: { model_added_lines: 2, model_removed_lines: 1 },
        },
        artifacts: [{ id: 'a1', path: 'src/app.ts' }],
      },
      message: {
        role: 'user',
        parts: [
          {
            functionResponse: {
              id: 'call-1',
              name: 'edit',
              response: { output: 'Edited src/app.ts' },
            },
          },
        ],
      },
    }),
    // Final assistant answer
    JSON.stringify({
      uuid: 'r4',
      parentUuid: 'r3',
      sessionId,
      timestamp: '2026-12-09T00:00:09.000Z',
      type: 'assistant',
      model: 'qwen3-coder',
      contextWindowSize: 128000,
      usageMetadata: {
        promptTokenCount: 1400,
        candidatesTokenCount: 100,
        totalTokenCount: 1500,
      },
      message: { role: 'model', parts: [{ text: 'All done.' }] },
    }),
    // Trailing non-conversation side artifact (must not become leaf)
    JSON.stringify({
      uuid: 'side-art',
      parentUuid: 'r4',
      sessionId,
      timestamp: '2026-12-09T00:00:10.000Z',
      type: 'system',
      subtype: 'session_artifact_event',
      systemPayload: { op: 'add' },
    }),
  ];
  if (extraTailLine !== undefined) {
    records.push(extraTailLine);
  }
  fs.writeFileSync(filePath, records.join('\n') + '\n', 'utf8');
  return filePath;
}

describe('chunked export formatters parity', () => {
  const sampleData: ExportSessionData = {
    sessionId: '550e8400-e29b-41d4-a716-446655440000',
    startTime: '2026-12-09T00:00:00.000Z',
    messages: [
      {
        uuid: 'm1',
        sessionId: '550e8400-e29b-41d4-a716-446655440000',
        timestamp: '2026-12-09T00:00:01.000Z',
        type: 'user',
        message: { role: 'user', parts: [{ text: 'hello\nworld' }] },
      },
      {
        uuid: 'm2',
        sessionId: '550e8400-e29b-41d4-a716-446655440000',
        timestamp: '2026-12-09T00:00:02.000Z',
        type: 'assistant',
        message: {
          role: 'assistant',
          parts: [{ text: 'reply\n```ts\n1\n```' }],
        },
      },
      {
        uuid: 'm3',
        sessionId: '550e8400-e29b-41d4-a716-446655440000',
        timestamp: '2026-12-09T00:00:03.000Z',
        type: 'system',
        message: {
          role: 'system',
          parts: [{ text: 'note line 1\nnote line 2' }],
        },
      },
    ],
    metadata: {
      sessionId: '550e8400-e29b-41d4-a716-446655440000',
      startTime: '2026-12-09T00:00:00.000Z',
      exportTime: '2026-12-09T00:01:00.000Z',
      cwd: '/repo/demo',
      gitBranch: 'main',
      model: 'qwen3-coder',
      channel: 'daemon',
      promptCount: 1,
      totalTokens: 1500,
      contextWindowSize: 128000,
      contextUsagePercent: 1.2,
      filesWritten: 1,
      linesAdded: 2,
      linesRemoved: 1,
      uniqueFiles: ['/repo/demo/src/app.ts'],
    },
  };

  it('matches toMarkdown, toJson, and toJsonl byte-for-byte with and without messages/metadata', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-09T00:01:00.000Z'));
    try {
      const variants: ExportSessionData[] = [
        sampleData,
        { ...sampleData, messages: [] },
        {
          sessionId: sampleData.sessionId,
          startTime: sampleData.startTime,
          messages: sampleData.messages,
        },
        {
          sessionId: sampleData.sessionId,
          startTime: sampleData.startTime,
          messages: [],
        },
      ];
      for (const variant of variants) {
        expect(Array.from(iterateMarkdownChunks(variant)).join('')).toBe(
          toMarkdown(variant),
        );
        expect(Array.from(iterateJsonChunks(variant)).join('')).toBe(
          toJson(variant),
        );
        expect(Array.from(iterateJsonlChunks(variant)).join('')).toBe(
          toJsonl(variant),
        );
      }
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('writeSessionExportBody', () => {
  it('respects backpressure on drain and stops early on client disconnect', async () => {
    const res = new EventEmitter() as EventEmitter & {
      destroyed: boolean;
      writableEnded: boolean;
      writes: string[];
      send: ReturnType<typeof vi.fn>;
      write: ReturnType<typeof vi.fn>;
      end: ReturnType<typeof vi.fn>;
    };
    res.destroyed = false;
    res.writableEnded = false;
    res.writes = [];
    res.send = vi.fn();
    res.write = vi.fn((chunk: string) => {
      res.writes.push(chunk);
      return res.writes.length !== 1; // apply backpressure on first chunk
    });
    res.end = vi.fn(() => {
      res.writableEnded = true;
    });

    const result: SessionExportResult = {
      format: 'md',
      filename: 'export.md',
      mimeType: 'text/markdown; charset=utf-8',
      content: '',
      streamChunks: () => ['chunk-1', 'chunk-2', 'chunk-3'],
    };

    const writePromise = writeSessionExportBody(res, result);
    await Promise.resolve();
    expect(res.writes).toEqual(['chunk-1']);
    res.emit('drain');
    await writePromise;
    expect(res.writes).toEqual(['chunk-1', 'chunk-2', 'chunk-3']);
    expect(res.end).toHaveBeenCalledTimes(1);
    expect(res.send).not.toHaveBeenCalled();

    // Client disconnect stops streaming before remaining chunks
    res.writes = [];
    res.destroyed = false;
    res.writableEnded = false;
    res.end.mockClear();
    res.write.mockImplementation((chunk: string) => {
      res.writes.push(chunk);
      res.destroyed = true;
      return true;
    });
    await writeSessionExportBody(res, result);
    expect(res.writes).toEqual(['chunk-1']);
    expect(res.end).not.toHaveBeenCalled();
  });

  it('falls back to res.send(content) when streamChunks is not provided', async () => {
    const res = {
      send: vi.fn(),
      write: vi.fn(() => true),
      end: vi.fn(),
      once: vi.fn(),
    };
    await writeSessionExportBody(res, {
      format: 'json',
      filename: 'export.json',
      mimeType: 'application/json; charset=utf-8',
      content: '{"ok":true}',
    });
    expect(res.send).toHaveBeenCalledWith('{"ok":true}');
    expect(res.write).not.toHaveBeenCalled();
  });

  it('destroys cleanly without throwing when a socket error happens after headers are sent', async () => {
    const res = new EventEmitter() as EventEmitter & {
      destroyed: boolean;
      writableEnded: boolean;
      headersSent: boolean;
      send: ReturnType<typeof vi.fn>;
      write: ReturnType<typeof vi.fn>;
      end: ReturnType<typeof vi.fn>;
      destroy: ReturnType<typeof vi.fn>;
    };
    res.destroyed = false;
    res.writableEnded = false;
    res.headersSent = false;
    res.send = vi.fn();
    res.write = vi.fn(() => {
      res.headersSent = true;
      return false;
    });
    res.end = vi.fn();
    res.destroy = vi.fn(() => {
      res.destroyed = true;
    });

    const p = writeSessionExportBody(res, {
      format: 'md',
      filename: 'export.md',
      mimeType: 'text/markdown; charset=utf-8',
      content: '',
      streamChunks: () => ['chunk-1', 'chunk-2'],
    });
    await Promise.resolve();
    res.emit('error', new Error('EPIPE'));
    await expect(p).resolves.toBeUndefined();
    expect(res.destroy).toHaveBeenCalledTimes(1);
  });
});

describeWithBinary('exportSessionTranscript native streaming parity', () => {
  const originalEnv = { ...process.env };
  const sid = '550e8400-e29b-41d4-a716-446655440000';
  let tmpDir: string;
  let workspaceCwd: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-export-e2e-'));
    workspaceCwd = path.join(tmpDir, 'workspace');
    fs.mkdirSync(workspaceCwd, { recursive: true });
    delete process.env['QWEN_DISABLE_RUST_EXPORT_PROJECTION'];
    delete process.env['QWEN_DISABLE_RUST_SESSION_SCAN'];
    process.env['QWEN_EXPORT_PROJECTION_MIN_BYTES'] = '0';
  });

  afterEach(() => {
    for (const key of [
      'QWEN_DISABLE_RUST_EXPORT_PROJECTION',
      'QWEN_DISABLE_RUST_SESSION_SCAN',
      'QWEN_EXPORT_PROJECTION_MIN_BYTES',
    ]) {
      if (originalEnv[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = originalEnv[key];
      }
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it.each<SessionExportFormat>(['html', 'md', 'json', 'jsonl'])(
    'matches JS oracle output for %s without calling SessionService.loadSession',
    async (format) => {
      const runtimeBaseDir = path.join(tmpDir, 'runtime');
      writeRealisticTranscript(runtimeBaseDir, workspaceCwd, sid, 'active');

      // Authoritative JS oracle
      process.env['QWEN_DISABLE_RUST_EXPORT_PROJECTION'] = '1';
      const jsResult = await exportSessionTranscript({
        workspaceCwd,
        sessionId: sid,
        format,
        runtimeBaseDir,
        config: { getChannel: () => 'daemon' },
      });

      // Native streaming path (bypassing loadSession)
      delete process.env['QWEN_DISABLE_RUST_EXPORT_PROJECTION'];
      const loadSpy = vi.spyOn(SessionService.prototype, 'loadSession');
      const nativeStreamResult = await exportSessionTranscript({
        workspaceCwd,
        sessionId: sid,
        format,
        runtimeBaseDir,
        config: { getChannel: () => 'daemon' },
        preferStream: true,
      });
      expect(loadSpy).not.toHaveBeenCalled();
      expect(nativeStreamResult.streamChunks).toBeTypeOf('function');
      const nativeText = Array.from(nativeStreamResult.streamChunks!()).join(
        '',
      );

      if (format === 'html') {
        const jsDoc = extractHtmlDocument(jsResult.content);
        const nativeDoc = extractHtmlDocument(nativeText);
        expect(nativeDoc).toEqual(jsDoc);
        // Verify record_internal_excluded includes both r0 (session_source) + 3 dropped internal system records = 4
        const diags = nativeDoc['diagnostics'] as Array<{
          code: string;
          count: number;
        }>;
        expect(
          diags.find((d) => d.code === 'record_internal_excluded')?.count,
        ).toBe(4);
      } else if (format === 'md') {
        const norm = (s: string) =>
          s.replace(/- \*\*Exported\*\*: [^\n]+/, '- **Exported**: <N>');
        expect(norm(nativeText)).toBe(norm(jsResult.content));
      } else if (format === 'json') {
        expect(normalizeJsonValue(JSON.parse(nativeText))).toEqual(
          normalizeJsonValue(JSON.parse(jsResult.content)),
        );
      } else {
        const parseLines = (s: string) =>
          s.split('\n').map((l) => normalizeJsonValue(JSON.parse(l)));
        expect(parseLines(nativeText)).toEqual(parseLines(jsResult.content));
      }
    },
  );

  it.each<SessionExportFormat>(['html', 'md', 'json', 'jsonl'])(
    'treats microcompaction as internal bookkeeping for %s, matching the JS oracle',
    async (format) => {
      const runtimeBaseDir = path.join(tmpDir, 'runtime-microcompaction');
      const storage = new Storage(workspaceCwd, runtimeBaseDir);
      const dir = path.join(storage.getProjectDir(), 'chats');
      fs.mkdirSync(dir, { recursive: true });
      const records = [
        {
          uuid: 'r0',
          parentUuid: null,
          sessionId: sid,
          timestamp: '2026-12-09T00:00:00.000Z',
          type: 'system',
          subtype: 'session_source',
          cwd: workspaceCwd,
          gitBranch: 'feat/export-stream',
          systemPayload: { sourceType: 'default' },
        },
        {
          uuid: 'r1',
          parentUuid: 'r0',
          sessionId: sid,
          timestamp: '2026-12-09T00:00:01.000Z',
          type: 'user',
          cwd: workspaceCwd,
          message: { role: 'user', parts: [{ text: 'trim the old turns' }] },
        },
        {
          uuid: 'mc-1',
          parentUuid: 'r1',
          sessionId: sid,
          timestamp: '2026-12-09T00:00:02.000Z',
          type: 'system',
          subtype: 'microcompaction',
          systemPayload: {
            edits: [{ promptId: 'p-1', replacement: 'compacted summary' }],
          },
        },
        {
          uuid: 'r2',
          parentUuid: 'mc-1',
          sessionId: sid,
          timestamp: '2026-12-09T00:00:03.000Z',
          type: 'assistant',
          model: 'qwen3-coder',
          message: { role: 'model', parts: [{ text: 'Done.' }] },
        },
      ];
      fs.writeFileSync(
        path.join(dir, `${sid}.jsonl`),
        records.map((r) => JSON.stringify(r)).join('\n') + '\n',
        'utf8',
      );

      process.env['QWEN_DISABLE_RUST_EXPORT_PROJECTION'] = '1';
      const jsResult = await exportSessionTranscript({
        workspaceCwd,
        sessionId: sid,
        format,
        runtimeBaseDir,
        config: { getChannel: () => 'daemon' },
      });

      delete process.env['QWEN_DISABLE_RUST_EXPORT_PROJECTION'];
      const loadSpy = vi.spyOn(SessionService.prototype, 'loadSession');
      const nativeResult = await exportSessionTranscript({
        workspaceCwd,
        sessionId: sid,
        format,
        runtimeBaseDir,
        config: { getChannel: () => 'daemon' },
        preferStream: true,
      });
      expect(loadSpy).not.toHaveBeenCalled();
      const nativeText = Array.from(nativeResult.streamChunks!()).join('');

      if (format === 'html') {
        const nativeDoc = extractHtmlDocument(nativeText);
        expect(nativeDoc).toEqual(extractHtmlDocument(jsResult.content));
        const diags = nativeDoc['diagnostics'] as Array<{
          code: string;
          count: number;
        }>;
        // r0 (session_source) + mc-1 (microcompaction) are both internal.
        expect(
          diags.find((d) => d.code === 'record_internal_excluded')?.count,
        ).toBe(2);
      } else if (format === 'md') {
        const norm = (s: string) =>
          s.replace(/- \*\*Exported\*\*: [^\n]+/, '- **Exported**: <N>');
        expect(norm(nativeText)).toBe(norm(jsResult.content));
      } else if (format === 'json') {
        expect(normalizeJsonValue(JSON.parse(nativeText))).toEqual(
          normalizeJsonValue(JSON.parse(jsResult.content)),
        );
      } else {
        const parseLines = (s: string) =>
          s.split('\n').map((l) => normalizeJsonValue(JSON.parse(l)));
        expect(parseLines(nativeText)).toEqual(parseLines(jsResult.content));
      }
    },
  );

  it('transparently falls back to loadSession on corrupt JSONL lines and still exports', async () => {
    const runtimeBaseDir = path.join(tmpDir, 'runtime-corrupt');
    writeRealisticTranscript(
      runtimeBaseDir,
      workspaceCwd,
      sid,
      'active',
      '{"broken": ',
    );
    const loadSpy = vi.spyOn(SessionService.prototype, 'loadSession');
    const result = await exportSessionTranscript({
      workspaceCwd,
      sessionId: sid,
      format: 'md',
      runtimeBaseDir,
      config: { getChannel: () => 'daemon' },
    });
    expect(loadSpy).toHaveBeenCalledTimes(1);
    expect(result.content).toContain('All done.');
  });

  it('enforces the 256 MiB archived size ceiling before native streaming', async () => {
    const runtimeBaseDir = path.join(tmpDir, 'runtime-archived');
    const filePath = writeRealisticTranscript(
      runtimeBaseDir,
      workspaceCwd,
      sid,
      'archived',
    );
    fs.truncateSync(filePath, ARCHIVED_EXPORT_MAX_TRANSCRIPT_BYTES + 1);
    await expect(
      exportSessionTranscript({
        workspaceCwd,
        sessionId: sid,
        format: 'html',
        archiveState: 'archived',
        runtimeBaseDir,
      }),
    ).rejects.toBeInstanceOf(SessionTranscriptTooLargeError);
  });

  it('matches JS oracle on invalid timestamps, out-of-order parent offsets, orphan/name-matched tool results, and managed headers', async () => {
    const shapes: Array<{ name: string; records: unknown[] }> = [
      {
        name: 'invalid-timestamp-on-droppable-system',
        records: [
          {
            uuid: 'r0',
            parentUuid: null,
            sessionId: sid,
            timestamp: '2026-12-09T00:00:00.000Z',
            type: 'user',
            cwd: workspaceCwd,
            message: { role: 'user', parts: [{ text: 'hi' }] },
          },
          {
            uuid: 'badts',
            parentUuid: 'r0',
            sessionId: sid,
            timestamp: 'not-a-date',
            type: 'system',
            subtype: 'ui_telemetry',
            systemPayload: { x: 1 },
          },
          {
            uuid: 'r1',
            parentUuid: 'badts',
            sessionId: sid,
            timestamp: '2026-12-09T00:00:02.000Z',
            type: 'assistant',
            message: { role: 'model', parts: [{ text: 'yo' }] },
          },
        ],
      },
      {
        name: 'out-of-order-and-orphan-tool-result',
        records: [
          {
            uuid: 'mh0',
            parentUuid: null,
            sessionId: sid,
            timestamp: '2026-12-09T00:00:00.000Z',
            type: 'system',
            subtype: 'managed_session_header_v1',
            cwd: workspaceCwd,
            systemPayload: { v: 1 },
          },
          {
            uuid: 'r0',
            parentUuid: null,
            sessionId: sid,
            timestamp: '2026-12-09T00:00:01.000Z',
            type: 'user',
            cwd: workspaceCwd,
            gitBranch: 'main',
            message: { role: 'user', parts: [{ text: 'start' }] },
          },
          // r2 physically precedes r1 in file
          {
            uuid: 'r2',
            parentUuid: 'r1',
            sessionId: sid,
            timestamp: '2026-12-09T00:00:03.000Z',
            type: 'assistant',
            model: 'qwen3',
            contextWindowSize: 64000,
            usageMetadata: {
              promptTokenCount: 200,
              candidatesTokenCount: 50,
              totalTokenCount: 250,
            },
            message: {
              role: 'model',
              parts: [
                { thought: true, text: 'thinking' },
                { text: 'writing' },
                {
                  functionCall: {
                    name: 'write_file',
                    args: { file_path: path.join(workspaceCwd, 'out.ts') },
                  },
                },
              ],
            },
          },
          {
            uuid: 'r1',
            parentUuid: 'r0',
            sessionId: sid,
            timestamp: '2026-12-09T00:00:02.000Z',
            type: 'tool_result',
            toolCallResult: {
              callId: 'orphan-1',
              resultDisplay: 'orphan output',
            },
            message: {
              role: 'user',
              parts: [
                {
                  functionResponse: {
                    id: 'orphan-1',
                    name: 'shell',
                    response: { output: 'orphan output' },
                  },
                },
              ],
            },
          },
          {
            uuid: 'r3',
            parentUuid: 'r2',
            sessionId: sid,
            timestamp: '2026-12-09T00:00:04.000Z',
            type: 'tool_result',
            toolCallResult: {
              resultDisplay: {
                fileName: 'out.ts',
                originalContent: '',
                newContent: 'ok\n',
              },
            },
            message: {
              role: 'user',
              parts: [
                {
                  functionResponse: {
                    name: 'write_file',
                    response: { output: 'written' },
                  },
                },
              ],
            },
          },
        ],
      },
    ];

    for (const shape of shapes) {
      const rt = path.join(tmpDir, shape.name);
      const storage = new Storage(workspaceCwd, rt);
      const chats = path.join(storage.getProjectDir(), 'chats');
      fs.mkdirSync(chats, { recursive: true });
      fs.writeFileSync(
        path.join(chats, `${sid}.jsonl`),
        shape.records.map((r) => JSON.stringify(r)).join('\n') + '\n',
        'utf8',
      );
      for (const fmt of ['html', 'md', 'json', 'jsonl'] as const) {
        process.env['QWEN_DISABLE_RUST_EXPORT_PROJECTION'] = '1';
        const jsRes = await exportSessionTranscript({
          workspaceCwd,
          sessionId: sid,
          format: fmt,
          runtimeBaseDir: rt,
          config: { getChannel: () => 'daemon' },
        });
        delete process.env['QWEN_DISABLE_RUST_EXPORT_PROJECTION'];
        const rustRes = await exportSessionTranscript({
          workspaceCwd,
          sessionId: sid,
          format: fmt,
          runtimeBaseDir: rt,
          config: { getChannel: () => 'daemon' },
          preferStream: true,
        });
        const rustText = Array.from(rustRes.streamChunks!()).join('');
        if (fmt === 'html') {
          expect(extractHtmlDocument(rustText)).toEqual(
            extractHtmlDocument(jsRes.content),
          );
        } else if (fmt === 'md') {
          const norm = (s: string) =>
            s.replace(/- \*\*Exported\*\*: [^\n]+/, '- **Exported**: <N>');
          expect(norm(rustText)).toBe(norm(jsRes.content));
        } else if (fmt === 'json') {
          expect(normalizeJsonValue(JSON.parse(rustText))).toEqual(
            normalizeJsonValue(JSON.parse(jsRes.content)),
          );
        } else {
          const parseLines = (s: string) =>
            s.split('\n').map((l) => normalizeJsonValue(JSON.parse(l)));
          expect(parseLines(rustText)).toEqual(parseLines(jsRes.content));
        }
      }
    }
  });
});
