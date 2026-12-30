/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  appendFileSync,
  closeSync,
  constants as fsConstants,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
  type BigIntStats,
} from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import * as noFollowOpen from '@qwen-code/qwen-code-core/utils/no-follow-open.js';
import { UNVERIFIABLE_IDENTITY_CODE } from '@qwen-code/qwen-code-core/utils/no-follow-open.js';
import {
  appendPromptLedgerAutoContinueAttempt,
  appendPromptLedgerAwaitingUserInput,
  appendPromptLedgerRecord,
  appendPromptLedgerRecoveryDismissed,
  danglingInFlightPromptIds,
  isPromptLedgerAutoContinueAttemptRecord,
  isPromptLedgerAwaitingUserInputRecord,
  isPromptLedgerRecord,
  isPromptLedgerRecoveryDismissedRecord,
  isPromptLedgerTerminalRecord,
  isUndeliveredInboxPrompt,
  readPromptLedgerEntriesAsync,
  readPromptLedgerRecordsAsync,
  recentPromptTerminalRecords,
  type PromptLedgerRecord,
} from './prompt-ledger.js';

const tmpRoot = mkdtempSync(path.join(tmpdir(), 'prompt-ledger-test-'));
afterAll(() => {
  rmSync(tmpRoot, { recursive: true, force: true });
});

afterEach(() => {
  vi.restoreAllMocks();
});

function ledgerPath(name: string): string {
  return path.join(tmpRoot, `${name}.ledger.jsonl`);
}

it('requires an explicit undelivered marker without a transcript turn', () => {
  const failed = { v: 1, promptId: 'p', terminal: 'error', at: 1 } as const;
  const marked = { ...failed, code: 'inbox_not_delivered' };
  expect(isUndeliveredInboxPrompt(marked)).toBe(true);
  expect(isUndeliveredInboxPrompt({ ...marked, terminal: 'cancelled' })).toBe(
    true,
  );
  expect(isUndeliveredInboxPrompt(failed)).toBe(false);
  expect(isUndeliveredInboxPrompt({ ...marked, turnId: 't' })).toBe(false);
  expect(isUndeliveredInboxPrompt({ ...marked, terminal: 'completed' })).toBe(
    false,
  );
});

