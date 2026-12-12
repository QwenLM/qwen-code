/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Config } from '../config/config.js';
import {
  persistAndTruncateToolResult,
  releasePersistedToolResult,
} from './truncation.js';

describe('releasePersistedToolResult', () => {
  let root: string;
  let resultsDir: string;
  let outputDirectory: string | undefined;
  let bytesWritten: number;
  let config: Config;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'release-tool-result-'));
    resultsDir = path.join(root, 'tool-results');
    outputDirectory = undefined;
    bytesWritten = 0;
    config = {
      storage: { getToolResultsDir: () => resultsDir },
      getExecutionEnvironment: () => ({ outputDirectory }),
      getToolResultBytesWritten: () => bytesWritten,
      trackToolResultBytes: (bytes: number) => {
        bytesWritten += bytes;
      },
    } as unknown as Config;
  });

  afterEach(() => fs.rm(root, { recursive: true, force: true }));

  it.each([
    ['the session tool results directory', false],
    ['the execution environment output directory', true],
  ])(
    'lets a call be persisted again in %s and charged once',
    async (_label, useOutputDirectory) => {
      if (useOutputDirectory) outputDirectory = path.join(root, 'out');
      const persist = (content: string) =>
        persistAndTruncateToolResult('call-1', 'read_file', content, config);

      const first = await persist('a'.repeat(5_000));
      await releasePersistedToolResult(first.outputFile!, config);
      const second = await persist('b'.repeat(3_000));

      expect(second.outputFile).toBe(first.outputFile);
      expect(await fs.readFile(second.outputFile!, 'utf8')).toBe(
        'b'.repeat(3_000),
      );
      expect(await fs.readdir(path.dirname(second.outputFile!))).toEqual([
        'call-1.txt',
      ]);
      expect(bytesWritten).toBe(3_000);
    },
  );

  it('leaves a file outside the persistence directory alone', async () => {
    const foreign = path.join(root, 'tool-produced.txt');
    await fs.writeFile(foreign, 'keep');
    bytesWritten = 100;

    await releasePersistedToolResult(foreign, config);

    expect(await fs.readFile(foreign, 'utf8')).toBe('keep');
    expect(bytesWritten).toBe(100);
  });

  it('never gives back more than the session has been charged', async () => {
    await fs.mkdir(resultsDir);
    const file = path.join(resultsDir, 'call-1.txt');
    await fs.writeFile(file, 'x'.repeat(500));
    bytesWritten = 120;

    await releasePersistedToolResult(file, config);

    expect(bytesWritten).toBe(0);
  });

  it('ignores a file that is already gone', async () => {
    bytesWritten = 100;

    await releasePersistedToolResult(path.join(resultsDir, 'gone.txt'), config);

    expect(bytesWritten).toBe(100);
  });
});
