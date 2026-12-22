/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, onTestFinished, vi } from 'vitest';

const enumerated = vi.hoisted(() => ({ entries: 0 }));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    opendirSync: (...args: Parameters<typeof actual.opendirSync>) => {
      const dir = actual.opendirSync(...args);
      const readSync = dir.readSync.bind(dir);
      dir.readSync = () => {
        const entry = readSync();
        if (entry !== null) enumerated.entries++;
        return entry;
      };
      return dir;
    },
  };
});

import {
  executeRestrictedReadOnlyTool,
  RESTRICTED_READONLY_LIMITS,
} from './restricted-readonly-tools.js';

describe('restricted read-only directory scan bounds', () => {
  it('counts oversized directory scans against the global walk budget', () => {
    const root = mkdtempSync(join(tmpdir(), 'ro-bounds-'));
    onTestFinished(() => rmSync(root, { recursive: true, force: true }));
    for (let dirIndex = 0; dirIndex < 5; dirIndex++) {
      const dir = join(root, `d${dirIndex}`);
      mkdirSync(dir);
      for (
        let fileIndex = 0;
        fileIndex < RESTRICTED_READONLY_LIMITS.maxDirScanEntries + 5;
        fileIndex++
      ) {
        writeFileSync(join(dir, `f${fileIndex}.txt`), 'x\n');
      }
    }

    enumerated.entries = 0;
    const result = JSON.parse(
      executeRestrictedReadOnlyTool(root, 'glob', { pattern: '**/*.txt' }),
    );
    expect(result.files).toEqual([]);
    expect(result.truncated).toBe(true);
    expect(result.skippedLargeDirs).toBe(4);
    expect(enumerated.entries).toBe(RESTRICTED_READONLY_LIMITS.maxWalkEntries);
  });

  it('reads at most one entry past the directory scan cap in list_directory', () => {
    const root = mkdtempSync(join(tmpdir(), 'ro-list-bounds-'));
    onTestFinished(() => rmSync(root, { recursive: true, force: true }));
    const dir = join(root, 'large');
    mkdirSync(dir);
    for (
      let fileIndex = 0;
      fileIndex < RESTRICTED_READONLY_LIMITS.maxDirScanEntries + 5;
      fileIndex++
    ) {
      writeFileSync(join(dir, `f${fileIndex}.txt`), 'x\n');
    }

    enumerated.entries = 0;
    const result = JSON.parse(
      executeRestrictedReadOnlyTool(root, 'list_directory', {
        path: 'large',
      }),
    );
    expect(result.truncated).toBe(true);
    expect(result.entries).toHaveLength(
      RESTRICTED_READONLY_LIMITS.maxDirEntries,
    );
    expect(enumerated.entries).toBe(
      RESTRICTED_READONLY_LIMITS.maxDirScanEntries + 1,
    );
  });
});
