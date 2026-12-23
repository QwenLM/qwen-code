/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const mocks = vi.hoisted(() => ({
  gitProbe: vi.fn(),
  writeStdoutLine: vi.fn(),
}));

vi.mock('@qwen-code/serve/support/commands/review/lib/git.js', () => ({
  gitProbe: mocks.gitProbe,
}));

vi.mock('@qwen-code/serve/support/utils/stdioHelpers.js', () => ({
  writeStdoutLine: mocks.writeStdoutLine,
}));

import { loadCombined, loadRulesCommand } from './load-rules.js';

describe('loadCombined partial nested-rule scan failures and handler warnings', () => {
  const dirsToClean: string[] = [];

  beforeEach(() => {
    mocks.gitProbe.mockReset();
    mocks.writeStdoutLine.mockReset();
  });

  afterEach(() => {
    for (const d of dirsToClean.splice(0)) {
      rmSync(d, { recursive: true, force: true });
    }
  });

  it('records unread when a later ls-tree batch fails and omits checkout-dir remedy in CLI warning', async () => {
    const paths = Array.from(
      { length: 101 },
      (_, i) => `pkg${String(i).padStart(3, '0')}/file.ts`,
    );
    let lsTreeCalls = 0;
    mocks.gitProbe.mockImplementation((...args: string[]) => {
      if (args.includes('ls-tree')) {
        lsTreeCalls += 1;
        if (lsTreeCalls === 1) {
          return {
            out: '100644 blob deadbeef\tpkg000/AGENTS.md\0',
            status: 0,
            refusal: null,
          };
        }
        return { out: null, status: 128, refusal: null };
      }
      return { out: null, status: 128, refusal: null };
    });

    const res = loadCombined('origin/main', { paths });
    expect(lsTreeCalls).toBe(2);
    expect(res.launchDirRefused).toBe(false);
    expect(res.unread).toEqual([
      'nested AGENTS.md/QWEN.md (partial scan: batch 2 ls-tree exited 128)',
      'pkg000/AGENTS.md',
    ]);

    lsTreeCalls = 0;
    const dir = mkdtempSync(join(tmpdir(), 'load-rules-partial-'));
    dirsToClean.push(dir);
    const handler = loadRulesCommand.handler as (
      argv: unknown,
    ) => Promise<void>;
    await handler({
      base_ref: 'origin/main',
      out: join(dir, 'rules.md'),
      path: paths,
    });
    const output = mocks.writeStdoutLine.mock.calls.map((c) => c[0]).join('\n');
    expect(output).toContain('partial scan: batch 2 ls-tree exited 128');
    expect(output).toContain('INCOMPLETE');
    expect(output).not.toContain('outside the review temp dir');
  });

  it('stays silent when the first batch fails (bad or unknown base ref)', () => {
    mocks.gitProbe.mockReturnValue({ out: null, status: 128, refusal: null });
    const res = loadCombined('origin/main', { paths: ['pkg000/file.ts'] });
    expect(res.unread).toEqual([]);
    expect(res.launchDirRefused).toBe(false);
  });

  it('records unread when batch 1 fails after root rules already proved baseRef valid', () => {
    mocks.gitProbe.mockImplementation((...args: string[]) => {
      if (
        args.includes('show') &&
        args[args.length - 1] === 'origin/main:AGENTS.md'
      ) {
        return {
          out: '## Code Review\n- root rule\n',
          status: 0,
          refusal: null,
        };
      }
      return { out: null, status: 128, refusal: null };
    });
    const res = loadCombined('origin/main', { paths: ['pkg000/file.ts'] });
    expect(res.loaded).toEqual(['AGENTS.md']);
    expect(res.unread).toEqual([
      'nested AGENTS.md/QWEN.md (partial scan: batch 1 ls-tree exited 128)',
    ]);
    expect(res.launchDirRefused).toBe(false);
  });

  it('records unread when ls-tree returns status null (launch-dir refusal vs spawn failure)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'load-rules-null-'));
    dirsToClean.push(dir);
    const handler = loadRulesCommand.handler as (
      argv: unknown,
    ) => Promise<void>;

    // Launch-dir refusal: sets launchDirRefused and includes checkout-dir remedy.
    mocks.gitProbe.mockImplementation((...args: string[]) => {
      if (args.includes('ls-tree')) {
        return { out: null, status: null, refusal: 'launch dir refused' };
      }
      return { out: null, status: 128, refusal: null };
    });
    const refused = loadCombined('origin/main', { paths: ['pkg000/file.ts'] });
    expect(refused.unread).toEqual(['nested AGENTS.md/QWEN.md']);
    expect(refused.launchDirRefused).toBe(true);

    await handler({
      base_ref: 'origin/main',
      out: join(dir, 'refused.md'),
      path: ['pkg000/file.ts'],
    });
    const refusedOut = mocks.writeStdoutLine.mock.calls
      .map((c) => c[0])
      .join('\n');
    expect(refusedOut).toContain('nested AGENTS.md/QWEN.md');
    expect(refusedOut).toContain('outside the review temp dir');

    // Spawn/timeout failure (refusal === null): records batch failure without checkout-dir remedy.
    mocks.writeStdoutLine.mockReset();
    mocks.gitProbe.mockImplementation((...args: string[]) => {
      if (args.includes('ls-tree')) {
        return { out: null, status: null, refusal: null };
      }
      return { out: null, status: 128, refusal: null };
    });
    const spawnFail = loadCombined('origin/main', {
      paths: ['pkg000/file.ts'],
    });
    expect(spawnFail.unread).toEqual([
      'nested AGENTS.md/QWEN.md (batch 1 ls-tree failed to run)',
    ]);
    expect(spawnFail.launchDirRefused).toBe(false);

    await handler({
      base_ref: 'origin/main',
      out: join(dir, 'spawn-fail.md'),
      path: ['pkg000/file.ts'],
    });
    const spawnOut = mocks.writeStdoutLine.mock.calls
      .map((c) => c[0])
      .join('\n');
    expect(spawnOut).toContain('batch 1 ls-tree failed to run');
    expect(spawnOut).not.toContain('outside the review temp dir');
  });

  it('splits ls-tree batches when total candidate chars exceed the Windows-safe budget', () => {
    const batchCharLengths: number[] = [];
    mocks.gitProbe.mockImplementation((...args: string[]) => {
      if (args.includes('ls-tree')) {
        const dashDash = args.indexOf('--');
        const batch = args.slice(dashDash + 1);
        batchCharLengths.push(
          batch.reduce((sum, item) => sum + item.length + 1, 0),
        );
        return { out: '', status: 0, refusal: null };
      }
      return { out: null, status: 128, refusal: null };
    });

    // 80 dirs of ~120 chars each -> 160 candidates (< 200 count limit) but ~21 KB (> 16 KB char cap).
    const pad = 'a'.repeat(110);
    const paths = Array.from(
      { length: 80 },
      (_, i) => `p${String(i).padStart(3, '0')}_${pad}/file.ts`,
    );
    loadCombined('origin/main', { paths });
    expect(batchCharLengths.length).toBeGreaterThan(1);
    for (const len of batchCharLengths) {
      expect(len).toBeLessThanOrEqual(16_000);
    }
  });

  it('emits singular and plural truncation warnings in CLI handler past the 500-directory cap', async () => {
    mocks.gitProbe.mockImplementation((...args: string[]) => {
      if (args.includes('ls-tree')) {
        return { out: '', status: 0, refusal: null };
      }
      return { out: null, status: 128, refusal: null };
    });
    const dir = mkdtempSync(join(tmpdir(), 'load-rules-cap-'));
    dirsToClean.push(dir);
    const handler = loadRulesCommand.handler as (
      argv: unknown,
    ) => Promise<void>;

    const paths501 = Array.from(
      { length: 501 },
      (_, i) => `d${String(i).padStart(3, '0')}/f.ts`,
    );
    await handler({
      base_ref: 'origin/main',
      out: join(dir, 'cap501.md'),
      path: paths501,
    });
    const out501 = mocks.writeStdoutLine.mock.calls.map((c) => c[0]).join('\n');
    expect(out501).toContain(
      'warning: skipped 1 deep ancestor directory past the 500-directory cap',
    );

    mocks.writeStdoutLine.mockReset();
    const paths502 = [...paths501, 'd501/f.ts'];
    await handler({
      base_ref: 'origin/main',
      out: join(dir, 'cap502.md'),
      path: paths502,
    });
    const out502 = mocks.writeStdoutLine.mock.calls.map((c) => c[0]).join('\n');
    expect(out502).toContain(
      'warning: skipped 2 deep ancestor directories past the 500-directory cap',
    );
  });
});
