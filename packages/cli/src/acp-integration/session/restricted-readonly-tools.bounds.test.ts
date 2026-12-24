/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, onTestFinished, vi } from 'vitest';

const enumerated = vi.hoisted(() => ({ entries: 0 }));
const failRead = vi.hoisted(() => ({
  afterByPath: new Map<string, number>(),
}));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    opendirSync: (...args: Parameters<typeof actual.opendirSync>) => {
      const dir = actual.opendirSync(...args);
      const readSync = dir.readSync.bind(dir);
      const failAfter = failRead.afterByPath.get(String(args[0]));
      let reads = 0;
      dir.readSync = () => {
        if (failAfter !== undefined && reads >= failAfter) {
          throw Object.assign(new Error('EIO: i/o error, read'), {
            code: 'EIO',
          });
        }
        const entry = readSync();
        reads++;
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
  it('pins the documented tool, loop, and search ceilings', () => {
    expect(RESTRICTED_READONLY_LIMITS).toMatchObject({
      maxIterations: 6,
      maxToolCallsPerStep: 8,
      maxFileBytes: 65_536,
      maxTotalToolResultBytes: 262_144,
      maxDirEntries: 200,
      maxDirScanEntries: 1_000,
      maxWalkEntries: 5_000,
      maxWalkDepth: 16,
      maxGlobMatches: 200,
      maxGrepMatches: 100,
      maxGrepLineChars: 500,
      maxPatternLength: 256,
    });
  });

  it('finds a target at exactly 4,999 entries and conservatively drops the budget-final directory at 5,000', () => {
    const root = mkdtempSync(join(tmpdir(), 'ro-budget-edge-'));
    onTestFinished(() => rmSync(root, { recursive: true, force: true }));
    for (const name of ['a', 'b', 'c', 'd']) {
      const dir = join(root, name);
      mkdirSync(dir);
      for (let i = 0; i < 1000; i++) {
        writeFileSync(join(dir, `f${i}.txt`), 'x\n');
      }
    }
    const e = join(root, 'e');
    mkdirSync(e);
    writeFileSync(join(e, 'marker.txt'), 'BUDGET_EDGE_MARKER\n');
    for (let i = 0; i < 993; i++) {
      writeFileSync(join(e, `g${i}.txt`), 'x\n');
    }
    // 5 root directory entries + 4 * 1,000 + 994 = 4,999 enumerated entries.
    const globUnder = JSON.parse(
      executeRestrictedReadOnlyTool(root, 'glob', {
        pattern: '**/marker.txt',
      }),
    );
    expect(globUnder.files).toEqual(['e/marker.txt']);
    expect(globUnder.truncated).toBe(false);
    const grepUnder = JSON.parse(
      executeRestrictedReadOnlyTool(root, 'grep_search', {
        pattern: 'BUDGET_EDGE_MARKER',
      }),
    );
    expect(grepUnder.matches).toHaveLength(1);
    expect(grepUnder.truncated).toBe(false);

    writeFileSync(join(e, 'overflow.txt'), 'x\n');
    // 5 root directory entries + 4 * 1,000 + 995 = 5,000 enumerated entries:
    // the final directory cannot be confirmed complete within budget and is dropped whole.
    const globAtCap = JSON.parse(
      executeRestrictedReadOnlyTool(root, 'glob', {
        pattern: '**/marker.txt',
      }),
    );
    expect(globAtCap.files).toEqual([]);
    expect(globAtCap.truncated).toBe(true);
    const grepAtCap = JSON.parse(
      executeRestrictedReadOnlyTool(root, 'grep_search', {
        pattern: 'BUDGET_EDGE_MARKER',
      }),
    );
    expect(grepAtCap.matches).toEqual([]);
    expect(grepAtCap.truncated).toBe(true);
  });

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

  it('charges partially enumerated directories on mid-scan failure against the walk budget', () => {
    const root = mkdtempSync(join(tmpdir(), 'ro-midread-fail-'));
    onTestFinished(() => {
      failRead.afterByPath.clear();
      rmSync(root, { recursive: true, force: true });
    });
    const canonicalRoot = realpathSync(root);
    const sizes = { a: 500, b: 1000, c: 1000, d: 1000, e: 1000, f: 600 };
    for (const [name, count] of Object.entries(sizes)) {
      const dir = join(root, name);
      mkdirSync(dir);
      for (let i = 0; i < count; i++) {
        const marker = name === 'f' && i === 0;
        writeFileSync(
          join(dir, marker ? 'marker.txt' : `f${i}.txt`),
          marker ? 'MID_READ_FAIL_MARKER\n' : 'x\n',
        );
      }
    }
    failRead.afterByPath.set(join(canonicalRoot, 'a'), 500);

    enumerated.entries = 0;
    const globFailed = JSON.parse(
      executeRestrictedReadOnlyTool(root, 'glob', {
        pattern: '**/marker.txt',
      }),
    );
    expect(globFailed.files).toEqual([]);
    expect(globFailed.truncated).toBe(true);
    expect(enumerated.entries).toBeLessThanOrEqual(
      RESTRICTED_READONLY_LIMITS.maxWalkEntries,
    );

    enumerated.entries = 0;
    const grepFailed = JSON.parse(
      executeRestrictedReadOnlyTool(root, 'grep_search', {
        pattern: 'MID_READ_FAIL_MARKER',
      }),
    );
    expect(grepFailed.matches).toEqual([]);
    expect(grepFailed.truncated).toBe(true);
    expect(enumerated.entries).toBeLessThanOrEqual(
      RESTRICTED_READONLY_LIMITS.maxWalkEntries,
    );

    failRead.afterByPath.clear();
    enumerated.entries = 0;
    const globControl = JSON.parse(
      executeRestrictedReadOnlyTool(root, 'glob', {
        pattern: '**/marker.txt',
      }),
    );
    expect(globControl.files).toEqual([]);
    expect(globControl.truncated).toBe(true);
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
