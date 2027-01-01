/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawnSync } from 'node:child_process';
import { lstatSync } from 'node:fs';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  encodeManagedRecoveryHandoff,
  parseManagedRecoveryHandoff,
  rollbackManagedAdoptionMarker,
  type ManagedAdoptionMarkerRollback,
} from './managed-local-recovery.js';

describe('Managed recovery handoff', () => {
  const stamp = 'a'.repeat(64);
  const marker = {
    path: '/home/user/.qwen/managed-runtime/0.34.0/darwin-arm64/.adopted-runtime',
    content: '/opt/runtime-b',
    previousContent: '/opt/runtime-a',
  } satisfies ManagedAdoptionMarkerRollback;

  it('keeps legacy stamps and round-trips marker rollback metadata', () => {
    expect(parseManagedRecoveryHandoff(stamp)).toEqual({ stamp });
    expect(encodeManagedRecoveryHandoff({ stamp })).toBe(stamp);
    const encoded = encodeManagedRecoveryHandoff({
      stamp,
      adoptionMarker: marker,
    });
    expect(encoded).not.toBe(stamp);
    expect(parseManagedRecoveryHandoff(encoded)).toEqual({
      stamp,
      adoptionMarker: marker,
    });
  });

  it.each([
    '',
    'not-hex',
    '{',
    '{}',
    JSON.stringify({ stamp: 'a'.repeat(63) }),
    JSON.stringify({ stamp, adoptionMarker: 'bad' }),
    JSON.stringify({
      stamp,
      adoptionMarker: {
        path: 'relative',
        content: '/a',
        previousContent: null,
      },
    }),
    JSON.stringify({
      stamp,
      adoptionMarker: {
        path: '/a',
        content: 'relative',
        previousContent: null,
      },
    }),
    JSON.stringify({
      stamp,
      adoptionMarker: {
        path: '/a',
        content: '/b',
        previousContent: 'relative',
      },
    }),
  ])('rejects malformed handoff %j', (value) => {
    expect(() => parseManagedRecoveryHandoff(value)).toThrow(
      'Invalid Managed recovery context',
    );
  });
});

describe.skipIf(process.platform === 'win32')(
  'Managed adoption marker rollback',
  () => {
    let root: string;

    beforeEach(async () => {
      root = await mkdtemp(path.join(os.tmpdir(), 'managed-marker-'));
    });

    afterEach(async () => {
      await rm(root, { recursive: true, force: true });
    });

    it('removes a newly created marker and restores a previous binding', async () => {
      const marker = path.join(root, '.adopted-runtime');
      await writeFile(marker, '/opt/runtime-b', { mode: 0o600 });
      rollbackManagedAdoptionMarker({
        path: marker,
        content: '/opt/runtime-b',
        previousContent: null,
      });
      await expect(readFile(marker)).rejects.toMatchObject({ code: 'ENOENT' });

      await writeFile(marker, '/opt/runtime-b', { mode: 0o600 });
      rollbackManagedAdoptionMarker({
        path: marker,
        content: '/opt/runtime-b',
        previousContent: '/opt/runtime-a',
      });
      expect(await readFile(marker, 'utf8')).toBe('/opt/runtime-a');
    });

    it('refuses to overwrite a changed marker or restore a missing binding', async () => {
      const marker = path.join(root, '.adopted-runtime');
      await writeFile(marker, '/opt/other', { mode: 0o600 });
      expect(() =>
        rollbackManagedAdoptionMarker({
          path: marker,
          content: '/opt/runtime-b',
          previousContent: null,
        }),
      ).toThrow('changed before rollback');
      await chmod(marker, 0o644);
      expect(() =>
        rollbackManagedAdoptionMarker({
          path: marker,
          content: '/opt/other',
          previousContent: null,
        }),
      ).toThrow('changed before rollback');
      await rm(marker);
      expect(() =>
        rollbackManagedAdoptionMarker({
          path: marker,
          content: '/opt/runtime-b',
          previousContent: '/opt/runtime-a',
        }),
      ).toThrow('missing before rollback');
    });

    it('reclaims a stale marker lock left by a dead process', async () => {
      const marker = path.join(root, '.adopted-runtime');
      await writeFile(marker, '/opt/runtime-b', { mode: 0o600 });
      const child = spawnSync(process.execPath, ['-e', 'process.exit(0)']);
      const lock = path.join(root, '.adopted-runtime.lock');
      await writeFile(lock, `${child.pid}:0:stale-token`, { mode: 0o600 });
      expect(() =>
        rollbackManagedAdoptionMarker({
          path: marker,
          content: '/opt/runtime-b',
          previousContent: null,
        }),
      ).not.toThrow();
      expect(() => lstatSync(marker)).toThrow();
      expect(() => lstatSync(lock)).toThrow();
    });

    it('refuses rollback while the marker lock is held', async () => {
      const marker = path.join(root, '.adopted-runtime');
      await writeFile(marker, '/opt/runtime-b', { mode: 0o600 });
      const lock = path.join(root, '.adopted-runtime.lock');
      await writeFile(lock, String(process.pid), { mode: 0o600 });
      try {
        expect(() =>
          rollbackManagedAdoptionMarker({
            path: marker,
            content: '/opt/runtime-b',
            previousContent: null,
          }),
        ).toThrow('busy');
        expect(await readFile(marker, 'utf8')).toBe('/opt/runtime-b');
      } finally {
        await rm(lock, { force: true });
      }
    });
  },
);