describe('appendPromptLedgerRecord + readPromptLedgerRecordsAsync', () => {
  it('round-trips the in_flight dispatch marker, dropping invalid ones', async () => {
    const filePath = ledgerPath('marker');
    appendPromptLedgerRecord(filePath, {
      v: 1,
      promptId: 'p1',
      state: 'in_flight',
      tailUuid: 'rec-tail',
      at: 1,
    });
    // A non-string marker on disk must be dropped, not fatal.
    writeFileSync(
      filePath,
      `${JSON.stringify({ v: 1, promptId: 'p2', state: 'in_flight', tailUuid: 42, at: 2 })}\n`,
      { flag: 'a' },
    );
    expect(await readPromptLedgerRecordsAsync(filePath)).toEqual([
      { v: 1, promptId: 'p1', state: 'in_flight', tailUuid: 'rec-tail', at: 1 },
      { v: 1, promptId: 'p2', state: 'in_flight', at: 2 },
    ]);
  });

  it('round-trips in_flight and terminal records in order', async () => {
    const filePath = ledgerPath('roundtrip');
    appendPromptLedgerRecord(filePath, {
      v: 1,
      promptId: 'p1',
      state: 'in_flight',
      at: 1,
    });
    appendPromptLedgerRecord(filePath, {
      v: 1,
      promptId: 'p1',
      terminal: 'completed',
      stopReason: 'end_turn',
      at: 2,
    });
    appendPromptLedgerRecord(filePath, {
      v: 1,
      promptId: 'p2',
      terminal: 'error',
      code: 'daemon_shutdown',
      at: 3,
    });
    expect(await readPromptLedgerRecordsAsync(filePath)).toEqual([
      { v: 1, promptId: 'p1', state: 'in_flight', at: 1 },
      {
        v: 1,
        promptId: 'p1',
        terminal: 'completed',
        stopReason: 'end_turn',
        at: 2,
      },
      {
        v: 1,
        promptId: 'p2',
        terminal: 'error',
        code: 'daemon_shutdown',
        at: 3,
      },
    ]);
  });

  it('strict reads reject truncated or malformed records while tolerant reads drop them', async () => {
    const record: PromptLedgerRecord = {
      v: 1,
      promptId: 'p1',
      state: 'in_flight',
      at: 1,
    };
    const truncated = ledgerPath('strict-truncated');
    appendPromptLedgerRecord(truncated, record);
    const validText = readFileSync(truncated, 'utf8');
    writeFileSync(truncated, validText.trimEnd());
    expect(await readPromptLedgerRecordsAsync(truncated)).toEqual([record]);
    await expect(
      readPromptLedgerRecordsAsync(truncated, { strict: true }),
    ).rejects.toThrow('Truncated prompt ledger record');

    const torn = ledgerPath('strict-torn');
    appendPromptLedgerRecord(torn, record);
    appendFileSync(torn, '{"v":1,"promptId":"p2","state":"in_flight"');
    expect(await readPromptLedgerRecordsAsync(torn)).toEqual([record]);
    await expect(
      readPromptLedgerRecordsAsync(torn, { strict: true }),
    ).rejects.toThrow();

    const malformed = ledgerPath('strict-malformed');
    writeFileSync(malformed, `${validText}{"v":1,"at":2}\n`);
    expect(await readPromptLedgerRecordsAsync(malformed)).toEqual([record]);
    await expect(
      readPromptLedgerRecordsAsync(malformed, { strict: true }),
    ).rejects.toThrow('Malformed prompt ledger record');

    const valid = ledgerPath('strict-valid');
    appendPromptLedgerRecord(valid, record);
    expect(await readPromptLedgerRecordsAsync(valid, { strict: true })).toEqual(
      [record],
    );
  });

  it('creates the parent directory on first append', async () => {
    const filePath = path.join(
      tmpRoot,
      'nested',
      'dir',
      'created',
      'session.ledger.jsonl',
    );
    appendPromptLedgerRecord(filePath, {
      v: 1,
      promptId: 'p1',
      state: 'in_flight',
      at: 1,
    });
    expect(await readPromptLedgerRecordsAsync(filePath)).toHaveLength(1);
  });

  it('creates the ledger owner-only, not umask-default', () => {
    if (process.platform === 'win32') return; // POSIX mode bits only.
    // The ledger holds per-prompt activity metadata and must follow the
    // transcript's 0o600 convention at creation instead of inheriting the
    // umask default (typically 0o644 on shared hosts).
    const filePath = path.join(tmpRoot, 'perm', 'session.ledger.jsonl');
    appendPromptLedgerRecord(filePath, {
      v: 1,
      promptId: 'p1',
      state: 'in_flight',
      at: 1,
    });
    expect(statSync(filePath).mode & 0o777).toBe(0o600);
  });

  it('treats a missing file as an empty ledger', async () => {
    expect(await readPromptLedgerRecordsAsync(ledgerPath('missing'))).toEqual(
      [],
    );
  });

  it('drops a torn tail and malformed lines, keeps valid ones', async () => {
    const filePath = ledgerPath('torn-tail');
    writeFileSync(
      filePath,
      [
        JSON.stringify({ v: 1, promptId: 'p1', state: 'in_flight', at: 1 }),
        '{"v":1,"promptId":"p2","state":"in_fli', // torn mid-append
        JSON.stringify({
          v: 1,
          promptId: 'p2',
          terminal: 'completed',
          at: 2,
        }),
        'not json at all',
        JSON.stringify({ v: 2, promptId: 'p3', at: 3 }), // unknown version
        JSON.stringify({
          v: 1,
          promptId: 'p4',
          terminal: 'bogus',
          at: 4,
        }), // unknown terminal state
        JSON.stringify({ v: 1, promptId: 42, state: 'in_flight', at: 5 }), // bad id
        '',
      ].join('\n'),
      'utf8',
    );
    const records = await readPromptLedgerRecordsAsync(filePath);
    expect(records.map((record) => record.promptId)).toEqual(['p1', 'p2']);
  });

  it('seals a torn tail so the next appended record survives', async () => {
    const filePath = ledgerPath('torn-tail-seal');
    // Production crash shape: a complete record, then an append torn
    // mid-line (no trailing newline).
    writeFileSync(
      filePath,
      `${JSON.stringify({ v: 1, promptId: 'p1', state: 'in_flight', at: 1 })}\n{"v":1,"promptId":"p2","state":"in_fli`,
      'utf8',
    );

    appendPromptLedgerRecord(filePath, {
      v: 1,
      promptId: 'p2',
      terminal: 'completed',
      at: 2,
    });

    // Without the seal the new record would fuse with the torn fragment
    // into one unparseable line and BOTH would be lost; with it the torn
    // fragment stays droppable and p2's complete record survives.
    const records = await readPromptLedgerRecordsAsync(filePath);
    expect(records).toEqual([
      { v: 1, promptId: 'p1', state: 'in_flight', at: 1 },
      { v: 1, promptId: 'p2', terminal: 'completed', at: 2 },
    ]);
  });

  it('does not add a seal when the tail is already newline-terminated', async () => {
    const filePath = ledgerPath('torn-tail-clean');
    appendPromptLedgerRecord(filePath, {
      v: 1,
      promptId: 'p1',
      state: 'in_flight',
      at: 1,
    });

    appendPromptLedgerRecord(filePath, {
      v: 1,
      promptId: 'p2',
      terminal: 'completed',
      at: 2,
    });

    // No stray blank lines: exactly two records, in order. Assert the raw
    // layout too — the reader skips blank lines, so it cannot see a stray
    // seal newline; a regression that always appends one would keep every
    // read-based assertion green.
    expect(statSync(filePath).size).toBe(
      JSON.stringify({ v: 1, promptId: 'p1', state: 'in_flight', at: 1 })
        .length +
        1 +
        JSON.stringify({ v: 1, promptId: 'p2', terminal: 'completed', at: 2 })
          .length +
        1,
    );
    expect(await readPromptLedgerRecordsAsync(filePath)).toEqual([
      { v: 1, promptId: 'p1', state: 'in_flight', at: 1 },
      { v: 1, promptId: 'p2', terminal: 'completed', at: 2 },
    ]);
  });
});

