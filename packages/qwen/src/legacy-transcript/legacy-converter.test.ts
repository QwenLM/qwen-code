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
import { mapLegacyToolName } from './legacy-tool-map.js';

describe('legacy-converter', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-legacy-conv-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('maps historical ToolNamesMigration aliases (R1-19)', () => {
    expect(mapLegacyToolName('replace')).toBe('Edit');
    expect(mapLegacyToolName('search_file_content')).toBe('Grep');
    expect(mapLegacyToolName('task')).toBe('Agent');
    expect(mapLegacyToolName('read_file')).toBe('Read');
    expect(mapLegacyToolName('mcp__custom__tool')).toBe('mcp__custom__tool');
  });

  it('converts all core event types with real payloads and passes Harness decodeTranscriptLine validation (R1-5, R1-6, R1-8, R1-14, R1-18)', () => {
    const sessionId = '33333333-3333-3333-3333-333333333333';
    const chatsDir = path.join(tmpDir, 'chats');
    const harnessDir = path.join(tmpDir, 'harness');
    fs.mkdirSync(chatsDir, { recursive: true });
    const srcPath = path.join(chatsDir, `${sessionId}.jsonl`);

    // Real WorktreeSession sidecar uses `slug` (R1-6)
    fs.writeFileSync(
      path.join(chatsDir, `${sessionId}.worktree.json`),
      JSON.stringify({
        slug: 'feature-x',
        worktreePath: '/Users/dev/project/.worktrees/feature-x',
        worktreeBranch: 'feat/feature-x',
        originalCwd: '/Users/dev/project',
        originalBranch: 'main',
        originalHeadCommit: 'abc1234',
      }),
      'utf8',
    );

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
      // Assistant with thinking (signature stripped) + tool_use + usage without cachedContentTokenCount (R1-8)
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
      // Agent teammate message must stay in history as isMeta and NOT overwrite last-prompt (R1-14)
      {
        uuid: 'ag1',
        parentUuid: 'tr1',
        sessionId,
        timestamp: '2026-11-30T10:00:02.400Z',
        type: 'user',
        subtype: 'agent_message',
        message: {
          role: 'user',
          parts: [{ text: 'teammate reply, not a prompt' }],
        },
      },
      // Delivered notification -> user(isMeta: true); undelivered skipped
      {
        uuid: 'n1',
        parentUuid: 'ag1',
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
        // Real producer omits deliveredTurn on undelivered notifications (R2-3)
        message: { role: 'user', parts: [{ text: 'UI only' }] },
      },
      // Real two-phase slash_command pair: invocation + result with outputHistoryItems (R1-18)
      {
        uuid: 'cmd1',
        parentUuid: 'n2',
        sessionId,
        timestamp: '2026-11-30T10:00:03.000Z',
        type: 'system',
        subtype: 'slash_command',
        systemPayload: { phase: 'invocation', rawCommand: '/theme dark' },
      },
      {
        uuid: 'cmd2',
        parentUuid: 'cmd1',
        sessionId,
        timestamp: '2026-11-30T10:00:03.100Z',
        type: 'system',
        subtype: 'slash_command',
        systemPayload: {
          phase: 'result',
          rawCommand: '/theme dark',
          outputHistoryItems: [{ type: 'info', text: 'Theme set to dark' }],
        },
      },
      // Real ChatCompressionRecordPayload shape: metrics under `info` (R1-5)
      {
        uuid: 'cmp1',
        parentUuid: 'cmd2',
        sessionId,
        timestamp: '2026-11-30T10:00:04.000Z',
        type: 'system',
        subtype: 'chat_compression',
        systemPayload: {
          info: {
            originalTokenCount: 50000,
            newTokenCount: 4000,
            triggerReason: 'manual',
          },
          compressedHistory: [
            { role: 'user', parts: [{ text: 'Summary of earlier work' }] },
          ],
        },
      },
      // File history snapshot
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
    expect(
      Math.abs(fs.statSync(dstPath).mtimeMs - fixedTime.getTime()),
    ).toBeLessThan(2000);

    // Every emitted line MUST decode cleanly with Harness's real entry-codec.ts
    const outLines = fs.readFileSync(dstPath, 'utf8').trim().split('\n');
    for (const line of outLines) {
      expect(decodeTranscriptLine(line).kind).toBe('entry');
    }

    const entries = outLines.map(
      (l) => JSON.parse(l) as Record<string, unknown>,
    );

    // R1-8: complete BetaUsage object with cache_read_input_tokens: 0
    const asstEntry = entries.find((e) => e['uuid'] === 'a1') as {
      message: {
        usage: Record<string, unknown>;
        content: Array<Record<string, unknown>>;
      };
    };
    expect(asstEntry.message.usage).toEqual({
      input_tokens: 120,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 0,
      output_tokens: 45,
      server_tool_use: { web_search_requests: 0, web_fetch_requests: 0 },
      service_tier: 'standard',
      cache_creation: {
        ephemeral_1h_input_tokens: 0,
        ephemeral_5m_input_tokens: 0,
      },
      inference_geo: '',
      iterations: [],
      speed: 'standard',
    });

    // R1-18: exactly 1 local_command + 1 local_command_output
    const localCmds = entries.filter((e) => e['subtype'] === 'local_command');
    const localOuts = entries.filter(
      (e) => e['subtype'] === 'local_command_output',
    );
    expect(localCmds).toHaveLength(1);
    expect(localCmds[0]['content']).toBe('/theme dark');
    expect(localOuts).toHaveLength(1);
    expect(localOuts[0]['content']).toBe('Theme set to dark');

    // R1-5: compactMetadata reads systemPayload.info + triggerReason
    const cmpEntry = entries.find((e) => e['uuid'] === 'cmp1');
    expect(cmpEntry?.['subtype']).toBe('compact_boundary');
    expect(cmpEntry?.['compactMetadata']).toEqual({
      trigger: 'manual',
      preTokens: 50000,
      postTokens: 4000,
    });

    // R2-3: delivered notification (deliveredTurn: true) kept as isMeta;
    // undelivered notification (omitted deliveredTurn) must be dropped.
    const deliveredNotif = entries.find((e) => e['uuid'] === 'n1');
    expect(deliveredNotif).toBeDefined();
    expect(deliveredNotif?.['isMeta']).toBe(true);
    expect(entries.find((e) => e['uuid'] === 'n2')).toBeUndefined();

    // R1-14: agent_message marked isMeta and does NOT overwrite last-prompt
    const agentMsg = entries.find((e) => e['uuid'] === 'ag1');
    expect(agentMsg?.['isMeta']).toBe(true);
    expect(entries.find((e) => e['type'] === 'last-prompt')).toMatchObject({
      lastPrompt: 'Check index.ts',
    });

    // R1-6: real WorktreeSession slug -> worktree-state with worktreeName
    const wtEntry = entries.find((e) => e['type'] === 'worktree-state') as {
      worktreeSession: Record<string, unknown>;
    };
    expect(wtEntry.worktreeSession).toMatchObject({
      worktreeName: 'feature-x',
      worktreePath: '/Users/dev/project/.worktrees/feature-x',
      originalCwd: '/Users/dev/project',
    });
  });

  it('maps legacy exec({ source }) to Harness CodeMode({ code }) without Bash mismatch', () => {
    const sessionId = '44444444-4444-4444-4444-444444444444';
    const entries = convertLegacySession(
      {
        sessionId,
        cwd: '/Users/dev/project',
        activeChain: [
          {
            uuid: 'a-exec',
            parentUuid: null,
            sessionId,
            timestamp: '2026-11-30T10:00:00.000Z',
            type: 'assistant',
            message: {
              role: 'model',
              parts: [
                {
                  functionCall: {
                    id: 'call_exec_1',
                    name: 'exec',
                    args: {
                      source: 'return 1 + 1;',
                      description: 'Compute sum',
                    },
                  },
                },
              ],
            },
          },
        ],
        endedAtRewind: false,
        fileHistorySnapshots: [],
      },
      { fallbackCwd: '/Users/dev/project' },
    );

    const asst = entries.find((e) => 'uuid' in e && e.uuid === 'a-exec') as {
      message: { content: Array<Record<string, unknown>> };
    };
    expect(asst.message.content).toEqual([
      {
        type: 'tool_use',
        id: 'call_exec_1',
        name: 'CodeMode',
        input: {
          code: 'return 1 + 1;',
          description: 'Compute sum',
        },
      },
    ]);
  });

  it.each(['startup_context', 'context_reminder'] as const)(
    'keeps a %s record as an attachment',
    (subtype) => {
      const sessionId = '55555555-5555-5555-5555-555555555555';
      const message = {
        role: 'user',
        parts: [{ text: '<system-reminder>context</system-reminder>' }],
      };
      const entries = convertLegacySession(
        {
          sessionId,
          cwd: '/Users/dev/project',
          activeChain: [
            {
              uuid: 'ctx1',
              parentUuid: null,
              sessionId,
              timestamp: '2026-11-30T10:00:00.000Z',
              type: 'system',
              subtype,
              message,
            },
          ],
          endedAtRewind: false,
          fileHistorySnapshots: [],
        },
        { fallbackCwd: '/Users/dev/project' },
      );

      const entry = entries.find((e) => 'uuid' in e && e.uuid === 'ctx1');
      expect(entry).toMatchObject({
        type: 'attachment',
        attachment: { type: subtype, message },
      });
      expect(decodeTranscriptLine(JSON.stringify(entry)).kind).toBe('entry');
    },
  );

  it('self-heals missing subagent transcripts on subsequent skipped-exists calls (R1-15)', () => {
    const sessionId = '55555555-5555-5555-5555-555555555555';
    const chatsDir = path.join(tmpDir, 'chats');
    const subagentsDir = path.join(tmpDir, 'subagents');
    const harnessDir = path.join(tmpDir, 'harness');
    fs.mkdirSync(chatsDir, { recursive: true });
    fs.mkdirSync(path.join(subagentsDir, sessionId), { recursive: true });

    const srcPath = path.join(chatsDir, `${sessionId}.jsonl`);
    fs.writeFileSync(
      srcPath,
      JSON.stringify({
        uuid: 'u1',
        parentUuid: null,
        sessionId,
        cwd: '/Users/dev/app',
        timestamp: '2026-11-30T10:00:00Z',
        type: 'user',
        message: { role: 'user', parts: [{ text: 'main' }] },
      }) + '\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(subagentsDir, sessionId, 'agent-a1.jsonl'),
      JSON.stringify({
        uuid: 'su1',
        parentUuid: null,
        sessionId,
        agentId: 'a1',
        isSidechain: true,
        cwd: '/Users/dev/app',
        timestamp: '2026-11-30T10:00:01Z',
        type: 'user',
        message: { role: 'user', parts: [{ text: 'sub' }] },
      }) + '\n',
      'utf8',
    );

    const dstPath = path.join(harnessDir, `${sessionId}.jsonl`);
    const opts = {
      sessionId,
      srcPath,
      dstPath,
      legacyChatsDir: chatsDir,
      legacySubagentsDir: subagentsDir,
      harnessProjectDir: harnessDir,
      fallbackCwd: '/Users/dev/app',
    };
    expect(materializeLegacySession(opts).status).toBe('migrated');
    const dstSubagentFile = path.join(
      harnessDir,
      sessionId,
      'subagents',
      'agent-a1.jsonl',
    );
    expect(fs.existsSync(dstSubagentFile)).toBe(true);

    // Simulate interrupted subagent pass by deleting converted subagents folder
    fs.rmSync(path.join(harnessDir, sessionId, 'subagents'), {
      recursive: true,
      force: true,
    });
    expect(fs.existsSync(dstSubagentFile)).toBe(false);

    // Next call returns skipped-exists for main but restores missing subagent
    expect(materializeLegacySession(opts).status).toBe('skipped-exists');
    expect(fs.existsSync(dstSubagentFile)).toBe(true);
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
