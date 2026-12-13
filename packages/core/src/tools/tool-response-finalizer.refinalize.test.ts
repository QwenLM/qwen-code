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
import {
  logToolResultPersisted,
  logToolResultSize,
} from '../telemetry/loggers.js';
import { appendToolHookContextToParts } from '../core/tool-hook-context.js';
import { fnResponse } from '../test-utils/model-fixtures.js';
import { setToolOutputRecovery } from './tool-output-recovery.js';
import { observeToolResultBoundary } from './tool-result-boundary-diagnostics.js';
import {
  finalizeToolResponses,
  refinalizeWithoutHookContext,
  type ToolResponseBudgetEntry,
} from './tool-response-finalizer.js';

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    mkdir: vi.fn(actual.mkdir),
    unlink: vi.fn(actual.unlink),
  };
});

vi.mock('../telemetry/loggers.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../telemetry/loggers.js')>()),
  logToolResultPersisted: vi.fn(),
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
    expect(logToolResultPersisted).toHaveBeenCalledTimes(1);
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

  it('does not mistake the file that holds the context for one a sibling part owns', async () => {
    const CONTEXT = 'PRE_TOOL_USE_CONTEXT';
    const parts = [
      fnResponse('shell', { output: 'x'.repeat(5_000) }, 'call-1'),
      { text: 'sibling' },
    ];
    const withContext = await finalizeToolResponses(config, [
      {
        callId: 'call-1',
        toolName: 'shell',
        responseParts: appendToolHookContextToParts(parts, 'call-1', CONTEXT),
      },
    ]);
    const [contextFile] = withContext[0].persistedOutputFiles!;
    expect(await fs.readFile(contextFile, 'utf8')).toContain(CONTEXT);

    const again = await refinalizeWithoutHookContext(
      config,
      [{ callId: 'call-1', toolName: 'shell', responseParts: parts }],
      [[contextFile]],
    );

    const [file] = again[0].persistedOutputFiles!;
    expect(await fs.readFile(file, 'utf8')).not.toContain(CONTEXT);
    expect(JSON.stringify(again[0].responseParts)).not.toContain(CONTEXT);
    expect(await fs.readdir(path.dirname(file))).toEqual([path.basename(file)]);
    expect(config.getToolResultBytesWritten()).toBe(
      Buffer.byteLength(`${'x'.repeat(5_000)}\n\nsibling`),
    );
  });

  it('names a context-free file when the first rewrite cannot be written', async () => {
    const CONTEXT = 'PRE_TOOL_USE_CONTEXT';
    const parts = [
      fnResponse('shell', { output: 'x'.repeat(5_000) }, 'call-1'),
    ];
    const withContext = await finalizeToolResponses(config, [
      {
        callId: 'call-1',
        toolName: 'shell',
        responseParts: appendToolHookContextToParts(parts, 'call-1', CONTEXT),
      },
    ]);
    const [earlier] = withContext[0].persistedOutputFiles!;
    expect(await fs.readFile(earlier, 'utf8')).toContain(CONTEXT);
    vi.mocked(fs.mkdir).mockRejectedValueOnce(new Error('ENOSPC'));

    const again = await refinalizeWithoutHookContext(
      config,
      [{ callId: 'call-1', toolName: 'shell', responseParts: parts }],
      [[earlier]],
    );

    const [file] = again[0].persistedOutputFiles!;
    expect(await fs.readFile(file, 'utf8')).toBe('x'.repeat(5_000));
    expect(JSON.stringify(again[0].responseParts)).toContain(file);
    expect(await fs.readdir(path.dirname(file))).toEqual([path.basename(file)]);
    expect(config.getToolResultBytesWritten()).toBe(5_000);
  });

  it('drops the earlier file when no context-free file can be written', async () => {
    const withContext = await finalizeToolResponses(config, [
      entry('call-1', 'x'.repeat(5_411)),
    ]);
    const [file] = withContext[0].persistedOutputFiles!;
    vi.mocked(fs.mkdir)
      .mockRejectedValueOnce(new Error('ENOSPC'))
      .mockRejectedValueOnce(new Error('ENOSPC'));

    const again = await refinalizeWithoutHookContext(
      config,
      [entry('call-1', 'x'.repeat(5_000))],
      [[file]],
    );

    expect(again[0].persistedOutputFiles).toEqual([]);
    expect(await fs.readdir(path.dirname(file))).toEqual([]);
    expect(config.getToolResultBytesWritten()).toBe(0);
  });

  it('charges the rewrite once when the earlier file cannot be deleted', async () => {
    const withContext = await finalizeToolResponses(config, [
      entry('call-1', 'x'.repeat(5_411)),
    ]);
    vi.mocked(fs.unlink).mockRejectedValueOnce(
      Object.assign(new Error('busy'), { code: 'EBUSY' }),
    );

    const again = await refinalizeWithoutHookContext(
      config,
      [entry('call-1', 'x'.repeat(5_000))],
      withContext.map(({ persistedOutputFiles }) => persistedOutputFiles),
    );

    expect(await fs.readFile(again[0].persistedOutputFiles![0], 'utf8')).toBe(
      'x'.repeat(5_000),
    );
    expect(config.getToolResultBytesWritten()).toBe(5_000);
  });

  it('never hands a rewritten call the file name a carried-over sibling owns', async () => {
    const first = await finalizeToolResponses(config, [
      entry('call-1', 'A'.repeat(5_000)),
      entry('x/call-1', 'B'.repeat(5_000)),
    ]);
    const [fileA] = first[0].persistedOutputFiles!;
    expect(path.basename(fileA)).toBe('call-1-1.txt');
    // The first write of the rewrite fails, so the entry is retried in a second pass.
    vi.mocked(fs.mkdir).mockRejectedValueOnce(new Error('ENOSPC'));

    const again = await refinalizeWithoutHookContext(
      config,
      [
        entry('call-1', 'A'.repeat(5_000), [fileA]),
        entry('x/call-1', 'B'.repeat(5_000)),
      ],
      [[fileA], undefined],
    );

    const [fileB] = again[1].persistedOutputFiles!;
    expect(again[0].persistedOutputFiles).toEqual([fileA]);
    expect(fileB).not.toBe(fileA);
    expect(await fs.readFile(fileA, 'utf8')).toBe('A'.repeat(5_000));
    expect(await fs.readFile(fileB, 'utf8')).toBe('B'.repeat(5_000));
  });
});
