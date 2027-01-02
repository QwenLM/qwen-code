/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SessionService } from './sessionService.js';
import {
  SESSION_ARTIFACT_PERSISTENCE_VERSION,
  stableSessionArtifactId,
} from './session-artifact-persistence.js';
import { clearChatsDirIndexCacheForTesting } from './session-dir-index-cache.js';
import { resetSessionTranscriptIndexCacheForTest } from './session-transcript-reader.js';

function makeHarnessLines(
  sessionId: string,
  cwd: string,
  options: { prompt?: string; reply?: string; title?: string } = {},
): string {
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
      timestamp: '2026-04-01T10:00:00.000Z',
      message: { role: 'user', content: options.prompt ?? 'Hello harness' },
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
      timestamp: '2026-04-01T10:00:01.000Z',
      message: { role: 'assistant', content: options.reply ?? 'Hi there' },
    },
  ];
  if (options.title) {
    lines.push({
      type: 'custom-title',
      sessionId,
      customTitle: options.title,
      titleSource: 'manual',
    });
  }
  return lines.map((entry) => JSON.stringify(entry)).join('\n') + '\n';
}

function makeLegacyLines(
  sessionId: string,
  cwd: string,
  prompt: string,
  title?: string,
): string {
  const records: Array<Record<string, unknown>> = [
    {
      uuid: `${sessionId}-legacy-u1`,
      parentUuid: null,
      sessionId,
      timestamp: '2026-04-01T08:00:00.000Z',
      type: 'user',
      cwd,
      version: '0.32.0',
      message: { role: 'user', parts: [{ text: prompt }] },
    },
  ];
  if (title) {
    records.push({
      uuid: `${sessionId}-legacy-title`,
      parentUuid: `${sessionId}-legacy-u1`,
      sessionId,
      timestamp: '2026-04-01T08:00:02.000Z',
      type: 'system',
      subtype: 'custom_title',
      cwd,
      version: '0.32.0',
      systemPayload: { customTitle: title, titleSource: 'manual' },
    });
  }
  return records.map((record) => JSON.stringify(record)).join('\n') + '\n';
}