describe('readPromptLedgerRecordsAsync tail window', () => {
  it('returns all records when the file fits inside the window', async () => {
    const filePath = ledgerPath('tail-fits');
    appendPromptLedgerRecord(filePath, {
      v: 1,
      promptId: 'p1',
      state: 'in_flight',
      at: 1,
    });
    appendPromptLedgerRecord(filePath, {
      v: 1,
      promptId: 'p1',
      terminal: 'completed',
      at: 2,
    });

    expect(
      await readPromptLedgerRecordsAsync(filePath, { tailBytes: 4096 }),
    ).toEqual([
      { v: 1, promptId: 'p1', state: 'in_flight', at: 1 },
      { v: 1, promptId: 'p1', terminal: 'completed', at: 2 },
    ]);
  });

  it('reads only the trailing window and drops the torn first line', async () => {
    const filePath = ledgerPath('tail-window');
    const lines: string[] = [];
    for (let i = 0; i < 6; i += 1) {
      lines.push(
        `${JSON.stringify({
          v: 1,
          promptId: `p${i}`,
          state: 'in_flight',
          at: i,
        })}\n`,
      );
    }
    writeFileSync(filePath, lines.join(''), 'utf8');
    const lineLength = lines[0]?.length ?? 0;
    const fileSize = statSync(filePath).size;
    expect(fileSize).toBe(lineLength * 6);

    // The window starts 10 bytes into p3's line (torn) and must still yield
    // the two fully-contained trailing records.
    const tailBytes = lineLength * 2 + 10;
    expect(await readPromptLedgerRecordsAsync(filePath, { tailBytes })).toEqual(
      [
        { v: 1, promptId: 'p4', state: 'in_flight', at: 4 },
        { v: 1, promptId: 'p5', state: 'in_flight', at: 5 },
      ],
    );
  });

  it('drops the first window line even when the window starts on a line boundary', async () => {
    const filePath = ledgerPath('tail-window-aligned');
    const lines: string[] = [];
    for (let i = 0; i < 4; i += 1) {
      lines.push(
        `${JSON.stringify({
          v: 1,
          promptId: `p${i}`,
          state: 'in_flight',
          at: i,
        })}\n`,
      );
    }
    writeFileSync(filePath, lines.join(''), 'utf8');
    const lineLength = lines[0]?.length ?? 0;

    // The window aligns exactly with p2's line start; p2 is dropped anyway
    // per the documented "always drop the first window line" contract.
    expect(
      await readPromptLedgerRecordsAsync(filePath, {
        tailBytes: lineLength * 2,
      }),
    ).toEqual([{ v: 1, promptId: 'p3', state: 'in_flight', at: 3 }]);
  });
});

