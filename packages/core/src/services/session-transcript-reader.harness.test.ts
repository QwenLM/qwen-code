/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { sanitizeHarnessPath } from '@qwen-code/acp-protocol/transcript/index.js';
import {
  SessionTranscriptCursorCodec,
  SessionTranscriptReader,
  readSessionTranscriptSnapshot,
  resetSessionTranscriptIndexCacheForTest,
} from './session-transcript-reader.js';

const SESSION_ID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';

function buildMultiTurnHarnessTranscript(
  sessionId: string,
  cwd: string,
): string {
  const base = {
    isSidechain: false,
    userType: 'external',
    cwd,
    sessionId,
    version: '1.0.0',
    gitBranch: 'main',
  };
  const entries: Array<Record<string, unknown>> = [
    {
      ...base,
      type: 'user',
      uuid: 'u-1',
      parentUuid: null,
      timestamp: '2026-04-01T10:00:00.000Z',
      message: { role: 'user', content: 'Turn one prompt' },
    },
    {
      ...base,
      type: 'assistant',
      uuid: 'a-1',
      parentUuid: 'u-1',
      timestamp: '2026-04-01T10:00:02.000Z',
      message: {
        id: 'msg_1',
        type: 'message',
        role: 'assistant',
        model: 'qwen3-coder-plus',
        stop_reason: 'tool_use',
        stop_sequence: null,
        content: [
          { type: 'thinking', thinking: 'Reading file', signature: '' },
          { type: 'text', text: 'Let me check.' },
          {
            type: 'tool_use',
            id: 'call_read',
            name: 'Read',
            input: { file_path: 'a.txt' },
          },
        ],
        usage: {
          input_tokens: 100,
          cache_read_input_tokens: 20,
          output_tokens: 25,
        },
      },
    },
    {
      ...base,
      type: 'user',
      uuid: 'tr-1',
      parentUuid: 'a-1',
      timestamp: '2026-04-01T10:00:03.000Z',
      message: {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'call_read',
            content: 'file contents',
          },
        ],
      },
    },
    {
      ...base,
      type: 'assistant',
      uuid: 'a-2',
      parentUuid: 'tr-1',
      timestamp: '2026-04-01T10:00:04.000Z',
      message: {
        id: 'msg_2',
        type: 'message',
        role: 'assistant',
        model: 'qwen3-coder-plus',
        stop_reason: 'end_turn',
        stop_sequence: null,
        content: [{ type: 'text', text: 'Turn one answer' }],
      },
    },
    {
      ...base,
      type: 'user',
      uuid: 'u-2',
      parentUuid: 'a-2',
      timestamp: '2026-04-01T10:01:00.000Z',
      message: { role: 'user', content: 'Turn two prompt' },
    },
    {
      ...base,
      type: 'assistant',
      uuid: 'a-3',
      parentUuid: 'u-2',
      timestamp: '2026-04-01T10:01:05.000Z',
      message: {
        id: 'msg_3',
        type: 'message',
        role: 'assistant',
        model: 'qwen3-coder-plus',
        stop_reason: 'end_turn',
        stop_sequence: null,
        content: [{ type: 'text', text: 'Turn two answer' }],
      },
    },
    {
      type: 'custom-title',
      sessionId,
      customTitle: 'Multi-turn Harness Session',
    },
    {
      type: 'last-prompt',
      sessionId,
      lastPrompt: 'Turn two prompt',
    },
  ];
  return entries.map((e) => JSON.stringify(e)).join('\n') + '\n';
}

