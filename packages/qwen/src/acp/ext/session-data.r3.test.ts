/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  SERVE_STATUS_EXT_METHODS,
  SESSION_LOAD_UPDATES_METHOD,
} from '@qwen-code/acp-protocol/child/methods.js';
import type { ProjectedChatRecord } from '@qwen-code/acp-protocol/transcript/types.js';
import {
  buildSessionStatsFromMessages,
  clearDiskTranscriptCacheForTest,
  createSessionDataHandlers,
  getDiskTranscriptCacheBytesForTest,
  getDiskTranscriptCacheSizeForTest,
  MAX_DISK_TRANSCRIPT_CACHE_BYTES,
  projectRecordsToSessionUpdates,
  type SessionDataHost,
  SessionRuntimeStatsTracker,
} from './session-data.js';

const SID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const TS = '2026-04-01T10:00:00.000Z';
const tempDirs: string[] = [];

async function makeDir(prefix = 'qwen-r3-'): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

const uRec = (
  uuid: string,
  parentUuid: string | null,
  cwd: string,
  content: unknown,
  extra: Record<string, unknown> = {},
) => ({
  type: 'user',
  uuid,
  parentUuid,
  sessionId: SID,
  cwd,
  timestamp: TS,
  message: { role: 'user', content },
  ...extra,
});

const aRec = (
  uuid: string,
  parentUuid: string | null,
  cwd: string,
  content: unknown[],
  extra: Record<string, unknown> = {},
) => ({
  type: 'assistant',
  uuid,
  parentUuid,
  sessionId: SID,
  cwd,
  timestamp: TS,
  message: { id: `m-${uuid}`, role: 'assistant', model: 'qwen-3.5', content },
  ...extra,
});

const proj = (
  uuid: string,
  parentUuid: string | null,
  type: ProjectedChatRecord['type'],
  extra: Partial<ProjectedChatRecord>,
): ProjectedChatRecord => ({
  uuid,
  parentUuid,
  sessionId: SID,
  cwd: '/w',
  version: 'harness',
  timestamp: TS,
  type,
  ...extra,
});

function makeHost(dir: string, overrides: Partial<SessionDataHost> = {}) {
  const tracker = new SessionRuntimeStatsTracker();
  return new Map(
    createSessionDataHandlers({
      isLive: () => false,
      hasActivePrompt: () => false,
      persistSessionCheckpoint: vi.fn(async () => {}),
      getLiveMessages: () => [],
      getSessionWorkspaceCwd: () => dir,
      getSessionProjectRoot: () => dir,
      getDefaultWorkspaceCwd: () => dir,
      getSessionTranscriptPath: (root, id) => path.join(root, `${id}.jsonl`),
      getFileHistoryManager: () => undefined,
      getSessionRuntimeStats: (id) => tracker.snapshot(id),
      tokenSecret: Buffer.from('r3-test-secret-0123456789abcdef0'),
      ...overrides,
    }),
  );
}

afterEach(async () => {
  clearDiskTranscriptCacheForTest();
  while (tempDirs.length > 0)
    await rm(tempDirs.pop()!, { recursive: true, force: true });
});