describe('readPromptLedgerRecordsAsync maxBytes', () => {
  async function importWithMockedStatSize(getSize: () => number): Promise<{
    readPromptLedgerRecordsAsync: typeof readPromptLedgerRecordsAsync;
    restore: () => void;
  }> {
    vi.resetModules();
    vi.doMock('@qwen-code/qwen-code-core/utils/no-follow-open.js', async () => {
      const actual = await vi.importActual<
        typeof import('@qwen-code/qwen-code-core/utils/no-follow-open.js')
      >('@qwen-code/qwen-code-core/utils/no-follow-open.js');
      return {
        ...actual,
        openNoFollow: async (
          p: Parameters<typeof actual.openNoFollow>[0],
          opts?: Parameters<typeof actual.openNoFollow>[1],
        ) => {
          const handle = await actual.openNoFollow(p, opts);
          const origStat = handle.stat.bind(handle);
          return new Proxy(handle, {
            get(target, prop, receiver) {
              if (prop === 'stat') {
                return async () => {
                  const st = await origStat();
                  const fake = Object.create(Object.getPrototypeOf(st));
                  Object.assign(fake, st, { size: getSize() });
                  return fake;
                };
              }
              const value = Reflect.get(target, prop, receiver);
              return typeof value === 'function' ? value.bind(target) : value;
            },
          });
        },
      };
    });
    const mod = await import('./prompt-ledger.js');
    return {
      readPromptLedgerRecordsAsync: mod.readPromptLedgerRecordsAsync,
      restore: () => {
        vi.doUnmock('@qwen-code/qwen-code-core/utils/no-follow-open.js');
        vi.resetModules();
      },
    };
  }

  it('accepts a ledger exactly at maxBytes and rejects size > maxBytes with EFBIG', async () => {
    const filePath = ledgerPath('max-bytes');
    appendPromptLedgerRecord(filePath, {
      v: 1,
      promptId: 'p1',
      state: 'in_flight',
      at: 1,
    });
    const exactSize = statSync(filePath).size;

    expect(
      await readPromptLedgerRecordsAsync(filePath, { maxBytes: exactSize }),
    ).toEqual([{ v: 1, promptId: 'p1', state: 'in_flight', at: 1 }]);

    const readRangeSpy = vi.spyOn(noFollowOpen, 'readRangeAsync');
    await expect(
      readPromptLedgerRecordsAsync(filePath, { maxBytes: exactSize - 1 }),
    ).rejects.toMatchObject({ code: 'EFBIG' });
    // Pre-read stat.size guard must fail closed before issuing any readRangeAsync call.
    expect(readRangeSpy).not.toHaveBeenCalled();

    const emptyPath = ledgerPath('max-bytes-empty');
    writeFileSync(emptyPath, '', 'utf8');
    expect(
      await readPromptLedgerRecordsAsync(emptyPath, { maxBytes: 0 }),
    ).toEqual([]);
    await expect(
      readPromptLedgerRecordsAsync(filePath, { maxBytes: 0 }),
    ).rejects.toMatchObject({ code: 'EFBIG' });
  });

  it('rejects concurrent growth past maxBytes during chunked reads', async () => {
    const filePath = ledgerPath('max-bytes-growth');
    for (let i = 0; i < 10; i += 1) {
      appendPromptLedgerRecord(filePath, {
        v: 1,
        promptId: `p${i}`,
        state: 'in_flight',
        at: i,
      });
    }
    const realSize = statSync(filePath).size;
    const maxBytes = Math.floor(realSize / 2);

    const { readPromptLedgerRecordsAsync: readGrowing, restore } =
      await importWithMockedStatSize(() => Math.floor(maxBytes / 2));
    try {
      await expect(readGrowing(filePath, { maxBytes })).rejects.toMatchObject({
        code: 'EFBIG',
      });
    } finally {
      restore();
    }
  });

  it('reassembles all records across multiple chunks when a file grows under maxBytes and handles truncation to 0 bytes', async () => {
    const filePath = ledgerPath('max-bytes-multichunk-ok');
    for (let i = 0; i < 10; i += 1) {
      appendPromptLedgerRecord(filePath, {
        v: 1,
        promptId: `mc-${i}`,
        state: 'in_flight',
        at: i + 1,
      });
    }
    const expected = await readPromptLedgerRecordsAsync(filePath);
    expect(expected).toHaveLength(10);
    const realSize = statSync(filePath).size;

    const truncatedPath = ledgerPath('max-bytes-truncated');
    writeFileSync(truncatedPath, '', 'utf8');

    let fakeStatSize = Math.floor(realSize / 3);
    const { readPromptLedgerRecordsAsync: readChunked, restore } =
      await importWithMockedStatSize(() => fakeStatSize);
    try {
      // Multi-chunk success: fake stat.size < realSize <= maxBytes so chunk 0
      // fills completely (stat.size + 1) and chunk 1 reads the remaining tail
      // (short read trimmed via subarray), exercising Buffer.concat(chunks, total).
      fakeStatSize = Math.floor(realSize / 3);
      const concatSpy = vi.spyOn(Buffer, 'concat');
      const actual = await readChunked(filePath, { maxBytes: realSize * 2 });
      expect(actual).toEqual(expected);
      expect(concatSpy).toHaveBeenCalledTimes(1);
      const [passedChunks, passedTotal] = concatSpy.mock.calls[0]!;
      expect(passedChunks.length).toBeGreaterThan(1);
      expect(passedTotal).toBe(realSize);
      expect(passedChunks.reduce((sum, buf) => sum + buf.length, 0)).toBe(
        realSize,
      );

      // Truncated-before-read: stat reports non-zero size while descriptor is
      // now 0 bytes -> exits cleanly and returns [].
      fakeStatSize = 128;
      expect(await readChunked(truncatedPath, { maxBytes: 1024 })).toEqual([]);
    } finally {
      restore();
    }
  });
});

