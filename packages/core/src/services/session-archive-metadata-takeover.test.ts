/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Kept out of session-archive-metadata.test.ts because holding a displaced
// holder between lock acquisition and its ledger read needs a gated first
// `readdir`, and vi.mock is file-scoped — that suite must keep touching the
// real filesystem only.
import nodeFs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ARCHIVE_METADATA_COMPACT_MIN_LINES,
  ARCHIVE_METADATA_FILE_MODE,
  archiveMetadataGenerationPath,
  archiveMetadataPath,
  readArchiveMetadataMap,
  recordSessionArchived,
} from './session-archive-metadata.js';

const readHold = vi.hoisted(() => ({
  dir: '',
  hold: false,
  entered: undefined as (() => void) | undefined,
  opened: undefined as Promise<void> | undefined,
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  const mocked = {
    ...actual,
    readdir: async (...args: unknown[]) => {
      const target = args[0];
      if (
        readHold.hold &&
        typeof target === 'string' &&
        target === readHold.dir
      ) {
        readHold.hold = false;
        readHold.entered?.();
        await readHold.opened;
      }
      return actual.readdir(...(args as Parameters<typeof actual.readdir>));
    },
  };
  return mocked as unknown as typeof actual;
});

function makeUuid(suffix: string): string {
  return `11111111-2222-4333-8444-${suffix.padStart(12, '0')}`;
}

// `entered` resolves when the intercepted call is reached, `open()` lets it
// through, and `opened` is what the intercepted call awaits.
function gate() {
  let signal!: () => void;
  const entered = new Promise<void>((resolve) => {
    signal = resolve;
  });
  let release!: () => void;
  const opened = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { signal, entered, open: release, opened };
}

describe('session-archive-metadata stale-lock takeover', () => {
  let tmpDir: string;
  let archiveDir: string;
  let peerDir: string;

  beforeEach(() => {
    tmpDir = nodeFs.mkdtempSync(path.join(os.tmpdir(), 'archive-takeover-'));
    archiveDir = path.join(tmpDir, 'chats');
    peerDir = path.join(tmpDir, 'chats-peer');
    nodeFs.mkdirSync(archiveDir, { recursive: true });
    // Symlink gives the simulated peer a distinct in-process queue key while
    // sharing the exact same realpath lock directory and ledger directory.
    nodeFs.symlinkSync(archiveDir, peerDir, 'dir');
    readHold.dir = archiveDir;
    readHold.hold = false;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    nodeFs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('preserves the peer write when the displaced holder resumes before the stale lock is removed', async (ctx) => {
    // Aging the lock means back-dating its mtime, which on APFS also rewrites
    // birthtime. The holder's identity fence compares birthtimeNs, so on macOS
    // it rejects before reaching link() and this handoff cannot be staged.
    if (process.platform === 'darwin') {
      ctx.skip();
      return;
    }
    const holderId = makeUuid('1001');
    const peerId = makeUuid('1002');
    const holderTs = '2026-11-25T10:00:00.000Z';
    const peerTs = '2026-11-25T10:05:00.000Z';
    for (const id of [holderId, peerId]) {
      nodeFs.writeFileSync(
        path.join(archiveDir, `${id}.jsonl`),
        '{}\n',
        'utf8',
      );
    }
    // 85 live entries + 173 dead lines = 258 lines:
    // - the holder's append reaches 259 > 86 * 3, so the holder compacts;
    // - the peer's append reaches 260 <= 87 * 3, so the peer leaves the
    //   generation it appended to in place for the holder to collide with.
    const seedLines: string[] = [];
    for (let i = 0; i < 85; i++) {
      seedLines.push(
        JSON.stringify({
          v: 1,
          op: 'archive',
          sessionId: makeUuid(String(5000 + i)),
          archivedAt: '2026-11-20T00:00:00.000Z',
        }),
      );
    }
    for (let i = 0; i < 173; i++) seedLines.push('bad');
    nodeFs.writeFileSync(
      archiveMetadataPath(archiveDir),
      `${seedLines.join('\n')}\n`,
      'utf8',
    );

    const readGate = gate();
    const removeGate = gate();
    const linkGate = gate();
    readHold.hold = true;
    readHold.entered = readGate.signal;
    readHold.opened = readGate.opened;

    const realRmdir = nodeFs.rmdir.bind(nodeFs);
    let removalIntercepted = false;
    vi.spyOn(nodeFs, 'rmdir').mockImplementation(((
      target: string,
      done: (error?: Error | null) => void,
    ) => {
      if (removalIntercepted) return realRmdir(target, done);
      removalIntercepted = true;
      removeGate.signal();
      void removeGate.opened.then(() => realRmdir(target, done));
    }) as unknown as typeof nodeFs.rmdir);

    const realLink = nodeFs.promises.link.bind(nodeFs.promises);
    let linkIntercepted = false;
    vi.spyOn(nodeFs.promises, 'link').mockImplementation(
      async (existingPath, newPath) => {
        if (!linkIntercepted) {
          linkIntercepted = true;
          linkGate.signal();
          await linkGate.opened;
        }
        return realLink(existingPath, newPath);
      },
    );

    try {
      const holderPromise = recordSessionArchived(archiveDir, holderId, {
        archivedAt: holderTs,
      });
      await readGate.entered;

      const lockDir = `${archiveMetadataPath(archiveDir)}.lock`;
      const heldLock = nodeFs.lstatSync(lockDir, { bigint: true });
      // Age the lock past the 5 s stale window so the peer performs a real
      // proper-lockfile stale takeover while the holder has not read yet.
      const staleDate = new Date(Date.now() - 10_000);
      nodeFs.utimesSync(lockDir, staleDate, staleDate);

      const peerPromise = recordSessionArchived(peerDir, peerId, {
        archivedAt: peerTs,
      });
      await removeGate.entered;

      // The peer has not removed the stale directory yet, so the holder still
      // passes its lock identity check and is free to advance. Anything the
      // takeover publishes before this point is invisible to that check.
      const pendingLock = nodeFs.lstatSync(lockDir, { bigint: true });
      expect(pendingLock.ino).toBe(heldLock.ino);
      expect(pendingLock.birthtimeNs).toBe(heldLock.birthtimeNs);

      readGate.open();
      await linkGate.entered;
      removeGate.open();
      await peerPromise;

      linkGate.open();
      await expect(holderPromise).rejects.toThrow('Archive ledger lock lost');

      const map = await readArchiveMetadataMap(archiveDir);
      expect(map.get(peerId)).toBe(peerTs);
      expect(map.get(holderId)).toBe(holderTs);
    } finally {
      readGate.open();
      removeGate.open();
      linkGate.open();
    }
  }, 20_000);

  it('publishes a complete generation file through the exclusive-create fallback when hard links are unavailable', async () => {
    const id = makeUuid('2001');
    nodeFs.writeFileSync(path.join(archiveDir, `${id}.jsonl`), '{}\n', 'utf8');
    nodeFs.writeFileSync(
      archiveMetadataPath(archiveDir),
      'bad\n'.repeat(ARCHIVE_METADATA_COMPACT_MIN_LINES),
      'utf8',
    );

    vi.spyOn(nodeFs.promises, 'link').mockRejectedValue(
      Object.assign(new Error('link unavailable'), { code: 'ENOSYS' }),
    );

    await recordSessionArchived(archiveDir, id, {
      archivedAt: '2026-11-25T10:00:00.000Z',
    });

    const published = archiveMetadataGenerationPath(archiveDir, 1);
    expect(nodeFs.existsSync(archiveMetadataPath(archiveDir))).toBe(false);
    expect(nodeFs.statSync(published).mode & 0o777).toBe(
      ARCHIVE_METADATA_FILE_MODE,
    );
    const map = await readArchiveMetadataMap(archiveDir);
    expect(map.get(id)).toBe('2026-11-25T10:00:00.000Z');
  });
});
