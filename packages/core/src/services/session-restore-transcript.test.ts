/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Readable } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import { Storage } from '../config/storage.js';
import { readSessionRestoreTranscript } from './session-restore-transcript.js';

describe('readSessionRestoreTranscript byte budgets', () => {
  it('accepts input exactly at maxBytes', async () => {
    const root = await mkdtemp(join(tmpdir(), 'session-restore-exact-'));
    const from = vi.spyOn(Readable, 'from');
    try {
      await mkdir(join(root, '.qwen'), { recursive: true });
      const filePath = join(root, 'exact.jsonl');
      const maxBytes = 4096;
      const base = JSON.stringify({ type: 'user', padding: '' }) + '\n';
      const padding = ' '.repeat(maxBytes - Buffer.byteLength(base));
      await writeFile(
        filePath,
        JSON.stringify({ type: 'user', padding }) + '\n',
      );
      const result = await Storage.runWithRuntimeBaseDir(
        join(root, '.qwen'),
        root,
        () => readSessionRestoreTranscript(filePath, { maxBytes }),
      );
      expect(result.records[0]).toEqual({ type: 'user', padding });
      expect(result.sourceReadComplete).toBe(true);
      expect(from).not.toHaveBeenCalled();
    } finally {
      from.mockRestore();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('rejects oversized input before parsing its remainder', async () => {
    const root = await mkdtemp(join(tmpdir(), 'session-restore-large-'));
    const from = vi.spyOn(Readable, 'from');
    try {
      await mkdir(join(root, '.qwen'), { recursive: true });
      const filePath = join(root, 'oversize.jsonl');
      const maxBytes = 4096;
      const records = [
        JSON.stringify({ type: 'user', padding: 'x'.repeat(maxBytes) }),
        'not-a-json-record',
      ];
      await writeFile(filePath, `${records.join('\n')}\n`);
      await expect(
        Storage.runWithRuntimeBaseDir(join(root, '.qwen'), root, () =>
          readSessionRestoreTranscript(filePath, {
            maxBytes,
            throwOnNonEnoentError: false,
          }),
        ),
      ).rejects.toMatchObject({
        name: 'SessionTranscriptTooLargeError',
        sessionId: 'oversize',
        maxBytes,
      });
      expect(from).not.toHaveBeenCalled();
    } finally {
      from.mockRestore();
      await rm(root, { recursive: true, force: true });
    }
  });
});