describe('danglingInFlightPromptIds', () => {
  it('reports prompts whose latest record is still in_flight', () => {
    const records: PromptLedgerRecord[] = [
      { v: 1, promptId: 'p1', state: 'in_flight', at: 1 },
      { v: 1, promptId: 'p2', state: 'in_flight', at: 2 },
      { v: 1, promptId: 'p1', terminal: 'completed', at: 3 },
      { v: 1, promptId: 'p3', state: 'in_flight', at: 4 },
    ];
    expect(danglingInFlightPromptIds(records)).toEqual(['p2', 'p3']);
  });

  it('keeps first-appearance order and drops settled prompts', () => {
    const records: PromptLedgerRecord[] = [
      { v: 1, promptId: 'later', state: 'in_flight', at: 2 },
      { v: 1, promptId: 'first', state: 'in_flight', at: 1 },
      { v: 1, promptId: 'later', terminal: 'error', code: 'x', at: 3 },
    ];
    expect(danglingInFlightPromptIds(records)).toEqual(['first']);
  });

  it('returns empty for an empty ledger', () => {
    expect(danglingInFlightPromptIds([])).toEqual([]);
  });
});

describe('recentPromptTerminalRecords', () => {
  it('filters to terminals and keeps file order', () => {
    const records: PromptLedgerRecord[] = [
      { v: 1, promptId: 'p1', state: 'in_flight', at: 1 },
      { v: 1, promptId: 'p1', terminal: 'completed', at: 2 },
      { v: 1, promptId: 'p2', state: 'in_flight', at: 3 },
      {
        v: 1,
        promptId: 'p2',
        terminal: 'interrupted',
        code: 'daemon_lost',
        at: 4,
      },
    ];
    const terminals = recentPromptTerminalRecords(records);
    expect(terminals.map((record) => record.promptId)).toEqual(['p1', 'p2']);
    expect(isPromptLedgerTerminalRecord(terminals[0])).toBe(true);
  });

  it('returns only the trailing limit records', () => {
    const records: PromptLedgerRecord[] = [];
    for (let i = 0; i < 70; i += 1) {
      records.push({
        v: 1,
        promptId: `p${i}`,
        state: 'in_flight',
        at: i,
      });
      records.push({
        v: 1,
        promptId: `p${i}`,
        terminal: 'completed',
        at: i + 100,
      });
    }
    const terminals = recentPromptTerminalRecords(records);
    expect(terminals).toHaveLength(64);
    expect(terminals[0]?.promptId).toBe('p6');
    expect(terminals[63]?.promptId).toBe('p69');
  });
});

