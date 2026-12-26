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
import { SessionService } from './sessionService.js';
import { clearChatsDirIndexCacheForTesting } from './session-dir-index-cache.js';
import {
  readSessionTranscriptSnapshot,
  resetSessionTranscriptIndexCacheForTest,
} from './session-transcript-reader.js';

function makeHarnessLines(
  sessionId: string,
  cwd: string,
  options: {
    prompt?: string;
    reply?: string;
    title?: string;
    titleType?: 'custom-title' | 'ai-title';
    timestamp?: string;
    prompt2Timestamp?: string;
  } = {},
): string {
  const ts1 = options.timestamp ?? '2026-04-01T10:00:00.000Z';
  const ts2 = '2026-04-01T10:00:05.000Z';
  const lines: Array<Record<string, unknown>> = [
    {
      type: 'user',
      uuid: `${sessionId}-u1`,
      parentUuid: null,
      isSidechain: false,
      userType: 'external',
      cwd,
      sessionId,
      version: '1.0.0',
      gitBranch: 'feat/harness',
      timestamp: ts1,
      message: {
        role: 'user',
        content: options.prompt ?? 'Hello from harness',
      },
    },
    {
      type: 'assistant',
      uuid: `${sessionId}-a1`,
      parentUuid: `${sessionId}-u1`,
      isSidechain: false,
      userType: 'external',
      cwd,
      sessionId,
      version: '1.0.0',
      gitBranch: 'feat/harness',
      timestamp: ts2,
      message: {
        id: 'msg_1',
        type: 'message',
        role: 'assistant',
        model: 'qwen3-coder-plus',
        stop_reason: 'end_turn',
        stop_sequence: null,
        content: [{ type: 'text', text: options.reply ?? 'Hi from harness' }],
      },
    },
  ];
  if (options.prompt2Timestamp) {
    lines.push({
      type: 'user',
      uuid: `${sessionId}-u2`,
      parentUuid: `${sessionId}-a1`,
      isSidechain: false,
      userType: 'external',
      cwd,
      sessionId,
      version: '1.0.0',
      timestamp: options.prompt2Timestamp,
      message: { role: 'user', content: 'Follow-up prompt' },
    });
  }
  if (options.title) {
    if (options.titleType === 'ai-title') {
      lines.push({
        type: 'ai-title',
        sessionId,
        aiTitle: options.title,
      });
    } else {
      lines.push({
        type: 'custom-title',
        sessionId,
        customTitle: options.title,
      });
    }
  }
  return lines.map((entry) => JSON.stringify(entry)).join('\n') + '\n';
}

function makeLegacyLines(
  sessionId: string,
  cwd: string,
  prompt = 'Hello from legacy',
): string {
  const records = [
    {
      uuid: `${sessionId}-legacy-u1`,
      parentUuid: null,
      sessionId,
      timestamp: '2026-04-01T09:00:00.000Z',
      type: 'user',
      cwd,
      version: '0.32.0',
      message: { role: 'user', parts: [{ text: prompt }] },
    },
    {
      uuid: `${sessionId}-legacy-a1`,
      parentUuid: `${sessionId}-legacy-u1`,
      sessionId,
      timestamp: '2026-04-01T09:00:05.000Z',
      type: 'assistant',
      cwd,
      version: '0.32.0',
      message: { role: 'model', parts: [{ text: 'Legacy reply' }] },
    },
  ];
  return records.map((r) => JSON.stringify(r)).join('\n') + '\n';
}