describe('R3 review regressions', () => {
  it('pairs tool results to nearest ancestor call and reserves orphan callIds (R3-1)', () => {
    const mkCall = (u: string, p: string | null, name: string) =>
      proj(u, p, 'assistant', {
        message: {
          role: 'model',
          parts: [{ functionCall: { id: 'call_0', name, args: {} } }],
        },
      });
    const mkRes = (u: string, p: string | null, out: string) =>
      proj(u, p, 'tool_result', {
        message: {
          role: 'user',
          parts: [
            {
              functionResponse: {
                id: 'call_0',
                name: 'Bash',
                response: { output: out },
              },
            },
          ],
        },
        toolCallResult: {
          callId: 'call_0',
          status: 'success',
          resultDisplay: out,
        },
      });

    const updates = projectRecordsToSessionUpdates(
      [
        mkCall('a-1', null, 'Read'),
        mkCall('a-2', 'a-1', 'Bash'),
        mkRes('tr-2', 'a-2', 'second'),
      ],
      { finalizeDangling: true },
    ) as Array<Record<string, unknown>>;
    expect(updates.find((u) => u['rawOutput'] === 'second')).toMatchObject({
      toolCallId: 'call_0:2',
      status: 'completed',
    });
    const failed = updates.filter((u) => u['status'] === 'failed');
    expect(failed.map((u) => u['toolCallId'])).toEqual(['call_0']);

    const orphan = projectRecordsToSessionUpdates(
      [
        mkRes('tr-0', null, 'orphan'),
        mkCall('a-1', 'tr-0', 'Read'),
        mkRes('tr-1', 'a-1', 'real'),
      ],
      { finalizeDangling: true },
    ) as Array<Record<string, unknown>>;
    expect(
      orphan.find((u) => u['sessionUpdate'] === 'tool_call')?.['toolCallId'],
    ).toBe('call_0:2');
    expect(orphan.find((u) => u['rawOutput'] === 'real')?.['toolCallId']).toBe(
      'call_0:2',
    );
  });

  it('prefers live usage and Write create toolUseResult over lossy disk copies (R3-2)', async () => {
    const dir = await makeDir('live-');
    const aDisk = aRec('a-1', 'u-1', dir, [
      {
        type: 'tool_use',
        id: 'c-1',
        name: 'Write',
        input: { file_path: 'a.ts' },
      },
    ]);
    const trDisk = uRec(
      'tr-1',
      'a-1',
      dir,
      [{ type: 'tool_result', tool_use_id: 'c-1', content: 'ok' }],
      { toolUseResult: { success: true, file_path: 'a.ts', additions: 0 } },
    );
    await writeFile(
      path.join(dir, `${SID}.jsonl`),
      [uRec('u-1', null, dir, 'Create a.ts'), aDisk, trDisk]
        .map((e) => JSON.stringify(e))
        .join('\n') + '\n',
    );
    const stats = (await makeHost(dir, {
      isLive: () => true,
      getLiveMessages: () => [
        {
          ...aDisk,
          message: {
            ...aDisk.message,
            usage: {
              input_tokens: 120,
              output_tokens: 45,
              cache_read_input_tokens: 20,
            },
          },
        },
        {
          ...trDisk,
          toolUseResult: {
            type: 'create',
            filePath: 'a.ts',
            content: 'l1\nl2\nl3\n',
            structuredPatch: [],
          },
        },
      ],
    }).get(SERVE_STATUS_EXT_METHODS.sessionStats)!({ sessionId: SID })) as {
      models: Record<
        string,
        { api: { totalRequests: number }; tokens: Record<string, number> }
      >;
      files: { totalLinesAdded: number; totalLinesRemoved: number };
    };
    expect(stats.models['qwen-3.5']).toMatchObject({
      api: { totalRequests: 1 },
      tokens: { prompt: 120, candidates: 45, cached: 20 },
    });
    expect(stats.files).toEqual({ totalLinesAdded: 3, totalLinesRemoved: 0 });
  });

  it('excludes rewound turns and sidechain/subagent prompts from stats (R3-3)', async () => {
    const dir = await makeDir('rw-');
    const p1 = uRec('p-1', null, dir, 'Keep 1');
    const sc = uRec('sc-1', 'a-1', dir, 'Delegated', {
      isSidechain: true,
      agentId: 'sub-1',
      origin: { kind: 'human' },
    });
    const entries = [
      p1,
      aRec('a-1', 'p-1', dir, [{ type: 'text', text: 'ok' }]),
      uRec('p-2', 'a-1', dir, 'Rewound 2'),
      aRec('a-2', 'p-2', dir, [
        { type: 'tool_use', id: 'c-rw', name: 'Edit', input: {} },
      ]),
      uRec(
        'tr-2',
        'a-2',
        dir,
        [{ type: 'tool_result', tool_use_id: 'c-rw', content: 'ok' }],
        {
          toolUseResult: { success: true, additions: 42, deletions: 7 },
        },
      ),
      { type: 'active-leaf', leafUuid: 'a-1' },
      sc,
    ];
    await writeFile(
      path.join(dir, `${SID}.jsonl`),
      entries.map((e) => JSON.stringify(e)).join('\n') + '\n',
    );
    const stats = (await makeHost(dir, { isLive: () => true }).get(
      SERVE_STATUS_EXT_METHODS.sessionStats,
    )!({ sessionId: SID })) as {
      promptCount: number;
      tools: { totalCalls: number };
      files: Record<string, number>;
    };
    expect(stats).toMatchObject({
      promptCount: 1,
      tools: { totalCalls: 0 },
      files: { totalLinesAdded: 0, totalLinesRemoved: 0 },
    });

    const direct = buildSessionStatsFromMessages({
      sessionId: SID,
      workspaceCwd: dir,
      messages: [
        p1,
        sc,
        uRec('u-sub', null, dir, 'Sub', {
          parent_tool_use_id: 'toolu_1',
          origin: { kind: 'human' },
        }),
        uRec('u-virt', null, dir, 'Virt', {
          isVirtual: true,
          origin: { kind: 'human' },
        }),
      ],
      runtimeStats: new SessionRuntimeStatsTracker().snapshot(SID),
    }) as { promptCount: number };
    expect(direct.promptCount).toBe(1);
  });

  it('guards key creation (R2-8), workspaceCwd rung (R1-23), cache caps (R3-5), idle->busy (R3-6), rawInput cap (R3-7), and atRecordId flush (R3-8)', async () => {
    // R2-8: nonexistent session never creates key directory
    const base = await makeDir('r3-misc-');
    const unused = path.join(base, 'never-created');
    const noKeyHost = makeHost(base, { tokenSecret: undefined });
    await expect(
      noKeyHost.get(SERVE_STATUS_EXT_METHODS.sessionTranscript)!({
        sessionId: SID,
        cwd: unused,
      }),
    ).rejects.toMatchObject({ code: -32002 });
    await expect(
      noKeyHost.get(SERVE_STATUS_EXT_METHODS.sessionTurnIndex)!({
        sessionId: SID,
        cwd: unused,
      }),
    ).rejects.toMatchObject({ code: -32002 });
    expect(existsSync(unused)).toBe(false);

    // R1-23: live workspaceCwd rung isolated from projectRoot and defaultCwd
    const [wsDir, defDir] = await Promise.all([
      makeDir('ws-'),
      makeDir('def-'),
    ]);
    await Promise.all([
      writeFile(
        path.join(wsDir, `${SID}.jsonl`),
        JSON.stringify(uRec('u-1', null, wsDir, 'from-ws')) + '\n',
      ),
      writeFile(
        path.join(defDir, `${SID}.jsonl`),
        JSON.stringify(uRec('u-1', null, defDir, 'from-def')) + '\n',
      ),
    ]);
    const wsRes = (await makeHost(defDir, {
      isLive: () => true,
      getSessionProjectRoot: () => undefined,
      getSessionWorkspaceCwd: () => wsDir,
      getDefaultWorkspaceCwd: () => defDir,
    }).get(SERVE_STATUS_EXT_METHODS.sessionTranscript)!({
      sessionId: SID,
    })) as { events: Array<{ data: { content?: { text?: string } } }> };
    expect(wsRes.events[0]?.data.content?.text).toBe('from-ws');

    // R3-5: cache entry cap <= 8 and >16 MiB file uncached
    for (let i = 0; i < 10; i++) {
      const d = await makeDir(`c${i}-`);
      await writeFile(
        path.join(d, `${SID}.jsonl`),
        JSON.stringify(uRec(`u-${i}`, null, d, `e-${i}`)) + '\n',
      );
      await makeHost(d).get(SERVE_STATUS_EXT_METHODS.sessionTranscript)!({
        sessionId: SID,
      });
    }
    expect(getDiskTranscriptCacheSizeForTest()).toBeLessThanOrEqual(8);
    expect(getDiskTranscriptCacheBytesForTest()).toBeLessThanOrEqual(
      MAX_DISK_TRANSCRIPT_CACHE_BYTES,
    );
    clearDiskTranscriptCacheForTest();
    const bigDir = await makeDir('big-');
    await writeFile(
      path.join(bigDir, `${SID}.jsonl`),
      JSON.stringify(uRec('u-b', null, bigDir, 'x'.repeat(17 * 1024 * 1024))) +
        '\n',
    );
    await makeHost(bigDir).get(SERVE_STATUS_EXT_METHODS.sessionTurnIndex)!({
      sessionId: SID,
    });
    expect(getDiskTranscriptCacheSizeForTest()).toBe(0);

    // R3-6: idle->busy post-read race suppresses finalizeDangling
    const raceDir = await makeDir('race-');
    await writeFile(
      path.join(raceDir, `${SID}.jsonl`),
      JSON.stringify(
        aRec('a-1', null, raceDir, [
          { type: 'tool_use', id: 'c-r', name: 'Bash', input: {} },
        ]),
      ) + '\n',
    );
    let checks = 0;
    const raceRes = (await makeHost(raceDir, {
      isLive: () => true,
      hasActivePrompt: () => ++checks >= 2,
    }).get(SESSION_LOAD_UPDATES_METHOD)!({ sessionId: SID })) as {
      updates: Array<{ sessionUpdate?: string }>;
    };
    expect(
      raceRes.updates.filter((u) => u.sessionUpdate === 'tool_call_update'),
    ).toHaveLength(0);

    // R3-7: 20 MiB rawInput is bounded under 64 KiB JSON budget
    const inDir = await makeDir('in-');
    await writeFile(
      path.join(inDir, `${SID}.jsonl`),
      JSON.stringify(
        aRec('a-in', null, inDir, [
          {
            type: 'tool_use',
            id: 'c-in',
            name: 'Write',
            input: {
              file_path: 'big.txt',
              content: 'W'.repeat(20 * 1024 * 1024),
            },
          },
        ]),
      ) + '\n',
    );
    const inRes = (await makeHost(inDir).get(
      SERVE_STATUS_EXT_METHODS.sessionTranscript,
    )!({ sessionId: SID, limit: 10 })) as {
      events: Array<{
        data: { sessionUpdate?: string; rawInput?: Record<string, unknown> };
      }>;
    };
    const tc = inRes.events.find((e) => e.data.sessionUpdate === 'tool_call');
    expect(
      Buffer.byteLength(JSON.stringify(tc?.data.rawInput), 'utf8'),
    ).toBeLessThanOrEqual(65_536);
    expect(String(tc?.data.rawInput?.['content'])).toContain('truncated');

    // R3-8: atRecordId + snapshot flushes live checkpoint before resolving anchor
    const atDir = await makeDir('at-');
    const atFile = path.join(atDir, `${SID}.jsonl`);
    const t1 = JSON.stringify(uRec('u-1', null, atDir, 'turn 1'));
    const t2 = JSON.stringify(uRec('u-2', 'u-1', atDir, 'turn 2'));
    await writeFile(atFile, `${t1}\n`);
    let ready = false;
    const atHost = makeHost(atDir, {
      isLive: () => true,
      persistSessionCheckpoint: vi.fn(async () => {
        if (ready) await writeFile(atFile, `${t1}\n${t2}\n`);
      }),
    });
    const snap = (
      (await atHost.get(SERVE_STATUS_EXT_METHODS.sessionTurnIndex)!({
        sessionId: SID,
      })) as { snapshot: string }
    ).snapshot;
    ready = true;
    const atRes = (await atHost.get(
      SERVE_STATUS_EXT_METHODS.sessionTranscript,
    )!({
      sessionId: SID,
      snapshot: snap,
      atRecordId: 'u-2',
      limit: 5,
    })) as {
      targetRecordId?: string;
      events: Array<{ data: { content?: { text?: string } } }>;
    };
    expect(atRes.targetRecordId).toBe('u-2');
    expect(atRes.events[0]?.data.content?.text).toBe('turn 2');

    // Snapshot-anchored beforeRecordId must NOT flush (preserves m: snapshots).
    const memDir = await makeDir('mem-snap-');
    const memFile = path.join(memDir, `${SID}.jsonl`);
    const memLive = [
      uRec('u-1', null, memDir, 'mem 1'),
      uRec('u-2', 'u-1', memDir, 'mem 2'),
    ];
    let allowWrite = false;
    const memFlush = vi.fn(async () => {
      if (allowWrite) {
        await writeFile(
          memFile,
          memLive.map((e) => JSON.stringify(e)).join('\n') + '\n',
        );
      }
    });
    const memHost = makeHost(memDir, {
      isLive: () => true,
      getLiveMessages: () => memLive,
      persistSessionCheckpoint: memFlush,
    });
    const memSnap = (
      (await memHost.get(SERVE_STATUS_EXT_METHODS.sessionTurnIndex)!({
        sessionId: SID,
      })) as { snapshot: string }
    ).snapshot;
    memFlush.mockClear();
    allowWrite = true;
    const memRes = (await memHost.get(
      SERVE_STATUS_EXT_METHODS.sessionTranscript,
    )!({
      sessionId: SID,
      snapshot: memSnap,
      beforeRecordId: 'u-2',
      limit: 5,
    })) as { events: Array<{ data: { content?: { text?: string } } }> };
    expect(memFlush).not.toHaveBeenCalled();
    expect(memRes.events[0]?.data.content?.text).toBe('mem 1');
  });

  it('covers R4 regressions: hook context hiding (R4-2), incomplete finalize guard (R4-3), loadUpdates byte cap (R4-4), live writer path (R4-5), and marker-only stats (R4-7)', async () => {
    // R4-2: hide trailing <qwen:user-prompt-submit-context> block on replay, keep partial tags
    const hookUpdates = projectRecordsToSessionUpdates(
      [
        proj('u-hook', null, 'user', {
          daemonPromptId: 'u-hook',
          message: {
            role: 'user',
            parts: [
              { text: 'real prompt' },
              {
                text: '<qwen:user-prompt-submit-context>\nctx from hook\n</qwen:user-prompt-submit-context>',
              },
            ],
          },
        }),
        proj('u-partial', 'u-hook', 'user', {
          daemonPromptId: 'u-partial',
          message: {
            role: 'user',
            parts: [
              { text: 'pasted' },
              { text: '<qwen:user-prompt-submit-context>\nunclosed' },
            ],
          },
        }),
      ],
      { finalizeDangling: false },
    ) as Array<{ content?: { text?: string } }>;
    expect(hookUpdates.map((u) => u.content?.text)).toEqual([
      'real prompt',
      'pasted',
      '<qwen:user-prompt-submit-context>\nunclosed',
    ]);

    // R4-3: torn trailing tool_result suppresses finalizeDangling on both transcript & loadUpdates
    const tornDir = await makeDir('torn-');
    await writeFile(
      path.join(tornDir, `${SID}.jsonl`),
      JSON.stringify(
        aRec('a-torn', null, tornDir, [
          { type: 'tool_use', id: 'c-torn', name: 'Read', input: {} },
        ]),
      ) + '\n{"type":"user","uuid":"tr-torn","message":{"role":"user"',
    );
    const tornHost = makeHost(tornDir);
    const tornTx = (await tornHost.get(
      SERVE_STATUS_EXT_METHODS.sessionTranscript,
    )!({ sessionId: SID })) as {
      partial?: boolean;
      events: Array<{ data: { sessionUpdate?: string; status?: string } }>;
    };
    expect(tornTx.partial).toBe(true);
    expect(
      tornTx.events.filter(
        (e) =>
          e.data.sessionUpdate === 'tool_call_update' &&
          e.data.status === 'failed',
      ),
    ).toHaveLength(0);
    const tornLoad = (await tornHost.get(SESSION_LOAD_UPDATES_METHOD)!({
      sessionId: SID,
    })) as {
      partial?: boolean;
      updates: Array<{ sessionUpdate?: string; status?: string }>;
    };
    expect(tornLoad.partial).toBe(true);
    expect(
      tornLoad.updates.filter(
        (u) => u.sessionUpdate === 'tool_call_update' && u.status === 'failed',
      ),
    ).toHaveLength(0);

    // R4-4: loadUpdates enforces byte ceiling and throws -32012 transcript_page_too_large
    const capDir = await makeDir('load-cap-');
    await writeFile(
      path.join(capDir, `${SID}.jsonl`),
      JSON.stringify(uRec('u-cap', null, capDir, 'x'.repeat(2_000))) + '\n',
    );
    await expect(
      makeHost(capDir, { maxLoadUpdatesBytes: 512 }).get(
        SESSION_LOAD_UPDATES_METHOD,
      )!({ sessionId: SID }),
    ).rejects.toMatchObject({
      code: -32012,
      data: { errorKind: 'transcript_page_too_large' },
    });

    // R4-5: live session prefers getLiveTranscriptPath over derived path
    const [writerDir, derivedDir] = await Promise.all([
      makeDir('writer-'),
      makeDir('derived-'),
    ]);
    const writerPath = path.join(writerDir, `${SID}.jsonl`);
    await writeFile(
      writerPath,
      JSON.stringify(uRec('u-w', null, writerDir, 'from-writer-path')) + '\n',
    );
    const writerLoad = (await makeHost(derivedDir, {
      isLive: () => true,
      getLiveTranscriptPath: () => writerPath,
    }).get(SESSION_LOAD_UPDATES_METHOD)!({ sessionId: SID })) as {
      updates: Array<{ content?: { text?: string } }>;
    };
    expect(writerLoad.updates[0]?.content?.text).toBe('from-writer-path');

    // R4-7: marker-only disk transcript + live messages without parentUuid counts all live turns
    const markerDir = await makeDir('marker-');
    await writeFile(
      path.join(markerDir, `${SID}.jsonl`),
      JSON.stringify({ type: 'active-leaf', leafUuid: null }) + '\n',
    );
    const markerStats = (await makeHost(markerDir, {
      isLive: () => true,
      getLiveMessages: () => [
        {
          type: 'user',
          uuid: 'lm-1',
          message: { role: 'user', content: 'live 1' },
        },
        {
          type: 'assistant',
          uuid: 'la-1',
          message: {
            id: 'r1',
            role: 'assistant',
            model: 'qwen-3.5',
            usage: { input_tokens: 100, output_tokens: 40 },
            content: [{ type: 'text', text: 'ans 1' }],
          },
        },
        {
          type: 'user',
          uuid: 'lm-2',
          message: { role: 'user', content: 'live 2' },
        },
        {
          type: 'assistant',
          uuid: 'la-2',
          message: {
            id: 'r2',
            role: 'assistant',
            model: 'qwen-3.5',
            usage: { input_tokens: 200, output_tokens: 60 },
            content: [{ type: 'text', text: 'ans 2' }],
          },
        },
      ],
    }).get(SERVE_STATUS_EXT_METHODS.sessionStats)!({ sessionId: SID })) as {
      promptCount: number;
      models: Record<string, { tokens: { total: number } }>;
    };
    expect(markerStats.promptCount).toBe(2);
    expect(markerStats.models['qwen-3.5']?.tokens.total).toBe(400);
  });
});