describe('readPromptLedgerRecordsAsync safety and cancellation', () => {
  it('rejects a directory path instead of returning records', async () => {
    const dirPath = path.join(tmpRoot, 'async-dir.ledger.jsonl');
    mkdirSync(dirPath, { recursive: true });
    await expect(readPromptLedgerRecordsAsync(dirPath)).rejects.toMatchObject({
      code: 'EISDIR',
    });
  });

  it('refuses a symlink without reading its target', async () => {
    if (process.platform === 'win32') return;
    const target = ledgerPath('symlink-target');
    appendPromptLedgerRecord(target, {
      v: 1,
      promptId: 'secret',
      state: 'in_flight',
      at: 1,
    });
    const link = ledgerPath('symlink-ledger');
    symlinkSync(target, link);
    await expect(readPromptLedgerRecordsAsync(link)).rejects.toThrow();
  });

  it('refuses a FIFO without blocking', async () => {
    if (process.platform === 'win32') return;
    const fifoPath = ledgerPath('fifo-ledger');
    execFileSync('mkfifo', [fifoPath]);
    await expect(readPromptLedgerRecordsAsync(fifoPath)).rejects.toMatchObject({
      code: 'EINVAL',
    });
  });

  it('aborts promptly when the caller signal is already aborted on non-empty and empty ledgers', async () => {
    const filePath = ledgerPath('async-aborted');
    appendPromptLedgerRecord(filePath, {
      v: 1,
      promptId: 'p1',
      state: 'in_flight',
      at: 1,
    });
    const emptyPath = ledgerPath('async-aborted-empty');
    writeFileSync(emptyPath, '', 'utf8');
    const controller = new AbortController();
    const reason = new Error('cancelled');
    controller.abort(reason);
    await expect(
      readPromptLedgerRecordsAsync(filePath, { signal: controller.signal }),
    ).rejects.toBe(reason);
    await expect(
      readPromptLedgerRecordsAsync(emptyPath, { signal: controller.signal }),
    ).rejects.toBe(reason);
  });

  it('refuses inode-0 volumes and lstat-to-open swaps via openNoFollow when O_NOFOLLOW is unavailable', async () => {
    const filePath = ledgerPath('fallback-unverifiable');
    appendPromptLedgerRecord(filePath, {
      v: 1,
      promptId: 'secret',
      state: 'in_flight',
      at: 1,
    });

    let mode: 'zero-ino' | 'swap-ino' = 'zero-ino';
    vi.resetModules();
    vi.doMock('node:fs', async () => {
      const actual = await vi.importActual<typeof import('node:fs')>('node:fs');
      const { O_NOFOLLOW: _omitted, ...restConstants } = actual.constants;
      const modified = {
        ...actual,
        constants: restConstants,
        promises: {
          ...actual.promises,
          lstat: (async (
            p: Parameters<typeof actual.promises.lstat>[0],
            opts?: Parameters<typeof actual.promises.lstat>[1],
          ) => {
            const real = (await actual.promises.lstat(p, opts)) as BigIntStats;
            const patched = Object.create(Object.getPrototypeOf(real));
            Object.assign(patched, real, {
              ino:
                mode === 'zero-ino'
                  ? typeof real.ino === 'bigint'
                    ? 0n
                    : 0
                  : typeof real.ino === 'bigint'
                    ? real.ino + 1n
                    : real.ino + 1,
            });
            return patched;
          }) as typeof actual.promises.lstat,
        },
      };
      return { ...modified, default: modified };
    });

    try {
      const { readPromptLedgerRecordsAsync: readFallback } = await import(
        './prompt-ledger.js'
      );

      // 1) Volume reporting ino === 0n (e.g. FAT/exFAT/SMB) fails closed with EUNVERIFIABLE.
      mode = 'zero-ino';
      await expect(readFallback(filePath)).rejects.toMatchObject({
        code: UNVERIFIABLE_IDENTITY_CODE,
      });

      // 2) Path swapped between lstat and open (dev/ino mismatch) fails closed with ELOOP.
      mode = 'swap-ino';
      await expect(readFallback(filePath)).rejects.toMatchObject({
        code: 'ELOOP',
      });
    } finally {
      vi.doUnmock('node:fs');
      vi.resetModules();
    }
  });
});

