/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import { SessionWriterLease } from '@qwen-code/qwen-code-core/services/session-writer-lease.js';
import { handleCompact } from './compact.js';

const mockWriteStdoutLine = vi.hoisted(() => vi.fn());
const mockWriteStderrLine = vi.hoisted(() => vi.fn());
const mockInitSessionService = vi.hoisted(() => vi.fn());

vi.mock('@qwen-code/serve/support/utils/stdioHelpers.js', () => ({
  writeStdoutLine: mockWriteStdoutLine,
  writeStderrLine: mockWriteStderrLine,
}));

vi.mock('./common.js', () => ({
  initSessionService: mockInitSessionService,
}));

const SESSION_ID = '11111111-1111-4111-8111-111111111111';
const OTHER_ID = '22222222-2222-4222-8222-222222222222';

let tmpRoot: string;
let wsCwd: string;
let runtimeBaseDir: string;
let chatsDir: string;
let service: SessionService;
let previousExitCode: string | number | null | undefined;

async function writeCompactable(
  sessionId: string,
  paddingBytes = 0,
): Promise<string> {
  const filePath = path.join(chatsDir, `${sessionId}.jsonl`);
  const base = {
    sessionId,
    cwd: wsCwd,
    timestamp: '2026-12-10T00:00:00.000Z',
  };
  const u1 = `${sessionId.slice(0, 8)}-0000-4000-8000-000000000001`;
  const a1 = `${sessionId.slice(0, 8)}-0000-4000-8000-000000000002`;
  const u2 = `${sessionId.slice(0, 8)}-0000-4000-8000-000000000003`;
  const records = [
    {
      ...base,
      uuid: u1,
      parentUuid: null,
      type: 'user',
      message: { role: 'user', content: 'x'.repeat(paddingBytes) },
    },
    {
      ...base,
      uuid: a1,
      parentUuid: u1,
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
      uuid: u2,
      parentUuid: a1,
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

function run(argv: Parameters<typeof handleCompact>[0]) {
  return Storage.runWithResolvedRuntimeBaseDir(runtimeBaseDir, () =>
    handleCompact(argv),
  );
}

beforeEach(async () => {
  vi.resetAllMocks();
  previousExitCode = process.exitCode;
  process.exitCode = 0;
  tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-compact-cli-'));
  wsCwd = path.join(tmpRoot, 'ws');
  runtimeBaseDir = path.join(tmpRoot, 'runtime');
  await fs.mkdir(wsCwd, { recursive: true });
  service = new SessionService(wsCwd, { runtimeBaseDir });
  chatsDir = service.getChatsDirForArchiveState('active');
  await fs.mkdir(chatsDir, { recursive: true });
  mockInitSessionService.mockReturnValue(service);
});

afterEach(async () => {
  process.exitCode = previousExitCode;
  await fs.rm(tmpRoot, { recursive: true, force: true });
});

describe('sessions compact command', () => {
  it('requires a sessionId or --all-large', async () => {
    await run({});
    expect(process.exitCode).toBe(1);
    expect(mockWriteStderrLine).toHaveBeenCalledWith(
      expect.stringContaining('--all-large'),
    );
    expect(mockWriteStdoutLine).not.toHaveBeenCalled();
  });

  it('compacts one session and emits the contract JSON line', async () => {
    const filePath = await writeCompactable(SESSION_ID);
    const before = (await fs.stat(filePath)).size;
    await run({ sessionId: SESSION_ID, json: true });
    expect(process.exitCode).toBe(0);
    expect(mockWriteStdoutLine).toHaveBeenCalledTimes(1);
    const payload = JSON.parse(mockWriteStdoutLine.mock.calls[0]![0] as string);
    expect(payload).toEqual({
      v: 1,
      sessionId: SESSION_ID,
      status: 'compacted',
      beforeBytes: before,
      afterBytes: expect.any(Number),
      savedBytes: before - (await fs.stat(filePath)).size,
      removedRecords: { attributionSnapshots: 1, redundantReanchors: 0 },
      rewiredParentUuids: 1,
      migratedAttributionSidecar: true,
    });
    expect((await fs.stat(filePath)).size).toBeLessThan(before);
  });

  it('dry-run reports the projection and leaves the file untouched', async () => {
    const filePath = await writeCompactable(SESSION_ID);
    const before = await fs.stat(filePath);
    await run({ sessionId: SESSION_ID, dryRun: true, json: true });
    const payload = JSON.parse(mockWriteStdoutLine.mock.calls[0]![0] as string);
    expect(payload.status).toBe('dry_run');
    expect(payload.afterBytes).toBeLessThan(before.size);
    const after = await fs.stat(filePath);
    expect(after.size).toBe(before.size);
    expect(after.mtimeMs).toBe(before.mtimeMs);
  });

  it('writes a backup when --backup-dir is given', async () => {
    const filePath = await writeCompactable(SESSION_ID);
    const before = await fs.readFile(filePath, 'utf8');
    const backupDir = path.join(tmpRoot, 'backups');
    await run({ sessionId: SESSION_ID, backupDir });
    const entries = await fs.readdir(backupDir);
    expect(entries).toHaveLength(1);
    expect(await fs.readFile(path.join(backupDir, entries[0]!), 'utf8')).toBe(
      before,
    );
  });

  it('--all-large selects only transcripts at or above --min-mb', async () => {
    const small = await writeCompactable(SESSION_ID);
    const large = await writeCompactable(OTHER_ID, 2 * 1024 * 1024);
    const smallBefore = await fs.readFile(small, 'utf8');
    const largeBefore = (await fs.stat(large)).size;
    await run({ allLarge: true, minMb: 1, json: true });
    expect(mockWriteStdoutLine).toHaveBeenCalledTimes(1);
    const payload = JSON.parse(mockWriteStdoutLine.mock.calls[0]![0] as string);
    expect(payload.sessionId).toBe(OTHER_ID);
    expect(payload.status).toBe('compacted');
    expect(await fs.readFile(small, 'utf8')).toBe(smallBefore);
    expect((await fs.stat(large)).size).toBeLessThan(largeBefore);
  });

  it('reports no candidates for --all-large below the threshold', async () => {
    await writeCompactable(SESSION_ID);
    await run({ allLarge: true, minMb: 512 });
    expect(process.exitCode).toBe(0);
    expect(mockWriteStdoutLine).toHaveBeenCalledWith(
      expect.stringContaining('512 MiB'),
    );
  });

  it('rejects an invalid --min-mb instead of selecting every transcript', async () => {
    const filePath = await writeCompactable(SESSION_ID);
    const before = await fs.readFile(filePath, 'utf8');
    await run({ allLarge: true, minMb: Number.NaN });
    expect(process.exitCode).toBe(1);
    expect(mockWriteStderrLine).toHaveBeenCalledWith(
      expect.stringContaining('--min-mb'),
    );
    expect(mockWriteStdoutLine).not.toHaveBeenCalled();
    expect(await fs.readFile(filePath, 'utf8')).toBe(before);

    process.exitCode = 0;
    mockWriteStderrLine.mockClear();
    await run({ allLarge: true, minMb: -1 });
    expect(process.exitCode).toBe(1);
    expect(mockWriteStderrLine).toHaveBeenCalledWith(
      expect.stringContaining('--min-mb'),
    );
    expect(await fs.readFile(filePath, 'utf8')).toBe(before);
  });

  it('exits 1 for an unknown session id', async () => {
    await run({ sessionId: OTHER_ID });
    expect(process.exitCode).toBe(1);
    expect(mockWriteStdoutLine).toHaveBeenCalledWith(
      expect.stringContaining('No transcript found'),
    );
  });

  it('exits 1 and reports busy for a live writer', async () => {
    const filePath = await writeCompactable(SESSION_ID);
    const before = await fs.readFile(filePath, 'utf8');
    const lease = await SessionWriterLease.acquire({
      runtimeBaseDir,
      sessionId: SESSION_ID,
      transcriptPath: filePath,
      processKind: 'acp',
      reclaimPolicy: 'local',
      takeoverPolicy: 'never',
    });
    try {
      await run({ sessionId: SESSION_ID, json: true });
      expect(process.exitCode).toBe(1);
      const payload = JSON.parse(
        mockWriteStdoutLine.mock.calls[0]![0] as string,
      );
      expect(payload.status).toBe('busy');
      expect(await fs.readFile(filePath, 'utf8')).toBe(before);
    } finally {
      await lease.release();
    }
  });

  it('prints a human-readable before/after line', async () => {
    await writeCompactable(SESSION_ID);
    await run({ sessionId: SESSION_ID });
    const line = mockWriteStdoutLine.mock.calls[0]![0] as string;
    expect(line).toContain(SESSION_ID);
    expect(line).toContain('compacted');
    expect(line).toContain('->');
    expect(line).toContain('MiB');
  });
});
