/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Kept out of session-archive-metadata.test.ts because reproducing a reader
// that spans a ledger rotation needs a stale first `readdir`, and vi.mock is
// file-scoped — that suite must keep touching the real filesystem only.
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  archiveMetadataGenerationPath,
  readArchiveMetadataMap,
} from './session-archive-metadata.js';

const rotation = vi.hoisted(() => ({
  dir: '',
  served: false,
  staleListing: ['archive-meta.gen-0000000001.jsonl'],
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  const mocked = {
    ...actual,
    readdir: (...args: unknown[]) => {
      const target = args[0];
      if (
        !rotation.served &&
        typeof target === 'string' &&
        target === rotation.dir
      ) {
        rotation.served = true;
        return Promise.resolve(rotation.staleListing);
      }
      return actual.readdir(...(args as Parameters<typeof actual.readdir>));
    },
  };
  return mocked as unknown as typeof actual;
});

function makeUuid(suffix: string): string {
  return `11111111-2222-4333-8444-${suffix.padStart(12, '0')}`;
}

function snapshot(entries: Array<[string, string]>): string {
  return `${[
    JSON.stringify({ v: 1, op: 'snapshot' }),
    ...entries.map(([sessionId, archivedAt]) =>
      JSON.stringify({ v: 1, op: 'archive', sessionId, archivedAt }),
    ),
    JSON.stringify({ v: 1, op: 'snapshot-end' }),
  ].join('\n')}\n`;
}

describe('session-archive-metadata ledger rotation during read', () => {
  let tmpDir: string;
  let archiveDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'archive-rotation-test-'));
    archiveDir = path.join(tmpDir, 'chats');
    fs.mkdirSync(archiveDir, { recursive: true });
    rotation.dir = archiveDir;
    rotation.served = false;
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('rereads the ledger when a displaced holder resurrects a listed generation', async () => {
    const holderId = makeUuid('3001');
    const peerId = makeUuid('3002');
    const holderTs = '2026-11-25T10:00:00.000Z';
    const peerTs = '2026-11-25T10:05:00.000Z';
    // State after the rotation the reader spans: the peer compacted to
    // generation 2 with holderId cleared, then the holder whose lock was taken
    // over recreated generation 1 from its older snapshot. Opening the
    // resurrected generation 1 succeeds, so only a fresh listing exposes
    // generation 2 — reading the stale listing alone drops peerId and
    // resurrects the cleared holderId.
    fs.writeFileSync(
      archiveMetadataGenerationPath(archiveDir, 1),
      snapshot([[holderId, holderTs]]),
      'utf8',
    );
    fs.writeFileSync(
      archiveMetadataGenerationPath(archiveDir, 2),
      snapshot([[peerId, peerTs]]),
      'utf8',
    );

    const map = await readArchiveMetadataMap(archiveDir);

    expect(rotation.served).toBe(true);
    expect(map.get(peerId)).toBe(peerTs);
    expect(map.has(holderId)).toBe(false);
  });
});
