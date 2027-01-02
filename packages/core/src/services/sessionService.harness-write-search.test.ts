/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawn, type SpawnOptions } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parseHarnessTranscriptJsonl } from '@qwen-code/acp-protocol/transcript/index.js';
import { SessionService } from './sessionService.js';
import { resolveSessionScanner } from './session-scanner.js';
import { clearChatsDirIndexCacheForTesting } from './session-dir-index-cache.js';
import {
  ARCHIVE_METADATA_COMPACT_MIN_LINES,
  readArchiveMetadataMap,
  recordSessionArchived,
} from './session-archive-metadata.js';
import { resetSessionTranscriptIndexCacheForTest } from './session-transcript-reader.js';
import {
  resetSessionSearchScannerForTesting,
  resetSessionSearchTextBuildForTesting,
  setSessionSearchSpawnForTesting,
  setSessionSearchTextBuildForTesting,
} from './session-search-scanner.js';
import {
  SessionTranscriptChangedError,
  SessionWriterConflictError,
} from './session-writer-lease.js';

function makeHarnessLines(
  sessionId: string,
  cwd: string,
  options: {
    prompt?: string;
    reply?: string;
    title?: string;
    titleType?: 'custom-title' | 'ai-title';
    leadingMetadata?: boolean;
  } = {},
): string {
  const lines: Array<Record<string, unknown>> = [];
  if (options.leadingMetadata) {
    lines.push({
      type: 'runtime-config',
      sessionId,
      model: 'qwen3-coder-plus',
      timestamp: Date.parse('2026-04-01T09:59:59.000Z'),
    });
  }
  lines.push(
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
      timestamp: '2026-04-01T10:00:00.000Z',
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
      timestamp: '2026-04-01T10:00:05.000Z',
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
  );
  if (options.title) {
    lines.push(
      options.titleType === 'ai-title'
        ? { type: 'ai-title', sessionId, aiTitle: options.title }
        : { type: 'custom-title', sessionId, customTitle: options.title },
    );
  }
  return lines.map((entry) => JSON.stringify(entry)).join('\n') + '\n';
}

function makeLegacyLines(
  sessionId: string,
  cwd: string,
  prompt = 'Hello from legacy',
  reply = 'Legacy reply',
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
      message: { role: 'model', parts: [{ text: reply }] },
    },
  ];
  return records.map((r) => JSON.stringify(r)).join('\n') + '\n';
}

