/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  readArtifactSnapshot,
  retainArtifactSnapshot,
  saveArtifactSnapshot,
} from '../tools/artifact/artifact-snapshots.js';
import type { ToolArtifact } from '../tools/tools.js';
import * as jsonl from '../utils/jsonl-utils.js';
import { ARTIFACT_RECORD_SUBTYPES } from '../utils/transcript-records.js';
import {
  collectSessionArtifactSnapshotsForDeletion,
  lineMayContainArtifactRecord,
} from './session-artifact-deletion-scan.js';
import {
  stableSessionArtifactId,
  type PersistedSessionArtifact,
} from './session-artifact-persistence.js';
import { SessionService } from './sessionService.js';

function savePreviewSnapshot(
  runtimeDir: string,
  sessionId: string,
  title: string,
  publishedUrl: string,
): Promise<ToolArtifact> {
  return saveArtifactSnapshot(
    `<h1>${title}</h1>`,
    title,
    publishedUrl,
    sessionId,
    runtimeDir,
  );
}

function makePersistedPreviewArtifact(
  sessionId: string,
  snapshot: ToolArtifact,
  recordedAt: string,
  overrides: Partial<PersistedSessionArtifact> = {},
): PersistedSessionArtifact {
  const id = stableSessionArtifactId(
    sessionId,
    `managed:${snapshot.managedId}`,
  );
  return {
    id,
    kind: snapshot.kind as PersistedSessionArtifact['kind'],
    storage: snapshot.storage as PersistedSessionArtifact['storage'],
    source: 'tool',
    toolName: 'artifact',
    status: 'available',
    title: snapshot.title,
    managedId: snapshot.managedId,
    url: snapshot.url,
    mimeType: snapshot.mimeType,
    sizeBytes: snapshot.sizeBytes,
    metadata: snapshot.metadata,
    retention: 'restorable',
    clientRetained: false,
    createdAt: recordedAt,
    updatedAt: recordedAt,
    ...overrides,
  };
}

function makeArtifactEventRecord(
  sessionId: string,
  cwd: string,
  artifact: PersistedSessionArtifact,
  options: {
    uuid?: string;
    parentUuid?: string | null;
    sequence?: number;
    recordedAt?: string;
    action?: 'created' | 'updated' | 'removed';
  } = {},
): Record<string, unknown> {
  const recordedAt = options.recordedAt ?? '2026-12-23T00:00:02.000Z';
  const action = options.action ?? 'created';
  return {
    uuid: options.uuid ?? randomUUID(),
    parentUuid: options.parentUuid ?? null,
    sessionId,
    timestamp: recordedAt,
    type: 'system',
    subtype: 'session_artifact_event',
    cwd,
    version: '0.31.0',
    systemPayload: {
      v: 2,
      sessionId,
      sequence: options.sequence ?? 1,
      recordedAt,
      changes: [
        action === 'removed'
          ? {
              action: 'removed',
              artifactId: artifact.id,
              reason: 'explicit',
            }
          : {
              action,
              artifactId: artifact.id,
              artifact,
            },
      ],
    },
  };
}

function makeArtifactSnapshotRecord(
  sessionId: string,
  cwd: string,
  artifacts: PersistedSessionArtifact[],
  options: {
    uuid?: string;
    parentUuid?: string | null;
    sequence?: number;
    recordedAt?: string;
  } = {},
): Record<string, unknown> {
  const recordedAt = options.recordedAt ?? '2026-12-23T00:00:03.000Z';
  return {
    uuid: options.uuid ?? randomUUID(),
    parentUuid: options.parentUuid ?? null,
    sessionId,
    timestamp: recordedAt,
    type: 'system',
    subtype: 'session_artifact_snapshot',
    cwd,
    version: '0.31.0',
    systemPayload: {
      v: 2,
      sessionId,
      sequence: options.sequence ?? 1,
      recordedAt,
      artifacts,
    },
  };
}

