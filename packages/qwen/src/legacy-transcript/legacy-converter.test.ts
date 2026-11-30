/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { decodeTranscriptLine } from '../../../harness/core/src/services/transcript/entry-codec.js';
import {
  convertLegacySession,
  materializeLegacySession,
} from './legacy-converter.js';
import { readLegacySession } from './legacy-reader.js';

describe('legacy-converter', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-legacy-conv-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('converts all 12 core event types and passes Harness decodeTranscriptLine validation', () => {
    const sessionId = '33333333-3333-3333-3333-333333333333';
    const chatsDir = path.join(tmpDir, 'chats');
    const harnessDir = path.join(tmpDir, 'harness');
    fs.mkdirSync(chatsDir, { recursive: true });
    const srcPath = path.join(chatsDir, `${sessionId}.jsonl`);

    const legacyLines = [
      {
        uuid: 'u1',
        parentUuid: null,
        sessionId,
        promptId: 'prompt-1',
        cwd: '/Users/dev/project',
        version: '0.28.0',
        gitBranch: 'main',
        timestamp: '2026-11-30T10:00:00.000Z',
        type: 'user',
        message: {
          role: 'user',
          parts: [
            { text: 'Check index.ts' },
            { inlineData: { mimeType: 'image/png', data: 'iVBORw0=' } },
          ],
        },
      },
      // Skippable telemetry row — must re-link next node's parentUuid to u1
      {
        uuid: 'tel1',
        parentUuid: 'u1',
        sessionId,
        timestamp: '2026-11-30T10:00:00.500Z',
        type: 'system',
        subtype: 'ui_telemetry',
      },
      // Dynamic context injection -> attachment
      {
        uuid: 'mem1',
        parentUuid: 'tel1',
        sessionId,
        timestamp: '2026-11-30T10:00:00.600Z',
        type: 'system',
        subtype: 'memory_catalog_snapshot',
        systemPayload: { entries: ['mem-a'] },
      },
      // Assistant with thinking (signature must be stripped) + tool_use (snake_case -> PascalCase)
      {
        uuid: 'a1',
        parentUuid: 'mem1',
        sessionId,
        model: 'qwen3-coder-plus',
        timestamp: '2026-11-30T10:00:01.000Z',
        type: 'assistant',
        usageMetadata: { promptTokenCount: 120, candidatesTokenCount: 45 },
        message: {
          role: 'model',
          parts: [
            {
              thought: true,
              text: 'Let me read index.ts',
              thoughtSignature: 'sig-xyz',
            },
            { text: 'Reading index.ts...' },
            {
              functionCall: {
                id: 'call-1',
                name: 'read_file',
                args: { file_path: 'src/index.ts' },
              },
            },
          ],
        },
      },
      // Tool result -> user message with tool_result block + sourceToolAssistantUUID
      {
        uuid: 'tr1',
        parentUuid: 'a1',
        sessionId,
        timestamp: '2026-11-30T10:00:02.000Z',
        type: 'tool_result',
        message: {
          role: 'user',
          parts: [
            {
              functionResponse: {
                id: 'call-1',
                name: 'read_file',
                response: { output: 'export const x = 1;' },
              },
            },
          ],
        },
        toolCallResult: { callId: 'call-1', status: 'success' },
      },
      // Delivered notification -> user(isMeta: true); undelivered skipped
      {
        uuid: 'n1',
        parentUuid: 'tr1',
        sessionId,
        timestamp: '2026-11-30T10:00:02.500Z',
        type: 'user',
        subtype: 'notification',
        deliveredTurn: true,
        message: { role: 'user', parts: [{ text: 'Background job done' }] },
      },
      {
        uuid: 'n2',
        parentUuid: 'n1',
        sessionId,
        timestamp: '2026-11-30T10:00:02.600Z',
        type: 'user',
        subtype: 'notification',
        deliveredTurn: false,
        message: { role: 'user', parts: [{ text: 'UI only' }] },
      },
      // Slash command -> system/local_command + local_command_output
      {
        uuid: 'cmd1',
        parentUuid: 'n2',
        sessionId,
        timestamp: '2026-11-30T10:00:03.000Z',
        type: 'system',
        subtype: 'slash_command',
        systemPayload: { rawCommand: '/help', output: 'Help text' },
      },
      // Chat compression -> compact_boundary + compressed summary
      {
        uuid: 'cmp1',
        parentUuid: 'cmd1',
        sessionId,
        timestamp: '2026-11-30T10:00:04.000Z',
        type: 'system',
        subtype: 'chat_compression',
        systemPayload: {
          originalTokenCount: 50000,
          newTokenCount: 4000,
          compressedHistory: [
            { role: 'user', parts: [{ text: 'Summary of earlier work' }] },
          ],
        },
      },
      // File history snapshot -> file-history-snapshot mapped via prompt-1 -> u1
      {
        uuid: 'fh1',
        parentUuid: 'cmp1',
        sessionId,
        timestamp: '2026-11-30T10:00:05.000Z',
        type: 'system',
        subtype: 'file_history_snapshot',
        systemPayload: {
          snapshots: [
            {
              promptId: 'prompt-1',
              timestamp: '2026-11-30T10:00:00.000Z',
              trackedFileBackups: {
                'src/index.ts': {
                  backupFileName: 'abcdef1234567890@v1',
                  version: 1,
                  backupTime: '2026-11-30T10:00:00.000Z',
                },
                'src/broken.ts': {
                  backupFileName: null,
                  version: 1,
                  backupTime: '2026-11-30T10:00:00.000Z',
                  failed: true,
                },
              },
            },
          ],
        },
      },
      // Metadata records
      {
        uuid: 't1',
        parentUuid: 'fh1',
        sessionId,
        timestamp: '2026-11-30T10:00:06.000Z',
        type: 'system',
        subtype: 'custom_title',
        systemPayload: { customTitle: 'Fix Index Bug', titleSource: 'manual' },
      },
      {
        uuid: 'wf1',
        parentUuid: 't1',
        sessionId,
        timestamp: '2026-11-30T10:00:07.000Z',
        type: 'system',
        subtype: 'session_workflow_mode',
        systemPayload: { enabled: true },
      },
    ];

    fs.writeFileSync(
      srcPath,
      legacyLines.map((l) => JSON.stringify(l)).join('\n') + '\n',
      'utf8',
    );
    const fixedTime = new Date('2026-11-15T08:00:00.000Z');
    fs.utimesSync(srcPath, fixedTime, fixedTime);

    const dstPath = path.join(harnessDir, `${sessionId}.jsonl`);
    const result = materializeLegacySession({
      sessionId,
      srcPath,
      dstPath,
      legacyChatsDir: chatsDir,
      harnessProjectDir: harnessDir,
      fallbackCwd: '/Users/dev/project',
    });

    expect(result.status).toBe('migrated');
    // Preserves source mtime for Harness sorting
    expect(
      Math.abs(fs.statSync(dstPath).mtimeMs - fixedTime.getTime()),
    ).toBeLessThan(2000);

    // Every emitted line MUST decode cleanly with Harness's real entry-codec.ts
    const outLines = fs.readFileSync(dstPath, 'utf8').trim().split('\n');
    const decoded = outLines.map((line) => decodeTranscriptLine(line));
    for (const d of decoded) {
      expect(d.kind).toBe('entry');
    }

    const entries = outLines.map(
      (l) => JSON.parse(l) as Record<string, unknown>,
    );
    // Verify parent re-linking skipped ui_telemetry: mem1.parentUuid === u1
    const memEntry = entries.find((e) => e['uuid'] === 'mem1');
    expect(memEntry?.['type']).toBe('attachment');
    expect(memEntry?.['parentUuid']).toBe('u1');

    // Verify thinking signature stripped & tool name mapped
    const asstEntry = entries.find((e) => e['uuid'] === 'a1') as {
      message: { content: Array<Record<string, unknown>> };
    };
    expect(asstEntry.message.content[0]).toEqual({
      type: 'thinking',
      thinking: 'Let me read index.ts',
      signature: '',
    });
    expect(asstEntry.message.content[2]).toMatchObject({
      type: 'tool_use',
      id: 'call-1',
      name: 'Read',
    });

    // Verify tool_result converted to user with sourceToolAssistantUUID
    const trEntry = entries.find((e) => e['uuid'] === 'tr1');
    expect(trEntry?.['type']).toBe('user');
    expect(trEntry?.['sourceToolAssistantUUID']).toBe('a1');

    // Verify compact_boundary + isCompactSummary
    const cmpEntry = entries.find((e) => e['uuid'] === 'cmp1');
    expect(cmpEntry?.['subtype']).toBe('compact_boundary');
    expect(cmpEntry?.['parentUuid']).toBeNull();
    expect(cmpEntry?.['logicalParentUuid']).toBe('cmd1-out');
    const summaryEntry = entries.find((e) => e['isCompactSummary'] === true);
    expect(summaryEntry?.['parentUuid']).toBe('cmp1');

    // Verify file-history-snapshot mapped prompt-1 -> u1 and failed -> captureFailed
    const fhEntry = entries.find(
      (e) => e['type'] === 'file-history-snapshot',
    ) as {
      messageId: string;
      snapshot: {
        cwd: string;
        trackedFileBackups: Record<string, Record<string, unknown>>;
      };
    };
    expect(fhEntry.messageId).toBe('u1');
    expect(fhEntry.snapshot.cwd).toBe('/Users/dev/project');
    expect(
      fhEntry.snapshot.trackedFileBackups['src/broken.ts']['captureFailed'],
    ).toBe(true);
    expect(
      fhEntry.snapshot.trackedFileBackups['src/broken.ts']['backupFileName'],
    ).not.toBeNull();

    // Verify tail metadata entries
    expect(entries.find((e) => e['type'] === 'custom-title')).toMatchObject({
      customTitle: 'Fix Index Bug',
    });
    expect(entries.find((e) => e['type'] === 'last-prompt')).toMatchObject({
      lastPrompt: 'Check index.ts',
    });
    expect(entries.find((e) => e['type'] === 'mode')).toMatchObject({
      mode: 'coordinator',
    });
  });

  it('emits explicit rewound active-leaf when session ends at rewind', () => {
    const sessionId = '44444444-4444-4444-4444-444444444444';
    const filePath = path.join(tmpDir, `${sessionId}.jsonl`);
    fs.writeFileSync(
      filePath,
      [
        {
          uuid: 'u1',
          parentUuid: null,
          sessionId,
          type: 'user',
          timestamp: '2026-11-30T10:00:00.000Z',
          message: { role: 'user', parts: [{ text: 'first' }] },
        },
        {
          uuid: 'rw1',
          parentUuid: 'u1',
          sessionId,
          type: 'system',
          subtype: 'rewind',
          timestamp: '2026-11-30T10:00:05.000Z',
        },
      ]
        .map((r) => JSON.stringify(r))
        .join('\n') + '\n',
      'utf8',
    );

    const parsed = readLegacySession(filePath, { sessionId })!;
    const entries = convertLegacySession(parsed, {
      fallbackCwd: '/Users/dev/app',
    });
    const leaf = entries.find((e) => e.type === 'active-leaf');
    expect(leaf).toMatchObject({
      type: 'active-leaf',
      sessionId,
      leafUuid: 'u1',
      explicit: true,
      rewound: true,
    });
    expect(decodeTranscriptLine(JSON.stringify(leaf)).kind).toBe('entry');
  });
});