describe('SessionService read-only Harness transcript support', () => {
  let tmpRoot: string;
  let runtimeBaseDir: string;
  let workspaceCwd: string;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-harness-svc-'));
    runtimeBaseDir = path.join(tmpRoot, 'runtime');
    workspaceCwd = path.join(tmpRoot, 'MyWorkspace');
    fs.mkdirSync(workspaceCwd, { recursive: true });
    clearChatsDirIndexCacheForTesting();
    resetSessionTranscriptIndexCacheForTest();
  });

  afterEach(() => {
    clearChatsDirIndexCacheForTesting();
    resetSessionTranscriptIndexCacheForTest();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('discovers new-format Harness sessions when chats/ does not exist and never writes sidecars', async () => {
    const id = '11111111-1111-4111-8111-111111111111';
    const service = new SessionService(workspaceCwd, { runtimeBaseDir });
    const harnessDir = service.getHarnessProjectDir();
    fs.mkdirSync(harnessDir, { recursive: true });
    const harnessPath = path.join(harnessDir, `${id}.jsonl`);
    fs.writeFileSync(
      harnessPath,
      makeHarnessLines(id, workspaceCwd, {
        prompt: 'Build the dashboard',
        title: 'Dashboard Task',
        titleType: 'ai-title',
        prompt2Timestamp: '2026-04-01T10:05:00.000Z',
      }),
    );

    expect(service.getSessionTranscriptPath(id)).toBe(harnessPath);
    expect(await service.getSessionLocation(id)).toBe('active');
    expect(await service.findSessionIdIgnoringCase(id.toUpperCase())).toBe(id);
    expect(await service.listAllProjectSessionIds('active')).toEqual([id]);
    expect(service.getSessionTitleInfo(id)).toEqual({
      title: 'Dashboard Task',
      source: 'auto',
    });
    expect(await service.countSessionMessages(id)).toBe(3);
    expect(await service.getLastUserPromptAt(id)).toBe(
      '2026-04-01T10:05:00.000Z',
    );

    const listed = await service.listSessions({ forCatalog: true });
    expect(listed.items).toHaveLength(1);
    expect(listed.items[0]).toMatchObject({
      sessionId: id,
      cwd: workspaceCwd,
      prompt: 'Build the dashboard',
      customTitle: 'Dashboard Task',
      titleSource: 'auto',
      gitBranch: 'feat/harness',
      filePath: harnessPath,
    });

    const single = await service.getSessionListItem(id);
    expect(single?.filePath).toBe(harnessPath);
    expect(single?.customTitle).toBe('Dashboard Task');

    const catalogItem = await service.readCatalogSessionItem(id);
    expect(catalogItem?.filePath).toBe(harnessPath);

    const loaded = await service.loadSession(id);
    expect(loaded?.filePath).toBe(harnessPath);
    expect(loaded?.conversation.messages).toHaveLength(3);
    expect(loaded?.lastCompletedUuid).toBe(`${id}-u2`);

    // Read-only invariant: no legacy sidecars created in harnessDir
    expect(fs.readdirSync(harnessDir)).toEqual([`${id}.jsonl`]);
  });

  it('lists mixed legacy + new-format sessions and prefers new-format on ID collision', async () => {
    const sharedId = '22222222-2222-4222-8222-222222222222';
    const legacyOnlyId = '33333333-3333-4333-8333-333333333333';
    const harnessOnlyId = '44444444-4444-4444-8444-444444444444';

    const service = new SessionService(workspaceCwd, { runtimeBaseDir });
    const chatsDir = service.getChatsDirForArchiveState('active');
    const harnessDir = service.getHarnessProjectDir();
    fs.mkdirSync(chatsDir, { recursive: true });
    fs.mkdirSync(harnessDir, { recursive: true });

    // Legacy copies
    const legacySharedPath = path.join(chatsDir, `${sharedId}.jsonl`);
    const legacyOnlyPath = path.join(chatsDir, `${legacyOnlyId}.jsonl`);
    fs.writeFileSync(
      legacySharedPath,
      makeLegacyLines(sharedId, workspaceCwd, 'Legacy copy of shared'),
    );
    fs.writeFileSync(
      legacyOnlyPath,
      makeLegacyLines(legacyOnlyId, workspaceCwd, 'Legacy only prompt'),
    );

    // Harness copies
    const harnessSharedPath = path.join(harnessDir, `${sharedId}.jsonl`);
    const harnessOnlyPath = path.join(harnessDir, `${harnessOnlyId}.jsonl`);
    fs.writeFileSync(
      harnessSharedPath,
      makeHarnessLines(sharedId, workspaceCwd, {
        prompt: 'New harness copy of shared',
        title: 'Harness Shared Title',
      }),
    );
    fs.writeFileSync(
      harnessOnlyPath,
      makeHarnessLines(harnessOnlyId, workspaceCwd, {
        prompt: 'Harness only prompt',
      }),
    );

    // Distinct mtimes for deterministic ordering
    const t1 = new Date('2026-04-01T10:00:00Z');
    const t2 = new Date('2026-04-01T11:00:00Z');
    const t3 = new Date('2026-04-01T12:00:00Z');
    fs.utimesSync(legacyOnlyPath, t1, t1);
    fs.utimesSync(legacySharedPath, t1, t1);
    fs.utimesSync(harnessSharedPath, t2, t2);
    fs.utimesSync(harnessOnlyPath, t3, t3);

    // Collision preference checks
    expect(service.getSessionTranscriptPath(sharedId)).toBe(harnessSharedPath);
    expect(service.getSessionTitleInfo(sharedId)).toEqual({
      title: 'Harness Shared Title',
      source: 'manual',
    });

    const page1 = await service.listSessions({ size: 2, forCatalog: true });
    expect(page1.items.map((i) => i.sessionId)).toEqual([
      harnessOnlyId,
      sharedId,
    ]);
    expect(page1.items[1]).toMatchObject({
      sessionId: sharedId,
      prompt: 'New harness copy of shared',
      customTitle: 'Harness Shared Title',
      filePath: harnessSharedPath,
    });
    expect(page1.hasMore).toBe(true);
    expect(page1.nextCursor).toBeDefined();

    const page2 = await service.listSessions({
      size: 2,
      cursor: page1.nextCursor,
      forCatalog: true,
    });
    expect(page2.items.map((i) => i.sessionId)).toEqual([legacyOnlyId]);
    expect(page2.items[0]?.filePath).toBe(legacyOnlyPath);
    expect(page2.hasMore).toBe(false);

    const allIds = await service.listAllProjectSessionIds('active');
    expect(new Set(allIds)).toEqual(
      new Set([sharedId, legacyOnlyId, harnessOnlyId]),
    );
    expect(allIds).toHaveLength(3);
  });

  it('uses truncated + djb2 Harness bucket for workspace paths over 200 characters', async () => {
    const longDirName = 'segment-'.repeat(28) + 'leaf';
    const longWorkspace = path.join(tmpRoot, longDirName);
    fs.mkdirSync(longWorkspace, { recursive: true });
    const id = '55555555-5555-4555-8555-555555555555';

    const service = new SessionService(longWorkspace, { runtimeBaseDir });
    const expectedBucket = sanitizeHarnessPath(longWorkspace);
    expect(expectedBucket.length).toBeGreaterThan(200);
    expect(service.getHarnessProjectDir()).toBe(
      path.join(runtimeBaseDir, 'projects', expectedBucket),
    );

    fs.mkdirSync(service.getHarnessProjectDir(), { recursive: true });
    const filePath = path.join(service.getHarnessProjectDir(), `${id}.jsonl`);
    fs.writeFileSync(
      filePath,
      makeHarnessLines(id, longWorkspace, { prompt: 'Long path prompt' }),
    );

    expect(await service.getSessionLocation(id)).toBe('active');
    const listed = await service.listSessions();
    expect(listed.items.map((item) => item.sessionId)).toEqual([id]);
  });

  it('recognizes Harness transcripts whose first line exceeds 64 KiB and rejects mismatched sessionId', async () => {
    const largeId = '66666666-6666-4666-8666-666666666666';
    const mismatchedId = '77777777-7777-4777-8777-777777777777';
    const otherId = '88888888-8888-4888-8888-888888888888';
    const service = new SessionService(workspaceCwd, { runtimeBaseDir });
    const harnessDir = service.getHarnessProjectDir();
    fs.mkdirSync(harnessDir, { recursive: true });

    // First line > 80 KiB (simulating Turn 1 with an inline base64 screenshot),
    // total file > 128 KiB so head+tail meta path is exercised too.
    const bigPayload = 'A'.repeat(90_000);
    const largePath = path.join(harnessDir, `${largeId}.jsonl`);
    const largeLines = [
      JSON.stringify({
        type: 'user',
        uuid: 'large-u1',
        parentUuid: null,
        isSidechain: false,
        userType: 'external',
        cwd: workspaceCwd,
        sessionId: largeId,
        version: '1.0.0',
        timestamp: '2026-04-01T10:00:00.000Z',
        message: {
          role: 'user',
          content: [
            { type: 'text', text: 'Inspect screenshot' },
            {
              type: 'image',
              source: {
                type: 'base64',
                media_type: 'image/png',
                data: bigPayload,
              },
            },
          ],
        },
      }),
      JSON.stringify({
        type: 'assistant',
        uuid: 'large-a1',
        parentUuid: 'large-u1',
        isSidechain: false,
        userType: 'external',
        cwd: workspaceCwd,
        sessionId: largeId,
        version: '1.0.0',
        timestamp: '2026-04-01T10:00:05.000Z',
        message: {
          id: 'msg_big',
          type: 'message',
          role: 'assistant',
          model: 'qwen3-coder-plus',
          stop_reason: 'end_turn',
          stop_sequence: null,
          content: [{ type: 'text', text: 'B'.repeat(50_000) }],
        },
      }),
      JSON.stringify({
        type: 'last-prompt',
        sessionId: largeId,
        lastPrompt: 'Inspect screenshot',
      }),
      JSON.stringify({
        type: 'custom-title',
        sessionId: largeId,
        customTitle: 'Screenshot Session',
      }),
    ].join('\n');
    fs.writeFileSync(largePath, `${largeLines}\n`);

    expect(await service.getSessionLocation(largeId)).toBe('active');
    const listItem = await service.getSessionListItem(largeId);
    expect(listItem).toMatchObject({
      sessionId: largeId,
      customTitle: 'Screenshot Session',
    });
    const loaded = await service.loadSession(largeId);
    expect(loaded?.conversation.messages).toHaveLength(2);
    const snap = await readSessionTranscriptSnapshot(largePath, largeId);
    expect(snap?.executionEngine).toMatchObject({
      status: 'verified',
      engine: 'legacy',
    });

    // Mismatched sessionId inside JSONL must fail ownership checks instead of
    // being masked by fallbackSessionId.
    const mismatchPath = path.join(harnessDir, `${mismatchedId}.jsonl`);
    fs.writeFileSync(
      mismatchPath,
      makeHarnessLines(otherId, workspaceCwd, { prompt: 'Wrong owner' }),
    );
    const mismatchSnap = await readSessionTranscriptSnapshot(
      mismatchPath,
      mismatchedId,
    );
    expect(mismatchSnap?.executionEngine.status).toBe('unavailable');
    expect(await service.loadSession(mismatchedId)).toBeUndefined();
    expect(await service.countSessionMessages(mismatchedId)).toBe(0);
  });

  it('does not hide a legacy session when a non-regular entry with the same ID exists in harnessDir', async () => {
    const id = '99999999-9999-4999-8999-999999999999';
    const service = new SessionService(workspaceCwd, { runtimeBaseDir });
    const chatsDir = service.getChatsDirForArchiveState('active');
    const harnessDir = service.getHarnessProjectDir();
    fs.mkdirSync(chatsDir, { recursive: true });
    fs.mkdirSync(harnessDir, { recursive: true });

    const legacyPath = path.join(chatsDir, `${id}.jsonl`);
    fs.writeFileSync(
      legacyPath,
      makeLegacyLines(id, workspaceCwd, 'Legacy OK'),
    );
    // Directory (non-regular) with the colliding filename in harnessDir
    fs.mkdirSync(path.join(harnessDir, `${id}.jsonl`));

    const listed = await service.listSessions({ forCatalog: true });
    expect(listed.items.map((item) => item.sessionId)).toEqual([id]);
    expect(listed.items[0]?.filePath).toBe(legacyPath);
  });

  it('falls back to a readable legacy twin when a same-id Harness file is 0 bytes or corrupt', async () => {
    const emptyId = 'aaaaaaaa-1111-4111-8111-111111111111';
    const corruptId = 'bbbbbbbb-2222-4222-8222-222222222222';
    const service = new SessionService(workspaceCwd, { runtimeBaseDir });
    const chatsDir = service.getChatsDirForArchiveState('active');
    const harnessDir = service.getHarnessProjectDir();
    fs.mkdirSync(chatsDir, { recursive: true });
    fs.mkdirSync(harnessDir, { recursive: true });

    const emptyLegacyPath = path.join(chatsDir, `${emptyId}.jsonl`);
    const corruptLegacyPath = path.join(chatsDir, `${corruptId}.jsonl`);
    fs.writeFileSync(
      emptyLegacyPath,
      makeLegacyLines(emptyId, workspaceCwd, 'Legacy behind 0-byte harness'),
    );
    fs.writeFileSync(
      corruptLegacyPath,
      makeLegacyLines(corruptId, workspaceCwd, 'Legacy behind corrupt harness'),
    );

    // 0-byte and corrupt regular files with the same IDs in harnessDir
    fs.writeFileSync(path.join(harnessDir, `${emptyId}.jsonl`), '');
    fs.writeFileSync(
      path.join(harnessDir, `${corruptId}.jsonl`),
      'not valid jsonl\n',
    );

    for (const [id, legacyPath, expectedPrompt] of [
      [emptyId, emptyLegacyPath, 'Legacy behind 0-byte harness'],
      [corruptId, corruptLegacyPath, 'Legacy behind corrupt harness'],
    ] as const) {
      expect(service.getSessionTranscriptPath(id)).toBe(legacyPath);
      expect(await service.getSessionLocation(id)).toBe('active');
      const item = await service.getSessionListItem(id);
      expect(item).toMatchObject({
        sessionId: id,
        prompt: expectedPrompt,
        filePath: legacyPath,
      });
      expect(await service.countSessionMessages(id)).toBe(2);
      expect(await service.getLastUserPromptAt(id)).toBe(
        '2026-04-01T09:00:00.000Z',
      );
      const loaded = await service.loadSession(id);
      expect(loaded?.conversation.messages).toHaveLength(2);
    }

    const listed = await service.listSessions({ forCatalog: true });
    expect(new Set(listed.items.map((i) => i.sessionId))).toEqual(
      new Set([emptyId, corruptId]),
    );
  });

  it('falls back to a readable legacy twin when a same-id Harness file has only title metadata or a foreign sessionId', async () => {
    const titleOnlyId = 'cccccccc-3333-4333-8333-333333333333';
    const foreignId = 'dddddddd-4444-4444-8444-444444444444';
    const otherId = 'eeeeeeee-5555-4555-8555-555555555555';
    const service = new SessionService(workspaceCwd, { runtimeBaseDir });
    const chatsDir = service.getChatsDirForArchiveState('active');
    const harnessDir = service.getHarnessProjectDir();
    fs.mkdirSync(chatsDir, { recursive: true });
    fs.mkdirSync(harnessDir, { recursive: true });

    const titleOnlyLegacyPath = path.join(chatsDir, `${titleOnlyId}.jsonl`);
    const foreignLegacyPath = path.join(chatsDir, `${foreignId}.jsonl`);
    fs.writeFileSync(
      titleOnlyLegacyPath,
      makeLegacyLines(titleOnlyId, workspaceCwd, 'Legacy behind title-only'),
    );
    fs.writeFileSync(
      foreignLegacyPath,
      makeLegacyLines(foreignId, workspaceCwd, 'Legacy behind foreign-id'),
    );

    fs.writeFileSync(
      path.join(harnessDir, `${titleOnlyId}.jsonl`),
      JSON.stringify({ type: 'custom-title', customTitle: 'Orphan Title' }) +
        '\n',
    );
    fs.writeFileSync(
      path.join(harnessDir, `${foreignId}.jsonl`),
      makeHarnessLines(otherId, workspaceCwd, { prompt: 'Foreign session' }),
    );

    expect(service.getSessionTranscriptPath(titleOnlyId)).toBe(
      titleOnlyLegacyPath,
    );
    expect(service.getSessionTranscriptPath(foreignId)).toBe(foreignLegacyPath);
    const listed = await service.listSessions({ forCatalog: true });
    expect(new Set(listed.items.map((i) => i.sessionId))).toEqual(
      new Set([titleOnlyId, foreignId]),
    );
    expect(listed.items.find((i) => i.sessionId === titleOnlyId)?.prompt).toBe(
      'Legacy behind title-only',
    );
    expect(listed.items.find((i) => i.sessionId === foreignId)?.prompt).toBe(
      'Legacy behind foreign-id',
    );
  });
});
