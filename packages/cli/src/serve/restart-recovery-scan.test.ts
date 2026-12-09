/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  appendFileSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  appendPromptLedgerRecord,
  type PromptLedgerRecord,
} from '@qwen-code/acp-bridge/promptLedger';
import {
  hasIntactRecoverySourceTail,
  readRestartRecoveryState,
} from './restart-recovery-scan.js';

const NOW = Date.UTC(2026, 10, 17, 12, 0, 0);
const WINDOW_START = NOW - 60 * 60 * 1000;

const roots: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function makeScanRoot(): {
  root: string;
  ledgerPath(sessionId: string): string;
} {
  const root = mkdtempSync(path.join(tmpdir(), 'restart-recovery-scan-'));
  roots.push(root);
  return {
    root,
    ledgerPath: (sessionId: string) =>
      path.join(root, `${sessionId}.ledger.jsonl`),
  };
}

function writeLedger(
  root: ReturnType<typeof makeScanRoot>,
  sessionId: string,
  records: readonly PromptLedgerRecord[],
): string {
  const ledgerPath = root.ledgerPath(sessionId);
  for (const record of records) {
    appendPromptLedgerRecord(ledgerPath, record);
  }
  return ledgerPath;
}

function inFlight(promptId: string, at: number): PromptLedgerRecord {
  return { v: 1, promptId, state: 'in_flight', at };
}

function terminal(
  promptId: string,
  at: number,
  outcome: 'completed' | 'cancelled' | 'error' | 'interrupted',
  code?: string,
): PromptLedgerRecord {
  return {
    v: 1,
    promptId,
    terminal: outcome,
    ...(code === undefined ? {} : { code }),
    at,
  };
}

function interrupted(at: number, interruption: string) {
  return {
    kind: 'interrupted',
    interruption,
    lastActivityAt: new Date(at).toISOString(),
  };
}

