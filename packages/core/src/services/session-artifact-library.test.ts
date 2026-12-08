/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  ARTIFACT_LIBRARY_MAX_RETAINED_ESTIMATE_BYTES,
  SessionArtifactLibraryError,
  SessionStorageEntryError,
  SessionService,
  setArtifactLibraryMaxRetainedEstimateBytesForTest,
  setArtifactLibraryRetainedRecordsHookForTest,
} from './sessionService.js';
import {
  SESSION_TRANSCRIPT_MAX_INDEX_BYTES,
  SessionTranscriptTooLargeError,
  setSessionTranscriptMaxLineBytesForTest,
} from './session-transcript-reader.js';
import { saveArtifactSnapshot } from '../tools/artifact/artifact-snapshots.js';
import { fileURLToPath } from 'node:url';
import { Storage } from '../config/storage.js';
import {
  stableSessionArtifactId,
  SESSION_ARTIFACT_PERSISTENCE_VERSION,
} from './session-artifact-persistence.js';

let temp: string;
let cwd: string;
let runtime: string;
let id: string;
let file: string;
let artifactId: string;
let service: SessionService;
const stamp = '2026-10-20T00:00:00.000Z';

async function seed(
  archived = false,
  artifactPaths: readonly string[] = ['report.md'],
) {
  const storage = new Storage(cwd, runtime);
  const dir = path.join(
    storage.getProjectDir(),
    'chats',
    archived ? 'archive' : '',
  );
  await fs.mkdir(dir, { recursive: true });
  file = path.join(dir, `${id}.jsonl`);
  const common = { sessionId: id, cwd, timestamp: stamp, version: '0.25.3' };
  const records = [
    {
      ...common,
      uuid: 'user-1',
      parentUuid: null,
      type: 'user',
      message: { role: 'user', content: 'Make a report' },
    },
    {
      ...common,
      uuid: 'artifact-1',
      parentUuid: 'user-1',
      type: 'system',
      subtype: 'session_artifact_event',
      systemPayload: {
        v: SESSION_ARTIFACT_PERSISTENCE_VERSION,
        sessionId: id,
        sequence: 1,
        recordedAt: stamp,
        changes: artifactPaths.map((workspacePath) => {
          const currentArtifactId = stableSessionArtifactId(
            id,
            `workspace:${workspacePath}`,
          );
          return {
            action: 'created',
            artifactId: currentArtifactId,
            artifact: {
              id: currentArtifactId,
              title: 'Report',
              kind: 'file',
              storage: 'workspace',
              workspacePath,
              source: 'tool',
              status: 'available',
              retention: 'restorable',
              clientRetained: false,
              createdAt: stamp,
              updatedAt: stamp,
            },
          };
        }),
      },
    },
    {
      ...common,
      uuid: 'assistant-1',
      parentUuid: 'user-1',
      type: 'assistant',
      message: { role: 'assistant', content: 'Done' },
    },
  ];
  await fs.writeFile(
    file,
    records.map((record) => JSON.stringify(record)).join('\n') + '\n',
  );
}

beforeEach(async () => {
  temp = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-library-test-'));
  cwd = path.join(temp, 'workspace');
  runtime = path.join(temp, 'runtime');
  await fs.mkdir(cwd);
  id = randomUUID();
  artifactId = stableSessionArtifactId(id, 'workspace:report.md');
  service = new SessionService(cwd, { runtimeBaseDir: runtime });
});
afterEach(async () => {
  setArtifactLibraryRetainedRecordsHookForTest(undefined);
  setArtifactLibraryMaxRetainedEstimateBytesForTest(undefined);
  setSessionTranscriptMaxLineBytesForTest(undefined);
  await fs.rm(temp, { recursive: true, force: true });
});

