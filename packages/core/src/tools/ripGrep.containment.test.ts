/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Config } from '../config/config.js';
import { createMockWorkspaceContext } from '../test-utils/mockWorkspaceContext.js';
import { DEFAULT_FILE_FILTERING_OPTIONS } from '../utils/file-filtering-options.js';
import { _resetRipGrepCachesForTest, RipGrepTool } from './ripGrep.js';

describe('RipGrepTool containmentRoot (real ripgrep)', () => {
  let rootParent: string;
  let workspaceDir: string;
  let outsideDir: string;
  const signal = new AbortController().signal;

  const makeConfig = (targetDir: string, extra: Record<string, unknown> = {}) =>
    ({
      getTargetDir: () => targetDir,
      getWorkspaceContext: () => createMockWorkspaceContext(targetDir),
      getWorkingDir: () => targetDir,
      getDebugMode: () => false,
      getUseBuiltinRipgrep: () => true,
      getUsageStatisticsEnabled: () => false,
      getTruncateToolOutputThreshold: () => 25_000,
      getTruncateToolOutputLines: () => 1_000,
      getFileReadCacheDisabled: () => true,
      getFileFilteringOptions: () => ({ ...DEFAULT_FILE_FILTERING_OPTIONS }),
      ...extra,
    }) as unknown as Config;

  const makeContainedTool = (
    options: ConstructorParameters<typeof RipGrepTool>[1] = {},
    config = makeConfig(workspaceDir),
  ) =>
    new RipGrepTool(config, {
      containmentRoot: workspaceDir,
      executionTimeoutMs: 10_000,
      maxBufferBytes: 4 * 1024 * 1024,
      defaultMaxMatches: 200,
      maxMatchesLimit: 500,
      maxFileSizeBytes: 2 * 1024 * 1024,
      maxColumns: 500,
      maxOutputChars: 25_000,
      maxOutputBytes: 32_768,
      threads: 2,
      ...options,
    });

  beforeEach(async () => {
    _resetRipGrepCachesForTest();
    rootParent = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), 'ripgrep-containment-')),
    );
    workspaceDir = path.join(rootParent, 'workspace');
    outsideDir = path.join(rootParent, 'outside');
    await fs.mkdir(workspaceDir, { recursive: true });
    await fs.mkdir(outsideDir, { recursive: true });
    await fs.writeFile(
      path.join(workspaceDir, 'inside.ts'),
      'export const INSIDE_TOKEN = "NEEDLE";\n',
    );
    await fs.writeFile(
      path.join(outsideDir, 'secret.txt'),
      'OUTSIDE_SECRET_NEEDLE\n',
    );
  });

  afterEach(async () => {
    await fs.rm(rootParent, { recursive: true, force: true });
  });

  it('blocks ../ traversal and absolute external paths without leaking host paths', () => {
    const tool = makeContainedTool();
    for (const badPath of ['../outside', '../outside/secret.txt', outsideDir]) {
      expect(() => tool.build({ pattern: 'NEEDLE', path: badPath })).toThrow(
        /not within the Session working directory/,
      );
    }
  });

  it.skipIf(process.platform === 'win32')(
    'blocks explicit symlink file, dangling outward symlink, and does not follow directory symlinks',
    async () => {
      await fs.symlink(
        path.join(outsideDir, 'secret.txt'),
        path.join(workspaceDir, 'link-secret.txt'),
      );
      await fs.symlink(
        path.join(outsideDir, 'does-not-exist.txt'),
        path.join(workspaceDir, 'dangling-outside.txt'),
      );
      await fs.symlink(outsideDir, path.join(workspaceDir, 'link-dir'));

      const tool = makeContainedTool();
      // Explicit symlink file (rg <symlink> would follow it without containment).
      expect(() =>
        tool.build({ pattern: 'OUTSIDE_SECRET', path: 'link-secret.txt' }),
      ).toThrow(/not within the Session working directory/);
      // Dangling symlink pointing outside must fail as escape, not ENOENT.
      expect(() =>
        tool.build({ pattern: 'OUTSIDE_SECRET', path: 'dangling-outside.txt' }),
      ).toThrow(/not within the Session working directory/);
      // Directory scan must not follow outward symlinks (--follow is never passed).
      const res = await tool.build({ pattern: 'NEEDLE' }).execute(signal);
      expect(res.error).toBeUndefined();
      expect(String(res.llmContent)).toContain('inside.ts');
      expect(String(res.llmContent)).not.toContain('OUTSIDE_SECRET');
      expect(String(res.llmContent)).not.toContain(workspaceDir);
      expect(res.collectedFilePaths).toEqual([
        path.join(workspaceDir, 'inside.ts'),
      ]);
    },
  );

  it('searches leading-dash paths safely via -- without option injection', async () => {
    const dashDir = path.join(workspaceDir, '-follow');
    await fs.mkdir(dashDir, { recursive: true });
    await fs.writeFile(
      path.join(dashDir, 'hit.ts'),
      'const DASH_MARKER = 1;\n',
    );
    if (process.platform !== 'win32') {
      await fs.symlink(
        path.join(outsideDir, 'secret.txt'),
        path.join(dashDir, 'escape.txt'),
      );
    }

    const tool = makeContainedTool();
    const res = await tool
      .build({ pattern: 'DASH_MARKER|OUTSIDE_SECRET', path: '-follow' })
      .execute(signal);

    expect(res.error).toBeUndefined();
    const body = String(res.llmContent).split('\n---\n')[1] ?? '';
    expect(body).toContain('-follow/hit.ts:1:');
    expect(body).not.toContain('OUTSIDE_SECRET');
    expect(body).not.toContain('escape.txt');
  });

  it.skipIf(process.platform === 'win32')(
    'blocks .qwenignore symlinks (live and dangling) pointing outside root identically',
    async () => {
      const tool = makeContainedTool();

      await fs.symlink(
        path.join(outsideDir, 'secret.txt'),
        path.join(workspaceDir, '.qwenignore'),
      );
      const liveRes = await tool.build({ pattern: 'NEEDLE' }).execute(signal);
      expect(liveRes.error?.message).toBe(
        'Grep ignore file must stay within the Session working directory.',
      );

      await fs.unlink(path.join(workspaceDir, '.qwenignore'));
      await fs.symlink(
        path.join(outsideDir, 'missing-ignore'),
        path.join(workspaceDir, '.qwenignore'),
      );
      const danglingRes = await tool
        .build({ pattern: 'NEEDLE' })
        .execute(signal);
      expect(danglingRes.error?.message).toBe(liveRes.error?.message);
    },
  );

  it('applies excludeGlobs after user glob and strips concurrent sibling hits before counting', async () => {
    await fs.mkdir(path.join(workspaceDir, 'sibling'), { recursive: true });
    await fs.mkdir(path.join(workspaceDir, 'nested', 'sibling'), {
      recursive: true,
    });
    await fs.mkdir(path.join(workspaceDir, 'race-sibling'), {
      recursive: true,
    });
    await fs.writeFile(
      path.join(workspaceDir, 'sibling', 'a.ts'),
      'SIBLING_NEEDLE\n',
    );
    await fs.writeFile(
      path.join(workspaceDir, 'nested', 'sibling', 'keep.ts'),
      'KEEP_NEEDLE\n',
    );
    const raceFile = path.join(workspaceDir, 'race-sibling', 'b.ts');
    await fs.writeFile(raceFile, 'RACE_NEEDLE\nRACE_NEEDLE\n');

    const tool = makeContainedTool();

    // Pre-exclusion wins over user glob (even glob targeting sibling) without hiding nested/sibling.
    const preExcluded = await tool
      .build(
        { pattern: 'NEEDLE', glob: '*.ts' },
        { excludeGlobs: ['!/sibling/**', '!/sibling'] },
      )
      .execute(signal);
    expect(String(preExcluded.llmContent)).toContain('nested/sibling/keep.ts');
    expect(String(preExcluded.llmContent)).not.toContain('SIBLING_NEEDLE');

    // Race-sibling only matches -> stripped before totalMatches so output matches true zero-match.
    const raceOnly = await tool
      .build(
        { pattern: 'RACE_NEEDLE' },
        { isExcludedPath: async (p) => p.startsWith(path.dirname(raceFile)) },
      )
      .execute(signal);
    const trueMiss = await tool
      .build({ pattern: 'RACE_NEEDLE_NEVER_PRESENT' })
      .execute(signal);
    expect(raceOnly.returnDisplay).toBe(trueMiss.returnDisplay);
    expect(String(raceOnly.llmContent)).toContain('No matches found');
    expect(raceOnly.collectedFilePaths).toEqual([]);

    // Mixed own + race-sibling -> totalMatches counts only own hits.
    const mixed = await tool
      .build(
        { pattern: 'INSIDE_TOKEN|RACE_NEEDLE' },
        { isExcludedPath: async (p) => p.startsWith(path.dirname(raceFile)) },
      )
      .execute(signal);
    expect(mixed.returnDisplay).toBe('Found 1 match');
    expect(String(mixed.llmContent)).toContain('Found 1 match');
    const mixedBody = String(mixed.llmContent).split('\n---\n')[1] ?? '';
    expect(mixedBody).not.toContain('RACE_NEEDLE');
    expect(mixedBody).not.toContain('race-sibling');
  });

  it('keeps Git and Qwen ignore rules when narrowing a search with a glob', async () => {
    await fs.mkdir(path.join(workspaceDir, '.git'));
    await fs.mkdir(path.join(workspaceDir, 'src'));
    await fs.writeFile(path.join(workspaceDir, '.gitignore'), 'generated.ts\n');
    await fs.writeFile(path.join(workspaceDir, 'src/.gitignore'), 'temp.ts\n');
    await fs.writeFile(path.join(workspaceDir, '.qwenignore'), 'other.ts\n');
    for (const file of [
      'keep.ts',
      'generated.ts',
      'temp.ts',
      'other.ts',
      'x.js',
    ]) {
      await fs.writeFile(path.join(workspaceDir, 'src', file), 'FILTER_ME\n');
    }
    const tool = makeContainedTool();
    for (const glob of ['*.ts', 'src/*.ts', '**/*.{ts,tsx}']) {
      const result = await tool
        .build({ pattern: 'FILTER_ME', glob })
        .execute(signal);
      expect(result.returnDisplay).toBe('Found 1 match');
      expect(result.collectedFilePaths).toEqual([
        path.join(workspaceDir, 'src/keep.ts'),
      ]);
    }
  });

  it('caps the full response and preserves Unicode at the column boundary', async () => {
    const content = 'MATCH' + 'x'.repeat(494) + '😀\n';
    await fs.writeFile(path.join(workspaceDir, 'a.txt'), content.repeat(60));
    const result = await makeContainedTool()
      .build({ pattern: 'MATCH' })
      .execute(signal);
    const output = String(result.llmContent);
    expect(output).toContain('a.txt:1:MATCH');
    expect(output).toContain('lines truncated');
    expect(output.length).toBeLessThanOrEqual(25_000);
    expect(Buffer.from(output).toString()).toBe(output);
    expect(output).not.toContain('\uFFFD');
  });

  it('keeps every match when the full response exactly fits both budgets', async () => {
    await fs.writeFile(path.join(workspaceDir, 'a'), '猫\n猫\n');
    const input = { pattern: '猫' };
    const full = await makeContainedTool().build(input).execute(signal);
    expect(full.returnDisplay).toBe('Found 2 matches');
    const text = String(full.llmContent);
    const exact = await makeContainedTool({
      maxOutputChars: text.length,
      maxOutputBytes: Buffer.byteLength(text),
    })
      .build(input)
      .execute(signal);
    expect(exact.llmContent).toBe(text);
    expect(exact.truncatedByProducer).toBeUndefined();
  });

  it('enforces maxMatchesLimit, defaultMaxMatches, maxOutputChars, maxOutputBytes (UTF-8), maxFileSize, and maxColumns', async () => {
    const tool = makeContainedTool({
      defaultMaxMatches: 3,
      maxMatchesLimit: 5,
      maxOutputChars: 25_000,
      maxOutputBytes: 420,
      maxFileSizeBytes: 1024,
      maxColumns: 40,
    });

    expect(() => tool.build({ pattern: 'x', limit: 6 })).toThrow(
      'limit must be at most 5',
    );

    // Oversized file skipped by --max-filesize 1K.
    await fs.writeFile(
      path.join(workspaceDir, 'huge.txt'),
      `HUGE_FILE_TOKEN\n${'a'.repeat(2048)}\n`,
    );
    const hugeRes = await tool
      .build({ pattern: 'HUGE_FILE_TOKEN' })
      .execute(signal);
    expect(hugeRes.returnDisplay).toBe('No matches found');
    const explicit = await tool
      .build({ pattern: 'HUGE_FILE_TOKEN', path: 'huge.txt' })
      .execute(signal);
    expect(explicit.returnDisplay).toBe('No matches found');
    expect(explicit.collectedFilePaths).toEqual([]);

    // Long line capped by --max-columns 40 (and JSON line formatting).
    await fs.writeFile(
      path.join(workspaceDir, 'wide.txt'),
      `${'x'.repeat(100)}WIDE_TOKEN${'y'.repeat(100)}\n`,
    );
    const wideRes = await tool.build({ pattern: 'WIDE_TOKEN' }).execute(signal);
    expect(String(wideRes.llmContent)).toContain(
      `wide.txt:1:${'x'.repeat(40)}...`,
    );
    expect(String(wideRes.llmContent)).not.toContain('x'.repeat(100));

    // Multi-byte UTF-8 matches capped strictly under maxOutputBytes and defaultMaxMatches.
    const cjkLines = Array.from(
      { length: 6 },
      (_, i) => `命中_${i}_${'中文内容测试'.repeat(3)}`,
    ).join('\n');
    await fs.writeFile(path.join(workspaceDir, 'cjk.txt'), cjkLines);
    const cjkRes = await tool.build({ pattern: '命中_' }).execute(signal);
    expect(cjkRes.error).toBeUndefined();
    expect(cjkRes.returnDisplay).toContain('Found 6 matches (truncated)');
    expect(
      Buffer.byteLength(String(cjkRes.llmContent), 'utf8'),
    ).toBeLessThanOrEqual(420);

    const byteCappedTool = makeContainedTool({
      defaultMaxMatches: 100,
      maxOutputChars: 25_000,
      maxOutputBytes: 320,
    });
    const byteRes = await byteCappedTool
      .build({ pattern: '命中_' })
      .execute(signal);
    expect(byteRes.error).toBeUndefined();
    expect(byteRes.returnDisplay).toContain('truncated');
    expect(String(byteRes.llmContent)).toContain('cjk.txt:');
    expect(String(byteRes.llmContent)).not.toContain('\uFFFD');
    expect(
      Buffer.byteLength(String(byteRes.llmContent), 'utf8'),
    ).toBeLessThanOrEqual(320);

    // maxOutputChars independently triggers truncation below byte cap.
    const charCappedTool = makeContainedTool({
      defaultMaxMatches: 100,
      maxOutputChars: 60,
      maxOutputBytes: 10_000,
    });
    const charRes = await charCappedTool
      .build({ pattern: '命中_' })
      .execute(signal);
    expect(charRes.error).toBeUndefined();
    expect(charRes.returnDisplay).toContain('truncated');
    expect(String(charRes.llmContent).length).toBeLessThanOrEqual(60);

    // Workspace-internal absolute path is relativized in header too.
    const absInWsRes = await tool
      .build({
        pattern: 'INSIDE_TOKEN',
        path: path.join(workspaceDir, 'inside.ts'),
      })
      .execute(signal);
    expect(absInWsRes.error).toBeUndefined();
    expect(String(absInWsRes.llmContent)).toContain('in path "inside.ts"');
    expect(String(absInWsRes.llmContent)).not.toContain(workspaceDir);

    // Excluded target path is rejected before spawning rg.
    const excludedTarget = await tool
      .build(
        { pattern: 'INSIDE_TOKEN', path: 'inside.ts' },
        { isExcludedPath: async () => true },
      )
      .execute(signal);
    expect(excludedTarget.error?.message).toContain(
      'not within the Session working directory',
    );
  });

  it('aborts cleanly via AbortSignal and leaves default non-contained RipGrepTool unchanged', async () => {
    const controller = new AbortController();
    controller.abort();
    const contained = makeContainedTool();
    const aborted = await contained
      .build({ pattern: 'NEEDLE' })
      .execute(controller.signal);
    expect(aborted.error).toBeDefined();

    // Uncontained default RipGrepTool keeps external path access and omits collectedFilePaths.
    const uncontained = new RipGrepTool(makeConfig(workspaceDir));
    const extRes = await uncontained
      .build({ pattern: 'OUTSIDE_SECRET', path: outsideDir })
      .execute(signal);
    expect(extRes.error).toBeUndefined();
    expect(String(extRes.llmContent)).toContain('OUTSIDE_SECRET_NEEDLE');
    expect(extRes.collectedFilePaths).toBeUndefined();
  });
});