describe('appendPromptLedgerRecoveryDismissed + readPromptLedgerEntriesAsync', () => {
  const ledgerPath = (name: string) =>
    path.join(tmpRoot, `${name}.ledger.jsonl`);

  it('appends a recovery_dismissed watermark invisible to prompt-record readers', async () => {
    const filePath = ledgerPath('dismiss-roundtrip');
    appendPromptLedgerRecord(filePath, {
      v: 1,
      promptId: 'p1',
      state: 'in_flight',
      at: 1000,
    });
    appendPromptLedgerRecoveryDismissed(filePath, 2000);

    const entries = await readPromptLedgerEntriesAsync(filePath);
    expect(entries).toEqual([
      { v: 1, promptId: 'p1', state: 'in_flight', at: 1000 },
      { v: 1, kind: 'recovery_dismissed', at: 2000 },
    ]);
    expect(isPromptLedgerRecoveryDismissedRecord(entries[1]!)).toBe(true);
    expect(isPromptLedgerTerminalRecord(entries[1]!)).toBe(false);

    // Prompt-record consumers must never mistake a dismissal for a prompt outcome.
    const records = await readPromptLedgerRecordsAsync(filePath);
    expect(records).toEqual([
      { v: 1, promptId: 'p1', state: 'in_flight', at: 1000 },
    ]);
    expect(danglingInFlightPromptIds(records)).toEqual(['p1']);
    expect(recentPromptTerminalRecords(records)).toEqual([]);
  });

  it('seals a torn tail before appending a dismissal without losing it', async () => {
    const filePath = ledgerPath('dismiss-torn-tail');
    appendPromptLedgerRecord(filePath, {
      v: 1,
      promptId: 'p1',
      state: 'in_flight',
      at: 1000,
    });
    appendFileSync(filePath, '{"v":1,"promptId":"p2","state":"in_fl', 'utf8');

    appendPromptLedgerRecoveryDismissed(filePath, 2000);
    const entries = await readPromptLedgerEntriesAsync(filePath);
    expect(entries).toEqual([
      { v: 1, promptId: 'p1', state: 'in_flight', at: 1000 },
      { v: 1, kind: 'recovery_dismissed', at: 2000 },
    ]);
  });

  it('refuses to create a missing file or append to non-regular targets', () => {
    const missingPath = ledgerPath('dismiss-missing');
    expect(() =>
      appendPromptLedgerRecoveryDismissed(missingPath, 2000),
    ).toThrow(expect.objectContaining({ code: 'ENOENT' }));
    expect(existsSync(missingPath)).toBe(false);

    expect(() =>
      appendPromptLedgerRecoveryDismissed(missingPath, Number.NaN),
    ).toThrow(RangeError);

    const dirPath = path.join(tmpRoot, 'dismiss-dir');
    mkdirSync(dirPath, { recursive: true });
    expect(() => appendPromptLedgerRecoveryDismissed(dirPath, 2000)).toThrow(
      expect.objectContaining({ code: 'EISDIR' }),
    );

    if (process.platform === 'win32') return;
    const target = ledgerPath('dismiss-symlink-target');
    appendPromptLedgerRecord(target, {
      v: 1,
      promptId: 'p1',
      state: 'in_flight',
      at: 1000,
    });
    const beforeTarget = readFileSync(target, 'utf8');
    const link = ledgerPath('dismiss-symlink');
    symlinkSync(target, link);
    expect(() => appendPromptLedgerRecoveryDismissed(link, 2000)).toThrow(
      expect.objectContaining({ code: 'ELOOP' }),
    );
    expect(readFileSync(target, 'utf8')).toBe(beforeTarget);

    const fifoPath = ledgerPath('dismiss-fifo');
    execFileSync('mkfifo', [fifoPath]);
    // Hold a non-blocking read end open so O_WRONLY|O_NONBLOCK succeeds and
    // exercises the post-open `writeStat.isFile()` regular-file check (EINVAL).
    const readerFd = openSync(
      fifoPath,
      fsConstants.O_RDONLY | fsConstants.O_NONBLOCK,
    );
    try {
      expect(() => appendPromptLedgerRecoveryDismissed(fifoPath, 2000)).toThrow(
        expect.objectContaining({ code: 'EINVAL' }),
      );
    } finally {
      closeSync(readerFd);
    }
  });

  it('enforces symlink, zero-inode, and swap-race checks on the non-O_NOFOLLOW fallback path', async () => {
    const regularPath = ledgerPath('dismiss-fallback-regular');
    appendPromptLedgerRecord(regularPath, {
      v: 1,
      promptId: 'p1',
      state: 'in_flight',
      at: 1000,
    });
    const symlinkTarget = ledgerPath('dismiss-fallback-link-target');
    appendPromptLedgerRecord(symlinkTarget, {
      v: 1,
      promptId: 'p2',
      state: 'in_flight',
      at: 1000,
    });
    const beforeTarget = readFileSync(symlinkTarget, 'utf8');
    const symlinkPath = ledgerPath('dismiss-fallback-link');
    if (process.platform !== 'win32') {
      symlinkSync(symlinkTarget, symlinkPath);
    }

    let mode: 'normal' | 'zero-ino' | 'swap-ino' = 'normal';
    vi.resetModules();
    vi.doMock('node:fs', async () => {
      const actual = await vi.importActual<typeof import('node:fs')>('node:fs');
      const { O_NOFOLLOW: _omitted, ...restConstants } = actual.constants;
      const modified = {
        ...actual,
        constants: restConstants,
        lstatSync: ((
          p: Parameters<typeof actual.lstatSync>[0],
          opts?: Parameters<typeof actual.lstatSync>[1],
        ) => {
          const real = actual.lstatSync(
            p,
            opts as never,
          ) as unknown as BigIntStats;
          if (mode === 'normal') return real;
          const patched = Object.create(Object.getPrototypeOf(real));
          Object.assign(patched, real, {
            ino:
              mode === 'zero-ino'
                ? typeof real.ino === 'bigint'
                  ? 0n
                  : 0
                : typeof real.ino === 'bigint'
                  ? real.ino + 1n
                  : real.ino + 1,
          });
          return patched;
        }) as typeof actual.lstatSync,
      };
      return { ...modified, default: modified };
    });

    try {
      const mod = await import('./prompt-ledger.js');

      // 1) Legitimate regular file appends cleanly via the lstat->open->fstat path.
      mode = 'normal';
      mod.appendPromptLedgerRecoveryDismissed(regularPath, 2000);
      expect(await mod.readPromptLedgerEntriesAsync(regularPath)).toEqual([
        { v: 1, promptId: 'p1', state: 'in_flight', at: 1000 },
        { v: 1, kind: 'recovery_dismissed', at: 2000 },
      ]);

      // 2) Symlink refuses with ELOOP without touching target.
      if (process.platform !== 'win32') {
        expect(() =>
          mod.appendPromptLedgerRecoveryDismissed(symlinkPath, 2500),
        ).toThrow(expect.objectContaining({ code: 'ELOOP' }));
        expect(readFileSync(symlinkTarget, 'utf8')).toBe(beforeTarget);
      }

      // 3) Volume reporting ino === 0n fails closed with EUNVERIFIABLE without writing.
      mode = 'zero-ino';
      expect(() =>
        mod.appendPromptLedgerRecoveryDismissed(symlinkTarget, 3000),
      ).toThrow(expect.objectContaining({ code: UNVERIFIABLE_IDENTITY_CODE }));
      expect(readFileSync(symlinkTarget, 'utf8')).toBe(beforeTarget);

      // 4) Path swapped between lstat and open fails closed with ELOOP without writing.
      mode = 'swap-ino';
      expect(() =>
        mod.appendPromptLedgerRecoveryDismissed(symlinkTarget, 4000),
      ).toThrow(expect.objectContaining({ code: 'ELOOP' }));
      expect(readFileSync(symlinkTarget, 'utf8')).toBe(beforeTarget);
    } finally {
      vi.doUnmock('node:fs');
      vi.resetModules();
    }
  });
});

