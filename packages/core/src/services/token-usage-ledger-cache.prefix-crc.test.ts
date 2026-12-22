/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  appendActiveMonthPrefixCrcBytes,
  computeActiveMonthPrefixCrcFromFile,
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
});
