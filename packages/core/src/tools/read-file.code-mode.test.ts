/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  getCodeModeResultProjection,
  runWithToolCallSource,
} from '../code-mode/tool-call-runtime.js';
import { CODE_MODE_MAX_OUTPUT_CHARS } from '../code-mode/protocol.js';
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

  async function reader(source: string, truncateToolOutputThreshold?: number) {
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
      const result = await runWithToolCallSource({ kind: 'code_mode' }, () =>
        invocation.execute(new AbortController().signal),
      );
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
      const { output, ...fields } = result;
      expect(output.length + JSON.stringify(fields).length).toBeLessThanOrEqual(
        CODE_MODE_MAX_OUTPUT_CHARS,
      );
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

  it('drops supplementary fields rather than exceeding the projection budget', async () => {
    const source = 'x'.repeat(60_000);
    const page = await reader(source, source.length);
    expect(await page(0)).toEqual({ output: source, truncated: true });
  });
});