describe('auto_continue_attempt, awaiting_user_input, and awaitingUserInput terminal metadata', () => {
  it('persists side-entries visibly to readPromptLedgerEntriesAsync while keeping readPromptLedgerRecordsAsync backward compatible', async () => {
    const filePath = ledgerPath('auto-continue-and-awaiting');
    appendPromptLedgerRecord(filePath, {
      v: 1,
      promptId: 'p1',
      state: 'in_flight',
      at: 1000,
    });
    appendPromptLedgerAwaitingUserInput(filePath, {
      promptId: 'p1',
      pending: true,
      at: 1100,
    });
    appendPromptLedgerAwaitingUserInput(filePath, {
      promptId: 'p1',
      pending: false,
      at: 1200,
    });
    appendPromptLedgerAutoContinueAttempt(filePath, {
      promptId: 'p1',
      cause: 'in_flight',
      attempt: 1,
      at: 1300,
    });
    appendPromptLedgerRecord(filePath, {
      v: 1,
      promptId: 'p2',
      terminal: 'error',
      code: 'daemon_shutdown',
      awaitingUserInput: true,
      at: 1400,
    });

    const entries = await readPromptLedgerEntriesAsync(filePath);
    expect(entries).toEqual([
      { v: 1, promptId: 'p1', state: 'in_flight', at: 1000 },
      {
        v: 1,
        kind: 'awaiting_user_input',
        promptId: 'p1',
        pending: true,
        at: 1100,
      },
      {
        v: 1,
        kind: 'awaiting_user_input',
        promptId: 'p1',
        pending: false,
        at: 1200,
      },
      {
        v: 1,
        kind: 'auto_continue_attempt',
        promptId: 'p1',
        cause: 'in_flight',
        attempt: 1,
        at: 1300,
      },
      {
        v: 1,
        promptId: 'p2',
        terminal: 'error',
        code: 'daemon_shutdown',
        awaitingUserInput: true,
        at: 1400,
      },
    ]);
    expect(isPromptLedgerAwaitingUserInputRecord(entries[1]!)).toBe(true);
    expect(isPromptLedgerAutoContinueAttemptRecord(entries[3]!)).toBe(true);
    expect(isPromptLedgerRecord(entries[1]!)).toBe(false);
    expect(isPromptLedgerRecord(entries[3]!)).toBe(false);
    expect(isPromptLedgerRecord(entries[4]!)).toBe(true);

    const records = await readPromptLedgerRecordsAsync(filePath);
    expect(records).toEqual([
      { v: 1, promptId: 'p1', state: 'in_flight', at: 1000 },
      {
        v: 1,
        promptId: 'p2',
        terminal: 'error',
        code: 'daemon_shutdown',
        awaitingUserInput: true,
        at: 1400,
      },
    ]);
  });

  it('validates auto_continue_attempt and awaiting_user_input arguments', () => {
    const filePath = ledgerPath('auto-continue-validation');
    appendPromptLedgerRecord(filePath, {
      v: 1,
      promptId: 'p1',
      state: 'in_flight',
      at: 1000,
    });
    expect(() =>
      appendPromptLedgerAutoContinueAttempt(filePath, {
        promptId: '',
        cause: 'in_flight',
        attempt: 1,
      }),
    ).toThrow(RangeError);
    expect(() =>
      appendPromptLedgerAutoContinueAttempt(filePath, {
        promptId: 'p1',
        cause: 'in_flight',
        attempt: -1,
      }),
    ).toThrow(RangeError);
    expect(() =>
      appendPromptLedgerAwaitingUserInput(filePath, {
        promptId: '',
        pending: true,
      }),
    ).toThrow(RangeError);
    expect(() =>
      appendPromptLedgerAutoContinueAttempt(ledgerPath('does-not-exist'), {
        promptId: 'p1',
        cause: 'in_flight',
        attempt: 1,
      }),
    ).toThrow(expect.objectContaining({ code: 'ENOENT' }));
  });
});
