/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SessionService } from './sessionService.js';
import { clearChatsDirIndexCacheForTesting } from './session-dir-index-cache.js';
import { resetSessionTranscriptIndexCacheForTest } from './session-transcript-reader.js';

function makeHarnessLines(
  sessionId: string,
  cwd: string,
  options: { prompt?: string; title?: string } = {},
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
      message: { role: 'assistant', content: 'Hi there' },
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
      subtype: 'session_title',
      cwd,
      version: '0.32.0',
      systemPayload: { title, titleSource: 'manual' },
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
    const harnessActivePath = path.join(harnessDir, `${id}.jsonl`);
    const harnessArchivedPath = path.join(harnessDir, 'archive', `${id}.jsonl`);

    fs.mkdirSync(harnessDir, { recursive: true });
    fs.mkdirSync(chatsDir, { recursive: true });
    fs.writeFileSync(
      legacyActivePath,
      makeLegacyLines(id, workspaceCwd, 'Legacy rollback payload'),
    );
    fs.writeFileSync(
      harnessActivePath,
      makeHarnessLines(id, workspaceCwd, { prompt: 'Harness rollback' }),
    );
    // Pre-create a non-empty directory at the Harness archive target so the
    // second rename fails (EISDIR/ENOTEMPTY) after legacy rename succeeds.
    fs.mkdirSync(harnessArchivedPath, { recursive: true });
    fs.writeFileSync(path.join(harnessArchivedPath, 'blocker'), 'block');

    const res = await service.archiveSessions([id]);
    expect(res.archived).toEqual([]);
    expect(res.errors).toHaveLength(1);
    expect(fs.existsSync(legacyActivePath)).toBe(true);
    expect(fs.existsSync(harnessActivePath)).toBe(true);
    expect(
      fs.existsSync(
        path.join(
          service.getChatsDirForArchiveState('archived'),
          `${id}.jsonl`,
        ),
      ),
    ).toBe(false);
  });

  it('selects preferred identity in resolveArtifactScanCandidate for same-ID active shadow pair', async () => {
    const id = '30303030-3030-4030-8030-303030303030';
    const service = new SessionService(workspaceCwd, { runtimeBaseDir });
    const harnessDir = service.getHarnessProjectDir();
    const chatsDir = service.getChatsDirForArchiveState('active');
    fs.mkdirSync(harnessDir, { recursive: true });
    fs.mkdirSync(chatsDir, { recursive: true });

    const harnessPath = path.join(harnessDir, `${id}.jsonl`);
    fs.writeFileSync(
      harnessPath,
      makeHarnessLines(id, workspaceCwd, { prompt: 'Harness primary' }),
    );
    fs.writeFileSync(
      path.join(chatsDir, `${id}.jsonl`),
      makeLegacyLines(id, workspaceCwd, 'Legacy shadow'),
    );

    const candidate = await service.resolveArtifactScanCandidate(id);
    expect(candidate).toBeDefined();
    expect(candidate?.filePath).toBe(harnessPath);
  });

  it('refuses foreign-project Harness files on archiveSessions and removeSession without mutating them', async () => {
    const id = '40404040-4040-4040-8040-404040404040';
    const foreignCwd = path.join(tmpRoot, 'other-workspace');
    const service = new SessionService(workspaceCwd, { runtimeBaseDir });
    const harnessDir = service.getHarnessProjectDir();
    const foreignFile = path.join(harnessDir, `${id}.jsonl`);
    fs.mkdirSync(harnessDir, { recursive: true });
    fs.writeFileSync(
      foreignFile,
      makeHarnessLines(id, foreignCwd, { prompt: 'Foreign project session' }),
    );

    const archiveRes = await service.archiveSessions([id]);
    expect(archiveRes.archived).toEqual([]);
    expect(archiveRes.errors).toEqual([]);
    expect(archiveRes.notFound).toEqual([id]);
    expect(fs.existsSync(foreignFile)).toBe(true);

    expect(await service.removeSession(id)).toBe(false);
    expect(fs.existsSync(foreignFile)).toBe(true);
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
});