describe('SessionService Harness write operations and full-text search', () => {
  let tmpRoot: string;
  let runtimeBaseDir: string;
  let workspaceCwd: string;
  let prevDisableRust: string | undefined;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-harness-write-'));
    runtimeBaseDir = path.join(tmpRoot, 'runtime');
    workspaceCwd = path.join(tmpRoot, 'MyWorkspace');
    fs.mkdirSync(workspaceCwd, { recursive: true });
    prevDisableRust = process.env['QWEN_DISABLE_RUST_SESSION_SEARCH'];
    setSessionSearchTextBuildForTesting(false);
    clearChatsDirIndexCacheForTesting();
    resetSessionTranscriptIndexCacheForTest();
  });

  afterEach(() => {
    resetSessionSearchScannerForTesting();
    if (prevDisableRust === undefined) {
      delete process.env['QWEN_DISABLE_RUST_SESSION_SEARCH'];
    } else {
      process.env['QWEN_DISABLE_RUST_SESSION_SEARCH'] = prevDisableRust;
    }
    resetSessionSearchTextBuildForTesting();
    clearChatsDirIndexCacheForTesting();
    resetSessionTranscriptIndexCacheForTest();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  describe('delete (removeSession / removeSessions)', () => {
    it('deletes a Harness-only session with leading metadata and cleans up serve-written sidecars under chats/', async () => {
      const id = '11111111-1111-4111-8111-111111111111';
      const service = new SessionService(workspaceCwd, { runtimeBaseDir });
      const harnessDir = service.getHarnessProjectDir();
      const chatsDir = service.getChatsDirForArchiveState('active');
      fs.mkdirSync(harnessDir, { recursive: true });
      fs.mkdirSync(chatsDir, { recursive: true });

      const harnessPath = path.join(harnessDir, `${id}.jsonl`);
      fs.writeFileSync(
        harnessPath,
        makeHarnessLines(id, workspaceCwd, { leadingMetadata: true }),
      );
      // Simulate per-session Harness state dir (<harnessDir>/<id>/state.json)
      const harnessStateDir = path.join(harnessDir, id);
      fs.mkdirSync(harnessStateDir, { recursive: true });
      fs.writeFileSync(path.join(harnessStateDir, 'state.json'), '{}');
      // Simulate serve-written sidecars under legacy chats/
      const prSidecar = path.join(chatsDir, `${id}.pr.json`);
      const titleSidecar = path.join(chatsDir, `${id}.title.json`);
      const ledgerSidecar = path.join(chatsDir, `${id}.ledger.jsonl`);
      fs.writeFileSync(prSidecar, JSON.stringify({ prs: [] }));
      fs.writeFileSync(
        titleSidecar,
        JSON.stringify({
          version: 1,
          displayName: 'Stale',
          source: 'manual',
          updatedAt: '2026-04-01T10:00:00.000Z',
        }),
      );
      fs.writeFileSync(ledgerSidecar, '{}\n');

      expect(await service.getMaintainableSessionLocation(id)).toBe('active');
      expect(await service.removeSession(id)).toBe(true);

      expect(fs.existsSync(harnessPath)).toBe(false);
      expect(fs.existsSync(harnessStateDir)).toBe(false);
      expect(fs.existsSync(prSidecar)).toBe(false);
      expect(fs.existsSync(titleSidecar)).toBe(false);
      expect(fs.existsSync(ledgerSidecar)).toBe(false);
      expect(await service.getSessionLocation(id)).toBeUndefined();
      expect((await service.listSessions()).items).toEqual([]);
    });

    it('deletes both Harness and shadowed legacy files on same-ID collision so legacy cannot reappear', async () => {
      const id = '22222222-2222-4222-8222-222222222222';
      const service = new SessionService(workspaceCwd, { runtimeBaseDir });
      const harnessDir = service.getHarnessProjectDir();
      const chatsDir = service.getChatsDirForArchiveState('active');
      fs.mkdirSync(harnessDir, { recursive: true });
      fs.mkdirSync(chatsDir, { recursive: true });

      const harnessPath = path.join(harnessDir, `${id}.jsonl`);
      const legacyPath = path.join(chatsDir, `${id}.jsonl`);
      fs.writeFileSync(harnessPath, makeHarnessLines(id, workspaceCwd));
      fs.writeFileSync(legacyPath, makeLegacyLines(id, workspaceCwd));

      const result = await service.removeSessions([id]);
      expect(result.removed).toEqual([id]);
      expect(result.errors).toEqual([]);
      expect(fs.existsSync(harnessPath)).toBe(false);
      expect(fs.existsSync(legacyPath)).toBe(false);
      expect((await service.listSessions()).items).toEqual([]);
    });

    it('binds SessionWriterLease to the Harness transcript and fences concurrent modification before delete', async () => {
      const id = '33333333-3333-4333-8333-333333333333';
      const service = new SessionService(workspaceCwd, { runtimeBaseDir });
      const harnessDir = service.getHarnessProjectDir();
      fs.mkdirSync(harnessDir, { recursive: true });

      const harnessPath = path.join(harnessDir, `${id}.jsonl`);
      fs.writeFileSync(harnessPath, makeHarnessLines(id, workspaceCwd));

      const lease = await service.acquireSessionWriterLease(id, {
        processKind: 'daemon',
        reclaimPolicy: 'never',
      });
      try {
        expect(lease.transcriptPath).toBe(path.resolve(harnessPath));
        // Concurrent second lease acquisition conflicts
        await expect(
          service.acquireSessionWriterLease(id, {
            processKind: 'daemon',
            reclaimPolicy: 'never',
          }),
        ).rejects.toThrow(SessionWriterConflictError);

        // Mutating the Harness file under the lease trips assertOwnedAndUnchanged
        fs.appendFileSync(
          harnessPath,
          JSON.stringify({
            type: 'custom-title',
            sessionId: id,
            customTitle: 'Concurrent write',
          }) + '\n',
        );
        await expect(
          service.removeSession(id, {
            assertStorageUnchanged: () => lease.assertOwnedAndUnchanged(),
            assertCleanupOwned: () => lease.assertCleanupOwned(),
          }),
        ).rejects.toThrow(SessionTranscriptChangedError);
        // File must NOT have been deleted
        expect(fs.existsSync(harnessPath)).toBe(true);
      } finally {
        await lease.release();
      }
    });
  });

  describe('cold rename (renameSession)', () => {
    it('limits former-title matches to the same history as lookup', async () => {
      const id = '44444444-4444-4444-8444-444444444444';
      const service = new SessionService(workspaceCwd, { runtimeBaseDir });
      const harnessDir = service.getHarnessProjectDir();
      fs.mkdirSync(harnessDir, { recursive: true });
      const titles = Array.from({ length: 21 }, (_, i) =>
        JSON.stringify({
          type: 'custom-title',
          sessionId: id,
          customTitle: 'Topic ' + i,
        }),
      );
      fs.writeFileSync(
        path.join(harnessDir, id + '.jsonl'),
        makeHarnessLines(id, workspaceCwd) + titles.join('\n') + '\n',
      );
      const result = await service.getSessionTitleHistory(id);
      expect(result?.history).toHaveLength(20);
      expect(result?.history.at(-1)?.source).toBe('prompt');
      expect((await service.searchSessionContent('Topic 0')).hits).toEqual([]);
      expect(
        (await service.searchSessionContent('Topic 19')).hits,
      ).toHaveLength(1);
    });

    it('appends valid custom-title and ai-title entries to active Harness JSONL without requiring chats/', async () => {
      const id = '44444444-4444-4444-8444-444444444444';
      const service = new SessionService(workspaceCwd, { runtimeBaseDir });
      const harnessDir = service.getHarnessProjectDir();
      fs.mkdirSync(harnessDir, { recursive: true });
      const harnessPath = path.join(harnessDir, `${id}.jsonl`);
      fs.writeFileSync(
        harnessPath,
        makeHarnessLines(id, workspaceCwd, { prompt: 'Initial prompt' }),
      );

      expect(await service.renameSession(id, 'Auto Guess', 'auto')).toBe(true);
      expect(service.getSessionTitleInfo(id)).toEqual({
        title: 'Auto Guess',
        source: 'auto',
      });

      expect(await service.renameSession(id, 'Renamed Session', 'manual')).toBe(
        true,
      );
      expect(service.getSessionTitleInfo(id)).toEqual({
        title: 'Renamed Session',
        source: 'manual',
      });
      expect(service.getSessionTitle(id)).toBe('Renamed Session');
      expect(await service.getSessionDisplayName(id)).toBe('Renamed Session');

      expect(await service.getSessionTitleHistory(id)).toMatchObject({
        current: { displayName: 'Renamed Session', source: 'manual' },
        history: [
          { displayName: 'Auto Guess', source: 'auto' },
          { displayName: 'Initial prompt', source: 'prompt' },
        ],
      });
      expect((await service.searchSessionContent('auto guess')).hits).toEqual([
        { sessionId: id, matchField: 'title_history', snippet: 'Auto Guess' },
      ]);
      expect(
        (await service.searchSessionContent('Renamed Session')).hits,
      ).toEqual([]);

      // Verify raw JSONL ends with valid Harness custom-title entry readable by projector
      const raw = fs.readFileSync(harnessPath, 'utf8');
      const lines = raw
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l));
      expect(lines.at(-2)).toEqual({
        type: 'ai-title',
        sessionId: id,
        aiTitle: 'Auto Guess',
      });
      expect(lines.at(-1)).toEqual({
        type: 'custom-title',
        sessionId: id,
        customTitle: 'Renamed Session',
      });
      const projected = parseHarnessTranscriptJsonl(raw);
      expect(projected.metadata.title).toBe('Renamed Session');
      expect(projected.metadata.titleSource).toBe('manual');

      // chats/ was not unnecessarily created
      expect(fs.existsSync(service.getChatsDirForArchiveState('active'))).toBe(
        false,
      );
    });

    it('renames the winning Harness file when legacy and Harness share the same ID', async () => {
      const id = '55555555-5555-4555-8555-555555555555';
      const service = new SessionService(workspaceCwd, { runtimeBaseDir });
      const harnessDir = service.getHarnessProjectDir();
      const chatsDir = service.getChatsDirForArchiveState('active');
      fs.mkdirSync(harnessDir, { recursive: true });
      fs.mkdirSync(chatsDir, { recursive: true });

      const harnessPath = path.join(harnessDir, `${id}.jsonl`);
      const legacyPath = path.join(chatsDir, `${id}.jsonl`);
      const originalLegacy = makeLegacyLines(id, workspaceCwd);
      fs.writeFileSync(harnessPath, makeHarnessLines(id, workspaceCwd));
      fs.writeFileSync(legacyPath, originalLegacy);

      expect(await service.renameSession(id, 'Harness Title')).toBe(true);
      expect(service.getSessionTitle(id)).toBe('Harness Title');
      expect((await service.getSessionListItem(id))?.customTitle).toBe(
        'Harness Title',
      );
      // Legacy shadow file untouched
      expect(fs.readFileSync(legacyPath, 'utf8')).toBe(originalLegacy);
    });
  });

  describe('archive and unarchive (archiveSessions / unarchiveSessions)', () => {
    it('archives and unarchives a Harness-only session via projects/<bucket>/archive/ with archivedAt metadata and rename support', async () => {
      const id = '66666666-6666-4666-8666-666666666666';
      const service = new SessionService(workspaceCwd, { runtimeBaseDir });
      const harnessDir = service.getHarnessProjectDir();
      const harnessArchiveDir =
        service.getHarnessDirForArchiveState('archived');
      fs.mkdirSync(harnessDir, { recursive: true });

      const activePath = path.join(harnessDir, `${id}.jsonl`);
      const archivedPath = path.join(harnessArchiveDir, `${id}.jsonl`);
      fs.writeFileSync(
        activePath,
        makeHarnessLines(id, workspaceCwd, {
          prompt: 'Archive me',
          title: 'Initial Title',
        }),
      );

      // Archive
      const archiveRes = await service.archiveSessions([id]);
      expect(archiveRes.archived).toEqual([id]);
      expect(archiveRes.errors).toEqual([]);
      expect(fs.existsSync(activePath)).toBe(false);
      expect(fs.existsSync(archivedPath)).toBe(true);
      expect(await service.getSessionLocation(id)).toBe('archived');
      expect(await service.findSessionIdIgnoringCase(id.toUpperCase())).toBe(
        id,
      );

      const counts = await service.getSessionInfoCounts();
      expect(counts).toMatchObject({ active: 0, archived: 1, total: 1 });

      const archivedList = await service.listSessions({
        archiveState: 'archived',
        forCatalog: true,
      });
      expect(archivedList.items).toHaveLength(1);
      expect(archivedList.items[0]).toMatchObject({
        sessionId: id,
        isArchived: true,
        customTitle: 'Initial Title',
        filePath: archivedPath,
      });
      expect(archivedList.items[0]?.archivedAt).toBeTruthy();

      // Cold rename while archived
      expect(
        await service.renameSession(
          id,
          'Renamed Archived',
          'manual',
          'archived',
        ),
      ).toBe(true);
      const archivedItem = await service.getSessionListItem(id, 'archived');
      expect(archivedItem?.customTitle).toBe('Renamed Archived');
      expect(archivedItem?.isArchived).toBe(true);
      expect(archivedItem?.archivedAt).toBeTruthy();

      // Unarchive
      const unarchiveRes = await service.unarchiveSessions([id]);
      expect(unarchiveRes.unarchived).toEqual([id]);
      expect(unarchiveRes.errors).toEqual([]);
      expect(fs.existsSync(activePath)).toBe(true);
      expect(fs.existsSync(archivedPath)).toBe(false);
      expect(await service.getSessionLocation(id)).toBe('active');
      expect((await service.getSessionListItem(id))?.customTitle).toBe(
        'Renamed Archived',
      );
    });

    it('archives and unarchives both Harness and shadowed legacy files together on same-ID collision without conflict', async () => {
      const id = '77777777-7777-4777-8777-777777777777';
      const service = new SessionService(workspaceCwd, { runtimeBaseDir });
      const harnessActive = path.join(
        service.getHarnessDirForArchiveState('active'),
        `${id}.jsonl`,
      );
      const harnessArchived = path.join(
        service.getHarnessDirForArchiveState('archived'),
        `${id}.jsonl`,
      );
      const legacyActive = path.join(
        service.getChatsDirForArchiveState('active'),
        `${id}.jsonl`,
      );
      const legacyArchived = path.join(
        service.getChatsDirForArchiveState('archived'),
        `${id}.jsonl`,
      );
      fs.mkdirSync(path.dirname(harnessActive), { recursive: true });
      fs.mkdirSync(path.dirname(legacyActive), { recursive: true });
      fs.writeFileSync(harnessActive, makeHarnessLines(id, workspaceCwd));
      fs.writeFileSync(legacyActive, makeLegacyLines(id, workspaceCwd));

      const archived = await service.archiveSessions([id]);
      expect(archived.archived).toEqual([id]);
      expect(fs.existsSync(harnessActive)).toBe(false);
      expect(fs.existsSync(legacyActive)).toBe(false);
      expect(fs.existsSync(harnessArchived)).toBe(true);
      expect(fs.existsSync(legacyArchived)).toBe(true);
      expect(await service.getSessionLocation(id)).toBe('archived');

      const unarchived = await service.unarchiveSessions([id]);
      expect(unarchived.unarchived).toEqual([id]);
      expect(fs.existsSync(harnessActive)).toBe(true);
      expect(fs.existsSync(legacyActive)).toBe(true);
      expect(fs.existsSync(harnessArchived)).toBe(false);
      expect(fs.existsSync(legacyArchived)).toBe(false);
      expect(await service.getSessionLocation(id)).toBe('active');
    });

    it('deduplicates colliding title with ai-title when unarchiving a Harness session', async () => {
      const activeId = '88888888-8888-4888-8888-888888888881';
      const archivedId = '88888888-8888-4888-8888-888888888882';
      const service = new SessionService(workspaceCwd, { runtimeBaseDir });
      const harnessActiveDir = service.getHarnessDirForArchiveState('active');
      const harnessArchiveDir =
        service.getHarnessDirForArchiveState('archived');
      fs.mkdirSync(harnessActiveDir, { recursive: true });
      fs.mkdirSync(harnessArchiveDir, { recursive: true });

      fs.writeFileSync(
        path.join(harnessActiveDir, `${activeId}.jsonl`),
        makeHarnessLines(activeId, workspaceCwd, { title: 'Sprint Review' }),
      );
      fs.writeFileSync(
        path.join(harnessArchiveDir, `${archivedId}.jsonl`),
        makeHarnessLines(archivedId, workspaceCwd, { title: 'Sprint Review' }),
      );

      const res = await service.unarchiveSessions([archivedId]);
      expect(res.unarchived).toEqual([archivedId]);
      const titleInfo = service.getSessionTitleInfo(archivedId);
      expect(titleInfo.title).toBe('Sprint Review(1)');
      expect(titleInfo.source).toBe('auto');
    });

    it('preserves archivedAt metadata for archived Harness sessions across ledger compaction', async () => {
      const harnessId = '99999999-9999-4999-8999-999999999999';
      const service = new SessionService(workspaceCwd, { runtimeBaseDir });
      const archiveChatsDir = service.getChatsDirForArchiveState('archived');
      const harnessArchiveDir =
        service.getHarnessDirForArchiveState('archived');
      fs.mkdirSync(archiveChatsDir, { recursive: true });
      fs.mkdirSync(harnessArchiveDir, { recursive: true });

      fs.writeFileSync(
        path.join(harnessArchiveDir, `${harnessId}.jsonl`),
        makeHarnessLines(harnessId, workspaceCwd),
      );
      const archivedAt = '2026-04-02T12:00:00.000Z';
      await recordSessionArchived(archiveChatsDir, harnessId, {
        archivedAt,
        extraSessionDirs: [harnessArchiveDir],
      });
      // Seed enough stale lines to trigger ledger compaction on next append
      const fillerLines = Array.from(
        { length: ARCHIVE_METADATA_COMPACT_MIN_LINES + 10 },
        (_, i) =>
          JSON.stringify({
            v: 1,
            op: 'archive',
            sessionId: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
            archivedAt: '2026-04-01T00:00:00.000Z',
          }),
      ).join('\n');
      fs.appendFileSync(
        path.join(archiveChatsDir, 'archive-meta.jsonl'),
        `${fillerLines}\n`,
      );
      // Trigger compaction
      await recordSessionArchived(
        archiveChatsDir,
        'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        {
          archivedAt: '2026-04-03T00:00:00.000Z',
          extraSessionDirs: [harnessArchiveDir],
        },
      );

      const map = await readArchiveMetadataMap(archiveChatsDir);
      expect(map.get(harnessId)).toBe(archivedAt);
    });
  });

  describe('full-text search (searchSessionContent)', () => {
    it('finds matches in Harness-only workspaces when chats/ does not exist', async () => {
      const id = 'aaaa1111-1111-4111-8111-111111111111';
      const service = new SessionService(workspaceCwd, { runtimeBaseDir });
      const harnessDir = service.getHarnessProjectDir();
      fs.mkdirSync(harnessDir, { recursive: true });
      fs.writeFileSync(
        path.join(harnessDir, `${id}.jsonl`),
        makeHarnessLines(id, workspaceCwd, {
          prompt: 'Please investigate quantum entanglement telemetry',
          reply: 'Checking hyperdrive flux capacitor logs now.',
        }),
      );

      const userHit = await service.searchSessionContent(
        'quantum entanglement',
      );
      expect(userHit.hits).toHaveLength(1);
      expect(userHit.hits[0]?.sessionId).toBe(id);
      expect(userHit.hits[0]?.snippet).toContain('quantum entanglement');

      const assistantHit = await service.searchSessionContent('flux capacitor');
      expect(assistantHit.hits).toHaveLength(1);
      expect(assistantHit.hits[0]?.sessionId).toBe(id);
      expect(assistantHit.hits[0]?.snippet).toContain('flux capacitor');
    });

    it('searches mixed legacy + Harness sessions and enforces same-ID Harness precedence', async () => {
      process.env['QWEN_DISABLE_RUST_SESSION_SEARCH'] = '1';
      const sharedId = 'bbbb2222-2222-4222-8222-222222222222';
      const legacyOnlyId = 'cccc3333-3333-4333-8333-333333333333';
      const harnessOnlyId = 'dddd4444-4444-4444-8444-444444444444';

      const service = new SessionService(workspaceCwd, { runtimeBaseDir });
      const harnessDir = service.getHarnessProjectDir();
      const chatsDir = service.getChatsDirForArchiveState('active');
      fs.mkdirSync(harnessDir, { recursive: true });
      fs.mkdirSync(chatsDir, { recursive: true });

      fs.writeFileSync(
        path.join(chatsDir, `${sharedId}.jsonl`),
        makeLegacyLines(
          sharedId,
          workspaceCwd,
          'legacy-shadow-only-phrase common-token',
        ),
      );
      fs.writeFileSync(
        path.join(chatsDir, `${legacyOnlyId}.jsonl`),
        makeLegacyLines(
          legacyOnlyId,
          workspaceCwd,
          'legacy-unique common-token',
        ),
      );
      fs.writeFileSync(
        path.join(harnessDir, `${sharedId}.jsonl`),
        makeHarnessLines(sharedId, workspaceCwd, {
          prompt: 'harness-winner-only-phrase common-token',
        }),
      );
      fs.writeFileSync(
        path.join(harnessDir, `${harnessOnlyId}.jsonl`),
        makeHarnessLines(harnessOnlyId, workspaceCwd, {
          prompt: 'harness-unique common-token',
        }),
      );

      // Shadowed legacy text must NOT match
      const shadowOnly = await service.searchSessionContent(
        'legacy-shadow-only-phrase',
      );
      expect(shadowOnly.hits).toEqual([]);

      // Harness text for sharedId DOES match
      const winnerOnly = await service.searchSessionContent(
        'harness-winner-only-phrase',
      );
      expect(winnerOnly.hits.map((h) => h.sessionId)).toEqual([sharedId]);

      // Common token matches all 3 distinct sessions exactly once, with Harness snippet for sharedId
      const streamed: string[] = [];
      const common = await service.searchSessionContent('common-token', {
        onHit: (hit) => streamed.push(hit.sessionId),
      });
      expect(common.hits).toHaveLength(3);
      expect(new Set(common.hits.map((h) => h.sessionId))).toEqual(
        new Set([sharedId, legacyOnlyId, harnessOnlyId]),
      );
      expect(streamed).toHaveLength(3);
      const sharedHit = common.hits.find((h) => h.sessionId === sharedId);
      expect(sharedHit?.snippet).toContain('harness-winner-only-phrase');
    });

    it('falls back to legacy file when same-ID Harness file is empty or corrupted', async () => {
      process.env['QWEN_DISABLE_RUST_SESSION_SEARCH'] = '1';
      const emptyId = 'eeee5555-5555-4555-8555-555555555555';
      const corruptId = 'eeee5556-5556-4556-8556-555555555556';
      const validHarnessId = 'eeee5557-5557-4557-8557-555555555557';
      const service = new SessionService(workspaceCwd, { runtimeBaseDir });
      const harnessDir = service.getHarnessProjectDir();
      const chatsDir = service.getChatsDirForArchiveState('active');
      fs.mkdirSync(harnessDir, { recursive: true });
      fs.mkdirSync(chatsDir, { recursive: true });

      fs.writeFileSync(path.join(harnessDir, `${emptyId}.jsonl`), '');
      fs.writeFileSync(
        path.join(chatsDir, `${emptyId}.jsonl`),
        makeLegacyLines(emptyId, workspaceCwd, 'fallback-needle-from-legacy'),
      );
      fs.writeFileSync(
        path.join(harnessDir, `${corruptId}.jsonl`),
        '{not valid json\n',
      );
      fs.writeFileSync(
        path.join(chatsDir, `${corruptId}.jsonl`),
        makeLegacyLines(corruptId, workspaceCwd, 'fallback-needle-from-legacy'),
      );
      fs.writeFileSync(
        path.join(harnessDir, `${validHarnessId}.jsonl`),
        makeHarnessLines(validHarnessId, workspaceCwd, {
          prompt: 'fallback-needle-from-legacy',
        }),
      );

      const res = await service.searchSessionContent(
        'fallback-needle-from-legacy',
      );
      expect(new Set(res.hits.map((h) => h.sessionId))).toEqual(
        new Set([emptyId, corruptId, validHarnessId]),
      );
    });

    const hasLocalScanner = resolveSessionScanner() !== undefined;

    it.skipIf(!hasLocalScanner)(
      'merges pure-JS Harness hits with Rust legacy search and excludes shadowed legacy hits',
      async () => {
        delete process.env['QWEN_DISABLE_RUST_SESSION_SEARCH'];
        let spawnCount = 0;
        setSessionSearchSpawnForTesting(((
          command: string,
          args: readonly string[],
          opts: SpawnOptions,
        ) => {
          spawnCount++;
          return spawn(command, args, opts);
        }) as typeof spawn);
        try {
          const service = new SessionService(workspaceCwd, { runtimeBaseDir });
          const harnessDir = service.getHarnessProjectDir();
          const chatsDir = service.getChatsDirForArchiveState('active');
          fs.mkdirSync(harnessDir, { recursive: true });
          fs.mkdirSync(chatsDir, { recursive: true });

          const sharedId = 'ffff0000-0000-4000-8000-000000000000';
          const legacyMatchId = 'ffff0000-0000-4000-8000-000000000001';
          const harnessOnlyId = 'ffff1111-1111-4111-8111-111111111111';
          for (let i = 0; i < 18; i++) {
            const sid = `ffff0000-0000-4000-8000-${String(i).padStart(12, '0')}`;
            const prompt =
              sid === sharedId
                ? 'rust-shadowed-only hybrid-shared-needle'
                : sid === legacyMatchId
                  ? 'rust-legacy-hit hybrid-shared-needle'
                  : `filler session ${i}`;
            fs.writeFileSync(
              path.join(chatsDir, `${sid}.jsonl`),
              makeLegacyLines(sid, workspaceCwd, prompt),
            );
          }
          fs.writeFileSync(
            path.join(harnessDir, `${sharedId}.jsonl`),
            makeHarnessLines(sharedId, workspaceCwd, {
              prompt: 'harness-overrides-rust hybrid-shared-needle',
            }),
          );
          fs.writeFileSync(
            path.join(harnessDir, `${harnessOnlyId}.jsonl`),
            makeHarnessLines(harnessOnlyId, workspaceCwd, {
              prompt: 'harness-pure-js-only hybrid-shared-needle',
            }),
          );

          expect(
            (await service.searchSessionContent('rust-shadowed-only')).hits,
          ).toEqual([]);

          const combined = await service.searchSessionContent(
            'hybrid-shared-needle',
          );
          expect(spawnCount).toBeGreaterThan(0);
          expect(combined.hits).toHaveLength(3);
          expect(new Set(combined.hits.map((h) => h.sessionId))).toEqual(
            new Set([sharedId, legacyMatchId, harnessOnlyId]),
          );
          expect(
            combined.hits.find((h) => h.sessionId === sharedId)?.snippet,
          ).toContain('harness-overrides-rust');

          const capped = await service.searchSessionContent(
            'hybrid-shared-needle',
            { maxFiles: 2 },
          );
          expect(capped.truncated).toBe(true);
        } finally {
          resetSessionSearchScannerForTesting();
        }
      },
    );

    it.skipIf(!hasLocalScanner)(
      'ranks newer Harness hits ahead of older Rust legacy hits when maxResults is capped',
      async () => {
        delete process.env['QWEN_DISABLE_RUST_SESSION_SEARCH'];
        let spawnCount = 0;
        setSessionSearchSpawnForTesting(((
          command: string,
          args: readonly string[],
          opts: SpawnOptions,
        ) => {
          spawnCount++;
          return spawn(command, args, opts);
        }) as typeof spawn);
        try {
          const service = new SessionService(workspaceCwd, { runtimeBaseDir });
          const harnessDir = service.getHarnessProjectDir();
          const chatsDir = service.getChatsDirForArchiveState('active');
          fs.mkdirSync(harnessDir, { recursive: true });
          fs.mkdirSync(chatsDir, { recursive: true });

          const olderLegacyId = 'ffff2222-0000-4000-8000-000000000001';
          const newerHarnessId = 'ffff2222-1111-4111-8111-111111111111';
          const oldDate = new Date('2025-01-01T00:00:00.000Z');
          const newDate = new Date('2026-06-01T00:00:00.000Z');

          for (let i = 0; i < 18; i++) {
            const sid =
              i === 1
                ? olderLegacyId
                : `ffff2222-0000-4000-8000-${String(i).padStart(12, '0')}`;
            const p = path.join(chatsDir, `${sid}.jsonl`);
            fs.writeFileSync(
              p,
              makeLegacyLines(
                sid,
                workspaceCwd,
                sid === olderLegacyId ? 'ranking-order-needle' : `filler ${i}`,
              ),
            );
            fs.utimesSync(p, oldDate, oldDate);
          }
          const harnessPath = path.join(harnessDir, `${newerHarnessId}.jsonl`);
          fs.writeFileSync(
            harnessPath,
            makeHarnessLines(newerHarnessId, workspaceCwd, {
              prompt: 'ranking-order-needle',
            }),
          );
          fs.utimesSync(harnessPath, newDate, newDate);

          const topOne = await service.searchSessionContent(
            'ranking-order-needle',
            { maxResults: 1 },
          );
          expect(spawnCount).toBeGreaterThan(0);
          expect(topOne.hits.map((h) => h.sessionId)).toEqual([newerHarnessId]);

          const topTwo = await service.searchSessionContent(
            'ranking-order-needle',
            { maxResults: 2 },
          );
          expect(topTwo.hits.map((h) => h.sessionId)).toEqual([
            newerHarnessId,
            olderLegacyId,
          ]);
        } finally {
          resetSessionSearchScannerForTesting();
        }
      },
    );
  });

  describe('review regression guards', () => {
    it('finds cold-renamed Harness sessions via findSessionsByTitle', async () => {
      const id = 'aaaa6666-6666-4666-8666-666666666666';
      const service = new SessionService(workspaceCwd, { runtimeBaseDir });
      const harnessDir = service.getHarnessProjectDir();
      fs.mkdirSync(harnessDir, { recursive: true });
      fs.writeFileSync(
        path.join(harnessDir, `${id}.jsonl`),
        makeHarnessLines(id, workspaceCwd, { prompt: 'Initial title test' }),
      );

      expect(await service.renameSession(id, 'Sprint Review Alpha')).toBe(true);
      const found = await service.findSessionsByTitle('sprint review alpha');
      expect(found.map((item) => item.sessionId)).toEqual([id]);
      expect(found[0]?.customTitle).toBe('Sprint Review Alpha');
    });

    it('does not leak legacy title sidecar onto a metadata-only or empty Harness file', async () => {
      const id = 'aaaa7777-7777-4777-8777-777777777777';
      const emptyId = 'aaaa7778-7778-4778-8778-777877787778';
      const service = new SessionService(workspaceCwd, { runtimeBaseDir });
      const harnessDir = service.getHarnessProjectDir();
      const chatsDir = service.getChatsDirForArchiveState('active');
      fs.mkdirSync(harnessDir, { recursive: true });
      fs.mkdirSync(chatsDir, { recursive: true });

      fs.writeFileSync(
        path.join(harnessDir, `${id}.jsonl`),
        JSON.stringify({
          type: 'workspace-directories',
          directories: [workspaceCwd],
        }) + '\n',
      );
      fs.writeFileSync(path.join(harnessDir, `${emptyId}.jsonl`), '');
      for (const sid of [id, emptyId]) {
        fs.writeFileSync(
          path.join(chatsDir, `${sid}.title.json`),
          JSON.stringify({
            version: 1,
            displayName: 'Stale Legacy Sidecar',
            source: 'manual',
          }),
        );
      }

      expect(service.getSessionTitle(id)).toBeUndefined();
      expect(service.getSessionTitleInfo(id)).toEqual({});
      expect(await service.getSessionDisplayName(id)).toBeUndefined();

      expect(service.getSessionTitle(emptyId)).toBeUndefined();
      expect(service.getSessionTitleInfo(emptyId)).toEqual({});
      expect(await service.getSessionDisplayName(emptyId)).toBeUndefined();
    });

    it('handles ENOTDIR on harnessDir during non-batch legacy session deletion', async () => {
      const id = 'aaaa8888-8888-4888-8888-888888888888';
      const { cleanupRemovedSessionFiles } = await import(
        './session-delete-cleanup.js'
      );
      const service = new SessionService(workspaceCwd, { runtimeBaseDir });
      const chatsDir = service.getChatsDirForArchiveState('active');
      const archiveChatsDir = service.getChatsDirForArchiveState('archived');
      fs.mkdirSync(chatsDir, { recursive: true });
      const blockingFile = path.join(tmpRoot, 'harness-not-a-dir');
      fs.writeFileSync(blockingFile, 'not-a-directory');

      await expect(
        cleanupRemovedSessionFiles({
          sessionId: id,
          chatsDirs: { active: chatsDir, archived: archiveChatsDir },
          harnessDir: blockingFile,
          projectDir: path.dirname(chatsDir),
          runtimeBaseDir,
          warn: () => {},
        }),
      ).resolves.toBeUndefined();
    });

    it('loads archived Harness sessions via loadArchivedSession and enforces maxBytes', async () => {
      const id = 'aaaa9999-9999-4999-8999-999999999999';
      const service = new SessionService(workspaceCwd, { runtimeBaseDir });
      const harnessDir = service.getHarnessProjectDir();
      fs.mkdirSync(harnessDir, { recursive: true });
      fs.writeFileSync(
        path.join(harnessDir, `${id}.jsonl`),
        makeHarnessLines(id, workspaceCwd, { prompt: 'Archived payload' }),
      );

      expect((await service.archiveSessions([id])).archived).toEqual([id]);

      const loaded = await service.loadArchivedSession(id, {
        maxBytes: 1024 * 1024,
      });
      expect(loaded?.conversation.sessionId).toBe(id);
      expect(loaded?.conversation.messages.length).toBeGreaterThan(0);

      await expect(
        service.loadArchivedSession(id, { maxBytes: 10 }),
      ).rejects.toThrow();
    });

    it('rejects non-empty Harness files missing cwd as unknown_project on write ops', async () => {
      const id = 'aaaa1010-1010-4010-8010-101010101010';
      const service = new SessionService(workspaceCwd, { runtimeBaseDir });
      const harnessDir = service.getHarnessProjectDir();
      fs.mkdirSync(harnessDir, { recursive: true });
      fs.writeFileSync(
        path.join(harnessDir, `${id}.jsonl`),
        JSON.stringify({
          type: 'workspace-directories',
          directories: [workspaceCwd],
        }) + '\n',
      );

      const archiveRes = await service.archiveSessions([id]);
      expect(archiveRes.archived).toEqual([]);
      expect(archiveRes.errors).toHaveLength(1);
      expect(archiveRes.errors[0]?.error).toMatchObject({
        reason: 'unknown_project',
      });

      await expect(service.removeSession(id)).rejects.toMatchObject({
        reason: 'unknown_project',
      });
    });

    it('advances archive-generation on Harness active path without polluting chats/ for Harness-only sessions', async () => {
      const id = 'aaaa1212-1212-4212-8212-121212121212';
      const service = new SessionService(workspaceCwd, { runtimeBaseDir });
      const harnessDir = service.getHarnessProjectDir();
      const chatsDir = service.getChatsDirForArchiveState('active');
      fs.mkdirSync(harnessDir, { recursive: true });
      fs.mkdirSync(chatsDir, { recursive: true });
      fs.writeFileSync(
        path.join(harnessDir, `${id}.jsonl`),
        makeHarnessLines(id, workspaceCwd, { prompt: 'Generation fence test' }),
      );

      const harnessGenPath = path.join(
        harnessDir,
        `${id}.jsonl.archive-generation`,
      );
      const legacyGenPath = path.join(
        chatsDir,
        `${id}.jsonl.archive-generation`,
      );

      expect((await service.archiveSessions([id])).archived).toEqual([id]);
      expect(fs.existsSync(harnessGenPath)).toBe(true);
      expect(fs.existsSync(legacyGenPath)).toBe(false);
      const genAfterArchive = fs.readFileSync(harnessGenPath, 'utf8');

      expect((await service.unarchiveSessions([id])).unarchived).toEqual([id]);
      expect(fs.readFileSync(harnessGenPath, 'utf8')).not.toBe(genAfterArchive);
      expect(fs.existsSync(legacyGenPath)).toBe(false);

      expect(await service.removeSession(id)).toBe(true);
      expect(fs.existsSync(harnessGenPath)).toBe(false);
    });

    it('cleans up archive-generation sidecars on batch removeSessions', async () => {
      const id = 'bbbb1212-1212-4212-8212-121212121212';
      const service = new SessionService(workspaceCwd, { runtimeBaseDir });
      const harnessDir = service.getHarnessProjectDir();
      fs.mkdirSync(harnessDir, { recursive: true });
      fs.writeFileSync(
        path.join(harnessDir, `${id}.jsonl`),
        makeHarnessLines(id, workspaceCwd, {
          prompt: 'Batch delete fence test',
        }),
      );
      const harnessGenPath = path.join(
        harnessDir,
        `${id}.jsonl.archive-generation`,
      );

      expect((await service.archiveSessions([id])).archived).toEqual([id]);
      expect(fs.existsSync(harnessGenPath)).toBe(true);

      const res = await service.removeSessions([id]);
      expect(res.removed).toEqual([id]);
      expect(fs.existsSync(harnessGenPath)).toBe(false);
    });
  });
});
