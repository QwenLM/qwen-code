/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SessionWriterLease } from '@qwen-code/qwen-code-core/services/session-writer-lease.js';
import {
  runTranscriptCompactSweep,
  TRANSCRIPT_COMPACT_MAX_PER_PASS,
  TRANSCRIPT_COMPACT_MIN_BYTES,
} from './transcript-compact-housekeeping.js';

const SESSION_IDS = [
  '11111111-1111-4111-8111-111111111111',
  '22222222-2222-4222-8222-222222222222',
  '33333333-3333-4333-8333-333333333333',
  '44444444-4444-4444-8444-444444444444',
];

let tmpRoot: string;
let chatsDir: string;
let archiveDir: string;
let runtimeBaseDir: string;

beforeEach(async () => {
  tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-compact-sweep-'));
  runtimeBaseDir = path.join(tmpRoot, 'runtime');
  chatsDir = path.join(runtimeBaseDir, 'projects', 'ws', 'chats');
  archiveDir = path.join(chatsDir, 'archive');
  await fs.mkdir(archiveDir, { recursive: true });
});

afterEach(async () => {
  await fs.rm(tmpRoot, { recursive: true, force: true });
});

/** A transcript with one inline attribution snapshot and a parentUuid hop. */
async function writeCompactable(
  dir: string,
  sessionId: string,
  paddingBytes = 0,
): Promise<string> {
  const filePath = path.join(dir, `${sessionId}.jsonl`);
  const base = {
    sessionId,
    cwd: '/ws',
    timestamp: '2026-12-10T00:00:00.000Z',
  };
  const records = [
    {
      ...base,
      uuid: `${sessionId.slice(0, 8)}-0000-4000-8000-000000000001`,
      parentUuid: null,
      type: 'user',
      message: { role: 'user', content: 'x'.repeat(paddingBytes) },
    },
    {
      ...base,
      uuid: `${sessionId.slice(0, 8)}-0000-4000-8000-000000000002`,
      parentUuid: `${sessionId.slice(0, 8)}-0000-4000-8000-000000000001`,
      type: 'system',
      subtype: 'attribution_snapshot',
      systemPayload: {
        snapshot: {
          type: 'attribution-snapshot',
          version: 1,
          surface: 'cli',
          fileStates: {},
          promptCount: 1,
          promptCountAtLastCommit: 0,
        },
      },
    },
    {
      ...base,
      uuid: `${sessionId.slice(0, 8)}-0000-4000-8000-000000000003`,
      parentUuid: `${sessionId.slice(0, 8)}-0000-4000-8000-000000000002`,
      type: 'assistant',
      message: { role: 'model', content: 'ok' },
    },
  ];
  await fs.writeFile(
    filePath,
    `${records.map((r) => JSON.stringify(r)).join('\n')}\n`,
  );
  return filePath;
}

function sweepOptions(
  extra: Partial<Parameters<typeof runTranscriptCompactSweep>[0]> = {},
) {
  return {
    chatsDirs: [chatsDir, archiveDir],
    runtimeBaseDir,
    liveSessionIds: new Set<string>(),
    minBytes: 1,
    ...extra,
  };
}

