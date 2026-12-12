/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Config } from '../config/config.js';
import {
  persistAndTruncateToolResult,
  releasePersistedToolResult,
} from './truncation.js';

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return { ...actual, unlink: vi.fn(actual.unlink) };
});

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
      storage: {
        getToolResultsDir: () => resultsDir,
        getProjectTempDir: () => root,
      },
      getTruncateToolOutputThreshold: () => 100,
      getTruncateToolOutputLines: () => 10,
      getExecutionEnvironment: () => ({ outputDirectory }),
      getToolResultBytesWritten: () => bytesWritten,
      trackToolResultBytes: (bytes: number) => {
        bytesWritten += bytes;
      },
    } as unknown as Config;
  });

  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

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
      const release = await releasePersistedToolResult(
        first.outputFile!,
        config,
      );
      const second = await persist('b'.repeat(3_000));

      expect(second.outputFile).toBe(first.outputFile);
      await release!.discard();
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

    expect(await releasePersistedToolResult(foreign, config)).toBeUndefined();

    expect(await fs.readFile(foreign, 'utf8')).toBe('keep');
    expect(bytesWritten).toBe(100);
  });

  it('never gives back more than the file was charged', async () => {
    const [first, second] = await Promise.all(
      ['call-1', 'call-2'].map((callId, index) =>
        persistAndTruncateToolResult(
          callId,
          'read_file',
          (index ? 'b' : 'a').repeat(index ? 3_000 : 5_000),
          config,
        ),
      ),
    );
    await fs.writeFile(first.outputFile!, 'x'.repeat(9_000));

    await releasePersistedToolResult(first.outputFile!, config);

    expect(bytesWritten).toBe(3_000);
    expect(await fs.readFile(second.outputFile!, 'utf8')).toBe(
      'b'.repeat(3_000),
    );
  });

  it('gives a file back only once', async () => {
    const first = await persistAndTruncateToolResult(
      'call-1',
      'read_file',
      'a'.repeat(5_000),
      config,
    );
    bytesWritten += 2_000;

    await releasePersistedToolResult(first.outputFile!, config);
    await fs.writeFile(first.outputFile!, 'x'.repeat(4_000));
    await releasePersistedToolResult(first.outputFile!, config);

    expect(bytesWritten).toBe(2_000);
  });

  it('gives the budget back even when the file cannot be deleted', async () => {
    const first = await persistAndTruncateToolResult(
      'call-1',
      'read_file',
      'a'.repeat(5_000),
      config,
    );
    vi.mocked(fs.unlink).mockRejectedValueOnce(
      Object.assign(new Error('busy'), { code: 'EBUSY' }),
    );

    const release = await releasePersistedToolResult(first.outputFile!, config);
    await release!.discard();

    expect(bytesWritten).toBe(0);
  });

  it('releases the file the failure fallback wrote into the project temp directory', async () => {
    // A file where the results directory belongs fails the primary write.
    await fs.writeFile(resultsDir, 'not a directory');
    const bystander = path.join(root, 'checkpoint.json');
    await fs.writeFile(bystander, 'keep');
    const first = await persistAndTruncateToolResult(
      'call-1',
      'read_file',
      'a'.repeat(5_000),
      config,
    );
    expect(path.dirname(first.outputFile!)).toBe(root);
    expect(bytesWritten).toBe(5_000);

    const release = await releasePersistedToolResult(first.outputFile!, config);
    await release!.discard();

    expect(await fs.readdir(root)).toEqual(['checkpoint.json', 'tool-results']);
    expect(bytesWritten).toBe(0);
    expect(await releasePersistedToolResult(bystander, config)).toBeUndefined();
    expect(await fs.readFile(bystander, 'utf8')).toBe('keep');
  });

  it('ignores a file that is already gone', async () => {
    bytesWritten = 100;

    await releasePersistedToolResult(path.join(resultsDir, 'gone.txt'), config);

    expect(bytesWritten).toBe(100);
  });
});
