/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Part } from '@google/genai';
import type { Config } from '../config/config.js';
import { logToolResultSize } from '../telemetry/loggers.js';
import { fnResponse } from '../test-utils/model-fixtures.js';
import { setToolOutputRecovery } from './tool-output-recovery.js';
import { observeToolResultBoundary } from './tool-result-boundary-diagnostics.js';
import {
  finalizeToolResponses,
  refinalizeWithoutHookContext,
  type ToolResponseBudgetEntry,
} from './tool-response-finalizer.js';

vi.mock('../telemetry/loggers.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../telemetry/loggers.js')>()),
  logToolResultSize: vi.fn(),
}));

vi.mock('./tool-result-boundary-diagnostics.js', async (importOriginal) => ({
  ...(await importOriginal<
    typeof import('./tool-result-boundary-diagnostics.js')
  >()),
  observeToolResultBoundary: vi.fn(),
}));

function entry(
  callId: string,
  output: string,
  persistedOutputFiles?: string[],
): ToolResponseBudgetEntry {
  return {
    callId,
    toolName: 'shell',
    responseParts: [fnResponse('shell', { output }, callId)],
    persistedOutputFiles,
  };
}

describe('refinalizeWithoutHookContext', () => {
  let root: string;
  let config: Config;

  beforeEach(async () => {
    vi.clearAllMocks();
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'refinalize-'));
    let bytesWritten = 0;
    config = {
      getToolOutputBatchBudget: () => 1_000,
      storage: { getToolResultsDir: () => path.join(root, 'tool-results') },
      getToolResultBytesWritten: () => bytesWritten,
      trackToolResultBytes: (bytes: number) => {
        bytesWritten += bytes;
      },
    } as unknown as Config;
  });

  afterEach(() => fs.rm(root, { recursive: true, force: true }));

  it('reports a call that is still over the budget once, not once per pass', async () => {
    const withContext = await finalizeToolResponses(config, [
      entry('call-1', 'x'.repeat(5_411)),
    ]);
    expect(logToolResultSize).toHaveBeenCalledTimes(1);
    const observed = vi.mocked(observeToolResultBoundary).mock.calls.length;

    const again = await refinalizeWithoutHookContext(
      config,
      [entry('call-1', 'x'.repeat(5_000))],
      withContext.map(({ persistedOutputFiles }) => persistedOutputFiles),
    );

    expect(again[0].persistedOutputFiles).toEqual(
      withContext[0].persistedOutputFiles,
    );
    expect(logToolResultSize).toHaveBeenCalledTimes(1);
    expect(observeToolResultBoundary).toHaveBeenCalledTimes(observed);
    expect(await fs.readFile(again[0].persistedOutputFiles![0], 'utf8')).toBe(
      'x'.repeat(5_000),
    );
  });

  it('releases the file the pass with context wrote when the text now fits', async () => {
    const withContext = await finalizeToolResponses(config, [
      entry('call-1', 'x'.repeat(1_100)),
    ]);
    const [file] = withContext[0].persistedOutputFiles!;

    const again = await refinalizeWithoutHookContext(
      config,
      [entry('call-1', 'x'.repeat(900))],
      [[file]],
    );

    expect(again[0].persistedOutputFiles).toBeUndefined();
    expect(await fs.readdir(path.dirname(file))).toEqual([]);
    expect(config.getToolResultBytesWritten()).toBe(0);
  });

  it('keeps a file the call owns, from its entry or its recovery handle', async () => {
    const dir = path.join(root, 'tool-results');
    await fs.mkdir(dir, { recursive: true });
    const [fromEntry, fromHandle] = ['entry.txt', 'handle.txt'].map((name) =>
      path.join(dir, name),
    );
    await Promise.all([
      fs.writeFile(fromEntry, 'kept'),
      fs.writeFile(fromHandle, 'kept'),
    ]);
    const owned = entry('call-1', 'x'.repeat(400), [fromEntry]);
    const handled = entry('call-2', 'y'.repeat(400));
    const [handledPart] = handled.responseParts as Part[];
    setToolOutputRecovery(handledPart, { persistedOutputFiles: [fromHandle] });

    const again = await refinalizeWithoutHookContext(
      config,
      [owned, handled],
      [[fromEntry], [fromHandle]],
    );

    expect(
      again.map(({ persistedOutputFiles }) => persistedOutputFiles),
    ).toEqual([[fromEntry], [fromHandle]]);
    expect((await fs.readdir(dir)).sort()).toEqual(['entry.txt', 'handle.txt']);
  });
});
