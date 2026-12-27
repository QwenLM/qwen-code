/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Storage } from '../config/storage.js';
import { SessionService } from './sessionService.js';
import {
  SessionTranscriptReader,
  resetSessionTranscriptIndexCacheForTest,
} from './session-transcript-reader.js';
import {
  MAX_BOOKMARK_TURN_ID_LENGTH,
  MAX_SESSION_BOOKMARKS,
  MAX_SESSION_BOOKMARKS_SIDECAR_BYTES,
  SessionBookmarkLimitError,
  addSessionBookmark,
  moveSessionBookmarksSidecar,
  readSessionBookmarksSidecar,
  removeSessionBookmark,
  removeSessionBookmarksSidecar,
  sessionBookmarksSidecarPath,
  writeSessionBookmarksSidecar,
} from './session-bookmarks-sidecar.js';

describe('session-bookmarks-sidecar', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-bookmarks-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('adds, deduplicates, and removes bookmarks while cleaning up empty sidecars', () => {
    const filePath = sessionBookmarksSidecarPath(tmpDir, 'sess-1');
    expect(readSessionBookmarksSidecar(filePath)).toEqual([]);

    const first = addSessionBookmark(filePath, 'turn-1', {
      createdAt: '2026-12-10T10:00:00Z',
    });
    expect(first).toEqual([
      { turnId: 'turn-1', createdAt: '2026-12-10T10:00:00Z' },
    ]);
    expect(fs.existsSync(filePath)).toBe(true);

    // Idempotent add keeps the original createdAt.
    const dup = addSessionBookmark(filePath, 'turn-1', {
      createdAt: '2026-12-11T10:00:00Z',
    });
    expect(dup).toEqual(first);

    const second = addSessionBookmark(filePath, 'turn-2', {
      createdAt: '2026-12-10T11:00:00Z',
    });
    expect(second).toEqual([
      { turnId: 'turn-1', createdAt: '2026-12-10T10:00:00Z' },
      { turnId: 'turn-2', createdAt: '2026-12-10T11:00:00Z' },
    ]);

    expect(removeSessionBookmark(filePath, 'turn-1')).toEqual([
      { turnId: 'turn-2', createdAt: '2026-12-10T11:00:00Z' },
    ]);
    // Removing a missing turn is a no-op.
    expect(removeSessionBookmark(filePath, 'turn-missing')).toEqual([
      { turnId: 'turn-2', createdAt: '2026-12-10T11:00:00Z' },
    ]);
    // Removing the last bookmark cleans up the sidecar file.
    expect(removeSessionBookmark(filePath, 'turn-2')).toEqual([]);
    expect(fs.existsSync(filePath)).toBe(false);
  });

  it('prunes stale entries when removing the last visible bookmark', () => {
    const filePath = sessionBookmarksSidecarPath(tmpDir, 'sess-remove-valid');
    addSessionBookmark(filePath, 'turn-valid', {
      createdAt: '2026-12-10T10:00:00Z',
    });
    addSessionBookmark(filePath, 'turn-stale', {
      createdAt: '2026-12-10T10:01:00Z',
    });
    const removed = removeSessionBookmark(filePath, 'turn-valid', {
      validTurnIds: new Set(['turn-valid']),
    });
    expect(removed).toEqual([]);
    expect(fs.existsSync(filePath)).toBe(false);
  });

  it('rewrites pruned entries when re-adding an existing bookmark', () => {
    const filePath = sessionBookmarksSidecarPath(tmpDir, 'sess-pruned-add');
    addSessionBookmark(filePath, 'turn-0', {
      createdAt: '2026-12-10T10:00:00Z',
    });
    addSessionBookmark(filePath, 'turn-1', {
      createdAt: '2026-12-10T10:01:00Z',
    });
    const result = addSessionBookmark(filePath, 'turn-0', {
      validTurnIds: new Set(['turn-0']),
    });
    expect(result).toEqual([
      { turnId: 'turn-0', createdAt: '2026-12-10T10:00:00Z' },
    ]);
    expect(readSessionBookmarksSidecar(filePath)).toEqual(result);
  });

  it('enforces the per-session bookmark cap', () => {
    const filePath = sessionBookmarksSidecarPath(tmpDir, 'sess-cap');
    writeSessionBookmarksSidecar(
      filePath,
      Array.from({ length: MAX_SESSION_BOOKMARKS }, (_, i) => ({
        turnId: `turn-${i}`,
        createdAt: '2026-12-10T10:00:00Z',
      })),
    );
    expect(readSessionBookmarksSidecar(filePath)).toHaveLength(
      MAX_SESSION_BOOKMARKS,
    );
    // Re-adding an existing bookmark stays idempotent at the cap.
    expect(addSessionBookmark(filePath, 'turn-0')).toHaveLength(
      MAX_SESSION_BOOKMARKS,
    );
    expect(() => addSessionBookmark(filePath, 'turn-overflow')).toThrow(
      SessionBookmarkLimitError,
    );
    // Pruning stale turnIds frees slots below the cap.
    const valid = new Set(
      Array.from({ length: MAX_SESSION_BOOKMARKS - 1 }, (_, i) => `turn-${i}`),
    );
    valid.add('turn-overflow');
    const pruned = addSessionBookmark(filePath, 'turn-overflow', {
      createdAt: '2026-12-10T12:00:00Z',
      validTurnIds: valid,
    });
    expect(pruned).toHaveLength(MAX_SESSION_BOOKMARKS);
    expect(pruned.some((entry) => entry.turnId === 'turn-overflow')).toBe(true);
    expect(
      pruned.some(
        (entry) => entry.turnId === `turn-${MAX_SESSION_BOOKMARKS - 1}`,
      ),
    ).toBe(false);
  });

  it('rejects symlinks, oversized files, and malformed JSON on read', () => {
    const realFile = sessionBookmarksSidecarPath(tmpDir, 'real');
    addSessionBookmark(realFile, 'turn-1', {
      createdAt: '2026-12-10T10:00:00Z',
    });
    const linkFile = sessionBookmarksSidecarPath(tmpDir, 'link');
    fs.symlinkSync(realFile, linkFile);
    expect(readSessionBookmarksSidecar(linkFile)).toEqual([]);

    const oversized = sessionBookmarksSidecarPath(tmpDir, 'huge');
    const oversizedPayload = JSON.stringify({
      version: 1,
      bookmarks: [{ turnId: 'turn-1', createdAt: '2026-12-10T10:00:00Z' }],
    });
    fs.writeFileSync(
      oversized,
      oversizedPayload.padEnd(MAX_SESSION_BOOKMARKS_SIDECAR_BYTES + 1, ' '),
    );
    expect(readSessionBookmarksSidecar(oversized)).toEqual([]);

    const badJson = sessionBookmarksSidecarPath(tmpDir, 'bad');
    fs.writeFileSync(badJson, '{not-json');
    expect(readSessionBookmarksSidecar(badJson)).toEqual([]);

    const wrongVersion = sessionBookmarksSidecarPath(tmpDir, 'v2');
    fs.writeFileSync(
      wrongVersion,
      JSON.stringify({
        version: 2,
        bookmarks: [{ turnId: 'turn-1', createdAt: '2026-12-10T10:00:00Z' }],
      }),
    );
    expect(readSessionBookmarksSidecar(wrongVersion)).toEqual([]);
  });

  it('drops malformed, duplicate, and over-cap sidecar entries on read', () => {
    const mixed = sessionBookmarksSidecarPath(tmpDir, 'mixed');
    fs.writeFileSync(
      mixed,
      JSON.stringify({
        version: 1,
        bookmarks: [
          { turnId: '', createdAt: '2026-12-10T10:00:00Z' },
          { turnId: '   ', createdAt: '2026-12-10T10:00:00Z' },
          {
            turnId: 'x'.repeat(MAX_BOOKMARK_TURN_ID_LENGTH + 1),
            createdAt: '2026-12-10T10:00:00Z',
          },
          { turnId: 'turn-bad-time', createdAt: 123 },
          'not-an-object',
          null,
          { turnId: 'turn-1', createdAt: '2026-12-10T10:00:00Z' },
          { turnId: 'turn-1', createdAt: '2026-12-10T11:00:00Z' },
          { turnId: 'turn-2', createdAt: '2026-12-10T12:00:00Z' },
        ],
      }),
    );
    expect(readSessionBookmarksSidecar(mixed)).toEqual([
      { turnId: 'turn-1', createdAt: '2026-12-10T10:00:00Z' },
      { turnId: 'turn-2', createdAt: '2026-12-10T12:00:00Z' },
    ]);

    const overCap = sessionBookmarksSidecarPath(tmpDir, 'over-cap');
    fs.writeFileSync(
      overCap,
      JSON.stringify({
        version: 1,
        bookmarks: Array.from(
          { length: MAX_SESSION_BOOKMARKS + 2 },
          (_, i) => ({
            turnId: `turn-${i}`,
            createdAt: '2026-12-10T10:00:00Z',
          }),
        ),
      }),
    );
    const capped = readSessionBookmarksSidecar(overCap);
    expect(capped).toHaveLength(MAX_SESSION_BOOKMARKS);
    expect(capped.at(-1)?.turnId).toBe(`turn-${MAX_SESSION_BOOKMARKS - 1}`);
  });

  it('moves and removes sidecars across directories', () => {
    const from = sessionBookmarksSidecarPath(tmpDir, 'sess-move');
    const archivedDir = path.join(tmpDir, 'archived');
    const to = sessionBookmarksSidecarPath(archivedDir, 'sess-move');
    addSessionBookmark(from, 'turn-1', {
      createdAt: '2026-12-10T10:00:00Z',
    });
    moveSessionBookmarksSidecar(from, to);
    expect(fs.existsSync(from)).toBe(false);
    expect(readSessionBookmarksSidecar(to)).toEqual([
      { turnId: 'turn-1', createdAt: '2026-12-10T10:00:00Z' },
    ]);
    removeSessionBookmarksSidecar(to);
    expect(fs.existsSync(to)).toBe(false);
  });

  it('copies a regular sidecar across devices with a 0o600 destination and removes the source', () => {
    const from = sessionBookmarksSidecarPath(tmpDir, 'sess-exdev');
    const to = sessionBookmarksSidecarPath(
      path.join(tmpDir, 'archived'),
      'sess-exdev',
    );
    addSessionBookmark(from, 'turn-1', {
      createdAt: '2026-12-10T10:00:00Z',
    });
    let attempted = false;
    const rename = vi.spyOn(fs, 'renameSync').mockImplementationOnce(() => {
      attempted = true;
      const error = new Error('cross-device') as NodeJS.ErrnoException;
      error.code = 'EXDEV';
      throw error;
    });
    try {
      moveSessionBookmarksSidecar(from, to);
    } finally {
      rename.mockRestore();
    }
    expect(attempted).toBe(true);
    expect(fs.existsSync(from)).toBe(false);
    expect(readSessionBookmarksSidecar(to)).toEqual([
      { turnId: 'turn-1', createdAt: '2026-12-10T10:00:00Z' },
    ]);
    expect(fs.statSync(to).mode & 0o777).toBe(0o600);
  });

  it('does not move or copy through a planted symlink even on EXDEV', () => {
    const from = sessionBookmarksSidecarPath(tmpDir, 'sess-link');
    const to = sessionBookmarksSidecarPath(
      path.join(tmpDir, 'archived'),
      'sess-link',
    );
    const victim = path.join(tmpDir, 'victim.json');
    fs.writeFileSync(victim, 'victim');
    fs.symlinkSync(victim, from);
    let renameCalled = false;
    const rename = vi.spyOn(fs, 'renameSync').mockImplementationOnce(() => {
      renameCalled = true;
      const error = new Error('cross-device') as NodeJS.ErrnoException;
      error.code = 'EXDEV';
      throw error;
    });
    try {
      moveSessionBookmarksSidecar(from, to);
    } finally {
      rename.mockRestore();
    }
    expect(renameCalled).toBe(false);
    expect(fs.existsSync(to)).toBe(false);
    expect(fs.readFileSync(victim, 'utf8')).toBe('victim');
    expect(fs.lstatSync(from).isSymbolicLink()).toBe(true);
  });

  it('replaces a planted destination symlink without writing through it on EXDEV', () => {
    const from = sessionBookmarksSidecarPath(tmpDir, 'sess-dest-link');
    const to = sessionBookmarksSidecarPath(
      path.join(tmpDir, 'archived'),
      'sess-dest-link',
    );
    fs.mkdirSync(path.dirname(to), { recursive: true });
    const victim = path.join(tmpDir, 'victim.json');
    fs.writeFileSync(victim, 'victim');
    fs.symlinkSync(victim, to);
    addSessionBookmark(from, 'turn-1', {
      createdAt: '2026-12-10T10:00:00Z',
    });
    const rename = vi.spyOn(fs, 'renameSync').mockImplementationOnce(() => {
      const error = new Error('cross-device') as NodeJS.ErrnoException;
      error.code = 'EXDEV';
      throw error;
    });
    try {
      moveSessionBookmarksSidecar(from, to);
    } finally {
      rename.mockRestore();
    }
    expect(fs.readFileSync(victim, 'utf8')).toBe('victim');
    expect(fs.lstatSync(to).isSymbolicLink()).toBe(false);
    expect(fs.existsSync(from)).toBe(false);
    expect(readSessionBookmarksSidecar(to)).toEqual([
      { turnId: 'turn-1', createdAt: '2026-12-10T10:00:00Z' },
    ]);
  });

  it('resolves bookmarks on readTurnIndexPage and preserves them across SessionService archive/unarchive/delete', async () => {
    resetSessionTranscriptIndexCacheForTest();
    const runtimeDir = path.join(tmpDir, 'runtime');
    const projectDir = path.join(tmpDir, 'project');
    fs.mkdirSync(runtimeDir, { recursive: true });
    fs.mkdirSync(projectDir, { recursive: true });
    const prevRuntimeDir = Storage.getRuntimeBaseDir();
    Storage.setRuntimeBaseDir(runtimeDir);
    try {
      const sessionId = '44444444-4444-4444-8444-444444444441';
      const reader = new SessionTranscriptReader(projectDir);
      const filePath = reader.getSessionFilePath(sessionId);
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      fs.writeFileSync(
        filePath,
        [
          JSON.stringify({
            uuid: 'u-0',
            parentUuid: null,
            sessionId,
            timestamp: '2026-12-10T09:00:00.000Z',
            type: 'user',
            cwd: projectDir,
            version: '0.30.5',
            message: { role: 'user', parts: [{ text: 'Old turn' }] },
          }),
          JSON.stringify({
            uuid: 'a-0',
            parentUuid: 'u-0',
            sessionId,
            timestamp: '2026-12-10T09:00:05.000Z',
            type: 'assistant',
            cwd: projectDir,
            version: '0.30.5',
            message: { role: 'model', parts: [{ text: 'Old reply' }] },
          }),
          JSON.stringify({
            uuid: 'u-1',
            parentUuid: 'a-0',
            sessionId,
            timestamp: '2026-12-10T10:00:00.000Z',
            type: 'user',
            cwd: projectDir,
            version: '0.30.5',
            message: { role: 'user', parts: [{ text: 'Latest turn' }] },
          }),
        ].join('\n') + '\n',
      );

      const sidecarPath = sessionBookmarksSidecarPath(
        path.dirname(filePath),
        sessionId,
      );
      addSessionBookmark(sidecarPath, 'u-deleted', {
        createdAt: '2026-12-10T08:00:00.000Z',
      });
      addSessionBookmark(sidecarPath, 'u-0', {
        createdAt: '2026-12-10T09:01:00.000Z',
      });

      const page = await reader.readTurnIndexPage(sessionId, {
        limit: 1,
        includeBookmarks: true,
      });
      expect(page.turns.map((turn) => turn.turnId)).toEqual(['u-1']);
      expect(page.bookmarks).toEqual([
        {
          turnId: 'u-0',
          ordinal: 0,
          label: 'Old turn',
          timestamp: '2026-12-10T09:00:00.000Z',
          createdAt: '2026-12-10T09:01:00.000Z',
        },
      ]);

      const service = new SessionService(projectDir);
      await service.archiveSessions([sessionId]);
      expect(fs.existsSync(sidecarPath)).toBe(false);

      await service.unarchiveSessions([sessionId]);
      expect(readSessionBookmarksSidecar(sidecarPath)).toHaveLength(2);

      await service.removeSession(sessionId);
      expect(fs.existsSync(sidecarPath)).toBe(false);
    } finally {
      resetSessionTranscriptIndexCacheForTest();
      Storage.setRuntimeBaseDir(prevRuntimeDir);
    }
  });
});
