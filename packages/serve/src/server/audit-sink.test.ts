/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  link,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  symlink,
  truncate,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AccessAuditRecord } from './access-audit.js';
import { createAccessAuditSink } from './audit-sink.js';

const record: AccessAuditRecord = {
  kind: 'http_request',
  timestamp: '2026-01-01T00:00:00Z',
  requestId: '测试',
  transport: 'http',
  method: 'GET',
  route: '/',
  status: 200,
  durationMs: 1,
  outcome: 'allowed',
};
const line = `${JSON.stringify(record)}\n`;
const bytes = Buffer.byteLength(line);
let directory: string;
let daemon: string;
let audit: string;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'audit-sink-'));
  daemon = join(directory, 'daemon.log');
  audit = join(directory, 'audit.log');
});

afterEach(async () => {
  vi.restoreAllMocks();
  await rm(directory, { recursive: true, force: true });
});

describe('createAccessAuditSink', () => {
  it('does not enqueue records when daemon logging is disabled', async () => {
    const sink = createAccessAuditSink('');
    sink.write(record);
    expect(sink.getStatus()).toMatchObject({ path: '', pendingBytes: 0 });
    await sink.close();
  });

  it('drains in order and ignores writes after close starts', async () => {
    const sink = createAccessAuditSink(daemon);
    const second = { ...record, requestId: 'second' };
    sink.write(record);
    sink.write(second);
    const closing = sink.close();
    sink.write(record);
    await closing;
    expect(await readFile(audit, 'utf8')).toBe(
      `${line}${JSON.stringify(second)}\n`,
    );
    expect(sink.getStatus()).toMatchObject({ health: 'ok', pendingBytes: 0 });
  });

  it('bounds pending UTF-8 bytes and rate limits cumulative warnings', async () => {
    const stderr = vi.fn();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1000);
    const sink = createAccessAuditSink(daemon, {
      maxPendingBytes: bytes,
      stderr,
    });
    sink.write(record);
    sink.write(record);
    sink.write(record);
    expect(stderr).toHaveBeenCalledOnce();
    clock.mockReturnValue(61_000);
    sink.write(record);
    expect(stderr).toHaveBeenLastCalledWith(
      expect.stringContaining('dropped 3'),
    );
    expect(sink.getStatus()).toMatchObject({
      health: 'degraded',
      pendingBytes: bytes,
      droppedRecords: 3,
      droppedBytes: 3 * bytes,
    });
    await sink.close();
    expect(await readFile(audit, 'utf8')).toBe(line);
  });

  it('counts failed writes and retries after the path is repaired', async () => {
    const stderr = vi.fn();
    await mkdir(audit);
    const sink = createAccessAuditSink(daemon, { stderr });
    sink.write(record);
    sink.write(record);
    await sink.flush();
    expect(stderr).toHaveBeenCalledOnce();
    expect(sink.getStatus()).toMatchObject({
      health: 'degraded',
      pendingBytes: 0,
      droppedRecords: 2,
      droppedBytes: 2 * bytes,
    });
    await rm(audit, { recursive: true });
    sink.write(record);
    await sink.close();
    expect(await readFile(audit, 'utf8')).toBe(line);
  });

  it.skipIf(process.platform === 'win32').each(['symlink', 'hardlink'])(
    'rejects a %s without modifying its target',
    async (kind) => {
      await writeFile(daemon, 'untouched');
      await (kind === 'symlink' ? symlink : link)(daemon, audit);
      const sink = createAccessAuditSink(daemon);
      sink.write(record);
      await sink.close();
      expect(sink.getStatus().droppedRecords).toBe(1);
      expect(await readFile(daemon, 'utf8')).toBe('untouched');
    },
  );

  it.skipIf(process.platform === 'win32')(
    'rejects a non-regular audit path before opening it',
    async () => {
      const { execFileSync } = await import('node:child_process');
      execFileSync('mkfifo', [audit]);
      const warnings: string[] = [];
      const sink = createAccessAuditSink(daemon, {
        stderr: (message) => warnings.push(message),
      });
      sink.write(record);
      await sink.close();
      expect(sink.getStatus().droppedRecords).toBe(1);
      expect(warnings.join('\n')).toContain('regular, unlinked audit file');
    },
  );

  it('places fallback run audit files outside the retention-managed runs directory', async () => {
    const daemonDir = join(directory, 'daemon');
    const logPath = join(daemonDir, 'runs', 'run-abc', 'daemon.log');
    const sink = createAccessAuditSink(logPath);
    sink.write(record);
    await sink.close();
    const expected = join(daemonDir, 'audits', 'run-abc', 'audit.log');
    expect(sink.getPath()).toBe(expected);
    expect(sink.getPath()).not.toContain(`${join(daemonDir, 'runs')}`);
    expect(await readFile(expected, 'utf8')).toBe(line);
  });

  it('rotates before crossing 10 MiB, replacing the single backup', async () => {
    const limit = 10 * 1024 * 1024;
    await writeFile(audit, '', { mode: 0o644 });
    await truncate(audit, limit - bytes);
    await writeFile(`${audit}.1`, 'old');
    const sink = createAccessAuditSink(daemon);
    sink.write(record);
    sink.write(record);
    await sink.close();
    const backup = await stat(`${audit}.1`);
    expect(backup.size).toBe(limit);
    expect(await readFile(audit, 'utf8')).toBe(line);
    if (process.platform !== 'win32') {
      expect(backup.mode & 0o777).toBe(0o600);
      expect((await stat(audit)).mode & 0o777).toBe(0o600);
    }
  });

  it('moves an unsafe backup aside and keeps rotating without dropping records', async () => {
    const limit = 10 * 1024 * 1024;
    await writeFile(audit, '', { mode: 0o600 });
    await truncate(audit, limit - bytes);
    const foreign = join(directory, 'foreign.log');
    await writeFile(foreign, 'foreign');
    await link(foreign, `${audit}.1`);
    const sink = createAccessAuditSink(daemon);
    sink.write(record);
    sink.write({ ...record, requestId: 'second' });
    await sink.close();
    expect(sink.getStatus().droppedRecords).toBe(0);
    expect(await readFile(foreign, 'utf8')).toBe('foreign');
    expect(await readFile(audit, 'utf8')).toContain('"requestId":"second"');
    expect(await readFile(`${audit}.1`, 'utf8')).toContain(
      '"requestId":"测试"',
    );
    expect(await readFile(`${audit}.1.foreign`, 'utf8')).toBe('foreign');
  });

  it('refuses a symlinked audits directory', async () => {
    const daemonDir = join(directory, 'daemon');
    const runDir = join(daemonDir, 'runs', 'run-abc');
    const outside = join(directory, 'outside');
    await mkdir(runDir, { recursive: true });
    await mkdir(outside, { recursive: true });
    await symlink(outside, join(daemonDir, 'audits'));
    const sink = createAccessAuditSink(join(runDir, 'daemon.log'));
    sink.write(record);
    await sink.close();
    expect(sink.getStatus().droppedRecords).toBe(1);
    expect(sink.getStatus().health).toBe('degraded');
    expect(await readdir(outside)).toEqual([]);
  });
});