function makeUserRecord(
  sessionId: string,
  cwd: string,
  text: string,
  uuid: string = randomUUID(),
  parentUuid: string | null = null,
): Record<string, unknown> {
  return {
    uuid,
    parentUuid,
    sessionId,
    timestamp: '2026-12-23T00:00:01.000Z',
    type: 'user',
    cwd,
    version: '0.31.0',
    message: {
      role: 'user',
      parts: [{ text }],
    },
  };
}

describe('session-artifact-deletion-scan', () => {
  let tmpDir: string;
  let runtimeDir: string;
  let projectDir: string;
  let sessionId: string;

  beforeEach(async () => {
    tmpDir = await fs.promises.mkdtemp(
      path.join(os.tmpdir(), 'qwen-artifact-delete-scan-'),
    );
    tmpDir = await fs.promises.realpath(tmpDir);
    runtimeDir = path.join(tmpDir, 'runtime');
    projectDir = path.join(tmpDir, 'project');
    await fs.promises.mkdir(runtimeDir, { recursive: true });
    await fs.promises.mkdir(projectDir, { recursive: true });
    sessionId = randomUUID();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await fs.promises.rm(tmpDir, { recursive: true, force: true });
  });

  describe('lineMayContainArtifactRecord', () => {
    it('matches every registered subtype literally, unicode-escaped, and in glued lines', () => {
      expect(ARTIFACT_RECORD_SUBTYPES.size).toBeGreaterThanOrEqual(2);
      for (const subtype of ARTIFACT_RECORD_SUBTYPES) {
        expect(
          lineMayContainArtifactRecord(
            `{"type":"system","subtype":"${subtype}"}`,
          ),
        ).toBe(true);
        expect(
          lineMayContainArtifactRecord(
            `{"type":"user","text":"hi"}{"type":"system","subtype":"${subtype}"}`,
          ),
        ).toBe(true);
        const hex = subtype.charCodeAt(0).toString(16).padStart(4, '0');
        const escapedValue = `\\u${hex}${subtype.slice(1)}`;
        expect(
          lineMayContainArtifactRecord(
            `{"type":"system","subtype":"${escapedValue}"}`,
          ),
        ).toBe(true);
        expect(
          lineMayContainArtifactRecord(
            `{"type":"system","subtype":"\\u${hex.toUpperCase()}${subtype.slice(1)}"}`,
          ),
        ).toBe(true);
        if (subtype.includes('_')) {
          expect(
            lineMayContainArtifactRecord(
              `{"type":"system","subtype":"${subtype.replace(/_/g, '\\u005F')}"}`,
            ),
          ).toBe(true);
        }
      }
      expect(
        lineMayContainArtifactRecord(
          '{"type":"system","sub\\u0074ype":"session_artifact_event"}',
        ),
      ).toBe(true);
      expect(
        lineMayContainArtifactRecord(
          '{"type":"system","sub\\u0074ype":"\\u0073ession_artifact_event"}',
        ),
      ).toBe(true);
    });

    it('rejects empty lines, normal conversation lines, and ANSI/unicode escape noise', () => {
      expect(lineMayContainArtifactRecord('')).toBe(false);
      expect(
        lineMayContainArtifactRecord(
          JSON.stringify(makeUserRecord(sessionId, projectDir, 'hello world')),
        ),
      ).toBe(false);
      const ansiNoise = `\u001b[32mPASS\u001b[0m ${'s'.repeat(4096)} \u2028\u2029\u0007`;
      const ansiLine = JSON.stringify({
        type: 'tool_result',
        sessionId,
        toolCallResult: { output: ansiNoise },
      });
      expect(ansiLine).toContain('\\u001b');
      expect(lineMayContainArtifactRecord(ansiLine)).toBe(false);
    });
  });

  describe('disk snapshot directory fast path', () => {
    it('skips opening the transcript when artifacts/snapshots does not exist', async () => {
      const transcriptPath = path.join(tmpDir, `${sessionId}.jsonl`);
      await fs.promises.writeFile(
        transcriptPath,
        `${JSON.stringify(makeUserRecord(sessionId, projectDir, 'hello'))}\n`,
      );
      const createReadStreamSpy = vi.spyOn(fs, 'createReadStream');

      const result = await collectSessionArtifactSnapshotsForDeletion(
        transcriptPath,
        sessionId,
        runtimeDir,
      );

      expect(result).toEqual([]);
      expect(createReadStreamSpy).not.toHaveBeenCalled();
    });

    it('skips opening an unreadable transcript when artifacts/snapshots is absent', async () => {
      const unreadableDirPath = path.join(tmpDir, 'not-a-file');
      await fs.promises.mkdir(unreadableDirPath);
      const createReadStreamSpy = vi.spyOn(fs, 'createReadStream');

      const result = await collectSessionArtifactSnapshotsForDeletion(
        unreadableDirPath,
        sessionId,
        runtimeDir,
      );

      expect(result).toEqual([]);
      expect(createReadStreamSpy).not.toHaveBeenCalled();
    });

    it('skips opening the transcript when artifacts/snapshots is an empty directory', async () => {
      await fs.promises.mkdir(path.join(runtimeDir, 'artifacts', 'snapshots'), {
        recursive: true,
      });
      const transcriptPath = path.join(tmpDir, `${sessionId}.jsonl`);
      await fs.promises.writeFile(
        transcriptPath,
        `${JSON.stringify(makeUserRecord(sessionId, projectDir, 'hello'))}\n`,
      );
      const createReadStreamSpy = vi.spyOn(fs, 'createReadStream');

      const result = await collectSessionArtifactSnapshotsForDeletion(
        transcriptPath,
        sessionId,
        runtimeDir,
      );

      expect(result).toEqual([]);
      expect(createReadStreamSpy).not.toHaveBeenCalled();
    });

    it('skips opening the transcript when artifacts/snapshots is a regular file (ENOTDIR)', async () => {
      const artifactsDir = path.join(runtimeDir, 'artifacts');
      await fs.promises.mkdir(artifactsDir, { recursive: true });
      await fs.promises.writeFile(
        path.join(artifactsDir, 'snapshots'),
        'not-a-directory',
      );
      const transcriptPath = path.join(tmpDir, `${sessionId}.jsonl`);
      await fs.promises.writeFile(
        transcriptPath,
        `${JSON.stringify(makeUserRecord(sessionId, projectDir, 'hello'))}\n`,
      );
      const createReadStreamSpy = vi.spyOn(fs, 'createReadStream');

      const result = await collectSessionArtifactSnapshotsForDeletion(
        transcriptPath,
        sessionId,
        runtimeDir,
      );

      expect(result).toEqual([]);
      expect(createReadStreamSpy).not.toHaveBeenCalled();
    });

    it('reads at most one directory entry and closes the dir handle when many snapshots exist', async () => {
      const snapshotsDir = path.join(runtimeDir, 'artifacts', 'snapshots');
      await fs.promises.mkdir(snapshotsDir, { recursive: true });
      for (let i = 0; i < 10; i++) {
        await fs.promises.mkdir(path.join(snapshotsDir, `snap-${i}`));
      }
      const transcriptPath = path.join(tmpDir, `${sessionId}.jsonl`);
      await fs.promises.writeFile(transcriptPath, '');

      let readCalls = 0;
      let closeCalls = 0;
      const originalOpendir = fs.promises.opendir.bind(fs.promises);
      vi.spyOn(fs.promises, 'opendir').mockImplementation(
        async (...args: Parameters<typeof fs.promises.opendir>) => {
          const dir = await originalOpendir(...args);
          const originalRead = dir.read.bind(dir);
          const originalClose = dir.close.bind(dir);
          dir.read = ((...readArgs: Parameters<typeof dir.read>) => {
            readCalls++;
            return originalRead(...readArgs);
          }) as typeof dir.read;
          dir.close = ((...closeArgs: Parameters<typeof dir.close>) => {
            closeCalls++;
            return originalClose(...closeArgs);
          }) as typeof dir.close;
          return dir;
        },
      );

      const result = await collectSessionArtifactSnapshotsForDeletion(
        transcriptPath,
        sessionId,
        runtimeDir,
      );

      expect(result).toEqual([]);
      expect(readCalls).toBe(1);
      expect(closeCalls).toBe(1);
    });

    it('falls back to scanning when opendir fails with a non-ENOENT/ENOTDIR error', async () => {
      const saved = await savePreviewSnapshot(
        runtimeDir,
        sessionId,
        'Fallback Page',
        'https://example.com/fallback',
      );
      const persisted = makePersistedPreviewArtifact(
        sessionId,
        saved,
        '2026-12-23T00:00:02.000Z',
      );
      const transcriptPath = path.join(tmpDir, `${sessionId}.jsonl`);
      await fs.promises.writeFile(
        transcriptPath,
        `${JSON.stringify(makeArtifactEventRecord(sessionId, projectDir, persisted))}\n`,
      );

      vi.spyOn(fs.promises, 'opendir').mockRejectedValueOnce(
        Object.assign(new Error('permission denied'), { code: 'EACCES' }),
      );

      const result = await collectSessionArtifactSnapshotsForDeletion(
        transcriptPath,
        sessionId,
        runtimeDir,
      );

      expect(result).toHaveLength(1);
      expect(result[0]?.managedId).toBe(saved.managedId);
    });

    it.each(['EIO', 'ENOENT'] as const)(
      'falls back to scanning and closes the dir handle when dir.read throws %s',
      async (errorCode) => {
        const saved = await savePreviewSnapshot(
          runtimeDir,
          sessionId,
          'Read Error Page',
          'https://example.com/read-error',
        );
        const persisted = makePersistedPreviewArtifact(
          sessionId,
          saved,
          '2026-12-23T00:00:02.000Z',
        );
        const transcriptPath = path.join(tmpDir, `${sessionId}.jsonl`);
        await fs.promises.writeFile(
          transcriptPath,
          `${JSON.stringify(makeArtifactEventRecord(sessionId, projectDir, persisted))}\n`,
        );

        let closeCalls = 0;
        const originalOpendir = fs.promises.opendir.bind(fs.promises);
        vi.spyOn(fs.promises, 'opendir').mockImplementationOnce(
          async (...args: Parameters<typeof fs.promises.opendir>) => {
            const dir = await originalOpendir(...args);
            const originalClose = dir.close.bind(dir);
            dir.read = (() =>
              Promise.reject(
                Object.assign(new Error('io error'), { code: errorCode }),
              )) as typeof dir.read;
            dir.close = ((...closeArgs: Parameters<typeof dir.close>) => {
              closeCalls++;
              return originalClose(...closeArgs);
            }) as typeof dir.close;
            return dir;
          },
        );

        const result = await collectSessionArtifactSnapshotsForDeletion(
          transcriptPath,
          sessionId,
          runtimeDir,
        );

        expect(closeCalls).toBe(1);
        expect(result).toHaveLength(1);
        expect(result[0]?.managedId).toBe(saved.managedId);
      },
    );
  });

  describe('streaming pre-filter and semantic equivalence', () => {
    it('skips JSON.parse for massive non-artifact and ANSI tool-output lines while parsing only matching lines', async () => {
      const saved = await savePreviewSnapshot(
        runtimeDir,
        sessionId,
        'Prefilter Page',
        'https://example.com/prefilter',
      );
      const persisted = makePersistedPreviewArtifact(
        sessionId,
        saved,
        '2026-12-23T00:00:02.000Z',
      );
      const transcriptPath = path.join(tmpDir, `${sessionId}.jsonl`);
      const largePayload = 'x'.repeat(32 * 1024);
      const largeAnsiPayload = `\u001b[31mERROR\u001b[0m ${'y'.repeat(32 * 1024)} \u001b[32mOK\u001b[0m`;

      const lines: string[] = [];
      for (let i = 0; i < 40; i++) {
        lines.push(
          JSON.stringify({
            uuid: `tool-${i}`,
            parentUuid: null,
            sessionId,
            timestamp: '2026-12-23T00:00:01.000Z',
            type: 'tool_result',
            cwd: projectDir,
            version: '0.31.0',
            toolCallResult: {
              output: i % 2 === 0 ? largePayload : largeAnsiPayload,
            },
          }),
        );
      }
      lines.push(
        JSON.stringify(
          makeArtifactEventRecord(sessionId, projectDir, persisted),
        ),
      );
      lines.push('');
      for (let i = 0; i < 10; i++) {
        lines.push(
          JSON.stringify(makeUserRecord(sessionId, projectDir, `msg-${i}`)),
        );
      }
      await fs.promises.writeFile(transcriptPath, `${lines.join('\n')}\n`);

      const parseLineSpy = vi.spyOn(jsonl, 'parseLineTolerant');
      const jsonParseSpy = vi.spyOn(JSON, 'parse');

      const result = await collectSessionArtifactSnapshotsForDeletion(
        transcriptPath,
        sessionId,
        runtimeDir,
      );

      expect(parseLineSpy).toHaveBeenCalledTimes(1);
      expect(jsonParseSpy).toHaveBeenCalledTimes(1);
      expect(result).toHaveLength(1);
      expect(result[0]?.managedId).toBe(saved.managedId);
    });

    it('collects snapshots across all artifact record subtypes, glued lines, and deduplicates by snapshot id', async () => {
      const snapEvent = await savePreviewSnapshot(
        runtimeDir,
        sessionId,
        'Event Page',
        'https://example.com/event',
      );
      const snapRemoved = await savePreviewSnapshot(
        runtimeDir,
        sessionId,
        'Removed Page',
        'https://example.com/removed',
      );
      const snapSnapshot = await savePreviewSnapshot(
        runtimeDir,
        sessionId,
        'Snapshot Page',
        'https://example.com/snapshot',
      );
      const snapGlued = await savePreviewSnapshot(
        runtimeDir,
        sessionId,
        'Glued Page',
        'https://example.com/glued',
      );
      const otherSessionId = randomUUID();
      const snapOtherSession = await savePreviewSnapshot(
        runtimeDir,
        otherSessionId,
        'Other Session Page',
        'https://example.com/other',
      );

      const persistedEventV1 = makePersistedPreviewArtifact(
        sessionId,
        snapEvent,
        '2026-12-23T00:00:02.000Z',
        { title: 'Event Page v1' },
      );
      const persistedEventV2 = makePersistedPreviewArtifact(
        sessionId,
        snapEvent,
        '2026-12-23T00:00:04.000Z',
        { title: 'Event Page v2' },
      );
      const persistedRemoved = makePersistedPreviewArtifact(
        sessionId,
        snapRemoved,
        '2026-12-23T00:00:02.500Z',
      );
      const persistedSnapshot = makePersistedPreviewArtifact(
        sessionId,
        snapSnapshot,
        '2026-12-23T00:00:05.000Z',
      );
      const persistedGlued = makePersistedPreviewArtifact(
        sessionId,
        snapGlued,
        '2026-12-23T00:00:06.000Z',
      );
      const persistedOther = makePersistedPreviewArtifact(
        otherSessionId,
        snapOtherSession,
        '2026-12-23T00:00:08.000Z',
      );
      const nonSnapshotArtifact: PersistedSessionArtifact = {
        id: stableSessionArtifactId(sessionId, 'workspace:README.md'),
        kind: 'file',
        storage: 'workspace',
        source: 'tool',
        status: 'available',
        title: 'README.md',
        workspacePath: 'README.md',
        retention: 'restorable',
        clientRetained: false,
        createdAt: '2026-12-23T00:00:02.000Z',
        updatedAt: '2026-12-23T00:00:02.000Z',
      };

      const gluedLine =
        JSON.stringify(makeUserRecord(sessionId, projectDir, 'glued prefix')) +
        JSON.stringify(
          makeArtifactEventRecord(sessionId, projectDir, persistedGlued, {
            sequence: 5,
          }),
        );

      const transcriptPath = path.join(tmpDir, `${sessionId}.jsonl`);
      const lines = [
        JSON.stringify(
          makeArtifactEventRecord(sessionId, projectDir, persistedEventV1, {
            sequence: 1,
          }),
        ),
        JSON.stringify(
          makeArtifactEventRecord(sessionId, projectDir, persistedRemoved, {
            sequence: 2,
          }),
        ),
        // Removed permanently and omitted from later snapshot reset, yet still
        // collected so any lingering reference on disk is reclaimed on delete.
        JSON.stringify(
          makeArtifactEventRecord(sessionId, projectDir, persistedRemoved, {
            sequence: 3,
            action: 'removed',
          }),
        ),
        JSON.stringify(
          makeArtifactEventRecord(sessionId, projectDir, persistedEventV2, {
            sequence: 4,
            action: 'updated',
          }),
        ),
        JSON.stringify(
          makeArtifactSnapshotRecord(
            sessionId,
            projectDir,
            [persistedSnapshot, nonSnapshotArtifact],
            { sequence: 5 },
          ),
        ),
        gluedLine,
        JSON.stringify(
          makeArtifactEventRecord(otherSessionId, projectDir, persistedOther, {
            sequence: 1,
          }),
        ),
      ];
      await fs.promises.writeFile(transcriptPath, `${lines.join('\n')}\n`);

      const result = await collectSessionArtifactSnapshotsForDeletion(
        transcriptPath,
        sessionId,
        runtimeDir,
      );

      expect(result.map((a) => a.managedId)).toEqual([
        snapEvent.managedId,
        snapRemoved.managedId,
        snapSnapshot.managedId,
        snapGlued.managedId,
      ]);
      expect(
        result.find((a) => a.managedId === snapEvent.managedId)?.title,
      ).toBe('Event Page v2');
    });

    it('collects snapshots from records whose subtype is written with JSON unicode escapes', async () => {
      const saved = await savePreviewSnapshot(
        runtimeDir,
        sessionId,
        'Escaped Subtype Page',
        'https://example.com/escaped-subtype',
      );
      const persisted = makePersistedPreviewArtifact(
        sessionId,
        saved,
        '2026-12-23T00:00:02.000Z',
      );
      const escapedLine = JSON.stringify(
        makeArtifactEventRecord(sessionId, projectDir, persisted),
      ).replace(
        '"subtype":"session_artifact_event"',
        '"subtype":"\\u0073ession_artifact_event"',
      );
      expect(escapedLine).not.toContain('session_artifact_event');

      const transcriptPath = path.join(tmpDir, `${sessionId}.jsonl`);
      await fs.promises.writeFile(transcriptPath, `${escapedLine}\n`);

      const result = await collectSessionArtifactSnapshotsForDeletion(
        transcriptPath,
        sessionId,
        runtimeDir,
      );

      expect(result).toHaveLength(1);
      expect(result[0]?.managedId).toBe(saved.managedId);
    });

    it('returns an empty array instead of throwing when the transcript is unreadable', async () => {
      await fs.promises.mkdir(
        path.join(runtimeDir, 'artifacts', 'snapshots', 'existing'),
        { recursive: true },
      );
      const missingPath = path.join(tmpDir, 'does-not-exist.jsonl');
      const dirAsFile = path.join(tmpDir, 'dir-as-transcript');
      await fs.promises.mkdir(dirAsFile);

      await expect(
        collectSessionArtifactSnapshotsForDeletion(
          missingPath,
          sessionId,
          runtimeDir,
        ),
      ).resolves.toEqual([]);
      await expect(
        collectSessionArtifactSnapshotsForDeletion(
          dirAsFile,
          sessionId,
          runtimeDir,
        ),
      ).resolves.toEqual([]);
    });

    it('preserves snapshots collected before a mid-stream read error and closes the stream', async () => {
      const saved = await savePreviewSnapshot(
        runtimeDir,
        sessionId,
        'Mid Stream Page',
        'https://example.com/mid-stream',
      );
      const persisted = makePersistedPreviewArtifact(
        sessionId,
        saved,
        '2026-12-23T00:00:02.000Z',
      );
      const firstLine = `${JSON.stringify(
        makeArtifactEventRecord(sessionId, projectDir, persisted),
      )}\n`;

      let pushedFirstLine = false;
      const failingStream = new Readable({
        autoDestroy: false,
        read() {
          if (!pushedFirstLine) {
            pushedFirstLine = true;
            this.push(firstLine);
            setImmediate(() => {
              if (!this.destroyed) {
                this.emit(
                  'error',
                  Object.assign(new Error('disk error'), { code: 'EIO' }),
                );
              }
            });
          }
        },
      });
      vi.spyOn(fs, 'createReadStream').mockReturnValueOnce(
        failingStream as unknown as fs.ReadStream,
      );

      const result = await collectSessionArtifactSnapshotsForDeletion(
        path.join(tmpDir, `${sessionId}.jsonl`),
        sessionId,
        runtimeDir,
      );

      expect(result).toHaveLength(1);
      expect(result[0]?.managedId).toBe(saved.managedId);
      expect(failingStream.destroyed).toBe(true);
      expect(failingStream.closed).toBe(true);
    });

    it('destroys the transcript stream after a successful scan', async () => {
      const saved = await savePreviewSnapshot(
        runtimeDir,
        sessionId,
        'Success Page',
        'https://example.com/success',
      );
      const persisted = makePersistedPreviewArtifact(
        sessionId,
        saved,
        '2026-12-23T00:00:02.000Z',
      );
      const line = `${JSON.stringify(
        makeArtifactEventRecord(sessionId, projectDir, persisted),
      )}\n`;

      let pushed = false;
      const successStream = new Readable({
        autoDestroy: false,
        read() {
          if (!pushed) {
            pushed = true;
            this.push(line);
            this.push(null);
          }
        },
      });
      vi.spyOn(fs, 'createReadStream').mockReturnValueOnce(
        successStream as unknown as fs.ReadStream,
      );

      const result = await collectSessionArtifactSnapshotsForDeletion(
        path.join(tmpDir, `${sessionId}.jsonl`),
        sessionId,
        runtimeDir,
      );

      expect(result).toHaveLength(1);
      expect(result[0]?.managedId).toBe(saved.managedId);
      expect(successStream.destroyed).toBe(true);
      expect(successStream.closed).toBe(true);
    });
  });

  describe('SessionService.removeSession integration', () => {
    it('reclaims web preview snapshots referenced by event and snapshot records on removeSession', async () => {
      const service = new SessionService(projectDir, {
        runtimeBaseDir: runtimeDir,
      });
      const transcriptPath = service.getSessionTranscriptPath(sessionId);
      await fs.promises.mkdir(path.dirname(transcriptPath), {
        recursive: true,
      });

      const fromEvent = await saveArtifactSnapshot(
        '<h1>event-integrated</h1>',
        'Event Integrated',
        'https://example.com/event-integrated',
        sessionId,
        runtimeDir,
      );
      const fromSnapshot = await saveArtifactSnapshot(
        '<h1>snapshot-integrated</h1>',
        'Snapshot Integrated',
        'https://example.com/snapshot-integrated',
        sessionId,
        runtimeDir,
      );
      const recordedAt = '2026-12-23T00:00:02.000Z';
      const u1 = makeUserRecord(sessionId, projectDir, 'hello', 'u1', null);
      const eventRec = makeArtifactEventRecord(
        sessionId,
        projectDir,
        makePersistedPreviewArtifact(sessionId, fromEvent, recordedAt),
        { uuid: 'art-1', parentUuid: 'u1', sequence: 1, recordedAt },
      );
      const snapRec = makeArtifactSnapshotRecord(
        sessionId,
        projectDir,
        [makePersistedPreviewArtifact(sessionId, fromSnapshot, recordedAt)],
        { uuid: 'art-2', parentUuid: 'u1', sequence: 2, recordedAt },
      );
      await fs.promises.writeFile(
        transcriptPath,
        `${[u1, eventRec, snapRec].map((r) => JSON.stringify(r)).join('\n')}\n`,
      );

      await expect(readArtifactSnapshot(fromEvent, runtimeDir)).resolves.toBe(
        '<h1>event-integrated</h1>',
      );
      await expect(
        readArtifactSnapshot(fromSnapshot, runtimeDir),
      ).resolves.toBe('<h1>snapshot-integrated</h1>');

      const otherOwnerId = randomUUID();
      await retainArtifactSnapshot(fromEvent, runtimeDir, otherOwnerId);

      await expect(service.removeSession(sessionId)).resolves.toBe(true);

      // Shared snapshot stays alive until its final owner is deleted, while the
      // single-owner snapshot is reclaimed immediately.
      await expect(readArtifactSnapshot(fromEvent, runtimeDir)).resolves.toBe(
        '<h1>event-integrated</h1>',
      );
      await expect(
        fs.promises.stat(path.dirname(fileURLToPath(fromSnapshot.url!))),
      ).rejects.toMatchObject({ code: 'ENOENT' });

      const otherTranscriptPath =
        service.getSessionTranscriptPath(otherOwnerId);
      const otherEventRec = makeArtifactEventRecord(
        otherOwnerId,
        projectDir,
        makePersistedPreviewArtifact(otherOwnerId, fromEvent, recordedAt),
        { uuid: 'art-other', parentUuid: 'u1', sequence: 1, recordedAt },
      );
      await fs.promises.writeFile(
        otherTranscriptPath,
        `${[
          makeUserRecord(otherOwnerId, projectDir, 'fork', 'u1', null),
          otherEventRec,
        ]
          .map((r) => JSON.stringify(r))
          .join('\n')}\n`,
      );
      await expect(service.removeSession(otherOwnerId)).resolves.toBe(true);
      await expect(
        fs.promises.stat(path.dirname(fileURLToPath(fromEvent.url!))),
      ).rejects.toMatchObject({ code: 'ENOENT' });
    });

    it('opens the transcript only when artifacts/snapshots is non-empty on removeSession', async () => {
      const service = new SessionService(projectDir, {
        runtimeBaseDir: runtimeDir,
      });
      const transcriptPath = service.getSessionTranscriptPath(sessionId);
      await fs.promises.mkdir(path.dirname(transcriptPath), {
        recursive: true,
      });
      const u1 = makeUserRecord(
        sessionId,
        projectDir,
        `large-${'z'.repeat(16 * 1024)}`,
        'u1',
        null,
      );
      await fs.promises.writeFile(transcriptPath, `${JSON.stringify(u1)}\n`);

      const createReadStreamSpy = vi.spyOn(fs, 'createReadStream');

      await expect(service.removeSession(sessionId)).resolves.toBe(true);
      expect(fs.existsSync(transcriptPath)).toBe(false);
      expect(
        createReadStreamSpy.mock.calls.filter(
          ([target]) => String(target) === transcriptPath,
        ),
      ).toHaveLength(0);

      // Positive control: once a snapshot entry exists on disk, removeSession
      // scans the transcript via fs.createReadStream.
      const secondSessionId = randomUUID();
      const secondTranscriptPath =
        service.getSessionTranscriptPath(secondSessionId);
      await fs.promises.mkdir(
        path.join(runtimeDir, 'artifacts', 'snapshots', randomUUID()),
        { recursive: true },
      );
      await fs.promises.writeFile(
        secondTranscriptPath,
        `${JSON.stringify(
          makeUserRecord(secondSessionId, projectDir, 'hello', 'u1', null),
        )}\n`,
      );
      createReadStreamSpy.mockClear();

      await expect(service.removeSession(secondSessionId)).resolves.toBe(true);
      expect(fs.existsSync(secondTranscriptPath)).toBe(false);
      expect(
        createReadStreamSpy.mock.calls.filter(
          ([target]) => String(target) === secondTranscriptPath,
        ),
      ).toHaveLength(1);
    });
  });
});
