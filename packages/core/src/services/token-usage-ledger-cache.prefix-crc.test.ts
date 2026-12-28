/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  appendActiveMonthPrefixCrcBytes,
  computeActiveMonthPrefixCrcFromFile,
  computeStableActiveMonthPrefixCrcFromFile,
  verifyActiveMonthPrefixCrcState,
} from './token-usage-ledger-cache.js';

describe('active-month prefix CRC across chunk boundaries', () => {
  const chunkBytes = 1024 * 1024;
  let root: string;
  let file: string;

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'qwen-prefix-crc-'));
    file = path.join(root, 'ledger.jsonl');
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('verifies, incrementally extends, and detects middle mutations across 1 MiB chunks', async () => {
    const initial = Buffer.allocUnsafe(chunkBytes + 12_345);
    for (let i = 0; i < initial.length; i++) {
      initial[i] = i % 251;
    }
    fs.writeFileSync(file, initial);

    const state = await computeActiveMonthPrefixCrcFromFile(
      file,
      initial.length,
    );
    expect(state).toBeDefined();
    expect(state!.chunkCrcs).toHaveLength(1);
    expect(state!.hashedBytes).toBe(initial.length);
    expect(
      await verifyActiveMonthPrefixCrcState(file, state!, initial.length),
    ).toBe(true);

    const appended = Buffer.alloc(chunkBytes, 0x5a);
    fs.appendFileSync(file, appended);
    appendActiveMonthPrefixCrcBytes(state!, appended);
    expect(state!.chunkCrcs).toHaveLength(2);
    expect(state!.hashedBytes).toBe(initial.length + appended.length);
    expect(
      await verifyActiveMonthPrefixCrcState(file, state!, state!.hashedBytes),
    ).toBe(true);

    // Mutating a byte inside the first full chunk must fail verification.
    const fd = fs.openSync(file, 'r+');
    try {
      fs.writeSync(fd, Buffer.from([0x00]), 0, 1, 100);
    } finally {
      fs.closeSync(fd);
    }
    expect(
      await verifyActiveMonthPrefixCrcState(file, state!, state!.hashedBytes),
    ).toBe(false);
  });

  it('rejects a file that changes between the stability check stats', async () => {
    const content = Buffer.alloc(1024, 0x42);
    fs.writeFileSync(file, content);
    const expected = await fs.promises.stat(file);
    const realStat = fs.promises.stat;
    let statCalls = 0;
    const statSpy = vi.spyOn(fs.promises, 'stat').mockImplementation((async (
      target: fs.PathLike,
      options?: fs.StatOptions,
    ) => {
      if (String(target) === file) {
        statCalls++;
        if (statCalls === 2) {
          return {
            ...expected,
            mtimeMs: expected.mtimeMs + 1,
          } as fs.Stats;
        }
        return expected;
      }
      return realStat(target, options);
    }) as typeof fs.promises.stat);

    expect(
      await computeStableActiveMonthPrefixCrcFromFile(file, expected),
    ).toBeUndefined();
    expect(statCalls).toBe(2);

    statSpy.mockRestore();
    const stable = await computeStableActiveMonthPrefixCrcFromFile(
      file,
      expected,
    );
    expect(stable).toBeDefined();
    expect(
      await verifyActiveMonthPrefixCrcState(file, stable!, content.length),
    ).toBe(true);

    const staleExpected = {
      ...expected,
      size: expected.size + 1,
    } as fs.Stats;
    expect(
      await computeStableActiveMonthPrefixCrcFromFile(file, staleExpected),
    ).toBeUndefined();
  });
});
