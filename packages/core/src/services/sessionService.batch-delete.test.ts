/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fsSync from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import lockfile from 'proper-lockfile';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  moveSessionPrSidecar,
  readSessionPrs,
  updateSessionPrStates,
  upsertSessionPr,
  withSessionPrSidecarLock,
  withSessionPrSidecarLocks,
  writeSessionPrs,
} from './session-pr-service.js';
import { Storage } from '../config/storage.js';
import {
  readArchiveMetadataMap,
  recordSessionArchived,
} from './session-archive-metadata.js';
import { SessionOrganizationService } from './session-organization-service.js';
import { SessionService } from './sessionService.js';
import { SessionWriterLostError } from './session-writer-lease.js';
import { cleanupRemovedSessionFiles } from './session-delete-cleanup.js';
import { arePermissionBitsEnforced } from '../test-utils/permission-bits.js';

const appendCalls = vi.hoisted(() => ({ count: 0 }));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    appendFile: async (...args: Parameters<typeof actual.appendFile>) => {
      appendCalls.count += 1;
      return actual.appendFile(...args);
    },
  };
});

const fs = fsSync.promises;

function makeUuid(index: number): string {
  return `550e8400-e29b-41d4-a716-${String(index).padStart(12, '0')}`;
}

function writeMinimalTranscript(
  filePath: string,
  sessionId: string,
  cwd: string,
): void {
  fsSync.mkdirSync(path.dirname(filePath), { recursive: true });
  fsSync.writeFileSync(
    filePath,
    `${JSON.stringify({
      uuid: `u-${sessionId}`,
      parentUuid: null,
      sessionId,
      timestamp: '2026-11-25T10:00:00.000Z',
      type: 'user',
      cwd,
      version: '1.0.0',
      message: { role: 'user', parts: [{ text: 'hello' }] },
    })}\n`,
    'utf8',
  );
}

