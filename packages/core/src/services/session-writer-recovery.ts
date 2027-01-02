/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import {
  parseMessageGroupTranscript,
  readDeletedTelemetryIds,
} from '../utils/message-group-deletion.js';
import { acquireSessionArchiveWriteLock } from './session-archive-write-fence.js';
import {
  getSessionWriterLockPath,
  inspectLegacyDeletionSeal,
  SessionTranscriptChangedError,
  SessionWriterConflictError,
} from './session-writer-lease.js';

// Recovery validates the entire parent graph in memory. Larger files need
// operator inspection rather than risking an OOM while holding the claim.
const MAX_RECOVERY_BYTES = 64 * 1024 * 1024;
const MAX_LOCK_BYTES = 64 * 1024;

interface RecoveryTarget {
  runtimeBaseDir: string;
  transcriptPath: string;
  sessionId: string;
}

async function readRegularFile(base: string, file: string, limit: number) {
  const stat = await fs.lstat(file, { bigint: true });
  const expected = path.resolve(
    await fs.realpath(base),
    path.relative(base, file),
  );
  if (
    !stat.isFile() ||
    stat.size > limit ||
    (await fs.realpath(file)) !== expected
  ) {
    throw new Error(
      'Recovery requires a regular file within the runtime directory and size limit.',
    );
  }
  const data = await fs.readFile(file);
  if (BigInt(data.length) !== stat.size)
    throw new SessionTranscriptChangedError();
  return { stat, data };
}

export async function recoverLegacySessionWriter(
  target: RecoveryTarget,
  approval?: { writersStopped: true; acceptAppend: string },
) {
  const { runtimeBaseDir, transcriptPath, sessionId } = target;
  const lock = getSessionWriterLockPath(runtimeBaseDir, sessionId);
  const claim = `${lock}.claim`;
  if (
    await fs.lstat(claim).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
      return undefined;
    })
  )
    throw new SessionWriterConflictError();
  const original = await readRegularFile(runtimeBaseDir, lock, MAX_LOCK_BYTES);
  const proof = await inspectLegacyDeletionSeal(
    original.data.toString(),
    sessionId,
    runtimeBaseDir,
    transcriptPath,
  );
  const transcript = await readRegularFile(
    runtimeBaseDir,
    transcriptPath,
    MAX_RECOVERY_BYTES,
  );
  const bytes = transcript.data;
  const prefix = bytes.subarray(0, proof.byte_length);
  if (
    prefix.length === 0 ||
    prefix.length >= bytes.length ||
    prefix.at(-1) !== 10 ||
    createHash('sha256').update(prefix).digest('hex') !== proof.sha256
  ) {
    throw new SessionTranscriptChangedError();
  }
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const records = parseMessageGroupTranscript(decoder.decode(bytes));
  const sealedRows = decoder.decode(prefix).split('\n').filter(Boolean).length;
  // The owner may have continued chatting before it sealed. Only markers
  // inside the certified prefix can identify a previous deletion.
  const hasDeletion = records
    .slice(0, sealedRows)
    .some(
      (record) =>
        readDeletedTelemetryIds(record, 'deletedTelemetryPromptIds')?.length,
    );
  if (
    !hasDeletion ||
    records.some((record) => record.sessionId !== sessionId) ||
    !records.slice(sealedRows).some((record) => record.type === 'user')
  ) {
    throw new SessionTranscriptChangedError();
  }
  const digest = createHash('sha256')
    .update(original.data)
    .update(bytes)
    .digest('hex');
  const preview = {
    transcriptPath,
    sealedBytes: prefix.length,
    appendedRecords: records.length - sealedRows,
    digest,
  };
  if (!approval) return { ...preview, backup: undefined };
  if (!approval.writersStopped || approval.acceptAppend !== digest)
    throw new SessionTranscriptChangedError();

  // Same order as maintenance. A concurrent takeover cannot publish under
  // our claim, and a legacy recorder must pass the archive lock.
  const handle = await fs.open(claim, 'wx', 0o600);
  try {
    const guard = await acquireSessionArchiveWriteLock(transcriptPath);
    try {
      const backup = await fs.mkdtemp(
        path.join(path.dirname(lock), 'recovery-'),
      );
      await fs.writeFile(
        path.join(backup, path.basename(transcriptPath)),
        bytes,
        { flag: 'wx', mode: 0o600, flush: true },
      );
      const sameFile = async (
        file: string,
        expected: { dev: bigint; ino: bigint },
      ) => {
        const current = await fs.lstat(file, { bigint: true });
        if (current.dev !== expected.dev || current.ino !== expected.ino)
          throw new SessionWriterConflictError();
      };
      await sameFile(transcriptPath, transcript.stat);
      if (
        !(await fs.readFile(transcriptPath)).equals(bytes) ||
        !(await fs.readFile(lock)).equals(original.data)
      )
        throw new SessionTranscriptChangedError();
      await sameFile(lock, original.stat);
      await sameFile(claim, await handle.stat({ bigint: true }));
      guard.assertHeld();
      await fs.rename(lock, path.join(backup, path.basename(lock)));
      return { ...preview, backup };
    } finally {
      await guard.release();
    }
  } finally {
    try {
      const own = await handle.stat({ bigint: true });
      const current = await fs.lstat(claim, { bigint: true });
      if (current.dev === own.dev && current.ino === own.ino)
        await fs.unlink(claim);
    } finally {
      await handle.close();
    }
  }
}
