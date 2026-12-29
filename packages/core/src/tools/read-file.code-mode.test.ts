/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { stat, utimes } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  getCodeModeResultProjection,
  runWithCodeModeFields,
  runWithToolCallSource,
} from '../code-mode/tool-call-runtime.js';
import { CODE_MODE_MAX_OUTPUT_CHARS } from '../code-mode/protocol.js';
import { memoryFreshnessNote } from '../memory/memoryAge.js';
import { getAutoMemoryRoot } from '../memory/paths.js';
import { makeFakeConfig } from '../test-utils/config.js';
import {
  cleanupTmpDir,
  createTmpDir,
} from '../test-utils/file-system-test-helpers.js';
import { processSingleFileContent } from '../utils/fileUtils.js';
import { ReadFileTool } from './read-file.js';

describe('Code Mode text pages', () => {
  let root: string;

  afterEach(async () => {
    vi.unstubAllEnvs();
    await cleanupTmpDir(root);
  });

  async function reader(
    source: string,
    truncateToolOutputThreshold?: number,
    signatureOnly = false,
  ) {
    root = await createTmpDir({ 'data.json': source });
    return pageReader(
      join(root, 'data.json'),
      truncateToolOutputThreshold,
      signatureOnly,
    );
  }

  function pageReader(
    filePath: string,
    truncateToolOutputThreshold?: number,
    signatureOnly = false,
  ) {
    const tool = new ReadFileTool(
      makeFakeConfig({
        targetDir: root,
        cwd: root,
        truncateToolOutputThreshold,
        usageStatisticsEnabled: false,
      }),
    );
    return async (offset: number, limit?: number, notices = '') => {
      const invocation = tool.build({
        file_path: filePath,
        offset,
        limit,
      });
      const execute = () => invocation.execute(new AbortController().signal);
      const result = signatureOnly
        ? await runWithCodeModeFields(execute)
        : await runWithToolCallSource({ kind: 'code_mode' }, execute);
      expect(result.error).toBeUndefined();
      const project = getCodeModeResultProjection(result);
      if (!project || typeof result.llmContent !== 'string') {
        throw new Error('Missing text projection');
      }
      return project(result.llmContent + notices);
    };
  }

  it.each([24990, 25000])(
    'keeps the ten-character minimum preview only for direct reads after %i characters',
    async (length) => {
      const prefix = 'x'.repeat(length) + '\n';
      const source = prefix + 'y'.repeat(20);
      root = await createTmpDir({ 'data.txt': source });
      const path = join(root, 'data.txt');
      const config = makeFakeConfig({ targetDir: root, cwd: root });
      const direct = await processSingleFileContent(path, config);
      expect(direct.llmContent).toBe(
        prefix + 'y'.repeat(10) + '... [truncated]',
      );
      const page = await runWithCodeModeFields(() =>
        processSingleFileContent(path, config, {
          codeModeTextBudget: CODE_MODE_MAX_OUTPUT_CHARS - 512,
        }),
      );
      expect(page.llmContent).toBe(prefix + '... [truncated]');
      expect(page.codeModeData).toEqual({ fields: { rawText: source } });
    },
  );

  it('ends a byte-limited preview on a complete code point before the marker', async () => {
    root = await createTmpDir({ 'data.txt': '😀'.repeat(12) });
    const config = makeFakeConfig({
      targetDir: root,
      cwd: root,
      truncateToolOutputThreshold: 21,
    });
    const fs = config.getFileSystemService();
    const read = fs.readTextFile.bind(fs);
    vi.spyOn(fs, 'readTextFile').mockImplementation((request) =>
      read({ ...request, maxOutputBytes: 36 }),
    );
    const result = await processSingleFileContent(
      join(root, 'data.txt'),
      config,
    );
    expect(result.llmContent).toBe('😀😀\n... [truncated]');
  });

  it('retries an incomplete line from a byte-limited reader', async () => {
    root = await createTmpDir({ 'data.txt': 'first\npartial' });
    const config = makeFakeConfig({ targetDir: root, cwd: root });
    // A custom service may impose a lower transport cap than the caller.
    // Use the real byte-limited reader for both the partial line and its retry.
    const fs = config.getFileSystemService();
    const read = fs.readTextFile.bind(fs);
    const readTextFile = vi
      .spyOn(fs, 'readTextFile')
      .mockImplementation((request) => read({ ...request, maxOutputBytes: 9 }));
    const page = (offset: number) =>
      runWithCodeModeFields(() =>
        processSingleFileContent(join(root, 'data.txt'), config, {
          offset,
          codeModeTextBudget: CODE_MODE_MAX_OUTPUT_CHARS - 512,
        }),
      );
    const first = await page(0);
    expect(first.nextLineOffset).toBe(1);
    expect(first.codeModeData).toEqual({
      fields: { rawText: 'first', lastLineIncomplete: true },
    });
    const second = await page(first.nextLineOffset!);
    expect(second.codeModeData).toEqual({ fields: { rawText: 'partial' } });
    expect(second.nextLineOffset).toBeUndefined();
    expect(readTextFile).toHaveBeenLastCalledWith(
      expect.objectContaining({ line: 1 }),
    );
  });

  it.each([0, 1])(
    'stops when a service byte cap cuts the first line at offset %i',
    async (offset) => {
      root = await createTmpDir({ 'data.txt': 'first\npartial' });
      const config = makeFakeConfig({ targetDir: root, cwd: root });
      const fs = config.getFileSystemService();
      const read = fs.readTextFile.bind(fs);
      vi.spyOn(fs, 'readTextFile').mockImplementation((request) =>
        read({ ...request, maxOutputBytes: 3 }),
      );
      const result = await runWithCodeModeFields(() =>
        processSingleFileContent(join(root, 'data.txt'), config, {
          offset,
          codeModeTextBudget: CODE_MODE_MAX_OUTPUT_CHARS - 512,
        }),
      );
      expect(result.codeModeData).toEqual({
        fields: { rawText: '', lastLineIncomplete: true },
      });
      expect(result.nextLineOffset).toBeUndefined();
    },
  );

  it('only continues when a large editor buffer without line counts has another line', async () => {
    root = await createTmpDir({ 'data.txt': 'x'.repeat(10 * 1024 * 1024) });
    const config = makeFakeConfig({ targetDir: root, cwd: root });
    const lines = ['unsaved', 'a', 'b'];
    vi.spyOn(config.getFileSystemService(), 'readTextFile').mockImplementation(
      async ({ line, limit }) => ({
        content: lines.slice(line ?? 0, (line ?? 0) + (limit ?? 4)).join('\n'),
      }),
    );
    const page = (offset: number, limit: number) =>
      runWithCodeModeFields(() =>
        processSingleFileContent(join(root, 'data.txt'), config, {
          offset,
          limit,
          codeModeTextBudget: CODE_MODE_MAX_OUTPUT_CHARS - 512,
        }),
      );
    for (const limit of [3, 4]) {
      expect(await page(0, limit)).toMatchObject({
        llmContent: 'unsaved\na\nb',
        isTruncated: false,
        originalLineCount: 3,
        originalLineCountExact: true,
      });
    }
    expect(await page(1, 1)).toMatchObject({
      isTruncated: true,
      originalLineCountExact: false,
      codeModeData: { fields: { rawText: 'a' } },
      nextLineOffset: 2,
    });
    for (const limit of [2, 4]) {
      const last = await page(1, limit);
      expect(last.codeModeData).toEqual({ fields: { rawText: 'a\nb' } });
      expect(last).toMatchObject({
        isTruncated: true,
        originalLineCount: 3,
        originalLineCountExact: true,
      });
      expect(last.nextLineOffset).toBeUndefined();
    }
  });

  type PageCase = {
    name: string;
    source: string;
    limit?: number;
    threshold?: number;
  };

  it.each<PageCase>([
    { name: 'line limit', source: '[\n  1,\n  2\n]\n', limit: 2 },
    { name: 'CRLF and whitespace', source: '[  \r\n1\t\r\n]\r\n', limit: 1 },
    {
      name: 'character limit within a byte-capped read',
      source: JSON.stringify(
        Array.from({ length: 330 }, (_, i) => i + 'x'.repeat(1000)),
        null,
        2,
      ),
    },
    ...['x', '\\'].map((character) => ({
      name: '50k threshold with ' + JSON.stringify(character),
      source: JSON.stringify(
        Array.from({ length: 3400 }, (_, i) => i + character.repeat(92)),
        null,
        2,
      ),
      threshold: 50_000,
    })),
    {
      name: '50k threshold with trailing whitespace',
      source: '[\n' + ('1,' + ' '.repeat(8000) + '\n').repeat(20) + '2\n]',
      threshold: 50_000,
    },
    {
      name: 'unbounded display threshold',
      source: JSON.stringify(
        Array.from({ length: 120 }, (_, i) => i + 'x'.repeat(1000)),
        null,
        2,
      ),
      threshold: 0,
    },
    {
      name: 'first line near the combined budget',
      source: JSON.stringify(
        ['x'.repeat(49_900), 'tail-line', 'more'],
        null,
        2,
      ),
      threshold: 50_000,
    },
  ])('reassembles exact JSON across $name', async (fixture) => {
    const { source, limit, threshold } = fixture;
    const page = await reader(source, threshold);
    const pages: string[] = [];
    let offset = 0;
    while (true) {
      const result = await page(offset, limit);
      expect(result.output).toContain('Showing lines');
      if (!('rawText' in result) || typeof result.rawText !== 'string') {
        throw new Error('Missing raw text');
      }
      if (offset === 0) expect(result).toHaveProperty('nextOffset');
      expect(result).not.toHaveProperty('lastLineIncomplete');
      pages.push(result.rawText);
      if (!('nextOffset' in result)) break;
      const next = result.nextOffset;
      if (typeof next !== 'number' || next <= offset) {
        throw new Error('Invalid continuation');
      }
      offset = next;
    }
    expect(pages.length).toBeGreaterThan(1);
    expect(pages.join('\n')).toBe(source);
    expect(JSON.parse(pages.join('\n'))).toEqual(JSON.parse(source));
  });

  it.each([
    { threshold: 10_000, line: 'x'.repeat(50_000) },
    { threshold: 25_000, line: '学'.repeat(49_000) },
    { threshold: 25_000, line: '学'.repeat(33_333) + 'a' },
    { threshold: 50_000, line: 'x'.repeat(49_950) },
  ])(
    'reads a complete first line of $line.length characters at threshold $threshold',
    async ({ threshold, line }) => {
      const page = await reader(line + '\ntail\nmore', threshold);
      const first = await page(0);
      expect(first).toMatchObject({ rawText: line, nextOffset: 1 });
      expect(first).not.toHaveProperty('lastLineIncomplete');
      expect(await page(1)).toHaveProperty('rawText', 'tail\nmore');
    },
  );

  it('clips only the display of a long line following a short line', async () => {
    const prefix = 'short\n' + 'x'.repeat(60_000);
    const page = await reader(prefix + '\nend');
    expect(await page(0)).toMatchObject({ rawText: prefix, nextOffset: 2 });
    expect(await page(2)).toHaveProperty('rawText', 'end');
  });

  it('ignores a later byte cutoff after clipping the first display line', async () => {
    const line = 'x'.repeat(30_000);
    const source = [line, ...Array<string>(320).fill('y'.repeat(1000))].join(
      '\n',
    );
    const page = await reader(source);
    const first = await page(0);
    expect(first).toMatchObject({ rawText: line, nextOffset: 1 });
    expect(first).not.toHaveProperty('lastLineIncomplete');
  });

  it('makes room for host notices without losing pagination or cutting the notice', async () => {
    const line = 'x'.repeat(49_950);
    const page = await reader(line + '\nend', 50_000);
    const notice =
      '\n\n<system-reminder>' + 'y'.repeat(1000) + '</system-reminder>';
    const result = await page(0, undefined, notice);
    expect(result).toMatchObject({
      rawText: line,
      nextOffset: 1,
      truncated: true,
    });
    const { output, ...fields } = result;
    expect(output.length + JSON.stringify(fields).length).toBeLessThanOrEqual(
      CODE_MODE_MAX_OUTPUT_CHARS,
    );
    expect(result.output.endsWith('... [truncated]' + notice)).toBe(true);
    const oversized = await page(0, undefined, 'y'.repeat(60_000));
    expect(oversized).not.toHaveProperty('rawText');
    expect(oversized.truncated).toBe(true);
  });

  it('keeps the complete page header when notices crowd out all display text', async () => {
    const line = '😀'.repeat(49_500);
    const page = await reader(line + '\nend');
    const first = await page(0);
    expect(first).toHaveProperty('rawText', line);
    expect(first.output).toMatch(/😀\.\.\. \[truncated\]$/u);
    const notice = '\n' + 'y'.repeat(850);
    const result = await page(0, undefined, notice);
    const { output, ...fields } = result;
    expect(
      output.startsWith('Showing lines 1-1 of 2 total lines.\n\n---\n\n'),
    ).toBe(true);
    expect(output).toBe(first.output + notice);
    expect(output.length + JSON.stringify(fields).length).toBeLessThanOrEqual(
      CODE_MODE_MAX_OUTPUT_CHARS,
    );
    expect(fields).not.toHaveProperty('rawText');
  });

  it('preserves the entire memory reminder and page header when notices compete for space', async () => {
    vi.stubEnv('QWEN_CODE_MEMORY_LOCAL', '1');
    const line = 'x'.repeat(99_000);
    root = await createTmpDir({
      '.qwen': { memory: { 'topic.md': line + '\nend' } },
    });
    const path = join(getAutoMemoryRoot(root), 'topic.md');
    const aged = new Date(Date.now() - 3 * 86_400_000);
    await utimes(path, aged, aged);
    const page = pageReader(path);
    const { output: receipt, ...fields } = await page(0);
    const prefix =
      memoryFreshnessNote(aged.getTime()) +
      'Showing lines 1-1 of 2 total lines.\n\n---\n\n';
    expect(receipt.startsWith(prefix)).toBe(true);
    expect(fields).toHaveProperty('rawText', line);

    const marker = '... [truncated]';
    const available =
      CODE_MODE_MAX_OUTPUT_CHARS - JSON.stringify(fields).length;
    const notice =
      '\n' + 'y'.repeat(available - prefix.length - marker.length - 1);
    const exact = await page(0, undefined, notice);
    expect(exact.output).toBe(prefix + marker + notice);
    expect(exact).toHaveProperty('rawText', line);
    expect(exact).toHaveProperty('nextOffset', 1);

    // One more character would cut into the protected prefix.
    const overflow = await page(0, undefined, notice + 'y');
    expect(overflow).toEqual({
      output: receipt + notice + 'y',
      truncated: true,
    });
  });

  it('clips the display at a code point boundary before appending a notice', async () => {
    const line = '😀'.repeat(24_000);
    const page = await reader(line + '\nend', 50_000);
    const { output: receipt, ...fields } = await page(0, 1);
    const header = receipt.slice(0, receipt.indexOf('😀'));
    const marker = '... [truncated]';
    const available =
      CODE_MODE_MAX_OUTPUT_CHARS - JSON.stringify(fields).length;
    // Leave room for just the high surrogate of the second emoji.
    const notice = 'y'.repeat(available - header.length - marker.length - 3);
    const result = await page(0, 1, notice);
    expect(result).toMatchObject({ rawText: line, nextOffset: 1 });
    expect(result.output).toBe(header + '😀' + marker + notice);
  });

  it('keeps the raw line when the combined budget shortens its display copy', async () => {
    const source = 'x'.repeat(60_000);
    const page = await reader(source, source.length);
    const result = await page(0);
    expect(result).toHaveProperty('rawText', source);
    expect(result.output).toContain('[truncated]');
    expect(result).not.toHaveProperty('lastLineIncomplete');
  });

  it('omits both raw fields when the first line exceeds the raw page budget', async () => {
    const page = await reader('x'.repeat(CODE_MODE_MAX_OUTPUT_CHARS));
    const result = await page(0);
    expect(result.output).toContain('... [truncated]');
    expect(result).not.toHaveProperty('rawText');
    expect(result).not.toHaveProperty('lastLineIncomplete');
    expect(result).not.toHaveProperty('nextOffset');
  });

  it('falls back to an ordinary read when JSON escaping exceeds the raw budget', async () => {
    const source = '\u0001'.repeat(17_000) + '\ntail-line\nmore\n';
    const page = await reader(source);
    const result = await page(0);
    expect(result).not.toHaveProperty('rawText');
    expect(result).not.toHaveProperty('lastLineIncomplete');
    expect(result.output).toContain('tail-line\nmore');
    expect(result.truncated).toBe(false);
  });

  it('returns a complete minified JSON line when only its display is clipped', async () => {
    const source = JSON.stringify(['x'.repeat(30_000)]);
    const page = await reader(source);
    const result = await page(0);
    expect(result).toHaveProperty('rawText', source);
    expect(result.output).toContain('[truncated]');
    expect(result).not.toHaveProperty('lastLineIncomplete');
    expect(result).not.toHaveProperty('nextOffset');
    const rawText = 'rawText' in result ? result.rawText : undefined;
    expect(JSON.parse(rawText as string)).toEqual(JSON.parse(source));
  });

  it('bypasses and evicts the cached direct read for a signature-only nested read', async () => {
    const source = 'hello\nworld';
    root = await createTmpDir({ 'data.txt': source });
    const path = join(root, 'data.txt');
    const config = makeFakeConfig({ targetDir: root, cwd: root });
    const tool = new ReadFileTool(config);
    const read = () =>
      tool.build({ file_path: path }).execute(new AbortController().signal);
    const stats = await stat(path);
    const cached = () => config.getFileReadCache().check(stats);

    expect((await read()).llmContent).toBe(source);
    expect(cached()).toMatchObject({
      state: 'fresh',
      entry: { readResidentInHistory: true, lastReadCacheable: true },
    });
    expect(await runWithCodeModeFields(read)).toMatchObject({
      llmContent: source,
      codeModeData: { fields: { rawText: source } },
    });
    expect(cached()).toMatchObject({
      state: 'fresh',
      entry: { readResidentInHistory: false },
    });
    expect((await read()).llmContent).toBe(source);
  });

  it('preserves raw pages for repeated signature-only nested reads', async () => {
    const page = await reader('[\n  1,\n  2\n]\n', undefined, true);
    const first = await page(0, 1);
    expect(first).toMatchObject({ rawText: '[', nextOffset: 1 });
    expect(first.output).not.toContain('Wasted call');
    expect(await page(0, 1)).toEqual(first);
  });
});