describe('SessionService batch delete I/O, bounded concurrency, and lease fences', () => {
  let runtimeBaseDir: string;
  let workspaceCwd: string;
  let service: SessionService;
  let prevQwenHome: string | undefined;

  beforeEach(() => {
    runtimeBaseDir = fsSync.mkdtempSync(
      path.join(os.tmpdir(), 'qwen-sess-batch-rt-'),
    );
    workspaceCwd = fsSync.mkdtempSync(
      path.join(os.tmpdir(), 'qwen-sess-batch-ws-'),
    );
    prevQwenHome = process.env['QWEN_HOME'];
    process.env['QWEN_HOME'] = runtimeBaseDir;
    service = new SessionService(workspaceCwd, { runtimeBaseDir });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (prevQwenHome === undefined) {
      delete process.env['QWEN_HOME'];
    } else {
      process.env['QWEN_HOME'] = prevQwenHome;
    }
    fsSync.rmSync(runtimeBaseDir, { recursive: true, force: true });
    fsSync.rmSync(workspaceCwd, { recursive: true, force: true });
  });

  const binding = { number: 8, url: 'https://github.com/example/a8/pull/8' };

  it.each(['active', 'archived'] as const)(
    'waits for an in-flight %s PR replacement',
    async (state) => {
      const id = makeUuid(801);
      const file = service.getPrSessionPathForArchiveState(id, state);
      writeMinimalTranscript(
        path.join(path.dirname(file), `${id}.jsonl`),
        id,
        workspaceCwd,
      );
      await upsertSessionPr(file, binding);
      const canonical = await fs.realpath(file);
      let removal: Promise<unknown>;
      await withSessionPrSidecarLock(file, async () => {
        const entries = await readSessionPrs(file);
        const attempt = new Promise<void>((resolve) => {
          const lock = lockfile.lock;
          vi.spyOn(lockfile, 'lock').mockImplementation((target, options) => {
            if (target === canonical) resolve();
            return lock(target, options);
          });
        });
        removal =
          state === 'active'
            ? service.removeSession(id)
            : service.removeSessions([id]);
        await Promise.race([attempt, removal]);
        expect(fsSync.existsSync(file)).toBe(true);
        await writeSessionPrs(
          file,
          entries!.map((entry) => ({ ...entry, state: 'merged' })),
        );
      });
      expect(await removal!).toEqual(
        state === 'active' ? true : { removed: [id], notFound: [], errors: [] },
      );
      expect(fsSync.existsSync(file)).toBe(false);
      expect(
        await updateSessionPrStates(
          file,
          new Map([[8, { ...binding, state: 'closed' }]]),
        ),
      ).toBe(0);
      expect(fsSync.existsSync(file)).toBe(false);
      expect(await upsertSessionPr(file, binding)).toHaveLength(1);
    },
  );

  it('holds both locks from transcript unlink through PR cleanup with no archive directory', async () => {
    const id = makeUuid(805);
    const active = service.getPrSessionPathForArchiveState(id, 'active');
    const archived = service.getPrSessionPathForArchiveState(id, 'archived');
    const transcript = path.join(path.dirname(active), `${id}.jsonl`);
    writeMinimalTranscript(transcript, id, workspaceCwd);
    await upsertSessionPr(active, binding);
    expect(fsSync.existsSync(path.dirname(archived))).toBe(false);
    const unlink = fsSync.unlinkSync;
    const observed: string[] = [];
    vi.spyOn(fsSync, 'unlinkSync').mockImplementation((target) => {
      if (target === transcript || target === active) {
        observed.push(target);
        expect(fsSync.existsSync(`${active}.lock`)).toBe(true);
        expect(fsSync.existsSync(`${archived}.lock`)).toBe(true);
      }
      unlink(target);
    });
    expect(await service.removeSession(id)).toBe(true);
    expect(observed).toEqual([transcript, active]);
    expect(fsSync.existsSync(archived)).toBe(false);
  });

  it.each(['active', 'archived', 'invalid'] as const)(
    'preserves a startup session if an %s PR file lands during lock admission',
    async (kind) => {
      const id = makeUuid(807);
      const file = service.getPrSessionPathForArchiveState(
        id,
        kind === 'archived' ? 'archived' : 'active',
      );
      const transcript = service.getSessionTranscriptPath(id);
      await fs.mkdir(path.dirname(transcript), { recursive: true });
      await fs.writeFile(
        transcript,
        JSON.stringify({
          type: 'system',
          subtype: 'parent_session',
          sessionId: id,
          cwd: workspaceCwd,
          uuid: makeUuid(808),
          timestamp: new Date().toISOString(),
        }) + '\n',
      );
      const lock = lockfile.lock;
      vi.spyOn(lockfile, 'lock').mockImplementationOnce(
        async (target, options) => {
          await withSessionPrSidecarLock(file, () =>
            kind === 'invalid'
              ? fs.writeFile(file, '{')
              : writeSessionPrs(file, [
                  { ...binding, createdAt: new Date().toISOString() },
                ]),
          );
          return lock(target, options);
        },
      );
      expect(
        await service.removeSession(id, { onlyIfSubSessionStartup: true }),
      ).toBe(false);
      expect(fsSync.existsSync(transcript)).toBe(true);
      if (kind === 'invalid') expect(await fs.readFile(file, 'utf8')).toBe('{');
      else expect(await readSessionPrs(file)).toHaveLength(1);
    },
  );

  it('reports lost ownership on an ordinary deletion waiting for a PR lock', async () => {
    const id = makeUuid(810);
    const file = service.getPrSessionPathForArchiveState(id, 'active');
    const transcript = path.join(path.dirname(file), `${id}.jsonl`);
    writeMinimalTranscript(transcript, id, workspaceCwd);
    await upsertSessionPr(file, binding);
    const lost = new SessionWriterLostError();
    await withSessionPrSidecarLock(file, async () => {
      await expect(
        service.removeSession(id, {
          assertCleanupOwned: () => {
            throw lost;
          },
        }),
      ).rejects.toBe(lost);
      expect(fsSync.existsSync(transcript)).toBe(true);
      expect(await readSessionPrs(file)).toHaveLength(1);
    });
  });

  it('checks ownership after lock wait before removing the transcript', async () => {
    const id = makeUuid(819);
    const active = service.getPrSessionPathForArchiveState(id, 'active');
    const transcript = path.join(path.dirname(active), `${id}.jsonl`);
    writeMinimalTranscript(transcript, id, workspaceCwd);
    await upsertSessionPr(active, binding);
    let releaseHolder!: () => void;
    let signalReady!: () => void;
    const ready = new Promise<void>((resolve) => {
      signalReady = resolve;
    });
    const holder = withSessionPrSidecarLock(active, async () => {
      signalReady();
      await new Promise<void>((resolve) => {
        releaseHolder = resolve;
      });
    });
    await ready;
    const lost = new SessionWriterLostError();
    let owned = true;
    const activeLockTarget = path.join(
      await fs.realpath(path.dirname(active)),
      path.basename(active),
    );
    const realLock = lockfile.lock;
    vi.spyOn(lockfile, 'lock').mockImplementation(async (target, options) => {
      if (String(target) === activeLockTarget && owned) {
        owned = false;
        releaseHolder();
        await holder;
      }
      return realLock(target, options);
    });
    await expect(
      service.removeSession(id, {
        assertCleanupOwned: () => {
          if (!owned) throw lost;
        },
      }),
    ).rejects.toBe(lost);
    await holder;
    expect(fsSync.existsSync(transcript)).toBe(true);
    expect(await readSessionPrs(active)).toHaveLength(1);
  });

  it('reports lost ownership ahead of a lifecycle cleanup precheck error', async () => {
    const id = makeUuid(811);
    const file = service.getPrSessionPathForArchiveState(id, 'active');
    await upsertSessionPr(file, binding);
    const lost = new SessionWriterLostError();
    const ioError = Object.assign(new Error('index failed'), { code: 'EIO' });
    let checks = 0;
    await expect(
      service.cleanupRemovedSessionState(id, {
        batchCleanup: {
          getSnapshotIndex: async () => {
            throw ioError;
          },
        },
        assertCleanupOwned: () => {
          checks += 1;
          if (checks > 1) throw lost;
        },
      }),
    ).rejects.toBe(lost);
    expect(checks).toBe(2);
    expect(await readSessionPrs(file)).toHaveLength(1);
  });

  it('handles archived-first lock order when the second lock stays busy', async () => {
    const id = 'bbbbbbbb-e29b-41d4-a716-000000000812';
    const active = service.getPrSessionPathForArchiveState(id, 'active');
    const archived = service.getPrSessionPathForArchiveState(id, 'archived');
    expect(archived < active).toBe(true);
    writeMinimalTranscript(
      path.join(path.dirname(active), `${id}.jsonl`),
      id,
      workspaceCwd,
    );
    await upsertSessionPr(active, binding);
    await upsertSessionPr(archived, binding);
    await withSessionPrSidecarLock(active, async () => {
      const targets: string[] = [];
      const realLock = lockfile.lock;
      vi.spyOn(lockfile, 'lock').mockImplementation((target, options) => {
        targets.push(String(target));
        return realLock(target, options);
      });
      await expect(service.removeSession(id)).rejects.toMatchObject({
        code: 'ELOCKED',
      });
      expect(targets).toHaveLength(2);
      expect(targets[0]).toContain(`${path.sep}archive${path.sep}`);
      expect(fsSync.existsSync(`${archived}.lock`)).toBe(false);
      expect(fsSync.existsSync(`${active}.lock`)).toBe(true);
      expect(await readSessionPrs(active)).toHaveLength(1);
      expect(await readSessionPrs(archived)).toHaveLength(1);
    });
    expect(await service.removeSession(id)).toBe(true);
    expect(fsSync.existsSync(active)).toBe(false);
    expect(fsSync.existsSync(archived)).toBe(false);
  });

  it('reports lost cleanup ownership instead of a journal lock timeout', async () => {
    const id = makeUuid(809);
    const file = service.getPrSessionPathForArchiveState(id, 'active');
    await upsertSessionPr(file, binding);
    const lost = new SessionWriterLostError();
    await withSessionPrSidecarLock(file, async () => {
      const attempt = vi.spyOn(lockfile, 'lock');
      await expect(
        service.cleanupRemovedSessionState(id, {
          assertCleanupOwned: () => {
            if (attempt.mock.calls.length) throw lost;
          },
        }),
      ).rejects.toBe(lost);
      expect(await readSessionPrs(file)).toHaveLength(1);
    });
  });

  it('serializes deletion with opposite PR moves without deadlock', async () => {
    const id = makeUuid(806);
    const active = service.getPrSessionPathForArchiveState(id, 'active');
    const archived = service.getPrSessionPathForArchiveState(id, 'archived');
    writeMinimalTranscript(
      path.join(path.dirname(active), `${id}.jsonl`),
      id,
      workspaceCwd,
    );
    await upsertSessionPr(active, binding);
    await upsertSessionPr(archived, binding);
    const [removed] = await Promise.all([
      service.removeSession(id),
      moveSessionPrSidecar(active, archived),
      moveSessionPrSidecar(archived, active),
    ]);
    expect(removed).toBe(true);
    for (const file of [active, archived]) {
      expect(fsSync.existsSync(file)).toBe(false);
      expect(fsSync.existsSync(`${file}.lock`)).toBe(false);
    }
  });

  it.skipIf(!arePermissionBitsEnforced())(
    'skips a missing PR endpoint when its nearest existing ancestor is read-only',
    async () => {
      const root = fsSync.mkdtempSync(path.join(os.tmpdir(), 'qwen-a8-ro-'));
      const active = path.join(root, 'chats');
      const archived = path.join(active, 'archive');
      fsSync.mkdirSync(active);
      fsSync.chmodSync(active, 0o555);
      try {
        await expect(
          cleanupRemovedSessionFiles({
            sessionId: makeUuid(813),
            chatsDirs: { active, archived },
            projectDir: workspaceCwd,
            runtimeBaseDir,
            warn: () => undefined,
          }),
        ).resolves.toBeUndefined();
        expect(fsSync.existsSync(archived)).toBe(false);
      } finally {
        fsSync.chmodSync(active, 0o755);
        fsSync.rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform === 'win32')(
    'deduplicates aliased PR lock paths',
    async () => {
      const root = fsSync.mkdtempSync(path.join(os.tmpdir(), 'qwen-a8-alias-'));
      const activeDir = path.join(root, 'chats');
      const aliasDir = path.join(activeDir, 'archive');
      fsSync.mkdirSync(activeDir, { recursive: true });
      fsSync.symlinkSync(activeDir, aliasDir);
      const id = makeUuid(821);
      const active = path.join(activeDir, `${id}.pr.json`);
      const aliased = path.join(aliasDir, `${id}.pr.json`);
      await upsertSessionPr(active, binding);
      try {
        await moveSessionPrSidecar(active, aliased);
        expect(await readSessionPrs(active)).toHaveLength(1);
        await withSessionPrSidecarLocks(active, aliased, async () => {
          expect(fsSync.existsSync(`${active}.lock`)).toBe(true);
          fsSync.unlinkSync(active);
        });
        expect(fsSync.existsSync(active)).toBe(false);
      } finally {
        fsSync.rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(!arePermissionBitsEnforced() || process.platform === 'win32')(
    'ignores a dangling binding symlink in a read-only PR directory',
    async () => {
      const id = makeUuid(822);
      const active = service.getPrSessionPathForArchiveState(id, 'active');
      const archived = service.getPrSessionPathForArchiveState(id, 'archived');
      const dir = path.dirname(archived);
      const transcript = path.join(path.dirname(active), `${id}.jsonl`);
      writeMinimalTranscript(transcript, id, workspaceCwd);
      await upsertSessionPr(active, binding);
      await fs.mkdir(dir, { recursive: true });
      await fs.symlink(path.join(dir, 'missing'), archived);
      await fs.chmod(dir, 0o555);
      try {
        expect(await service.removeSession(id)).toBe(true);
        expect(fsSync.existsSync(active)).toBe(false);
        expect(fsSync.existsSync(transcript)).toBe(false);
        expect((await fs.lstat(archived)).isSymbolicLink()).toBe(true);
      } finally {
        await fs.chmod(dir, 0o755);
      }
    },
  );

  it.skipIf(process.platform === 'win32')(
    'skips an archived PR endpoint that is a dangling symlink',
    async () => {
      const id = makeUuid(817);
      const active = service.getPrSessionPathForArchiveState(id, 'active');
      const archived = service.getPrSessionPathForArchiveState(id, 'archived');
      const archivedDir = path.dirname(archived);
      const transcript = path.join(path.dirname(active), `${id}.jsonl`);
      writeMinimalTranscript(transcript, id, workspaceCwd);
      await upsertSessionPr(active, binding);
      await fs.symlink(
        path.join(path.dirname(archivedDir), 'missing-archive-target'),
        archivedDir,
      );
      expect(await service.removeSession(id)).toBe(true);
      expect(fsSync.existsSync(transcript)).toBe(false);
      expect(fsSync.existsSync(active)).toBe(false);
      expect(fsSync.existsSync(`${active}.lock`)).toBe(false);
      expect(fsSync.existsSync(`${archived}.lock`)).toBe(false);
      expect((await fs.lstat(archivedDir)).isSymbolicLink()).toBe(true);
    },
  );

  it.skipIf(!arePermissionBitsEnforced()).each(['binding', 'lock'])(
    'preserves the transcript when a read-only PR path has a %s',
    async (kind) => {
      const id = makeUuid(816);
      const file = service.getPrSessionPathForArchiveState(id, 'archived');
      const dir = path.dirname(file);
      const transcript = service.getSessionTranscriptPath(id);
      writeMinimalTranscript(transcript, id, workspaceCwd);
      const check = async () => {
        await fs.chmod(dir, 0o555);
        try {
          await expect(service.removeSession(id)).rejects.toMatchObject({
            code: kind === 'binding' ? 'EACCES' : 'ELOCKED',
          });
          expect(fsSync.existsSync(transcript)).toBe(true);
          if (kind === 'binding')
            expect(await readSessionPrs(file)).toHaveLength(1);
          else expect(fsSync.existsSync(`${file}.lock`)).toBe(true);
        } finally {
          await fs.chmod(dir, 0o755);
        }
      };
      if (kind === 'binding') {
        await upsertSessionPr(file, binding);
        await check();
      } else {
        await withSessionPrSidecarLock(file, check);
      }
      expect(await service.removeSession(id)).toBe(true);
    },
  );

  it.skipIf(!arePermissionBitsEnforced()).each([
    ['single', 'bbbbbbbb-e29b-41d4-a716-000000000814', 'archived'],
    ['batch', makeUuid(815), 'active'],
  ] as const)(
    'rechecks a skipped PR path during %s deletion when a move finishes',
    async (mode, id, destination) => {
      const source = destination === 'active' ? 'archived' : 'active';
      const from = service.getPrSessionPathForArchiveState(id, source);
      const to = service.getPrSessionPathForArchiveState(id, destination);
      const dir = path.dirname(to);
      const transcript = path.join(dir, `${id}.jsonl`);
      writeMinimalTranscript(transcript, id, workspaceCwd);
      await upsertSessionPr(from, binding);

      // The move queues on the skipped path, independently of the deletion.
      expect(to < from).toBe(true);
      const unlink = fsSync.unlinkSync;
      vi.spyOn(fsSync, 'unlinkSync').mockImplementation((target) => {
        if (target === transcript) {
          expect(fsSync.existsSync(`${from}.lock`)).toBe(true);
          expect(fsSync.existsSync(`${to}.lock`)).toBe(true);
        }
        unlink(target);
      });
      const lock = lockfile.lock;
      vi.spyOn(lockfile, 'lock').mockImplementationOnce(
        async (file, options) => {
          await fs.chmod(dir, 0o755);
          await moveSessionPrSidecar(from, to);
          expect(await readSessionPrs(to)).toHaveLength(1);
          return lock(file, options);
        },
      );
      await fs.chmod(dir, 0o555);
      try {
        if (mode === 'single') {
          expect(await service.removeSession(id)).toBe(true);
        } else {
          expect(await service.removeSessions([id])).toEqual({
            removed: [id],
            notFound: [],
            errors: [],
          });
        }
      } finally {
        await fs.chmod(dir, 0o755);
      }
      for (const file of [transcript, from, to, `${from}.lock`, `${to}.lock`])
        expect(fsSync.existsSync(file)).toBe(false);
    },
  );

  it('still cleans the active binding when archive is a regular file', async () => {
    const id = makeUuid(803);
    const active = service.getPrSessionPathForArchiveState(id, 'active');
    writeMinimalTranscript(
      path.join(path.dirname(active), `${id}.jsonl`),
      id,
      workspaceCwd,
    );
    await upsertSessionPr(active, binding);
    const archive = service.getChatsDirForArchiveState('archived');
    await fs.writeFile(archive, 'not a directory');
    expect(await service.removeSession(id)).toBe(true);
    expect(fsSync.existsSync(active)).toBe(false);
    expect(await fs.readFile(archive, 'utf8')).toBe('not a directory');
  });

  it.each([
    ['active', 'single', 0],
    ['active', 'batch', 1],
    ['archived', 'single', 1],
    ['archived', 'batch', 0],
  ] as const)(
    'preserves %s data on %s lock timeout at index %i and allows retry',
    async (state, mode, index) => {
      const id = makeUuid(802);
      const dir = service.getChatsDirForArchiveState(state);
      const transcript = path.join(dir, `${id}.jsonl`);
      const goal = path.join(dir, `${id}.goal.json`);
      const active = service.getPrSessionPathForArchiveState(id, 'active');
      const archived = service.getPrSessionPathForArchiveState(id, 'archived');
      writeMinimalTranscript(transcript, id, workspaceCwd);
      await fs.writeFile(goal, '{"objective":"keep"}');
      await upsertSessionPr(active, binding);
      await upsertSessionPr(archived, binding);
      const files = [transcript, goal, active, archived];
      const before = files.map((file) => fsSync.readFileSync(file));
      const locks = [active, archived].sort();
      const busy = locks[index];
      await withSessionPrSidecarLock(busy, async () => {
        const owner = await fs.stat(`${busy}.lock`);
        if (mode === 'single') {
          await expect(service.removeSession(id)).rejects.toMatchObject({
            code: 'ELOCKED',
          });
        } else {
          const other = makeUuid(804);
          const sibling = path.join(dir, `${other}.jsonl`);
          writeMinimalTranscript(sibling, other, workspaceCwd);
          expect(await service.removeSessions([id, other])).toMatchObject({
            removed: [other],
            notFound: [],
            errors: [{ sessionId: id, error: { code: 'ELOCKED' } }],
          });
          expect(fsSync.existsSync(sibling)).toBe(false);
        }
        expect(fsSync.existsSync(`${locks[1 - index]}.lock`)).toBe(false);
        expect((await fs.stat(`${busy}.lock`)).ino).toBe(owner.ino);
        expect(await readSessionPrs(active)).toHaveLength(1);
        expect(await readSessionPrs(archived)).toHaveLength(1);
        expect(files.map((file) => fsSync.readFileSync(file))).toEqual(before);
      });
      if (mode === 'single') expect(await service.removeSession(id)).toBe(true);
      else
        expect(await service.removeSessions([id])).toEqual({
          removed: [id],
          notFound: [],
          errors: [],
        });
      for (const file of [...files, ...locks.map((p) => `${p}.lock`)])
        expect(fsSync.existsSync(file)).toBe(false);
    },
  );

  it('shares one snapshot-index scan per state, batches archiveMeta + organization clears, and cleans all sidecars asynchronously', async () => {
    const activeChatsDir = service.getChatsDirForArchiveState('active');
    const archiveChatsDir = service.getChatsDirForArchiveState('archived');
    fsSync.mkdirSync(archiveChatsDir, { recursive: true });

    const activeIds = [1, 2, 3, 4].map(makeUuid);
    const archivedIds = [5, 6, 7, 8].map(makeUuid);
    const missingId = makeUuid(99);
    const survivorId = makeUuid(500);

    const orgService = Storage.runWithResolvedRuntimeBaseDir(
      runtimeBaseDir,
      () => new SessionOrganizationService(workspaceCwd),
    );

    const seedSidecars = (dir: string, id: string) => {
      for (const ext of [
        '.pr.json',
        '.goal.json',
        '.title.json',
        '.branch.json',
        '.recency.json',
        '.artifacts.json',
        '.prompt-time.json',
        '.attribution.json',
        '.telemetry.json',
        '.cwd.json',
        '.followup.json',
        '.bookmarks.json',
        '.ledger.jsonl',
      ]) {
        fsSync.writeFileSync(path.join(dir, `${id}${ext}`), '{}', 'utf8');
      }
      fsSync.writeFileSync(
        path.join(dir, `${id}.100.1.worktree-snapshot.tar.gz`),
        'tar',
      );
      fsSync.writeFileSync(
        path.join(dir, `${id}.100.1.worktree-snapshot.json`),
        '{}',
      );
      const historyDir = path.join(
        Storage.getGlobalQwenDir(),
        'file-history',
        id,
      );
      fsSync.mkdirSync(historyDir, { recursive: true });
      fsSync.writeFileSync(path.join(historyDir, 'backup.txt'), 'b');
    };

    for (const id of [...activeIds, survivorId]) {
      writeMinimalTranscript(
        path.join(activeChatsDir, `${id}.jsonl`),
        id,
        workspaceCwd,
      );
      seedSidecars(activeChatsDir, id);
      await orgService.updateSessionOrganization(id, { isPinned: true });
    }
    for (const id of archivedIds) {
      writeMinimalTranscript(
        path.join(archiveChatsDir, `${id}.jsonl`),
        id,
        workspaceCwd,
      );
      seedSidecars(archiveChatsDir, id);
      await recordSessionArchived(archiveChatsDir, id, {
        archivedAt: '2026-11-25T10:00:00.000Z',
      });
      await orgService.updateSessionOrganization(id, { isPinned: true });
    }

    const readdirSyncSpy = vi.spyOn(fsSync, 'readdirSync');
    const readdirSpy = vi.spyOn(fs, 'readdir');
    appendCalls.count = 0;
    const removeOrgsSpy = vi.spyOn(
      SessionOrganizationService.prototype,
      'removeSessions',
    );
    const removeOrgSingleSpy = vi.spyOn(
      SessionOrganizationService.prototype,
      'removeSession',
    );

    const targetIds = [...activeIds, missingId, ...archivedIds];
    const result = await service.removeSessions(targetIds);

    expect(result.removed).toEqual([...activeIds, ...archivedIds]);
    expect(result.notFound).toEqual([missingId]);
    expect(result.errors).toEqual([]);

    expect(readdirSyncSpy).not.toHaveBeenCalled();
    const chatsReaddirs = readdirSpy.mock.calls.filter(([dir]) => {
      const resolved = path.resolve(String(dir));
      return (
        resolved === path.resolve(activeChatsDir) ||
        resolved === path.resolve(archiveChatsDir)
      );
    });
    // Active and archived dirs are each scanned once for the shared snapshot
    // index (constant O(1), independent of N=8 sessions).
    expect(
      chatsReaddirs.filter(
        ([dir]) => path.resolve(String(dir)) === path.resolve(activeChatsDir),
      ),
    ).toHaveLength(1);
    expect(
      chatsReaddirs.filter(
        ([dir]) => path.resolve(String(dir)) === path.resolve(archiveChatsDir),
      ),
    ).toHaveLength(1);

    // One batched archive-meta clear append and one batched organization update.
    expect(appendCalls.count).toBe(1);
    expect(removeOrgsSpy).toHaveBeenCalledTimes(1);
    expect(removeOrgsSpy).toHaveBeenCalledWith([...activeIds, ...archivedIds]);
    expect(removeOrgSingleSpy).not.toHaveBeenCalled();

    const remainingArchiveMeta = await readArchiveMetadataMap(archiveChatsDir);
    expect(remainingArchiveMeta.size).toBe(0);

    for (const id of [...activeIds, ...archivedIds]) {
      expect(fsSync.existsSync(path.join(activeChatsDir, `${id}.jsonl`))).toBe(
        false,
      );
      expect(fsSync.existsSync(path.join(archiveChatsDir, `${id}.jsonl`))).toBe(
        false,
      );
      expect(
        fsSync.existsSync(path.join(activeChatsDir, `${id}.title.json`)),
      ).toBe(false);
      expect(
        fsSync.existsSync(
          path.join(activeChatsDir, `${id}.100.1.worktree-snapshot.tar.gz`),
        ),
      ).toBe(false);
      expect(
        fsSync.existsSync(
          path.join(Storage.getGlobalQwenDir(), 'file-history', id),
        ),
      ).toBe(false);
    }

    // Untouched survivor and its sidecars/organization remain intact.
    expect(
      fsSync.existsSync(path.join(activeChatsDir, `${survivorId}.jsonl`)),
    ).toBe(true);
    expect(
      fsSync.existsSync(path.join(activeChatsDir, `${survivorId}.title.json`)),
    ).toBe(true);
    expect(
      fsSync.existsSync(
        path.join(
          activeChatsDir,
          `${survivorId}.100.1.worktree-snapshot.tar.gz`,
        ),
      ),
    ).toBe(true);
    expect(await orgService.hasStoredSessionOrganization(survivorId)).toBe(
      true,
    );
  });

  it('bounds removeSessions concurrency to 4 in-flight workers while preserving input order', async () => {
    const activeChatsDir = service.getChatsDirForArchiveState('active');
    const ids = Array.from({ length: 10 }, (_, idx) => makeUuid(200 + idx));
    for (const id of ids) {
      writeMinimalTranscript(
        path.join(activeChatsDir, `${id}.jsonl`),
        id,
        workspaceCwd,
      );
    }

    type Internal = {
      removeSessionFiles: (
        sessionId: string,
        batchCleanup: ReturnType<SessionService['createDeleteBatchContext']>,
      ) => Promise<boolean>;
    };
    const proto = SessionService.prototype as unknown as Internal;
    const realRemoveFiles = proto.removeSessionFiles;
    let inFlight = 0;
    let maxInFlight = 0;
    vi.spyOn(proto, 'removeSessionFiles').mockImplementation(async function (
      this: SessionService,
      sessionId,
      batchCleanup,
    ) {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      try {
        await new Promise((resolve) => setTimeout(resolve, 15));
        return await realRemoveFiles.call(this, sessionId, batchCleanup);
      } finally {
        inFlight -= 1;
      }
    });

    const result = await service.removeSessions(ids);
    expect(result.removed).toEqual(ids);
    expect(result.notFound).toEqual([]);
    expect(result.errors).toEqual([]);
    expect(maxInFlight).toBeGreaterThanOrEqual(2);
    expect(maxInFlight).toBeLessThanOrEqual(4);
  });

  it('aborts async batchCleanup immediately when assertCleanupOwned throws', async () => {
    const archiveChatsDir = service.getChatsDirForArchiveState('archived');
    fsSync.mkdirSync(archiveChatsDir, { recursive: true });
    const sessionId = makeUuid(300);
    writeMinimalTranscript(
      path.join(archiveChatsDir, `${sessionId}.jsonl`),
      sessionId,
      workspaceCwd,
    );
    const prSidecar = path.join(archiveChatsDir, `${sessionId}.pr.json`);
    const titleSidecar = path.join(archiveChatsDir, `${sessionId}.title.json`);
    fsSync.writeFileSync(prSidecar, '{}');
    fsSync.writeFileSync(titleSidecar, '{}');
    await recordSessionArchived(archiveChatsDir, sessionId, {
      archivedAt: '2026-11-25T10:00:00.000Z',
    });
    const orgService = Storage.runWithResolvedRuntimeBaseDir(
      runtimeBaseDir,
      () => new SessionOrganizationService(workspaceCwd),
    );
    await orgService.updateSessionOrganization(sessionId, { isPinned: true });

    const batchCleanup = service.createDeleteBatchContext();
    let checks = 0;
    await expect(
      service.removeSession(sessionId, {
        batchCleanup,
        assertCleanupOwned: () => {
          checks += 1;
          // Allow the commit and first worktree cleanup checks; lose ownership before PR/title/archiveMeta/org.
          if (checks >= 3) {
            throw new SessionWriterLostError();
          }
        },
      }),
    ).rejects.toBeInstanceOf(SessionWriterLostError);

    expect(fsSync.existsSync(prSidecar)).toBe(true);
    expect(fsSync.existsSync(titleSidecar)).toBe(true);
    expect((await readArchiveMetadataMap(archiveChatsDir)).has(sessionId)).toBe(
      true,
    );
    expect(await orgService.hasStoredSessionOrganization(sessionId)).toBe(true);
  });

  it('stops batch cleanup after losing ownership while awaiting worktree sidecar lstat', async () => {
    const activeChatsDir = service.getChatsDirForArchiveState('active');
    const sessionId = makeUuid(301);
    writeMinimalTranscript(
      path.join(activeChatsDir, `${sessionId}.jsonl`),
      sessionId,
      workspaceCwd,
    );
    const prSidecar = path.join(activeChatsDir, `${sessionId}.pr.json`);
    const titleSidecar = path.join(activeChatsDir, `${sessionId}.title.json`);
    fsSync.writeFileSync(prSidecar, '{}');
    fsSync.writeFileSync(titleSidecar, '{}');

    const worktreeSidecar = path.join(
      activeChatsDir,
      `${sessionId}.worktree.json`,
    );
    const ownershipLost = new SessionWriterLostError();
    let owned = true;
    const realLstat = fs.lstat;
    vi.spyOn(fs, 'lstat').mockImplementation(async (target, options) => {
      if (String(target) === worktreeSidecar) {
        owned = false;
        throw Object.assign(new Error('missing'), { code: 'ENOENT' });
      }
      return realLstat(target, options);
    });

    const batchCleanup = service.createDeleteBatchContext();
    await expect(
      service.removeSession(sessionId, {
        batchCleanup,
        assertCleanupOwned: () => {
          if (!owned) throw ownershipLost;
        },
      }),
    ).rejects.toBe(ownershipLost);

    expect(fsSync.existsSync(prSidecar)).toBe(true);
    expect(fsSync.existsSync(titleSidecar)).toBe(true);
  });

  it('surfaces non-ENOENT video-tasks lstat errors per session instead of reporting success', async () => {
    const activeChatsDir = service.getChatsDirForArchiveState('active');
    const ids = [makeUuid(310), makeUuid(311)];
    for (const id of ids) {
      writeMinimalTranscript(
        path.join(activeChatsDir, `${id}.jsonl`),
        id,
        workspaceCwd,
      );
    }

    const ioError = Object.assign(new Error('video-tasks lstat EIO'), {
      code: 'EIO',
    });
    const realLstat = fs.lstat;
    vi.spyOn(fs, 'lstat').mockImplementation(async (target, options) => {
      if (path.basename(String(target)) === 'video-tasks') {
        throw ioError;
      }
      return realLstat(target, options);
    });

    const result = await service.removeSessions(ids);

    expect(result.removed).toEqual([]);
    expect(result.notFound).toEqual([]);
    expect(result.errors.map((entry) => entry.sessionId).sort()).toEqual(
      ids.sort(),
    );
    for (const entry of result.errors) {
      expect(entry.error).toBe(ioError);
    }
  });

  it('re-checks ownership after awaiting batch unlink before deleting the next state sidecar', async () => {
    const activeChatsDir = service.getChatsDirForArchiveState('active');
    const archiveChatsDir = service.getChatsDirForArchiveState('archived');
    fsSync.mkdirSync(archiveChatsDir, { recursive: true });
    const sessionId = makeUuid(320);
    writeMinimalTranscript(
      path.join(activeChatsDir, `${sessionId}.jsonl`),
      sessionId,
      workspaceCwd,
    );
    const activePrSidecar = path.join(activeChatsDir, `${sessionId}.pr.json`);
    const archivedPrSidecar = path.join(
      archiveChatsDir,
      `${sessionId}.pr.json`,
    );
    fsSync.writeFileSync(activePrSidecar, '{}');
    fsSync.writeFileSync(archivedPrSidecar, '{}');

    const ownershipLost = new SessionWriterLostError();
    let owned = true;
    const realUnlink = fs.unlink;
    vi.spyOn(fs, 'unlink').mockImplementation(async (target) => {
      const result = await realUnlink(target);
      if (String(target) === activePrSidecar) {
        owned = false;
      }
      return result;
    });

    await expect(
      service.removeSession(sessionId, {
        batchCleanup: service.createDeleteBatchContext(),
        assertCleanupOwned: () => {
          if (!owned) throw ownershipLost;
        },
      }),
    ).rejects.toBe(ownershipLost);

    expect(fsSync.existsSync(archivedPrSidecar)).toBe(true);
  });

  it('re-checks ownership after awaiting batch sidecar rm before deleting the next state sidecar', async () => {
    const activeChatsDir = service.getChatsDirForArchiveState('active');
    const archiveChatsDir = service.getChatsDirForArchiveState('archived');
    fsSync.mkdirSync(archiveChatsDir, { recursive: true });
    const sessionId = makeUuid(321);
    writeMinimalTranscript(
      path.join(activeChatsDir, `${sessionId}.jsonl`),
      sessionId,
      workspaceCwd,
    );
    const activeTitleSidecar = path.join(
      activeChatsDir,
      `${sessionId}.title.json`,
    );
    const archivedTitleSidecar = path.join(
      archiveChatsDir,
      `${sessionId}.title.json`,
    );
    fsSync.writeFileSync(activeTitleSidecar, '{}');
    fsSync.writeFileSync(archivedTitleSidecar, '{}');

    const ownershipLost = new SessionWriterLostError();
    let owned = true;
    const realRm = fs.rm;
    vi.spyOn(fs, 'rm').mockImplementation(async (target, options) => {
      const result = await realRm(target, options);
      if (String(target) === activeTitleSidecar) {
        owned = false;
      }
      return result;
    });

    await expect(
      service.removeSession(sessionId, {
        batchCleanup: service.createDeleteBatchContext(),
        assertCleanupOwned: () => {
          if (!owned) throw ownershipLost;
        },
      }),
    ).rejects.toBe(ownershipLost);

    expect(fsSync.existsSync(archivedTitleSidecar)).toBe(true);
  });

  it('re-checks ownership after awaiting video-tasks lstat before deleting a video job dir', async () => {
    const activeChatsDir = service.getChatsDirForArchiveState('active');
    const sessionId = makeUuid(322);
    writeMinimalTranscript(
      path.join(activeChatsDir, `${sessionId}.jsonl`),
      sessionId,
      workspaceCwd,
    );
    const projectDir = (
      service as unknown as { storage: { getProjectDir(): string } }
    ).storage.getProjectDir();
    const videoRoot = path.join(projectDir, 'video-tasks');
    const videoJobDir = path.join(
      videoRoot,
      Storage.sanitizePlanSessionId(sessionId),
    );
    fsSync.mkdirSync(videoJobDir, { recursive: true });
    fsSync.writeFileSync(path.join(videoJobDir, 'record.json'), '{}');

    const ownershipLost = new SessionWriterLostError();
    let owned = true;
    const realLstat = fs.lstat;
    vi.spyOn(fs, 'lstat').mockImplementation(async (target, options) => {
      const result = await realLstat(target, options);
      if (String(target) === videoRoot) {
        owned = false;
      }
      return result;
    });

    await expect(
      service.removeSession(sessionId, {
        batchCleanup: service.createDeleteBatchContext(),
        assertCleanupOwned: () => {
          if (!owned) throw ownershipLost;
        },
      }),
    ).rejects.toBe(ownershipLost);

    expect(fsSync.existsSync(path.join(videoJobDir, 'record.json'))).toBe(true);
  });
});