describe('readRestartRecoveryState', () => {
  it('lists a crash with no terminal as in_flight', async () => {
    const root = makeScanRoot();
    const ledgerPath = writeLedger(root, 'crashed', [inFlight('p1', NOW)]);

    expect(await readRestartRecoveryState(ledgerPath, WINDOW_START)).toEqual(
      interrupted(NOW, 'in_flight'),
    );
  });

  it.each([
    ['daemon_shutdown', 'daemon_shutdown'],
    ['daemon_lost', 'daemon_lost'],
    [undefined, 'interrupted'],
  ] as const)(
    'lists an interrupted terminal with code %s',
    async (code, expected) => {
      const root = makeScanRoot();
      const ledgerPath = writeLedger(root, 's1', [
        inFlight('p1', NOW - 1000),
        terminal('p1', NOW, 'interrupted', code),
      ]);

      expect(await readRestartRecoveryState(ledgerPath, WINDOW_START)).toEqual(
        interrupted(NOW, expected),
      );
    },
  );

  it.each(['completed', 'cancelled', 'error'] as const)(
    'skips a session whose newest prompt ended %s',
    async (outcome) => {
      const root = makeScanRoot();
      const ledgerPath = writeLedger(root, 'settled', [
        inFlight('p1', NOW - 1000),
        terminal('p1', NOW, outcome),
      ]);

      expect(await readRestartRecoveryState(ledgerPath, WINDOW_START)).toEqual({
        kind: 'settled',
      });
    },
  );

  it('parses an oversized ledger whose newest record is in the tail', async () => {
    const root = makeScanRoot();
    const records = Array.from({ length: 1500 }, (_, index) =>
      inFlight(`p${index}`, NOW - (1500 - index)),
    );
    const ledgerPath = writeLedger(root, 'long-ledger', records);

    expect(await readRestartRecoveryState(ledgerPath, WINDOW_START)).toEqual(
      interrupted(NOW - 1, 'in_flight'),
    );
  });

  it('does not claim a stale in-flight record older than the bounded tail', async () => {
    const root = makeScanRoot();
    const records: PromptLedgerRecord[] = [
      inFlight('stale', WINDOW_START - 60_000),
    ];
    for (let index = 0; index < 2000; index += 1) {
      records.push(terminal(`p${index}`, NOW - index, 'completed'));
    }
    const ledgerPath = writeLedger(root, 'stale-beyond-tail', records);

    expect(await readRestartRecoveryState(ledgerPath, WINDOW_START)).toEqual({
      kind: 'settled',
    });
  });

  it.each(['daemon_shutdown', 'channel_closed'] as const)(
    'lists a terminal error caused by %s',
    async (code) => {
      const root = makeScanRoot();
      const ledgerPath = writeLedger(root, 'lifecycle-error', [
        inFlight('p1', NOW - 1000),
        terminal('p1', NOW, 'error', code),
      ]);

      expect(await readRestartRecoveryState(ledgerPath, WINDOW_START)).toEqual(
        interrupted(NOW, code),
      );
    },
  );

  it('keeps a queued prompt when an older prompt completes later', async () => {
    const root = makeScanRoot();
    const ledgerPath = writeLedger(root, 'queued-behind-completion', [
      inFlight('p1', NOW - 3000),
      inFlight('p2', NOW - 2000),
      terminal('p1', NOW - 1000, 'completed'),
    ]);

    expect(await readRestartRecoveryState(ledgerPath, WINDOW_START)).toEqual(
      interrupted(NOW - 1000, 'in_flight'),
    );
  });

  it('uses the newest record for the window even when an older prompt is in flight', async () => {
    const root = makeScanRoot();
    const ledgerPath = writeLedger(root, 'old-flight-newer-terminal', [
      inFlight('p1', NOW - 2 * 60 * 60 * 1000),
      terminal('p2', NOW - 1000, 'interrupted', 'daemon_lost'),
    ]);

    expect(await readRestartRecoveryState(ledgerPath, WINDOW_START)).toEqual(
      interrupted(NOW - 1000, 'in_flight'),
    );
  });

  it('skips an unrelated terminal error with a code', async () => {
    const root = makeScanRoot();
    const ledgerPath = writeLedger(root, 'model-error', [
      inFlight('p1', NOW - 1000),
      terminal('p1', NOW, 'error', 'upstream_error'),
    ]);

    expect(await readRestartRecoveryState(ledgerPath, WINDOW_START)).toEqual({
      kind: 'settled',
    });
  });

  it('uses the newest prompt, not an older interrupted one', async () => {
    const root = makeScanRoot();
    const ledgerPath = writeLedger(root, 'moved-on', [
      inFlight('p1', NOW - 3000),
      terminal('p1', NOW - 2000, 'interrupted', 'daemon_lost'),
      inFlight('p2', NOW - 1000),
      terminal('p2', NOW, 'completed'),
    ]);

    expect(await readRestartRecoveryState(ledgerPath, WINDOW_START)).toEqual({
      kind: 'settled',
    });
  });

  it('lists a session whose newest prompt is interrupted after an older clean one', async () => {
    const root = makeScanRoot();
    const ledgerPath = writeLedger(root, 'latest-interrupted', [
      inFlight('p1', NOW - 3000),
      terminal('p1', NOW - 2000, 'completed'),
      inFlight('p2', NOW - 1000),
      terminal('p2', NOW, 'interrupted', 'daemon_shutdown'),
    ]);

    expect(await readRestartRecoveryState(ledgerPath, WINDOW_START)).toEqual(
      interrupted(NOW, 'daemon_shutdown'),
    );
  });

  it('skips a missing ledger', async () => {
    const root = makeScanRoot();
    expect(
      await readRestartRecoveryState(
        root.ledgerPath('never-written'),
        WINDOW_START,
      ),
    ).toEqual({ kind: 'missing' });
  });

  it('skips a ledger whose only record is a torn tail', async () => {
    const root = makeScanRoot();
    const ledgerPath = root.ledgerPath('torn');
    writeLedger(root, 'torn', []);
    appendFileSync(ledgerPath, '{"v":1,"promptId":"p1","state":"in_fl', 'utf8');

    expect(await readRestartRecoveryState(ledgerPath, WINDOW_START)).toEqual({
      kind: 'missing',
    });
  });

  it('keeps an earlier valid record when a later tail is torn', async () => {
    const root = makeScanRoot();
    const ledgerPath = writeLedger(root, 'torn-after-flight', [
      inFlight('p1', NOW),
    ]);
    appendFileSync(ledgerPath, '{"v":1,"promptId":"p2', 'utf8');

    expect(await readRestartRecoveryState(ledgerPath, WINDOW_START)).toEqual(
      interrupted(NOW, 'in_flight'),
    );
  });

  it('skips a record whose timestamp cannot become an ISO string', async () => {
    const root = makeScanRoot();
    const ledgerPath = writeLedger(root, 'out-of-range', [
      inFlight('p1', Number.MAX_VALUE),
    ]);

    expect(await readRestartRecoveryState(ledgerPath, WINDOW_START)).toEqual({
      kind: 'missing',
    });
  });

  it('falls back to `interrupted` for an oversized terminal code', async () => {
    const root = makeScanRoot();
    const ledgerPath = writeLedger(root, 'long-code', [
      inFlight('p1', NOW - 1000),
      terminal('p1', NOW, 'interrupted', 'x'.repeat(65)),
    ]);

    expect(await readRestartRecoveryState(ledgerPath, WINDOW_START)).toEqual(
      interrupted(NOW, 'interrupted'),
    );
  });

  it('falls back to `interrupted` for a code with control characters', async () => {
    const root = makeScanRoot();
    const ledgerPath = writeLedger(root, 'bad-code', [
      inFlight('p1', NOW - 1000),
      terminal('p1', NOW, 'interrupted', 'bad\ncode'),
    ]);

    expect(await readRestartRecoveryState(ledgerPath, WINDOW_START)).toEqual(
      interrupted(NOW, 'interrupted'),
    );
  });

  it('drops an entry older than the window', async () => {
    const root = makeScanRoot();
    const ledgerPath = writeLedger(root, 'old', [
      inFlight('p1', WINDOW_START - 1),
    ]);

    expect(await readRestartRecoveryState(ledgerPath, WINDOW_START)).toEqual({
      kind: 'settled',
    });
  });

  it('classifies an old in-flight ledger without a window so the cache can apply the cutoff itself', async () => {
    const root = makeScanRoot();
    const ledgerPath = writeLedger(root, 'old-flight', [
      inFlight('p1', WINDOW_START - 1),
    ]);

    // The cache stores window-independent verdicts and applies `sinceMs` at
    // projection time, so omitting the window must still report the crash.
    expect(await readRestartRecoveryState(ledgerPath)).toEqual(
      interrupted(WINDOW_START - 1, 'in_flight'),
    );
    expect(await readRestartRecoveryState(ledgerPath, WINDOW_START)).toEqual({
      kind: 'settled',
    });
  });

  it('aborts promptly when the caller signal is aborted', async () => {
    const root = makeScanRoot();
    const ledgerPath = writeLedger(root, 's1', [inFlight('p1', NOW)]);
    const controller = new AbortController();
    const reason = new Error('client gone');
    controller.abort(reason);

    await expect(
      readRestartRecoveryState(ledgerPath, WINDOW_START, controller.signal),
    ).rejects.toBe(reason);
  });
});