describe('runTranscriptCompactSweep', () => {
  it('pins the preventive threshold and the per-pass rewrite cap', () => {
    expect(TRANSCRIPT_COMPACT_MIN_BYTES).toBe(512 * 1024 * 1024);
    expect(TRANSCRIPT_COMPACT_MAX_PER_PASS).toBe(2);
  });

  it('compacts reclaimable transcripts in both active and archive dirs', async () => {
    const active = await writeCompactable(chatsDir, SESSION_IDS[0]!);
    const archived = await writeCompactable(archiveDir, SESSION_IDS[1]!);
    const beforeActive = (await fs.stat(active)).size;
    const beforeArchived = (await fs.stat(archived)).size;
    const result = await runTranscriptCompactSweep(sweepOptions());
    expect(result.scanned).toBe(2);
    expect(result.compacted).toBe(2);
    expect(result.savedBytes).toBeGreaterThan(0);
    expect((await fs.stat(active)).size).toBeLessThan(beforeActive);
    expect((await fs.stat(archived)).size).toBeLessThan(beforeArchived);
  });

  it('never touches a live session', async () => {
    const live = await writeCompactable(chatsDir, SESSION_IDS[0]!);
    const before = await fs.readFile(live, 'utf8');
    const result = await runTranscriptCompactSweep(
      sweepOptions({ liveSessionIds: new Set([SESSION_IDS[0]!]) }),
    );
    expect(result.scanned).toBe(0);
    expect(result.compacted).toBe(0);
    expect(await fs.readFile(live, 'utf8')).toBe(before);
  });

  it('stops after two rewrites and leaves the rest for the next pass', async () => {
    const paths = await Promise.all(
      SESSION_IDS.map((id) => writeCompactable(chatsDir, id)),
    );
    const before = await Promise.all(
      paths.map(async (p) => (await fs.stat(p)).size),
    );
    const result = await runTranscriptCompactSweep(sweepOptions());
    expect(result.compacted).toBe(TRANSCRIPT_COMPACT_MAX_PER_PASS);
    const after = await Promise.all(
      paths.map(async (p) => (await fs.stat(p)).size),
    );
    const shrunk = after.filter((size, i) => size < before[i]!).length;
    expect(shrunk).toBe(TRANSCRIPT_COMPACT_MAX_PER_PASS);
  });

  it('reaps stale compaction temps in every chats dir even when the rewrite budget is spent', async () => {
    await Promise.all(
      SESSION_IDS.slice(0, 3).map((id) => writeCompactable(chatsDir, id)),
    );
    const staleName = '.compact-11111111-2222-4333-8444-555555555555.tmp';
    const freshName = '.compact-66666666-7777-4888-8999-aaaaaaaaaaaa.tmp';
    const stale = path.join(archiveDir, staleName);
    const fresh = path.join(archiveDir, freshName);
    await fs.writeFile(stale, 'stale');
    await fs.writeFile(fresh, 'fresh');
    const old = new Date(Date.now() - 60 * 60 * 1000);
    await fs.utimes(stale, old, old);
    const result = await runTranscriptCompactSweep(sweepOptions());
    expect(result.compacted).toBe(TRANSCRIPT_COMPACT_MAX_PER_PASS);
    const remaining = await fs.readdir(archiveDir);
    expect(remaining).not.toContain(staleName);
    expect(remaining).toContain(freshName);
  });

  it('silently skips a transcript without reclaimable redundancy', async () => {
    const filePath = path.join(chatsDir, `${SESSION_IDS[0]}.jsonl`);
    await fs.writeFile(
      filePath,
      `${JSON.stringify({
        uuid: 'aaaaaaaa-0000-4000-8000-000000000001',
        parentUuid: null,
        sessionId: SESSION_IDS[0],
        cwd: '/ws',
        timestamp: '2026-12-10T00:00:00.000Z',
        type: 'user',
      })}\n`,
    );
    const before = await fs.readFile(filePath, 'utf8');
    const result = await runTranscriptCompactSweep(sweepOptions());
    expect(result.scanned).toBe(1);
    expect(result.compacted).toBe(0);
    expect(await fs.readFile(filePath, 'utf8')).toBe(before);
  });

  it('silently skips a busy writer and keeps sweeping', async () => {
    const busy = await writeCompactable(chatsDir, SESSION_IDS[0]!);
    const free = await writeCompactable(chatsDir, SESSION_IDS[1]!);
    const beforeBusy = await fs.readFile(busy, 'utf8');
    const lease = await SessionWriterLease.acquire({
      runtimeBaseDir,
      sessionId: SESSION_IDS[0]!,
      transcriptPath: busy,
      processKind: 'acp',
      reclaimPolicy: 'local',
      takeoverPolicy: 'never',
    });
    try {
      const result = await runTranscriptCompactSweep(sweepOptions());
      expect(result.compacted).toBe(1);
      expect(await fs.readFile(busy, 'utf8')).toBe(beforeBusy);
      expect((await fs.stat(free)).size).toBeGreaterThan(0);
    } finally {
      await lease.release();
    }
  });

  it('applies the 512 MiB default threshold when minBytes is omitted', async () => {
    await writeCompactable(chatsDir, SESSION_IDS[0]!, 4096);
    const result = await runTranscriptCompactSweep({
      chatsDirs: [chatsDir],
      runtimeBaseDir,
      liveSessionIds: new Set<string>(),
    });
    expect(result.scanned).toBe(0);
    expect(result.compacted).toBe(0);
  });

  it('stops promptly when the pass signal aborts', async () => {
    await writeCompactable(chatsDir, SESSION_IDS[0]!);
    const controller = new AbortController();
    controller.abort();
    const result = await runTranscriptCompactSweep(
      sweepOptions({ signal: controller.signal }),
    );
    expect(result.compacted).toBe(0);
  });

  it('ignores non-transcript entries and missing directories', async () => {
    await fs.writeFile(path.join(chatsDir, 'notes.jsonl'), 'not a session\n');
    await fs.writeFile(
      path.join(chatsDir, `${SESSION_IDS[0]}.attribution.json`),
      '{}\n',
    );
    const result = await runTranscriptCompactSweep(
      sweepOptions({ chatsDirs: [chatsDir, path.join(tmpRoot, 'absent')] }),
    );
    expect(result.scanned).toBe(0);
    expect(result.compacted).toBe(0);
  });
});