describe('persisted artifact library', () => {
  it.each([false, true])(
    'removes a group once and preserves other artifacts across reload (%s)',
    async (archived) => {
      await seed(archived, ['report.md', 'second.md', 'keep.md']);
      const secondId = stableSessionArtifactId(id, 'workspace:second.md');
      const keptId = stableSessionArtifactId(id, 'workspace:keep.md');
      await fs.appendFile(
        file,
        JSON.stringify({
          sessionId: id,
          cwd,
          uuid: 'trailing-sources',
          parentUuid: 'assistant-1',
          timestamp: stamp,
          version: '0.25.3',
          type: 'system',
          subtype: 'session_sources_snapshot',
          systemPayload: { version: 1, revision: 1, sources: [] },
        }) + '\n',
      );
      const before = await fs.readFile(file, 'utf8');
      const options = {
        processKind: 'daemon' as const,
        reclaimPolicy: 'never' as const,
      };
      const lease = archived
        ? await service.acquireSessionMaintenanceLease(id, options)
        : await service.acquireSessionWriterLease(id, options);
      const assertStorageUnchanged = vi.fn(() =>
        lease.assertOwnedAndUnchanged(),
      );
      const assertCanMutate = vi.fn();
      try {
        await expect(
          service.removeSessionArtifactsForLibrary(
            id,
            [artifactId, secondId, artifactId, 'absent'],
            { assertStorageUnchanged, assertCanMutate },
          ),
        ).resolves.toEqual([artifactId, secondId]);
      } finally {
        await lease.release();
      }
      expect(assertStorageUnchanged).toHaveBeenCalledOnce();
      expect(assertCanMutate).toHaveBeenCalledOnce();
      const after = await fs.readFile(file, 'utf8');
      expect(after.startsWith(before)).toBe(true);
      const appended = after.slice(before.length).trim().split('\n');
      expect(appended).toHaveLength(1);
      expect(JSON.parse(appended[0])).toMatchObject({
        parentUuid: 'assistant-1',
        subtype: 'session_artifact_event',
        systemPayload: {
          sequence: 2,
          changes: [
            { action: 'removed', artifactId, reason: 'explicit' },
            { action: 'removed', artifactId: secondId, reason: 'explicit' },
          ],
        },
      });
      const fresh = new SessionService(cwd, { runtimeBaseDir: runtime });
      const snapshot = await fresh.readSessionArtifactSnapshot(id);
      expect(snapshot?.artifacts.map((artifact) => artifact.id)).toEqual([
        keptId,
      ]);
      expect(snapshot?.tombstonedIds).toEqual([artifactId, secondId]);
      expect(snapshot?.markerArtifacts?.map((artifact) => artifact.id)).toEqual(
        [artifactId, secondId],
      );
      const loaded = archived
        ? await fresh.loadArchivedSession(id, { maxBytes: 1024 * 1024 })
        : await fresh.loadSession(id);
      expect(
        loaded?.artifactSnapshot?.artifacts.map((artifact) => artifact.id),
      ).toEqual([keptId]);
      expect(await fresh.getSessionLocation(id)).toBe(
        archived ? 'archived' : 'active',
      );
      await expect(
        fresh.removeSessionArtifactsForLibrary(
          id,
          [artifactId, secondId, 'absent'],
          { assertStorageUnchanged, assertCanMutate },
        ),
      ).resolves.toEqual([]);
      expect(assertStorageUnchanged).toHaveBeenCalledOnce();
      expect(await fs.readFile(file, 'utf8')).toBe(after);
    },
  );

  it.runIf(process.platform !== 'win32')(
    'tightens a world-readable transcript when removing artifacts',
    async () => {
      await seed();
      await fs.chmod(file, 0o644);
      const lease = await service.acquireSessionWriterLease(id, {
        processKind: 'daemon',
        reclaimPolicy: 'never',
      });
      try {
        await expect(
          service.removeSessionArtifactsForLibrary(id, [artifactId], {
            assertStorageUnchanged: () => lease.assertOwnedAndUnchanged(),
            assertCanMutate: () => {},
          }),
        ).resolves.toEqual([artifactId]);
      } finally {
        await lease.release();
      }
      expect((await fs.stat(file)).mode & 0o777).toBe(0o600);
    },
  );

  it('rejects groups exceeding the persisted event limit before writing', async () => {
    await seed();
    const before = await fs.readFile(file, 'utf8');
    await expect(
      service.removeSessionArtifactsForLibrary(
        id,
        Array.from({ length: 801 }, (_, index) => `artifact-${index}`),
        { assertStorageUnchanged: async () => {}, assertCanMutate: () => {} },
      ),
    ).rejects.toThrow('at most 800 unique ids');
    expect(await fs.readFile(file, 'utf8')).toBe(before);
  });

  it.each([false, true])(
    'reads and unregisters cold artifacts without changing archive state (%s)',
    async (archived) => {
      await seed(archived);
      const before = await fs.readFile(file, 'utf8');
      expect(
        (await service.readSessionArtifactSnapshot(id))?.artifacts.map(
          (item) => item.id,
        ),
      ).toEqual([artifactId]);
      expect(await fs.readFile(file, 'utf8')).toBe(before);
      const lease = await service.acquireSessionMaintenanceLease(id, {
        processKind: 'daemon',
        reclaimPolicy: 'never',
      });
      try {
        await expect(
          service.removeSessionArtifactForLibrary(id, artifactId, {
            assertStorageUnchanged: () => lease.assertOwnedAndUnchanged(),
            assertCanMutate: () => {},
          }),
        ).resolves.toBe(true);
      } finally {
        await lease.release();
      }
      const snapshot = await new SessionService(cwd, {
        runtimeBaseDir: runtime,
      }).readSessionArtifactSnapshot(id);
      expect(snapshot?.artifacts).toEqual([]);
      expect(snapshot?.tombstonedIds).toContain(artifactId);
      expect(snapshot?.markerArtifacts?.[0]?.id).toBe(artifactId);
      expect(await service.getSessionLocation(id)).toBe(
        archived ? 'archived' : 'active',
      );
      const loaded = archived
        ? await service.loadArchivedSession(id, { maxBytes: 1024 * 1024 })
        : await service.loadSession(id);
      expect(
        loaded?.conversation.messages
          .filter(
            (record) => record.type === 'user' || record.type === 'assistant',
          )
          .map((record) => record.uuid),
      ).toEqual(['user-1', 'assistant-1']);
      const after = await fs.readFile(file, 'utf8');
      await expect(
        service.removeSessionArtifactForLibrary(id, artifactId, {
          assertStorageUnchanged: async () => {},
          assertCanMutate: () => {},
        }),
      ).resolves.toBe(false);
      expect(await fs.readFile(file, 'utf8')).toBe(after);
    },
  );

  it.each([
    { archived: false, subtype: 'session_sources_snapshot' },
    { archived: true, subtype: 'session_sources_snapshot' },
    { archived: false, subtype: 'custom_title' },
    { archived: true, subtype: 'custom_title' },
  ])(
    'keeps unregister visible after a trailing side record and reload ($archived, $subtype)',
    async ({ archived, subtype }) => {
      await seed(archived);
      await fs.appendFile(
        file,
        JSON.stringify({
          uuid: 'trailing-metadata',
          parentUuid: 'assistant-1',
          sessionId: id,
          cwd,
          timestamp: stamp,
          version: '0.25.3',
          type: 'system',
          subtype,
          systemPayload:
            subtype === 'session_sources_snapshot'
              ? { version: 1, revision: 1, sources: [] }
              : { customTitle: 'Report title', titleSource: 'manual' },
        }) + '\n',
      );
      const before = await fs.readFile(file, 'utf8');
      expect(
        (await service.readSessionArtifactSnapshot(id))?.artifacts.map(
          (artifact) => artifact.id,
        ),
      ).toEqual([artifactId]);
      const options = {
        processKind: 'daemon' as const,
        reclaimPolicy: 'never' as const,
      };
      const lease = archived
        ? await service.acquireSessionMaintenanceLease(id, options)
        : await service.acquireSessionWriterLease(id, options);
      try {
        await expect(
          service.removeSessionArtifactForLibrary(id, artifactId, {
            assertStorageUnchanged: () => lease.assertOwnedAndUnchanged(),
            assertCanMutate: () => {},
          }),
        ).resolves.toBe(true);
      } finally {
        await lease.release();
      }
      const fresh = new SessionService(cwd, { runtimeBaseDir: runtime });
      const snapshot = await fresh.readSessionArtifactSnapshot(id);
      expect(snapshot?.artifacts).toEqual([]);
      expect(snapshot?.tombstonedIds).toContain(artifactId);
      const loaded = archived
        ? await fresh.loadArchivedSession(id, { maxBytes: 1024 * 1024 })
        : await fresh.loadSession(id);
      expect(loaded?.artifactSnapshot?.artifacts).toEqual([]);
      expect(loaded?.artifactSnapshot?.tombstonedIds).toContain(artifactId);
      expect(await fresh.getSessionLocation(id)).toBe(
        archived ? 'archived' : 'active',
      );
      expect((await fs.readFile(file, 'utf8')).startsWith(before)).toBe(true);
    },
  );

  it.each([
    { archived: false, titled: false },
    { archived: true, titled: false },
    { archived: false, titled: true },
    { archived: true, titled: true },
  ])(
    'preserves first-prompt artifact journals across unregister and a fresh service ($archived, $titled)',
    async ({ archived, titled }) => {
      await seed(archived);
      const records: Array<Record<string, unknown>> = (
        await fs.readFile(file, 'utf8')
      )
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as Record<string, unknown>)
        .filter((record) => record['subtype'] === 'session_artifact_event')
        .map((record) => ({ ...record, parentUuid: null }));
      if (titled) {
        records.push({
          uuid: 'title-before-prompt',
          parentUuid: null,
          sessionId: id,
          cwd,
          timestamp: stamp,
          version: '0.25.3',
          type: 'system',
          subtype: 'custom_title',
          systemPayload: {
            customTitle: 'Before first prompt',
            titleSource: 'manual',
          },
        });
      }
      await fs.writeFile(
        file,
        records.map((record) => JSON.stringify(record)).join('\n') + '\n',
      );
      const before = await fs.readFile(file, 'utf8');
      expect(
        (await service.readSessionArtifactSnapshot(id))?.artifacts.map(
          (artifact) => artifact.id,
        ),
      ).toEqual([artifactId]);
      expect(await fs.readFile(file, 'utf8')).toBe(before);
      const options = {
        processKind: 'daemon' as const,
        reclaimPolicy: 'never' as const,
      };
      const lease = archived
        ? await service.acquireSessionMaintenanceLease(id, options)
        : await service.acquireSessionWriterLease(id, options);
      try {
        await expect(
          service.removeSessionArtifactForLibrary(id, artifactId, {
            assertStorageUnchanged: () => lease.assertOwnedAndUnchanged(),
            assertCanMutate: () => {},
          }),
        ).resolves.toBe(true);
      } finally {
        await lease.release();
      }
      const fresh = new SessionService(cwd, { runtimeBaseDir: runtime });
      const restored = await fresh.readSessionArtifactSnapshot(id);
      expect(restored?.artifacts).toEqual([]);
      expect(restored?.tombstonedIds).toContain(artifactId);
      expect(restored?.markerArtifacts?.map((artifact) => artifact.id)).toEqual(
        [artifactId],
      );
      expect(await fresh.getSessionLocation(id)).toBe(
        archived ? 'archived' : 'active',
      );
      expect((await fs.readFile(file, 'utf8')).startsWith(before)).toBe(true);
    },
  );

  it('does not append when a writer/runtime guard fails', async () => {
    await seed();
    const before = await fs.readFile(file, 'utf8');
    await expect(
      service.removeSessionArtifactForLibrary(id, artifactId, {
        assertStorageUnchanged: async () => {
          throw new Error('lease lost');
        },
        assertCanMutate: () => {},
      }),
    ).rejects.toThrow('lease lost');
    expect(await fs.readFile(file, 'utf8')).toBe(before);
    expect(
      (await service.readSessionArtifactSnapshot(id))?.artifacts,
    ).toHaveLength(1);
  });

  it('rejects a transcript changed while a guard was pending', async () => {
    await seed();
    await expect(
      service.removeSessionArtifactForLibrary(id, artifactId, {
        assertStorageUnchanged: async () => {
          await fs.appendFile(file, ' ');
        },
        assertCanMutate: () => {},
      }),
    ).rejects.toThrow();
    expect(
      (await fs.readFile(file, 'utf8')).includes('"action":"removed"'),
    ).toBe(false);
  });

  it.each(['broken', 'foreign'])(
    'rejects incomplete or mixed-session records (%s)',
    async (kind) => {
      await seed();
      await fs.appendFile(
        file,
        kind === 'broken'
          ? '{broken\n'
          : JSON.stringify({
              uuid: 'foreign',
              sessionId: randomUUID(),
              cwd,
              type: 'user',
              timestamp: stamp,
              parentUuid: 'assistant-1',
            }) + '\n',
      );
      await expect(service.readSessionArtifactSnapshot(id)).rejects.toThrow(
        SessionArtifactLibraryError,
      );
    },
  );

  it('rejects an oversized transcript before reading its body', async () => {
    await seed();
    await fs.truncate(file, SESSION_TRANSCRIPT_MAX_INDEX_BYTES + 1);
    await expect(service.readSessionArtifactSnapshot(id)).rejects.toThrow(
      SessionTranscriptTooLargeError,
    );
  });

  it('rebuilds and mutates artifact snapshots without retaining non-artifact message bodies', async () => {
    await seed();
    const heavyToolResult = {
      uuid: 'tool-heavy',
      parentUuid: 'assistant-1',
      sessionId: id,
      cwd,
      timestamp: stamp,
      version: '0.25.3',
      type: 'tool_result',
      message: {
        role: 'user',
        parts: [{ text: 'x'.repeat(256 * 1024) }],
      },
      toolCallResult: { output: 'y'.repeat(64 * 1024) },
    };
    const heavySystemRecord = {
      uuid: 'sys-heavy',
      parentUuid: 'tool-heavy',
      sessionId: id,
      cwd,
      timestamp: stamp,
      version: '0.25.3',
      type: 'system',
      subtype: 'file_history_snapshot',
      systemPayload: { snapshot: 's'.repeat(64 * 1024) },
    };
    await fs.appendFile(
      file,
      `${JSON.stringify(heavyToolResult)}\n${JSON.stringify(heavySystemRecord)}\n`,
    );

    let retained: ReadonlyArray<Record<string, unknown>> = [];
    setArtifactLibraryRetainedRecordsHookForTest((records) => {
      retained = records.map((entry) => ({ ...entry }));
    });

    const snapshot = await service.readSessionArtifactSnapshot(id);
    expect(snapshot?.artifacts.map((item) => item.id)).toEqual([artifactId]);

    const retainedHeavy = retained.find(
      (entry) => entry['uuid'] === 'tool-heavy',
    );
    expect(retainedHeavy).toBeDefined();
    expect(retainedHeavy).not.toHaveProperty('message');
    expect(retainedHeavy).not.toHaveProperty('toolCallResult');
    const retainedSystem = retained.find(
      (entry) => entry['uuid'] === 'sys-heavy',
    );
    expect(retainedSystem).toBeDefined();
    expect(retainedSystem).not.toHaveProperty('systemPayload');
    const retainedAssistant = retained.find(
      (entry) => entry['uuid'] === 'assistant-1',
    );
    expect(retainedAssistant).toBeDefined();
    expect(retainedAssistant).not.toHaveProperty('message');
    const retainedArtifact = retained.find(
      (entry) => entry['subtype'] === 'session_artifact_event',
    );
    expect(retainedArtifact).toHaveProperty('systemPayload');

    const removed = await service.removeSessionArtifactsForLibrary(
      id,
      [artifactId],
      {
        assertStorageUnchanged: async () => {},
        assertCanMutate: () => {},
      },
    );
    expect(removed).toEqual([artifactId]);

    const after = await service.readSessionArtifactSnapshot(id);
    expect(after?.artifacts).toEqual([]);
  });

  it('accepts a valid transcript above the legacy 64 MiB cap and below 1 GiB', async () => {
    await seed();
    const legacyCap = 64 * 1024 * 1024;
    const padChunk = 'z'.repeat(16 * 1024 * 1024);
    let parentUuid = 'assistant-1';
    for (let i = 0; i < 4; i += 1) {
      const uuid = `large-pad-${i}`;
      await fs.appendFile(
        file,
        JSON.stringify({
          uuid,
          parentUuid,
          sessionId: id,
          cwd,
          timestamp: stamp,
          version: '0.25.3',
          type: 'tool_result',
          message: { role: 'user', parts: [{ text: padChunk }] },
        }) + '\n',
      );
      parentUuid = uuid;
    }
    const stats = await fs.stat(file);
    expect(stats.size).toBeGreaterThan(legacyCap);
    expect(stats.size).toBeLessThan(SESSION_TRANSCRIPT_MAX_INDEX_BYTES);

    const snapshot = await service.readSessionArtifactSnapshot(id);
    expect(snapshot?.artifacts.map((item) => item.id)).toEqual([artifactId]);
  });

  it('rejects a dense minimal-record transcript when retained estimates exceed the artifact-library budget', async () => {
    expect(ARTIFACT_LIBRARY_MAX_RETAINED_ESTIMATE_BYTES).toBe(
      128 * 1024 * 1024,
    );
    await seed();
    let parentUuid = 'assistant-1';
    const extra: string[] = [];
    for (let i = 0; i < 40; i += 1) {
      const uuid = `dense-art-${i}`;
      extra.push(
        JSON.stringify({
          uuid,
          parentUuid,
          sessionId: id,
          cwd,
          timestamp: stamp,
          version: '0.25.3',
          type: 'user',
          message: { role: 'user', parts: [{ text: `x${i}` }] },
        }),
      );
      parentUuid = uuid;
    }
    await fs.appendFile(file, extra.join('\n') + '\n');
    const stats = await fs.stat(file);

    setArtifactLibraryMaxRetainedEstimateBytesForTest(6 * 1024);

    let caught: unknown;
    try {
      await service.readSessionArtifactSnapshot(id);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(SessionTranscriptTooLargeError);
    const err = caught as SessionTranscriptTooLargeError;
    expect(err.dimension).toBe('artifact_library');
    expect(err.snapshotSize).toBe(stats.size);
    expect(err.maxBytes).toBe(6 * 1024);
    // Aborting inside the streaming loop keeps measuredBytes just over the
    // 6 KiB budget; hoisting the check after reading all 40 records yields >18 KiB.
    expect(err.measuredBytes).toBeGreaterThan(6 * 1024);
    expect(err.measuredBytes).toBeLessThan(8 * 1024);
  });

  it('rejects a single oversized line before parsing during artifact-library reads', async () => {
    await seed();
    await fs.appendFile(
      file,
      JSON.stringify({
        uuid: 'giant-line',
        parentUuid: 'assistant-1',
        sessionId: id,
        cwd,
        timestamp: stamp,
        version: '0.25.3',
        type: 'tool_result',
        message: { role: 'user', parts: [{ text: 'g'.repeat(16 * 1024) }] },
      }) + '\n',
    );
    const stats = await fs.stat(file);

    setSessionTranscriptMaxLineBytesForTest(4 * 1024);

    let caught: unknown;
    try {
      await service.readSessionArtifactSnapshot(id);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(SessionTranscriptTooLargeError);
    const err = caught as SessionTranscriptTooLargeError;
    expect(err.dimension).toBe('line');
    expect(err.snapshotSize).toBe(stats.size);
    expect(err.maxBytes).toBe(4 * 1024);
    expect(err.measuredBytes).toBeGreaterThan(4 * 1024);
    expect(err.measuredBytes).toBeLessThan(128 * 1024);
  });

  it('rejects an oversized unterminated cross-chunk line at the reader tail', async () => {
    await seed();
    await fs.appendFile(
      file,
      JSON.stringify({
        uuid: 'giant-unterminated-line',
        parentUuid: 'assistant-1',
        sessionId: id,
        cwd,
        timestamp: stamp,
        version: '0.25.3',
        type: 'tool_result',
        message: { role: 'user', parts: [{ text: 'h'.repeat(192 * 1024) }] },
      }),
    );
    setSessionTranscriptMaxLineBytesForTest(64 * 1024);

    let caught: unknown;
    try {
      await service.readSessionArtifactSnapshot(id);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(SessionTranscriptTooLargeError);
    const err = caught as SessionTranscriptTooLargeError;
    expect(err.dimension).toBe('line');
    expect(err.maxBytes).toBe(64 * 1024);
    expect(err.measuredBytes).toBeGreaterThan(4 * 1024);
    expect(err.measuredBytes).toBeLessThan(128 * 1024);
  });

  it('refuses legacy mutation of a managed-owned transcript', async () => {
    await seed();
    const record = {
      uuid: 'managed-owner',
      parentUuid: 'assistant-1',
      sessionId: id,
      cwd,
      timestamp: stamp,
      version: '0.25.3',
      type: 'system',
      subtype: 'session_execution_engine',
      systemPayload: { engine: 'managed' },
    };
    await fs.appendFile(file, JSON.stringify(record) + '\n');
    const before = await fs.readFile(file, 'utf8');
    await expect(
      service.removeSessionArtifactForLibrary(id, artifactId, {
        assertStorageUnchanged: async () => {},
        assertCanMutate: () => {},
      }),
    ).rejects.toThrow('managed session authority');
    expect(await fs.readFile(file, 'utf8')).toBe(before);
  });

  it('cannot obtain management ownership while another writer holds the session', async () => {
    await seed();
    const live = await service.acquireSessionWriterLease(id, {
      processKind: 'daemon',
      reclaimPolicy: 'never',
    });
    try {
      await expect(
        service.acquireSessionWriterLease(id, {
          processKind: 'daemon',
          reclaimPolicy: 'never',
          takeoverPolicy: 'certified',
        }),
      ).rejects.toThrow();
      expect(
        (await service.readSessionArtifactSnapshot(id))?.artifacts,
      ).toHaveLength(1);
    } finally {
      await live.release();
    }
  });

  it('never resolves a foreign workspace or a path traversal', async () => {
    await seed();
    const other = path.join(temp, 'other');
    await fs.mkdir(other);
    expect(
      await new SessionService(other, {
        runtimeBaseDir: runtime,
      }).readSessionArtifactSnapshot(id),
    ).toBeUndefined();
    expect(
      await service.readSessionArtifactSnapshot('../outside'),
    ).toBeUndefined();
  });
  it.each([false, true])(
    'preserves history after cold deletion and rename with a large side tail (%s)',
    async (largeTail) => {
      await seed();
      await service.removeSessionArtifactForLibrary(id, artifactId, {
        assertStorageUnchanged: async () => {},
        assertCanMutate: () => {},
      });
      if (largeTail) {
        await fs.appendFile(
          file,
          JSON.stringify({
            sessionId: id,
            cwd,
            uuid: 'sources',
            parentUuid: 'assistant-1',
            timestamp: stamp,
            version: '0.25.3',
            type: 'system',
            subtype: 'session_sources_snapshot',
            systemPayload: { padding: 'x'.repeat(100_000) },
          }) + '\n',
        );
      }
      expect(await service.renameSession(id, 'Renamed')).toBe(true);
      expect(await service.readSessionArtifactSnapshot(id)).toMatchObject({
        artifacts: [],
        tombstonedIds: [artifactId],
      });
      const loaded = await service.loadSession(id);
      expect(loaded?.historyGaps ?? []).toEqual([]);
      expect(
        loaded?.conversation.messages
          .filter(
            (record) => record.type === 'user' || record.type === 'assistant',
          )
          .map((record) => record.uuid),
      ).toEqual(['user-1', 'assistant-1']);
      expect(loaded?.artifactSnapshot?.tombstonedIds).toContain(artifactId);
    },
  );

  it('selects only the requested artifact after a snapshot and skips an unknown artifact kind', async () => {
    await seed();
    const original = (await service.readSessionArtifactSnapshot(id))!
      .artifacts[0];
    const second = {
      ...original,
      id: stableSessionArtifactId(id, 'workspace:second.md'),
      workspacePath: 'second.md',
    };
    const future = {
      ...original,
      id: stableSessionArtifactId(id, 'workspace:future.md'),
      workspacePath: 'future.md',
      kind: 'future-kind',
    };
    await fs.appendFile(
      file,
      JSON.stringify({
        sessionId: id,
        cwd,
        uuid: 'snapshot',
        parentUuid: 'assistant-1',
        timestamp: stamp,
        version: '0.25.3',
        type: 'system',
        subtype: 'session_artifact_snapshot',
        systemPayload: {
          v: 2,
          sessionId: id,
          sequence: 50,
          recordedAt: stamp,
          artifacts: [original, second, future],
          tombstonedIds: [],
          stickyEphemeralIds: [],
        },
      }) + '\n',
    );
    const before = await service.readSessionArtifactSnapshot(id);
    expect(before?.artifacts.map((artifact) => artifact.id)).toEqual([
      artifactId,
      second.id,
    ]);
    expect(before?.warnings).toEqual([
      `skipped malformed artifact ${future.id}`,
    ]);
    expect(
      await service.removeSessionArtifactForLibrary(id, second.id, {
        assertStorageUnchanged: async () => {},
        assertCanMutate: () => {},
      }),
    ).toBe(true);
    const after = await service.readSessionArtifactSnapshot(id);
    expect(after?.sequence).toBe(51);
    expect(after?.artifacts.map((artifact) => artifact.id)).toEqual([
      artifactId,
    ]);
    expect(after?.tombstonedIds).toEqual([second.id]);
  });

  it('reports partial reads but refuses mutations with a stale journal sequence', async () => {
    await seed();
    const original = (await service.readSessionArtifactSnapshot(id))!
      .artifacts[0];
    const base = {
      sessionId: id,
      cwd,
      parentUuid: 'assistant-1',
      timestamp: stamp,
      version: '0.25.3',
      type: 'system',
    };
    await fs.appendFile(
      file,
      [
        {
          ...base,
          uuid: 'snapshot',
          subtype: 'session_artifact_snapshot',
          systemPayload: {
            v: 2,
            sessionId: id,
            sequence: 50,
            recordedAt: stamp,
            artifacts: [original],
          },
        },
        {
          ...base,
          uuid: 'stale',
          subtype: 'session_artifact_event',
          systemPayload: {
            v: 2,
            sessionId: id,
            sequence: 49,
            recordedAt: stamp,
            changes: [],
          },
        },
      ]
        .map((record) => JSON.stringify(record))
        .join('\n') + '\n',
    );
    expect((await service.readSessionArtifactSnapshot(id))?.warnings).toEqual([
      expect.stringContaining('skipped stale event sequence'),
    ]);
    const before = await fs.readFile(file, 'utf8');
    await expect(
      service.removeSessionArtifactForLibrary(id, artifactId, {
        assertStorageUnchanged: async () => {},
        assertCanMutate: () => {},
      }),
    ).rejects.toMatchObject({ code: 'session_transcript_corrupt' });
    expect(await fs.readFile(file, 'utf8')).toBe(before);
  });

  it('returns an empty library for a conversation with no registrations', async () => {
    await seed();
    const lines = (await fs.readFile(file, 'utf8')).trim().split('\n');
    await fs.writeFile(file, [lines[0], lines[2]].join('\n') + '\n');
    expect(await service.readSessionArtifactSnapshot(id)).toMatchObject({
      sequence: 0,
      artifacts: [],
      tombstonedIds: [],
      stickyEphemeralIds: [],
      warnings: [],
    });
    const before = await fs.readFile(file, 'utf8');
    expect(
      await service.removeSessionArtifactForLibrary(id, artifactId, {
        assertStorageUnchanged: async () => {},
        assertCanMutate: () => {},
      }),
    ).toBe(false);
    expect(await fs.readFile(file, 'utf8')).toBe(before);
  });

  it('rechecks runtime authority after the asynchronous storage guard', async () => {
    await seed();
    const before = await fs.readFile(file, 'utf8');
    let mutable = true;
    await expect(
      service.removeSessionArtifactForLibrary(id, artifactId, {
        assertStorageUnchanged: async () => {
          await Promise.resolve();
          mutable = false;
        },
        assertCanMutate: () => {
          if (!mutable) throw new Error('runtime drained');
        },
      }),
    ).rejects.toThrow('runtime drained');
    expect(await fs.readFile(file, 'utf8')).toBe(before);
  });

  it('returns not found for an empty journal', async () => {
    await seed();
    await fs.writeFile(file, '');
    expect(await service.readSessionArtifactSnapshot(id)).toBeUndefined();
    expect(
      await service.removeSessionArtifactForLibrary(id, artifactId, {
        assertStorageUnchanged: async () => {},
        assertCanMutate: () => {},
      }),
    ).toBeUndefined();
  });

  it('rejects foreign ownership even when a transcript exists at the expected path', async () => {
    await seed();
    const other = path.join(temp, 'other');
    await fs.mkdir(other);
    const dir = path.join(new Storage(other, runtime).getProjectDir(), 'chats');
    await fs.mkdir(dir, { recursive: true });
    await fs.copyFile(file, path.join(dir, `${id}.jsonl`));
    await expect(
      new SessionService(other, {
        runtimeBaseDir: runtime,
      }).readSessionArtifactSnapshot(id),
    ).rejects.toThrow(SessionStorageEntryError);
  });

  it('refuses traversal even when an escaped transcript exists', async () => {
    await seed();
    const escaped = (await fs.readFile(file, 'utf8')).replaceAll(
      id,
      '../outside',
    );
    await fs.writeFile(
      path.resolve(path.dirname(file), '../outside.jsonl'),
      escaped,
    );
    expect(
      await service.readSessionArtifactSnapshot('../outside'),
    ).toBeUndefined();
  });

  it('releases a removed web-preview snapshot reference without deleting workspace files', async () => {
    await seed();
    const report = path.join(cwd, 'report.md');
    await fs.writeFile(report, 'Keep workspace output');
    const capture = await saveArtifactSnapshot(
      '<html>Capture</html>',
      'Capture',
      'https://example.com',
      id,
      runtime,
    );
    const snapshotId = stableSessionArtifactId(id, `url:${capture.url}`);
    const artifact = {
      ...capture,
      id: snapshotId,
      toolName: 'artifact',
      source: 'tool',
      status: 'available',
      retention: 'restorable',
      clientRetained: false,
      createdAt: stamp,
      updatedAt: stamp,
    };
    await fs.appendFile(
      file,
      JSON.stringify({
        sessionId: id,
        cwd,
        uuid: 'capture',
        parentUuid: 'assistant-1',
        timestamp: stamp,
        version: '0.25.3',
        type: 'system',
        subtype: 'session_artifact_event',
        systemPayload: {
          v: 2,
          sessionId: id,
          sequence: 2,
          recordedAt: stamp,
          changes: [{ action: 'created', artifactId: snapshotId, artifact }],
        },
      }) + '\n',
    );
    const captured = fileURLToPath(capture.url!);
    expect(await fs.readFile(captured, 'utf8')).toBe('<html>Capture</html>');
    expect(
      await service.removeSessionArtifactForLibrary(id, snapshotId, {
        assertStorageUnchanged: async () => {},
        assertCanMutate: () => {},
      }),
    ).toBe(true);
    await expect(fs.stat(captured)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await fs.readFile(report, 'utf8')).toBe('Keep workspace output');
    expect(
      (await service.readSessionArtifactSnapshot(id))?.artifacts.map(
        (item) => item.id,
      ),
    ).toEqual([artifactId]);
  });

  it.each([false, true])(
    'retains a shared preview until its last registration is removed (%s)',
    async (removeTogether) => {
      await seed();
      const capture = await saveArtifactSnapshot(
        '<html>Shared capture</html>',
        'Shared capture',
        'https://example.com',
        id,
        runtime,
      );
      const firstId = stableSessionArtifactId(id, `url:${capture.url}`);
      const secondId = stableSessionArtifactId(
        id,
        `managed:${capture.managedId}`,
      );
      const artifacts = [firstId, secondId].map((id) => ({
        ...capture,
        id,
        toolName: 'artifact',
        source: 'tool',
        status: 'available',
        retention: 'restorable',
        clientRetained: false,
        createdAt: stamp,
        updatedAt: stamp,
      }));
      await fs.appendFile(
        file,
        JSON.stringify({
          sessionId: id,
          cwd,
          uuid: 'shared-capture',
          parentUuid: 'assistant-1',
          timestamp: stamp,
          version: '0.25.3',
          type: 'system',
          subtype: 'session_artifact_event',
          systemPayload: {
            v: 2,
            sessionId: id,
            sequence: 2,
            recordedAt: stamp,
            changes: artifacts.map((artifact) => ({
              action: 'created',
              artifactId: artifact.id,
              artifact,
            })),
          },
        }) + '\n',
      );
      const captured = fileURLToPath(capture.url!);
      const guards = {
        assertStorageUnchanged: async () => {},
        assertCanMutate: () => {},
      };
      const requested = removeTogether ? [firstId, secondId] : [firstId];
      await expect(
        service.removeSessionArtifactsForLibrary(id, requested, guards),
      ).resolves.toEqual(requested);
      if (!removeTogether) {
        expect(await fs.readFile(captured, 'utf8')).toBe(
          '<html>Shared capture</html>',
        );
        await expect(
          service.removeSessionArtifactsForLibrary(id, [secondId], guards),
        ).resolves.toEqual([secondId]);
      }
      await expect(fs.stat(captured)).rejects.toMatchObject({ code: 'ENOENT' });
      expect(
        (await service.readSessionArtifactSnapshot(id))?.artifacts.map(
          (artifact) => artifact.id,
        ),
      ).toEqual([artifactId]);
    },
  );
});