describe('SessionService Harness write edge cases', () => {
  let tmpRoot: string;
  let runtimeBaseDir: string;
  let workspaceCwd: string;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-harness-edge-'));
    runtimeBaseDir = path.join(tmpRoot, 'runtime');
    workspaceCwd = path.join(tmpRoot, 'workspace');
    fs.mkdirSync(runtimeBaseDir, { recursive: true });
    fs.mkdirSync(workspaceCwd, { recursive: true });
    clearChatsDirIndexCacheForTesting();
    resetSessionTranscriptIndexCacheForTest();
  });

  afterEach(() => {
    clearChatsDirIndexCacheForTesting();
    resetSessionTranscriptIndexCacheForTest();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('deduplicates Harness custom-title against same-ID legacy shadow in findSessionTitlesByPrefix', async () => {
    const id = '10101010-1010-4010-8010-101010101010';
    const service = new SessionService(workspaceCwd, { runtimeBaseDir });
    const harnessDir = service.getHarnessProjectDir();
    const chatsDir = service.getChatsDirForArchiveState('active');
    fs.mkdirSync(harnessDir, { recursive: true });
    fs.mkdirSync(chatsDir, { recursive: true });

    fs.writeFileSync(
      path.join(harnessDir, `${id}.jsonl`),
      makeHarnessLines(id, workspaceCwd, {
        prompt: 'Harness prompt',
        title: 'SharedPrefix Alpha',
      }),
    );
    fs.writeFileSync(
      path.join(chatsDir, `${id}.jsonl`),
      makeLegacyLines(
        id,
        workspaceCwd,
        'Legacy prompt',
        'SharedPrefix Legacy Shadow',
      ),
    );

    const titles = await service.findSessionTitlesByPrefix('sharedprefix');
    expect(titles).toEqual(['SharedPrefix Alpha']);
  });

  it('rolls back legacy rename when Harness archive move fails for same-ID shadow pair', async () => {
    const id = '20202020-2020-4020-8020-202020202020';
    const service = new SessionService(workspaceCwd, { runtimeBaseDir });
    const harnessDir = service.getHarnessProjectDir();
    const chatsDir = service.getChatsDirForArchiveState('active');
    const legacyActivePath = path.join(chatsDir, `${id}.jsonl`);
    const legacyArchivedPath = path.join(
      service.getChatsDirForArchiveState('archived'),
      `${id}.jsonl`,
    );
    const harnessActivePath = path.join(harnessDir, `${id}.jsonl`);
    const harnessArchivedPath = path.join(harnessDir, 'archive', `${id}.jsonl`);
    const legacyContent = makeLegacyLines(
      id,
      workspaceCwd,
      'Legacy rollback payload',
    );
    const harnessContent = makeHarnessLines(id, workspaceCwd, {
      prompt: 'Harness rollback',
    });

    fs.mkdirSync(harnessDir, { recursive: true });
    fs.mkdirSync(chatsDir, { recursive: true });
    fs.writeFileSync(legacyActivePath, legacyContent);
    fs.writeFileSync(harnessActivePath, harnessContent);

    // Let legacy rename succeed and fail only on the Harness→archive rename
    // inside renameFilesWithRollback so rollback is genuinely exercised.
    const realRenameSync = fs.renameSync.bind(fs);
    const renameSpy = vi
      .spyOn(fs, 'renameSync')
      .mockImplementation((oldPath, newPath) => {
        if (String(oldPath) === harnessActivePath) {
          throw Object.assign(new Error('simulated harness rename failure'), {
            code: 'EACCES',
          });
        }
        return realRenameSync(oldPath, newPath);
      });

    try {
      const res = await service.archiveSessions([id]);
      expect(res.archived).toEqual([]);
      expect(res.errors).toHaveLength(1);
      expect(res.errors[0]?.error.message).toContain('EACCES');
      expect(renameSpy.mock.calls.length).toBeGreaterThanOrEqual(3);
      expect(fs.readFileSync(legacyActivePath, 'utf8')).toBe(legacyContent);
      expect(fs.readFileSync(harnessActivePath, 'utf8')).toBe(harnessContent);
      expect(fs.existsSync(legacyArchivedPath)).toBe(false);
      expect(fs.existsSync(harnessArchivedPath)).toBe(false);
    } finally {
      renameSpy.mockRestore();
    }
  });

  it('routes artifact journal reads and removals to the legacy file on dual-format sessions and skips Harness-only sessions', async () => {
    const dualId = '30303030-3030-4030-8030-303030303030';
    const harnessOnlyId = '31313131-3131-4131-8131-313131313131';
    const service = new SessionService(workspaceCwd, { runtimeBaseDir });
    const harnessDir = service.getHarnessProjectDir();
    const chatsDir = service.getChatsDirForArchiveState('active');
    fs.mkdirSync(harnessDir, { recursive: true });
    fs.mkdirSync(chatsDir, { recursive: true });

    const harnessPath = path.join(harnessDir, `${dualId}.jsonl`);
    const harnessBytes = makeHarnessLines(dualId, workspaceCwd, {
      prompt: 'Harness primary',
    });
    fs.writeFileSync(harnessPath, harnessBytes);
    fs.writeFileSync(
      path.join(harnessDir, `${harnessOnlyId}.jsonl`),
      makeHarnessLines(harnessOnlyId, workspaceCwd, { prompt: 'Harness only' }),
    );

    const legacyPath = path.join(chatsDir, `${dualId}.jsonl`);
    const stamp = '2026-04-01T08:00:00.000Z';
    const artifactId = stableSessionArtifactId(dualId, 'workspace:report.md');
    const legacyRecords = [
      {
        uuid: 'u-1',
        parentUuid: null,
        sessionId: dualId,
        cwd: workspaceCwd,
        timestamp: stamp,
        version: '0.32.0',
        type: 'user',
        message: { role: 'user', parts: [{ text: 'Make report' }] },
      },
      {
        uuid: 'art-1',
        parentUuid: 'u-1',
        sessionId: dualId,
        cwd: workspaceCwd,
        timestamp: stamp,
        version: '0.32.0',
        type: 'system',
        subtype: 'session_artifact_event',
        systemPayload: {
          v: SESSION_ARTIFACT_PERSISTENCE_VERSION,
          sessionId: dualId,
          sequence: 1,
          recordedAt: stamp,
          changes: [
            {
              action: 'created',
              artifactId,
              artifact: {
                id: artifactId,
                title: 'Report',
                kind: 'file',
                storage: 'workspace',
                workspacePath: 'report.md',
                source: 'tool',
                status: 'available',
                retention: 'restorable',
                clientRetained: false,
                createdAt: stamp,
                updatedAt: stamp,
              },
            },
          ],
        },
      },
      {
        uuid: 'a-1',
        parentUuid: 'u-1',
        sessionId: dualId,
        cwd: workspaceCwd,
        timestamp: stamp,
        version: '0.32.0',
        type: 'assistant',
        message: { role: 'model', parts: [{ text: 'Done' }] },
      },
    ];
    fs.writeFileSync(
      legacyPath,
      legacyRecords.map((r) => JSON.stringify(r)).join('\n') + '\n',
    );

    // Dual-format session selects the legacy transcript for artifact journal ops.
    const candidate = await service.resolveArtifactScanCandidate(dualId);
    expect(candidate?.filePath).toBe(legacyPath);
    expect(
      await service.resolveArtifactScanCandidate(harnessOnlyId),
    ).toBeUndefined();
    expect(
      await service.readSessionArtifactSnapshot(harnessOnlyId),
    ).toBeUndefined();

    const snapBefore = await service.readSessionArtifactSnapshot(dualId);
    expect(snapBefore?.artifacts.map((a) => a.id)).toEqual([artifactId]);

    const lease = await service.acquireSessionMaintenanceLease(dualId, {
      processKind: 'daemon',
      reclaimPolicy: 'never',
    });
    try {
      const removed = await service.removeSessionArtifactsForLibrary(
        dualId,
        [artifactId],
        {
          assertStorageUnchanged: async () => {},
          assertCanMutate: () => {},
        },
      );
      expect(removed).toEqual([artifactId]);
    } finally {
      await lease.release();
    }

    const snapAfter = await service.readSessionArtifactSnapshot(dualId);
    expect(snapAfter?.artifacts).toEqual([]);
    // Harness transcript must remain completely untouched by legacy artifact writes.
    expect(fs.readFileSync(harnessPath, 'utf8')).toBe(harnessBytes);
  });

  it('refuses foreign-project Harness files on archiveSessions and removeSession without mutating them', async () => {
    const foreignId = '40404040-4040-4040-8040-404040404040';
    const ownId = '41414141-4141-4141-8141-414141414141';
    const foreignCwd = path.join(tmpRoot, 'other-workspace');
    const service = new SessionService(workspaceCwd, { runtimeBaseDir });
    const harnessDir = service.getHarnessProjectDir();
    const foreignFile = path.join(harnessDir, `${foreignId}.jsonl`);
    const ownFile = path.join(harnessDir, `${ownId}.jsonl`);
    const foreignContent = makeHarnessLines(foreignId, foreignCwd, {
      prompt: 'Foreign project session',
    });
    fs.mkdirSync(harnessDir, { recursive: true });
    fs.writeFileSync(foreignFile, foreignContent);
    fs.writeFileSync(
      ownFile,
      makeHarnessLines(ownId, workspaceCwd, { prompt: 'In-project control' }),
    );

    const archiveRes = await service.archiveSessions([foreignId, ownId]);
    expect(archiveRes.archived).toEqual([ownId]);
    expect(archiveRes.errors).toEqual([]);
    expect(archiveRes.notFound).toEqual([foreignId]);
    expect(fs.readFileSync(foreignFile, 'utf8')).toBe(foreignContent);
    expect(
      fs.existsSync(path.join(harnessDir, 'archive', `${foreignId}.jsonl`)),
    ).toBe(false);
    expect(
      fs.existsSync(
        path.join(
          service.getChatsDirForArchiveState('active'),
          `${foreignId}.jsonl`,
        ),
      ),
    ).toBe(false);

    expect(await service.removeSession(foreignId)).toBe(false);
    expect(fs.readFileSync(foreignFile, 'utf8')).toBe(foreignContent);
    expect(await service.removeSession(ownId)).toBe(true);
  });

  it('preserves Harness transcript when resolving cross-format archive and unarchive conflicts', async () => {
    const archiveConflictId = '50505050-5050-4050-8050-505050505050';
    const unarchiveConflictId = '60606060-6060-4060-8060-606060606060';
    const service = new SessionService(workspaceCwd, { runtimeBaseDir });
    const harnessDir = service.getHarnessProjectDir();
    const harnessArchiveDir = path.join(harnessDir, 'archive');
    const legacyActiveDir = service.getChatsDirForArchiveState('active');
    const legacyArchiveDir = service.getChatsDirForArchiveState('archived');
    fs.mkdirSync(harnessArchiveDir, { recursive: true });
    fs.mkdirSync(legacyArchiveDir, { recursive: true });

    // Cross-format conflict 1: harness active + legacy archived
    const hActive1 = path.join(harnessDir, `${archiveConflictId}.jsonl`);
    const hArchived1 = path.join(
      harnessArchiveDir,
      `${archiveConflictId}.jsonl`,
    );
    const lArchived1 = path.join(
      legacyArchiveDir,
      `${archiveConflictId}.jsonl`,
    );
    fs.writeFileSync(
      hActive1,
      makeHarnessLines(archiveConflictId, workspaceCwd, {
        prompt: 'Active harness to preserve',
      }),
    );
    fs.writeFileSync(
      lArchived1,
      makeLegacyLines(archiveConflictId, workspaceCwd, 'Older archived legacy'),
    );

    const archiveRes = await service.archiveSessions([archiveConflictId], {
      resolveConflicts: true,
    });
    expect(archiveRes.archived).toEqual([archiveConflictId]);
    expect(archiveRes.resolvedConflicts).toEqual([archiveConflictId]);
    expect(fs.existsSync(hActive1)).toBe(false);
    expect(fs.existsSync(hArchived1)).toBe(true);
    expect(fs.existsSync(lArchived1)).toBe(true);

    // Cross-format conflict 2: harness archived + legacy active
    const hArchived2 = path.join(
      harnessArchiveDir,
      `${unarchiveConflictId}.jsonl`,
    );
    const hActive2 = path.join(harnessDir, `${unarchiveConflictId}.jsonl`);
    const lActive2 = path.join(legacyActiveDir, `${unarchiveConflictId}.jsonl`);
    fs.writeFileSync(
      hArchived2,
      makeHarnessLines(unarchiveConflictId, workspaceCwd, {
        prompt: 'Archived harness to preserve',
      }),
    );
    fs.writeFileSync(
      lActive2,
      makeLegacyLines(unarchiveConflictId, workspaceCwd, 'Active legacy'),
    );

    const unarchiveRes = await service.unarchiveSessions(
      [unarchiveConflictId],
      { resolveConflicts: true },
    );
    expect(unarchiveRes.unarchived).toEqual([unarchiveConflictId]);
    expect(unarchiveRes.resolvedConflicts).toEqual([unarchiveConflictId]);
    expect(fs.existsSync(hArchived2)).toBe(false);
    expect(fs.existsSync(hActive2)).toBe(true);
    expect(fs.existsSync(lActive2)).toBe(true);
  });

  it('keeps legacy twin searchable and marks Harness-only oversized files truncated when exceeding search byte cap', async () => {
    const prevDisable = process.env['QWEN_DISABLE_RUST_SESSION_SEARCH'];
    process.env['QWEN_DISABLE_RUST_SESSION_SEARCH'] = '1';
    try {
      const pairedId = '70707070-7070-4070-8070-707070707070';
      const harnessOnlyId = '71717171-7171-4171-8171-717171717171';
      const service = new SessionService(workspaceCwd, { runtimeBaseDir });
      const harnessDir = service.getHarnessProjectDir();
      const chatsDir = service.getChatsDirForArchiveState('active');
      fs.mkdirSync(harnessDir, { recursive: true });
      fs.mkdirSync(chatsDir, { recursive: true });

      const pairedHarnessPath = path.join(harnessDir, `${pairedId}.jsonl`);
      fs.writeFileSync(
        pairedHarnessPath,
        makeHarnessLines(pairedId, workspaceCwd, {
          prompt: 'Oversized paired harness',
        }),
      );
      fs.truncateSync(pairedHarnessPath, 257 * 1024 * 1024);
      fs.writeFileSync(
        path.join(chatsDir, `${pairedId}.jsonl`),
        makeLegacyLines(
          pairedId,
          workspaceCwd,
          'oversized-harness-legacy-fallback-needle',
        ),
      );

      const pairedRes = await service.searchSessionContent(
        'oversized-harness-legacy-fallback-needle',
      );
      expect(pairedRes.hits.map((h) => h.sessionId)).toEqual([pairedId]);
      expect(pairedRes.truncated).toBeFalsy();

      // Add a Harness-only oversized file (no legacy twin) — search must
      // disclose truncation rather than reporting a complete empty result.
      const onlyHarnessPath = path.join(harnessDir, `${harnessOnlyId}.jsonl`);
      fs.writeFileSync(
        onlyHarnessPath,
        makeHarnessLines(harnessOnlyId, workspaceCwd, {
          prompt: 'oversized-only-missing-needle',
        }),
      );
      fs.truncateSync(onlyHarnessPath, 257 * 1024 * 1024);

      const onlyRes = await service.searchSessionContent(
        'oversized-only-missing-needle',
      );
      expect(onlyRes.hits).toEqual([]);
      expect(onlyRes.truncated).toBe(true);
    } finally {
      if (prevDisable === undefined) {
        delete process.env['QWEN_DISABLE_RUST_SESSION_SEARCH'];
      } else {
        process.env['QWEN_DISABLE_RUST_SESSION_SEARCH'] = prevDisable;
      }
    }
  });

  it('memoizes Harness head metadata between shadow pre-scan and search phase', async () => {
    const prevDisable = process.env['QWEN_DISABLE_RUST_SESSION_SEARCH'];
    process.env['QWEN_DISABLE_RUST_SESSION_SEARCH'] = '1';
    const openSpy = vi.spyOn(fs.promises, 'open');
    try {
      const id = '80808080-8080-4080-8080-808080808080';
      const service = new SessionService(workspaceCwd, { runtimeBaseDir });
      const harnessDir = service.getHarnessProjectDir();
      const chatsDir = service.getChatsDirForArchiveState('active');
      fs.mkdirSync(harnessDir, { recursive: true });
      fs.mkdirSync(chatsDir, { recursive: true });

      const harnessPath = path.join(harnessDir, `${id}.jsonl`);
      fs.writeFileSync(
        harnessPath,
        makeHarnessLines(id, workspaceCwd, { prompt: 'memoized-meta-needle' }),
      );
      fs.writeFileSync(
        path.join(chatsDir, `${id}.jsonl`),
        makeLegacyLines(id, workspaceCwd, 'shadowed legacy text'),
      );

      const res = await service.searchSessionContent('memoized-meta-needle');
      expect(res.hits.map((h) => h.sessionId)).toEqual([id]);
      const harnessOpens = openSpy.mock.calls.filter(
        ([p]) => String(p) === harnessPath,
      );
      // 1 open for head/tail meta during pre-scan + 1 open for full read
      // (no duplicate meta open in searchHarnessSessionFileForQuery).
      expect(harnessOpens).toHaveLength(2);
    } finally {
      openSpy.mockRestore();
      if (prevDisable === undefined) {
        delete process.env['QWEN_DISABLE_RUST_SESSION_SEARCH'];
      } else {
        process.env['QWEN_DISABLE_RUST_SESSION_SEARCH'] = prevDisable;
      }
    }
  });

  it('rejects foreign-project Harness files from head metadata before full search read', async () => {
    const prevDisable = process.env['QWEN_DISABLE_RUST_SESSION_SEARCH'];
    process.env['QWEN_DISABLE_RUST_SESSION_SEARCH'] = '1';
    const openSpy = vi.spyOn(fs.promises, 'open');
    try {
      const foreignId = 'aaaa1515-1515-4515-8515-151515151515';
      const foreignCwd = path.join(tmpRoot, 'OtherWorkspace');
      const service = new SessionService(workspaceCwd, { runtimeBaseDir });
      const harnessDir = service.getHarnessProjectDir();
      fs.mkdirSync(harnessDir, { recursive: true });
      const foreignPath = path.join(harnessDir, `${foreignId}.jsonl`);
      const bigBody = 'x'.repeat(200 * 1024);
      fs.writeFileSync(
        foreignPath,
        makeHarnessLines(foreignId, foreignCwd, {
          prompt: 'Foreign head prompt',
          reply: `foreign-secret-needle ${bigBody}`,
        }),
      );

      const res = await service.searchSessionContent('foreign-secret-needle');
      expect(res.hits).toEqual([]);
      const foreignOpens = openSpy.mock.calls.filter(
        ([p]) => String(p) === foreignPath,
      );
      expect(foreignOpens).toHaveLength(1);
    } finally {
      openSpy.mockRestore();
      if (prevDisable === undefined) {
        delete process.env['QWEN_DISABLE_RUST_SESSION_SEARCH'];
      } else {
        process.env['QWEN_DISABLE_RUST_SESSION_SEARCH'] = prevDisable;
      }
    }
  });

  it('resolves readSessionReferenceSource for same-project Harness sessions and rejects foreign ones', async () => {
    const ownId = 'aaaa1313-1313-4313-8313-131313131313';
    const foreignId = 'aaaa1414-1414-4414-8414-141414141414';
    const foreignCwd = path.join(tmpRoot, 'OtherWorkspace');
    const service = new SessionService(workspaceCwd, { runtimeBaseDir });
    const harnessDir = service.getHarnessProjectDir();
    fs.mkdirSync(harnessDir, { recursive: true });
    fs.writeFileSync(
      path.join(harnessDir, `${ownId}.jsonl`),
      makeHarnessLines(ownId, workspaceCwd, { prompt: 'Own reference' }),
    );
    fs.writeFileSync(
      path.join(harnessDir, `${foreignId}.jsonl`),
      makeHarnessLines(foreignId, foreignCwd, {
        prompt: 'Foreign reference',
      }),
    );

    const controller = new AbortController();
    expect(
      await service.readSessionReferenceSource(ownId, controller.signal),
    ).toEqual({});
    expect(
      await service.readSessionReferenceSource(foreignId, controller.signal),
    ).toBeUndefined();
  });
});