describe('SessionTranscriptReader Harness read-only path', () => {
  let tmpRoot: string;
  let runtimeBaseDir: string;
  let workspaceCwd: string;
  let harnessDir: string;
  let filePath: string;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-harness-reader-'));
    runtimeBaseDir = path.join(tmpRoot, 'runtime');
    workspaceCwd = path.join(tmpRoot, 'Workspace');
    fs.mkdirSync(workspaceCwd, { recursive: true });
    harnessDir = path.join(
      runtimeBaseDir,
      'projects',
      sanitizeHarnessPath(workspaceCwd),
    );
    fs.mkdirSync(harnessDir, { recursive: true });
    filePath = path.join(harnessDir, `${SESSION_ID}.jsonl`);
    fs.writeFileSync(
      filePath,
      buildMultiTurnHarnessTranscript(SESSION_ID, workspaceCwd),
    );
    resetSessionTranscriptIndexCacheForTest();
  });

  afterEach(() => {
    resetSessionTranscriptIndexCacheForTest();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('readSessionTranscriptSnapshot verifies Harness files as legacy without misclassifying managed', async () => {
    const harnessSnap = await readSessionTranscriptSnapshot(
      filePath,
      SESSION_ID,
      true,
    );
    expect(harnessSnap).toBeDefined();
    expect(harnessSnap?.executionEngine).toMatchObject({
      status: 'verified',
      engine: 'legacy',
      recorded: false,
    });
    expect(harnessSnap?.records).toHaveLength(6);
    expect(harnessSnap?.firstRecord?.uuid).toBe('u-1');

    // Managed session must still classify as managed, not harness/legacy
    const managedId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const managedPath = path.join(harnessDir, `${managedId}.jsonl`);
    fs.writeFileSync(
      managedPath,
      JSON.stringify({
        uuid: 'm-1',
        parentUuid: null,
        sessionId: managedId,
        timestamp: '2026-04-01T10:00:00.000Z',
        type: 'system',
        subtype: 'session_execution_engine',
        cwd: workspaceCwd,
        version: '0.32.0',
        systemPayload: { version: 1, engine: 'managed' },
      }) + '\n',
    );
    const managedSnap = await readSessionTranscriptSnapshot(
      managedPath,
      managedId,
      false,
    );
    expect(managedSnap?.executionEngine).toMatchObject({
      status: 'verified',
      engine: 'managed',
      recorded: true,
    });
  });

  it('supports forward and backward pagination with compatible cursors and turn_index', async () => {
    const codec = new SessionTranscriptCursorCodec(new Uint8Array(32).fill(7));
    const reader = new SessionTranscriptReader(
      workspaceCwd,
      codec,
      runtimeBaseDir,
      { allowPersistedIndexCache: false },
    );

    expect(reader.getSessionFilePath(SESSION_ID)).toBe(filePath);

    // Forward pagination
    const fwd1 = await reader.readPage(SESSION_ID, { limit: 2 });
    expect(fwd1.records.map((r) => r.uuid)).toEqual(['u-1', 'a-1']);
    expect(fwd1.hasMore).toBe(true);
    expect(fwd1.nextCursorState).toBeDefined();

    const fwd2 = await reader.readPage(SESSION_ID, {
      limit: 4,
      cursor: codec.encode(fwd1.nextCursorState!),
    });
    expect(fwd2.records.map((r) => r.uuid)).toEqual([
      'tr-1',
      'a-2',
      'u-2',
      'a-3',
    ]);
    expect(fwd2.hasMore).toBe(false);

    // Backward pagination (aligns on turn boundaries)
    const bwd1 = await reader.readPage(SESSION_ID, {
      direction: 'backward',
      limit: 2,
    });
    expect(bwd1.records.map((r) => r.uuid)).toEqual(['u-2', 'a-3']);
    expect(bwd1.hasMore).toBe(true);
    expect(bwd1.nextCursorState).toBeDefined();

    const bwd2 = await reader.readPage(SESSION_ID, {
      limit: 10,
      cursor: codec.encode(bwd1.nextCursorState!),
    });
    expect(bwd2.records.map((r) => r.uuid)).toEqual([
      'u-1',
      'a-1',
      'tr-1',
      'a-2',
    ]);
    expect(bwd2.hasMore).toBe(false);

    // Turn index + anchored page read
    const turnIndex = await reader.readTurnIndexPage(SESSION_ID);
    expect(turnIndex.totalTurns).toBe(2);
    expect(turnIndex.turns.map((t) => t.turnId)).toEqual(['u-1', 'u-2']);
    expect(turnIndex.turns[0]?.label).toContain('Turn one prompt');
    expect(turnIndex.turns[1]?.label).toContain('Turn two prompt');

    const anchored = await reader.readPage(SESSION_ID, {
      atRecordId: 'u-2',
      snapshot: turnIndex.snapshot,
      limit: 2,
    });
    expect(anchored.targetRecordId).toBe('u-2');
    expect(anchored.hasOlder).toBe(true);
    expect(anchored.records.map((r) => r.uuid)).toEqual(['u-2', 'a-3']);
  });

  it('builds SessionRestoreProjection and reads lastUserPromptAt without writing sidecars', async () => {
    const reader = new SessionTranscriptReader(
      workspaceCwd,
      undefined,
      runtimeBaseDir,
      { allowPersistedIndexCache: false },
    );

    const projection = await reader.readRestoreProjection(SESSION_ID, {
      replay: { kind: 'all', hideInheritedHistory: false },
    });
    expect(projection).toBeDefined();
    expect(projection?.filePath).toBe(filePath);
    expect(projection?.executionEngine).toMatchObject({
      status: 'verified',
      engine: 'legacy',
      recorded: false,
    });
    expect(projection?.runtime.recording.customTitle).toBe(
      'Multi-turn Harness Session',
    );
    expect(projection?.runtime.recording.titleSource).toBe('manual');
    expect(projection?.runtime.recording.lastAssistantModel).toBe(
      'qwen3-coder-plus',
    );
    expect(projection?.runtime.apiHistory.length).toBeGreaterThan(0);
    expect(projection?.replay?.records.map((r) => r.uuid)).toEqual([
      'u-1',
      'a-1',
      'tr-1',
      'a-2',
      'u-2',
      'a-3',
    ]);

    expect(
      await reader.resolveColdPromptTimeScanCandidate(SESSION_ID),
    ).toBeUndefined();
    expect(await reader.getLastUserPromptAt(SESSION_ID)).toBe(
      '2026-04-01T10:01:00.000Z',
    );

    // No sidecars written beside the Harness transcript
    expect(fs.readdirSync(harnessDir)).toEqual([`${SESSION_ID}.jsonl`]);
  });
});
