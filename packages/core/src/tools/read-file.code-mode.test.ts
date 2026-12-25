/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  getCodeModeResultProjection,
  runWithCodeModeFields,
  runWithToolCallSource,
} from '../code-mode/tool-call-runtime.js';
import { makeFakeConfig } from '../test-utils/config.js';
import {
  cleanupTmpDir,
  createTmpDir,
} from '../test-utils/file-system-test-helpers.js';
import { ReadFileTool } from './read-file.js';

describe('Code Mode text pages', () => {
  let root: string;

  afterEach(async () => {
    await cleanupTmpDir(root);
  });

  async function reader(
    source: string,
    truncateToolOutputThreshold?: number,
    signatureOnly = false,
  ) {
    root = await createTmpDir({ 'data.json': source });
    const tool = new ReadFileTool(
      makeFakeConfig({
        targetDir: root,
        cwd: root,
        truncateToolOutputThreshold,
        usageStatisticsEnabled: false,
      }),
    );
    return async (offset: number, limit?: number) => {
      const invocation = tool.build({
        file_path: join(root, 'data.json'),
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
      return project(result.llmContent);
    };
  }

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
        Array.from({ length: 120 }, (_, i) => i + 'x'.repeat(1000)),
        null,
        2,
      ),
    },
    ...['x', '\\'].map((character) => ({
      name: '50k threshold with ' + JSON.stringify(character),
      source: JSON.stringify(
        Array.from({ length: 1250 }, (_, i) => i + character.repeat(92)),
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
      if (threshold === 50_000) {
        expect(result).not.toHaveProperty('lastLineIncomplete');
      }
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

  it('keeps the raw line when the combined budget shortens its display copy', async () => {
    const source = 'x'.repeat(60_000);
    const page = await reader(source, source.length);
    const result = await page(0);
    expect(result).toHaveProperty('rawText', source);
    expect(result.output).toContain('[truncated]');
    expect(result).not.toHaveProperty('lastLineIncomplete');
  });

  it('falls back to an ordinary read when JSON escaping exceeds the raw budget', async () => {
    const source = '\u0001'.repeat(17_000) + '\ntail-line\nmore\n';
    const page = await reader(source);
    const result = await page(0);
    expect(result).not.toHaveProperty('rawText');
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

  it('preserves raw pages for repeated signature-only nested reads', async () => {
    const page = await reader('[\n  1,\n  2\n]\n', undefined, true);
    const first = await page(0, 1);
    const second = await page(0, 1);
    const firstRawText = 'rawText' in first ? first.rawText : undefined;
    const firstNextOffset =
      'nextOffset' in first ? first.nextOffset : undefined;
    expect(second).toHaveProperty('rawText', firstRawText);
    expect(second).toHaveProperty('nextOffset', firstNextOffset);
    expect(second.output).not.toContain('Wasted call');
  });
});
