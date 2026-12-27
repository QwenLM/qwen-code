/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  getSessionWriterLockPath,
  SessionWriterLease,
} from './session-writer-lease.js';
import { recoverLegacySessionWriter } from './session-writer-recovery.js';

describe('offline recovery after an old Desktop appended past a deletion seal', () => {
  const sessionId = '550e8400-e29b-41d4-a716-446655440000';
  let target: {
    runtimeBaseDir: string;
    sessionId: string;
    transcriptPath: string;
  };
  let lock: string;
  let seal: string;
  const base = {
    sessionId,
    timestamp: '2026-10-15T00:00:00Z',
    cwd: '/project',
    version: '1',
  };
  const prefix =
    JSON.stringify({
      ...base,
      uuid: 'anchor',
      parentUuid: null,
      type: 'system',
      deletedTelemetryPromptIds: ['deleted'],
    }) + '\n';
  const append =
    JSON.stringify({
      ...base,
      uuid: 'continued',
      parentUuid: 'anchor',
      type: 'user',
      message: { role: 'user', parts: [{ text: 'continued' }] },
    }) + '\n';
  const preview = () => recoverLegacySessionWriter(target);
  const apply = (digest: string) =>
    recoverLegacySessionWriter(target, {
      writersStopped: true,
      acceptAppend: digest,
    });

  beforeEach(async () => {
    const runtimeBaseDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'writer-recovery-'),
    );
    const transcriptPath = path.join(runtimeBaseDir, sessionId + '.jsonl');
    target = { runtimeBaseDir, transcriptPath, sessionId };
    lock = getSessionWriterLockPath(runtimeBaseDir, sessionId);
    await fs.writeFile(transcriptPath, prefix);
    const lease = await SessionWriterLease.acquire({
      ...target,
      processKind: 'acp',
      qwenVersion: 'test',
    });
    await lease.sealForHandoff();
    const record = JSON.parse(await fs.readFile(lock, 'utf8'));
    seal = JSON.stringify({ ...record, pid: 2147483646 });
    await fs.writeFile(lock, seal);
    await fs.appendFile(transcriptPath, append);
  });
  afterEach(async () =>
    fs.rm(target.runtimeBaseDir, { recursive: true, force: true }),
  );

  it('previews without mutation, saves both files, and restores access to the exact history', async () => {
    const { digest, appendedRecords } = await preview();
    expect(appendedRecords).toBe(1);
    expect(await fs.readFile(lock, 'utf8')).toBe(seal);
    const { backup } = await apply(digest);
    if (!backup) throw new Error('Missing backup');
    expect(
      await fs.readFile(path.join(backup, path.basename(lock)), 'utf8'),
    ).toBe(seal);
    expect(
      await fs.readFile(
        path.join(backup, path.basename(target.transcriptPath)),
        'utf8',
      ),
    ).toBe(prefix + append);
    expect(await fs.readFile(target.transcriptPath, 'utf8')).toBe(
      prefix + append,
    );
    const lease = await SessionWriterLease.acquire({
      ...target,
      processKind: 'acp',
      qwenVersion: 'test',
    });
    await lease.release();
  });
  it('allows intervening records inside the certified prefix', async () => {
    const beforeQuit = prefix + append;
    const afterQuit = append
      .replace('continued', 'later')
      .replace('anchor', 'continued');
    const record = JSON.parse(seal);
    record.transcript.byte_length = Buffer.byteLength(beforeQuit);
    record.transcript.sha256 = createHash('sha256')
      .update(beforeQuit)
      .digest('hex');
    await fs.writeFile(lock, JSON.stringify(record));
    await fs.writeFile(target.transcriptPath, beforeQuit + afterQuit);
    expect(await preview()).toMatchObject({ appendedRecords: 1 });
  });
  it.each([
    'live',
    'managed',
    'foreign',
    'active',
    'other path',
    'claim',
    'wrong session',
    'malformed',
    'no deletion',
    'changed prefix',
    'torn tail',
    'foreign append',
    'invalid parent',
    'unchanged',
  ])('keeps the fence for %s', async (kind) => {
    const record = JSON.parse(seal);
    switch (kind) {
      case 'live':
        record.pid = process.pid;
        break;
      case 'managed':
        Object.assign(record, {
          schema_version: 3,
          format_version: 1,
          last_commit_sequence: 0,
          committed_prefix_hash: '0'.repeat(64),
        });
        break;
      case 'foreign':
        record.hostname += '-other';
        break;
      case 'active':
        record.state = 'active';
        break;
      case 'other path':
        record.transcript.relative_path += '-other';
        break;
      case 'wrong session':
        record.session_id = 'other';
        break;
      case 'claim':
        await fs.writeFile(lock + '.claim', 'busy');
        break;
      case 'unchanged':
        await fs.writeFile(target.transcriptPath, prefix);
        break;
      case 'changed prefix':
        await fs.writeFile(
          target.transcriptPath,
          prefix.replace('deleted', 'corrupt') + append,
        );
        break;
      case 'torn tail':
        await fs.appendFile(target.transcriptPath, '{');
        break;
      case 'foreign append':
        await fs.writeFile(
          target.transcriptPath,
          prefix + append.replace(sessionId, 'other'),
        );
        break;
      case 'invalid parent':
        await fs.writeFile(
          target.transcriptPath,
          prefix + append.replace('anchor', 'missing'),
        );
        break;
      case 'no deletion': {
        const changed = prefix.replace('deletedTelemetryPromptIds', 'other');
        await fs.writeFile(target.transcriptPath, changed + append);
        record.transcript.byte_length = Buffer.byteLength(changed);
        record.transcript.sha256 = createHash('sha256')
          .update(changed)
          .digest('hex');
        break;
      }
      default:
        break;
    }
    const raw = kind === 'malformed' ? '{' : JSON.stringify(record);
    await fs.writeFile(lock, raw);
    await expect(preview()).rejects.toThrow();
    expect(await fs.readFile(lock, 'utf8')).toBe(raw);
  });
  it('rejects a stale review of either file', async () => {
    const { digest } = await preview();
    await fs.writeFile(
      target.transcriptPath,
      prefix + append.replace('continued', 'updated'),
    );
    await expect(apply(digest)).rejects.toThrow();
    await fs.writeFile(target.transcriptPath, prefix + append);
    await fs.writeFile(lock, seal + ' ');
    await expect(apply(digest)).rejects.toThrow();
    expect(await fs.readFile(lock, 'utf8')).toBe(seal + ' ');
  });
});