describe('hasIntactRecoverySourceTail', () => {
  it('accepts intact transcripts, rejects torn tails, and refuses symlinks/FIFOs without blocking', async () => {
    const root = makeScanRoot();
    const intactPath = path.join(root.root, 'intact.jsonl');
    writeFileSync(
      intactPath,
      `${JSON.stringify({ uuid: 'u1', type: 'user' })}\n`,
      'utf8',
    );
    const tornPath = path.join(root.root, 'torn.jsonl');
    writeFileSync(tornPath, '{"uuid":"u1","type":', 'utf8');

    expect(await hasIntactRecoverySourceTail(intactPath)).toBe(true);
    expect(await hasIntactRecoverySourceTail(tornPath)).toBe(false);

    // Bounded 2 x 64 KiB boundary probe: an intact >64 KiB record whose start
    // falls inside the single prefix window is accepted, while a torn one or a
    // >128 KiB record starting beyond the bounded probe fails closed.
    const smallPrefix = `${JSON.stringify({ uuid: 'u0', type: 'system' })}\n`;
    const large70Path = path.join(root.root, 'intact-70k.jsonl');
    const large70Record = JSON.stringify({
      uuid: 'u1',
      type: 'user',
      payload: 'x'.repeat(70 * 1024),
    });
    writeFileSync(large70Path, `${smallPrefix}${large70Record}\n`, 'utf8');
    expect(await hasIntactRecoverySourceTail(large70Path)).toBe(true);

    const torn70Path = path.join(root.root, 'torn-70k.jsonl');
    writeFileSync(
      torn70Path,
      `${smallPrefix}${large70Record.slice(0, -16)}`,
      'utf8',
    );
    expect(await hasIntactRecoverySourceTail(torn70Path)).toBe(false);

    const beyondBoundPath = path.join(root.root, 'beyond-128k.jsonl');
    const beyondBoundRecord = JSON.stringify({
      uuid: 'u2',
      type: 'user',
      payload: 'y'.repeat(130 * 1024),
    });
    writeFileSync(
      beyondBoundPath,
      `${smallPrefix}${beyondBoundRecord}\n`,
      'utf8',
    );
    expect(await hasIntactRecoverySourceTail(beyondBoundPath)).toBe(false);

    if (process.platform !== 'win32') {
      const linkPath = path.join(root.root, 'link.jsonl');
      symlinkSync(intactPath, linkPath);
      const fifoPath = path.join(root.root, 'pipe.jsonl');
      execFileSync('mkfifo', [fifoPath]);
      expect(await hasIntactRecoverySourceTail(linkPath)).toBe(false);
      expect(await hasIntactRecoverySourceTail(fifoPath)).toBe(false);
    }
  });
});
