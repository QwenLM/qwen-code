/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ARTIFACT_RECORD_SUBTYPES,
  KNOWN_RECORD_SUBTYPES,
  NON_CONVERSATION_RECORD_SUBTYPES,
} from '../utils/transcript-records.js';
import type { ChatRecord } from './chatRecordingService.js';
import {
  getRustExportProjectionMinBytes,
  isRustExportProjectionDisabled,
  resetSessionExportScannerForTesting,
  runStreamSessionForExport,
  setSessionExportScanSpawnForTesting,
  streamProjectedSessionExport,
  type ProjectedExportHeader,
  type SessionExportScanSpawn,
} from './session-export-scanner.js';
import { resolveSessionScanner } from './session-scanner.js';
import { SessionTranscriptTooLargeError } from './session-transcript-reader.js';

const hasRustBinary = resolveSessionScanner() !== undefined;
const describeWithBinary = hasRustBinary ? describe : describe.skip;

describe('session-export-scanner', () => {
  const originalEnv = { ...process.env };
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-export-scan-test-'));
    resetSessionExportScannerForTesting();
    delete process.env['QWEN_DISABLE_RUST_EXPORT_PROJECTION'];
    delete process.env['QWEN_DISABLE_RUST_SESSION_SCAN'];
    delete process.env['QWEN_EXPORT_PROJECTION_MIN_BYTES'];
  });

  afterEach(() => {
    resetSessionExportScannerForTesting();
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

  it('respects disable and min-bytes environment variables', () => {
    expect(isRustExportProjectionDisabled()).toBe(false);
    expect(getRustExportProjectionMinBytes()).toBe(2 * 1024 * 1024);

    process.env['QWEN_DISABLE_RUST_EXPORT_PROJECTION'] = '1';
    expect(isRustExportProjectionDisabled()).toBe(true);
    delete process.env['QWEN_DISABLE_RUST_EXPORT_PROJECTION'];

    process.env['QWEN_DISABLE_RUST_SESSION_SCAN'] = 'true';
    expect(isRustExportProjectionDisabled()).toBe(true);
    delete process.env['QWEN_DISABLE_RUST_SESSION_SCAN'];

    process.env['QWEN_EXPORT_PROJECTION_MIN_BYTES'] = '0';
    expect(getRustExportProjectionMinBytes()).toBe(0);

    process.env['QWEN_EXPORT_PROJECTION_MIN_BYTES'] = '-5';
    expect(getRustExportProjectionMinBytes()).toBe(2 * 1024 * 1024);
  });

  describeWithBinary('real Rust project-export helper', () => {
    const sid = '11111111-1111-4111-8111-111111111111';

    it('streams active chain, strips internal system records, stitches parentUuid, and preserves raw U+2028/U+2029', async () => {
      const filePath = path.join(tmpDir, `${sid}.jsonl`);
      const u2028Text = `line-sep:\u2028para-sep:\u2029done`;
      const lines = [
        // Active root: droppable internal system record; stays emitted so cwd/gitBranch survive for collectSessionMetadata
        JSON.stringify({
          uuid: 'r0',
          parentUuid: null,
          sessionId: sid,
          timestamp: '2026-12-09T00:00:00.000Z',
          type: 'system',
          subtype: 'session_source',
          cwd: '/repo/project',
          gitBranch: 'feat/export',
          version: '0.29.6',
          provenance: 'internal',
          systemPayload: { sourceType: 'default', pad: 'x'.repeat(2048) },
        }),
        JSON.stringify({
          uuid: 'r1',
          parentUuid: 'r0',
          sessionId: sid,
          timestamp: '2026-12-09T00:00:01.000Z',
          type: 'user',
          cwd: '/repo/project',
          gitBranch: 'feat/export',
          version: '0.29.6',
          provenance: 'real_user',
          message: { role: 'user', parts: [{ text: u2028Text }] },
        }),
        // Off-chain abandoned branch
        JSON.stringify({
          uuid: 'abandoned-1',
          parentUuid: 'r1',
          sessionId: sid,
          timestamp: '2026-12-09T00:00:02.000Z',
          type: 'assistant',
          message: { role: 'model', parts: [{ text: 'rewound away' }] },
        }),
        // Droppable internal system records on active chain
        JSON.stringify({
          uuid: 'sys-attr',
          parentUuid: 'r1',
          sessionId: sid,
          timestamp: '2026-12-09T00:00:03.000Z',
          type: 'system',
          subtype: 'attribution_snapshot',
          systemPayload: { snapshot: 'huge-blob' },
        }),
        JSON.stringify({
          uuid: 'sys-tel',
          parentUuid: 'sys-attr',
          sessionId: sid,
          timestamp: '2026-12-09T00:00:04.000Z',
          type: 'system',
          subtype: 'ui_telemetry',
          systemPayload: { uiEvent: { 'event.name': 'tick' } },
        }),
        // Visible/replayable system record (must stay)
        JSON.stringify({
          uuid: 'sys-notif',
          parentUuid: 'sys-tel',
          sessionId: sid,
          timestamp: '2026-12-09T00:00:05.000Z',
          type: 'system',
          subtype: 'notification',
          systemPayload: { displayText: 'Keep me' },
        }),
        // Assistant + tool_result preserving backgroundTurn and toolCallResult.artifacts
        JSON.stringify({
          uuid: 'r2',
          parentUuid: 'sys-notif',
          sessionId: sid,
          timestamp: '2026-12-09T00:00:06.000Z',
          type: 'assistant',
          cwd: '/repo/project',
          gitBranch: 'feat/export',
          model: 'qwen-test',
          backgroundTurn: { turnId: 'bg-turn-1' },
          message: { role: 'model', parts: [{ text: 'answer' }] },
        }),
        JSON.stringify({
          uuid: 'r3',
          parentUuid: 'r2',
          sessionId: sid,
          timestamp: '2026-12-09T00:00:07.000Z',
          type: 'tool_result',
          toolCallResult: {
            callId: 'c1',
            artifacts: [{ id: 'art-1', path: 'out.txt' }],
          },
          message: {
            role: 'user',
            parts: [
              {
                functionResponse: {
                  id: 'c1',
                  name: 'read_file',
                  response: { output: 'ok' },
                },
              },
            ],
          },
        }),
        // Non-conversation trailing side artifact (must not become active leaf)
        JSON.stringify({
          uuid: 'side-art',
          parentUuid: 'r3',
          sessionId: sid,
          timestamp: '2026-12-09T00:00:08.000Z',
          type: 'system',
          subtype: 'session_artifact_event',
          systemPayload: { op: 'add' },
        }),
      ];
      fs.writeFileSync(filePath, lines.join('\n') + '\n', 'utf8');

      let capturedHeader: ProjectedExportHeader | undefined;
      const emitted: ChatRecord[] = [];
      const outcome = await streamProjectedSessionExport({
        filePath,
        sessionId: sid,
        onHeader: (header) => {
          capturedHeader = header;
          return true;
        },
        onRecord: (record) => {
          emitted.push(record);
        },
      });

      expect(outcome.status).toBe('ok');
      expect(capturedHeader).toMatchObject({
        version: 1,
        sessionId: sid,
        firstCwd: '/repo/project',
        firstTimestamp: '2026-12-09T00:00:00.000Z',
        excludedInternalSystemCount: 2,
        activeRecordCount: 7,
        emittedRecordCount: 5,
      });
      expect(emitted.map((r) => r.uuid)).toEqual([
        'r0',
        'r1',
        'sys-notif',
        'r2',
        'r3',
      ]);
      // Index 0 retains cwd & gitBranch while stripping systemPayload
      expect(emitted[0]!.cwd).toBe('/repo/project');
      expect(emitted[0]!.gitBranch).toBe('feat/export');
      expect(emitted[0]!.systemPayload).toBeUndefined();
      // Subsequent records stitch parentUuid across dropped internal system records
      expect(emitted[2]!.parentUuid).toBe('r1');
      // Raw U+2028/U+2029 survived byte-for-byte
      expect((emitted[1]!.message?.parts?.[0] as { text?: string })?.text).toBe(
        u2028Text,
      );
      // backgroundTurn and toolCallResult.artifacts preserved
      expect(
        (emitted[3] as unknown as Record<string, unknown>)['backgroundTurn'],
      ).toEqual({ turnId: 'bg-turn-1' });
      expect(
        (
          emitted[4]!.toolCallResult as unknown as {
            artifacts?: unknown[];
          }
        )?.artifacts,
      ).toEqual([{ id: 'art-1', path: 'out.txt' }]);
    });

    it('falls back fail-closed on gaps, cycles, duplicate uuids, unknown subtypes, symlinks, and corrupt lines', async () => {
      const cases: Array<{ name: string; content: string; reason: string }> = [
        {
          name: 'gap.jsonl',
          content:
            JSON.stringify({
              uuid: 'u1',
              parentUuid: 'missing',
              sessionId: sid,
              timestamp: '2026-12-09T00:00:00.000Z',
              type: 'user',
            }) + '\n',
          reason: 'history_gap',
        },
        {
          name: 'cycle.jsonl',
          content:
            [
              JSON.stringify({
                uuid: 'u1',
                parentUuid: 'u2',
                sessionId: sid,
                timestamp: '2026-12-09T00:00:00.000Z',
                type: 'user',
              }),
              JSON.stringify({
                uuid: 'u2',
                parentUuid: 'u1',
                sessionId: sid,
                timestamp: '2026-12-09T00:00:01.000Z',
                type: 'assistant',
              }),
            ].join('\n') + '\n',
          reason: 'parent_cycle',
        },
        {
          name: 'dup.jsonl',
          content:
            [
              JSON.stringify({
                uuid: 'u1',
                parentUuid: null,
                sessionId: sid,
                timestamp: '2026-12-09T00:00:00.000Z',
                type: 'user',
              }),
              JSON.stringify({
                uuid: 'u1',
                parentUuid: null,
                sessionId: sid,
                timestamp: '2026-12-09T00:00:01.000Z',
                type: 'user',
              }),
            ].join('\n') + '\n',
          reason: 'duplicate_uuid',
        },
        {
          name: 'unknown-sub.jsonl',
          content:
            JSON.stringify({
              uuid: 'u1',
              parentUuid: null,
              sessionId: sid,
              timestamp: '2026-12-09T00:00:00.000Z',
              type: 'system',
              subtype: 'brand_new_future_subtype',
            }) + '\n',
          reason: 'unknown_subtype',
        },
        {
          name: 'mixed-sid.jsonl',
          content:
            [
              JSON.stringify({
                uuid: 'u1',
                parentUuid: null,
                sessionId: sid,
                timestamp: '2026-12-09T00:00:00.000Z',
                type: 'user',
              }),
              JSON.stringify({
                uuid: 'u2',
                parentUuid: 'u1',
                sessionId: '22222222-2222-4222-8222-222222222222',
                timestamp: '2026-12-09T00:00:01.000Z',
                type: 'assistant',
              }),
            ].join('\n') + '\n',
          reason: 'mixed_session_ids',
        },
        {
          name: 'corrupt.jsonl',
          content: '{"uuid":"u1", bad}\n',
          reason: 'invalid_json',
        },
      ];

      for (const tc of cases) {
        const filePath = path.join(tmpDir, tc.name);
        fs.writeFileSync(filePath, tc.content, 'utf8');
        const outcome = await streamProjectedSessionExport({
          filePath,
          sessionId: sid,
          onHeader: () => true,
          onRecord: () => {},
        });
        expect({ case: tc.name, outcome }).toEqual({
          case: tc.name,
          outcome: {
            status: 'fallback',
            reason: tc.reason,
          },
        });
      }

      // Symlink must escalate to fallback without reading through it
      const realTarget = path.join(tmpDir, 'real.jsonl');
      const linkPath = path.join(tmpDir, 'link.jsonl');
      fs.writeFileSync(
        realTarget,
        JSON.stringify({
          uuid: 'u1',
          parentUuid: null,
          sessionId: sid,
          timestamp: '2026-12-09T00:00:00.000Z',
          type: 'user',
        }) + '\n',
      );
      fs.symlinkSync(realTarget, linkPath);
      const symOutcome = await streamProjectedSessionExport({
        filePath: linkPath,
        sessionId: sid,
        onHeader: () => true,
        onRecord: () => {},
      });
      expect(symOutcome).toEqual({ status: 'fallback', reason: 'not_regular' });
    });

    it('enforces maxBytes, expectedSize, and project ownership check via runStreamSessionForExport', async () => {
      process.env['QWEN_EXPORT_PROJECTION_MIN_BYTES'] = '0';
      const filePath = path.join(tmpDir, `${sid}.jsonl`);
      const body =
        JSON.stringify({
          uuid: 'u1',
          parentUuid: null,
          sessionId: sid,
          timestamp: '2026-12-09T00:00:00.000Z',
          type: 'user',
          cwd: '/other/project',
          message: { role: 'user', parts: [{ text: 'hello' }] },
        }) + '\n';
      fs.writeFileSync(filePath, body, 'utf8');

      // maxBytes exceeded throws SessionTranscriptTooLargeError before spawning
      await expect(
        runStreamSessionForExport({
          sessionId: sid,
          filePath,
          options: {
            archiveState: 'archived',
            maxBytes: 10,
            onHeader: () => {},
            onRecord: () => {},
          },
          readArchiveIdentity: () => undefined,
          verifyArchiveIdentity: () => {},
          belongsToCurrentProject: async () => true,
        }),
      ).rejects.toBeInstanceOf(SessionTranscriptTooLargeError);

      // belongsToCurrentProject=false returns not_found and streams 0 records
      const seen: ChatRecord[] = [];
      const mismatch = await runStreamSessionForExport({
        sessionId: sid,
        filePath,
        options: {
          archiveState: 'active',
          onHeader: () => {},
          onRecord: (r) => {
            seen.push(r);
          },
        },
        readArchiveIdentity: () => ({ token: 1 }),
        verifyArchiveIdentity: () => {},
        belongsToCurrentProject: async () => false,
      });
      expect(mismatch).toEqual({ status: 'not_found' });
      expect(seen).toHaveLength(0);

      // expectedSize mismatch returns changed from low-level helper
      const changed = await streamProjectedSessionExport({
        filePath,
        sessionId: sid,
        expectedSize: body.length + 123,
        onHeader: () => true,
        onRecord: () => {},
      });
      expect(changed).toEqual({ status: 'changed' });
    });

    it('accepts every known transcript subtype without falling back to unknown_subtype', async () => {
      const knownSubtypes = Array.from(KNOWN_RECORD_SUBTYPES);
      expect(knownSubtypes.length).toBeGreaterThanOrEqual(40);
      const filePath = path.join(tmpDir, 'all-subtypes.jsonl');
      const lines: string[] = [
        JSON.stringify({
          uuid: 'root',
          parentUuid: null,
          sessionId: sid,
          timestamp: '2026-12-09T00:00:00.000Z',
          type: 'user',
          message: { role: 'user', parts: [{ text: 'start' }] },
        }),
      ];
      let prev = 'root';
      for (let i = 0; i < knownSubtypes.length; i += 1) {
        const sub = knownSubtypes[i]!;
        const uuid = `sub-${i}`;
        const isCodeMode = sub === 'code_mode_tool_result';
        const isNonConv =
          NON_CONVERSATION_RECORD_SUBTYPES.has(sub) ||
          ARTIFACT_RECORD_SUBTYPES.has(sub);
        lines.push(
          JSON.stringify({
            uuid,
            parentUuid: prev,
            sessionId: sid,
            timestamp: '2026-12-09T00:00:01.000Z',
            type: isCodeMode ? 'tool_result' : 'system',
            subtype: sub,
          }),
        );
        if (!isNonConv) prev = uuid;
      }
      fs.writeFileSync(filePath, lines.join('\n') + '\n', 'utf8');

      const emitted: ChatRecord[] = [];
      const outcome = await streamProjectedSessionExport({
        filePath,
        sessionId: sid,
        onHeader: () => true,
        onRecord: (r) => {
          emitted.push(r);
        },
      });
      expect(outcome.status).toBe('ok');
      if (outcome.status === 'ok') {
        expect(outcome.header.excludedInternalSystemCount).toBe(29);
        expect(emitted.map((record) => record.subtype)).not.toContain(
          'input_rejected',
        );
        // 1 user + 12 kept system + 1 code_mode_tool_result = 14 emitted
        expect(emitted).toHaveLength(14);
      }
    });
  });

  it('handles malformed helper protocol frames and nonzero exit cleanly via fallback', async () => {
    const makeFakeChild = (stdoutData: string, exitCode = 0) => {
      const proc = new EventEmitter() as EventEmitter & {
        stdout: PassThrough;
        stderr: PassThrough;
        kill: ReturnType<typeof vi.fn>;
      };
      proc.stdout = new PassThrough();
      proc.stderr = new PassThrough();
      proc.kill = vi.fn(() => {
        proc.stdout.end();
        queueMicrotask(() => proc.emit('close', null, 'SIGKILL'));
        return true;
      });
      queueMicrotask(() => {
        proc.stdout.end(stdoutData);
        proc.stderr.end();
        if (exitCode !== null) {
          queueMicrotask(() => proc.emit('close', exitCode, null));
        }
      });
      return proc;
    };

    // Extra record beyond emittedRecordCount -> protocol fallback
    setSessionExportScanSpawnForTesting((() =>
      makeFakeChild(
        'h\t{"version":1,"sessionId":"s1","firstCwd":null,"firstTimestamp":"2026-12-09T00:00:00.000Z","excludedInternalSystemCount":0,"activeRecordCount":1,"emittedRecordCount":1,"fileSize":100}\n' +
          'r\t{"uuid":"u1"}\n' +
          'r\t{"uuid":"u2"}\n' +
          't\t{"status":"ok"}\n',
      )) as unknown as SessionExportScanSpawn);
    const over = await streamProjectedSessionExport({
      filePath: '/tmp/fake.jsonl',
      sessionId: 's1',
      onHeader: () => true,
      onRecord: () => {},
    });
    expect(over).toEqual({ status: 'fallback', reason: 'unexpected_record' });

    // Missing trailer -> incomplete_stream
    setSessionExportScanSpawnForTesting((() =>
      makeFakeChild(
        'h\t{"version":1,"sessionId":"s1","firstCwd":null,"firstTimestamp":"2026-12-09T00:00:00.000Z","excludedInternalSystemCount":0,"activeRecordCount":1,"emittedRecordCount":1,"fileSize":100}\n' +
          'r\t{"uuid":"u1"}\n',
      )) as unknown as SessionExportScanSpawn);
    const missingTrailer = await streamProjectedSessionExport({
      filePath: '/tmp/fake.jsonl',
      sessionId: 's1',
      onHeader: () => true,
      onRecord: () => {},
    });
    expect(missingTrailer).toEqual({
      status: 'fallback',
      reason: 'incomplete_stream',
    });

    // Nonzero exit -> nonzero_exit
    setSessionExportScanSpawnForTesting((() =>
      makeFakeChild('', 1)) as unknown as SessionExportScanSpawn);
    const nonzero = await streamProjectedSessionExport({
      filePath: '/tmp/fake.jsonl',
      sessionId: 's1',
      onHeader: () => true,
      onRecord: () => {},
    });
    expect(nonzero).toEqual({ status: 'fallback', reason: 'nonzero_exit' });

    // Mid-chunk abort stops immediately before processing remaining buffered lines
    const abortController = new AbortController();
    let killCount = 0;
    setSessionExportScanSpawnForTesting((() => {
      const proc = makeFakeChild(
        'h\t{"version":1,"sessionId":"s1","firstCwd":null,"firstTimestamp":"2026-12-09T00:00:00.000Z","excludedInternalSystemCount":0,"activeRecordCount":3,"emittedRecordCount":3,"fileSize":100}\n' +
          'r\t{"uuid":"u1"}\n' +
          'r\t{"uuid":"u2"}\n' +
          'r\t{"uuid":"u3"}\n' +
          't\t{"status":"ok"}\n',
      );
      const origKill = proc.kill;
      proc.kill = vi.fn((...args: Parameters<typeof origKill>) => {
        killCount += 1;
        return origKill(...args);
      });
      return proc;
    }) as unknown as SessionExportScanSpawn);
    const seenOnAbort: string[] = [];
    const abortedOutcome = await streamProjectedSessionExport({
      filePath: '/tmp/fake.jsonl',
      sessionId: 's1',
      signal: abortController.signal,
      onHeader: () => true,
      onRecord: (r) => {
        seenOnAbort.push(r.uuid);
        abortController.abort();
      },
    });
    expect(abortedOutcome).toEqual({ status: 'aborted' });
    expect(seenOnAbort).toEqual(['u1']);
    expect(killCount).toBeGreaterThanOrEqual(1);
  });
});
