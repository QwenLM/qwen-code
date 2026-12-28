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
  appendPromptLedgerRecoveryDismissed,
  type PromptLedgerRecord,
} from '@qwen-code/acp-bridge/promptLedger';
import {
  evaluateRestartRecoveryEntries,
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

    expect(await readRestartRecoveryState(ledgerPath)).toEqual(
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

      expect(await readRestartRecoveryState(ledgerPath)).toEqual(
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

      expect(await readRestartRecoveryState(ledgerPath)).toEqual({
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

    expect(await readRestartRecoveryState(ledgerPath)).toEqual(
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

    expect(await readRestartRecoveryState(ledgerPath)).toEqual({
      kind: 'settled',
    });
  });

  it.each([
    'daemon_shutdown',
    'workspace_removed',
    'trust_reconfigured',
    'channel_closed',
  ] as const)('lists a terminal error caused by %s', async (code) => {
    const root = makeScanRoot();
    const ledgerPath = writeLedger(root, 'lifecycle-error', [
      inFlight('p1', NOW - 1000),
      terminal('p1', NOW, 'error', code),
    ]);

    expect(await readRestartRecoveryState(ledgerPath)).toEqual(
      interrupted(NOW, code),
    );
  });

  it('keeps a queued prompt when an older prompt completes later', async () => {
    const root = makeScanRoot();
    const ledgerPath = writeLedger(root, 'queued-behind-completion', [
      inFlight('p1', NOW - 3000),
      inFlight('p2', NOW - 2000),
      terminal('p1', NOW - 1000, 'completed'),
    ]);

    expect(await readRestartRecoveryState(ledgerPath)).toEqual(
      interrupted(NOW - 1000, 'in_flight'),
    );
  });

  it('uses the newest record for the window even when an older prompt is in flight', async () => {
    const root = makeScanRoot();
    const ledgerPath = writeLedger(root, 'old-flight-newer-terminal', [
      inFlight('p1', NOW - 2 * 60 * 60 * 1000),
      terminal('p2', NOW - 1000, 'interrupted', 'daemon_lost'),
    ]);

    expect(await readRestartRecoveryState(ledgerPath)).toEqual(
      interrupted(NOW - 1000, 'in_flight'),
    );
  });

  it('skips an unrelated terminal error with a code', async () => {
    const root = makeScanRoot();
    const ledgerPath = writeLedger(root, 'model-error', [
      inFlight('p1', NOW - 1000),
      terminal('p1', NOW, 'error', 'upstream_error'),
    ]);

    expect(await readRestartRecoveryState(ledgerPath)).toEqual({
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

    expect(await readRestartRecoveryState(ledgerPath)).toEqual({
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

    expect(await readRestartRecoveryState(ledgerPath)).toEqual(
      interrupted(NOW, 'daemon_shutdown'),
    );
  });

  it('skips a missing ledger', async () => {
    const root = makeScanRoot();
    expect(
      await readRestartRecoveryState(root.ledgerPath('never-written')),
    ).toEqual({ kind: 'missing' });
  });

  it('skips a ledger whose only record is a torn tail', async () => {
    const root = makeScanRoot();
    const ledgerPath = root.ledgerPath('torn');
    writeLedger(root, 'torn', []);
    appendFileSync(ledgerPath, '{"v":1,"promptId":"p1","state":"in_fl', 'utf8');

    expect(await readRestartRecoveryState(ledgerPath)).toEqual({
      kind: 'missing',
    });
  });

  it('keeps an earlier valid record when a later tail is torn', async () => {
    const root = makeScanRoot();
    const ledgerPath = writeLedger(root, 'torn-after-flight', [
      inFlight('p1', NOW),
    ]);
    appendFileSync(ledgerPath, '{"v":1,"promptId":"p2', 'utf8');

    expect(await readRestartRecoveryState(ledgerPath)).toEqual(
      interrupted(NOW, 'in_flight'),
    );
  });

  it('skips a record whose timestamp cannot become an ISO string', async () => {
    const root = makeScanRoot();
    const ledgerPath = writeLedger(root, 'out-of-range', [
      inFlight('p1', Number.MAX_VALUE),
    ]);

    expect(await readRestartRecoveryState(ledgerPath)).toEqual({
      kind: 'missing',
    });
  });

  it('falls back to `interrupted` for an oversized terminal code', async () => {
    const root = makeScanRoot();
    const ledgerPath = writeLedger(root, 'long-code', [
      inFlight('p1', NOW - 1000),
      terminal('p1', NOW, 'interrupted', 'x'.repeat(65)),
    ]);

    expect(await readRestartRecoveryState(ledgerPath)).toEqual(
      interrupted(NOW, 'interrupted'),
    );
  });

  it('falls back to `interrupted` for a code with control characters', async () => {
    const root = makeScanRoot();
    const ledgerPath = writeLedger(root, 'bad-code', [
      inFlight('p1', NOW - 1000),
      terminal('p1', NOW, 'interrupted', 'bad\ncode'),
    ]);

    expect(await readRestartRecoveryState(ledgerPath)).toEqual(
      interrupted(NOW, 'interrupted'),
    );
  });

  it('classifies an old in-flight ledger window-independently so the cache can apply the cutoff itself', async () => {
    const root = makeScanRoot();
    const ledgerPath = writeLedger(root, 'old-flight', [
      inFlight('p1', WINDOW_START - 1),
    ]);

    // The reader has no window rule: the projection owns the cutoff, so an old
    // crash is still reported here and filtered at projection time.
    expect(await readRestartRecoveryState(ledgerPath)).toEqual(
      interrupted(WINDOW_START - 1, 'in_flight'),
    );
  });

  it('aborts promptly when the caller signal is aborted', async () => {
    const root = makeScanRoot();
    const ledgerPath = writeLedger(root, 's1', [inFlight('p1', NOW)]);
    const controller = new AbortController();
    const reason = new Error('client gone');
    controller.abort(reason);

    await expect(
      readRestartRecoveryState(ledgerPath, controller.signal),
    ).rejects.toBe(reason);
  });

  it('ignores a historical orphan in_flight once a later prompt completes', async () => {
    const root = makeScanRoot();
    const ledgerPath = writeLedger(root, 'orphan-superseded-by-completed', [
      inFlight('p1', NOW - 5000),
      inFlight('p2', NOW - 4000),
      terminal('p2', NOW - 3000, 'error', 'daemon_shutdown'),
      inFlight('p3', NOW - 2000),
      terminal('p3', NOW - 1000, 'completed'),
    ]);

    expect(await readRestartRecoveryState(ledgerPath)).toEqual({
      kind: 'settled',
    });
  });

  it('treats an orphan followed by a completed prompt and a later cancellation as settled', async () => {
    const root = makeScanRoot();
    const ledgerPath = writeLedger(root, 'orphan-completed-then-cancelled', [
      inFlight('p1', NOW - 5000),
      inFlight('p2', NOW - 4000),
      terminal('p2', NOW - 3000, 'completed'),
      inFlight('p3', NOW - 2000),
      terminal('p3', NOW - 1000, 'cancelled'),
    ]);

    expect(await readRestartRecoveryState(ledgerPath)).toEqual({
      kind: 'settled',
    });
  });

  it('reports a later lifecycle interruption instead of a superseded orphan in_flight', async () => {
    const root = makeScanRoot();
    const ledgerPath = writeLedger(root, 'orphan-superseded-then-shutdown', [
      inFlight('p1', NOW - 5000),
      inFlight('p2', NOW - 4000),
      terminal('p2', NOW - 3000, 'completed'),
      inFlight('p3', NOW - 2000),
      terminal('p3', NOW - 1000, 'error', 'daemon_shutdown'),
    ]);

    expect(await readRestartRecoveryState(ledgerPath)).toEqual(
      interrupted(NOW - 1000, 'daemon_shutdown'),
    );
  });

  it('keeps an earlier in_flight when a later queued prompt is only cancelled', async () => {
    const root = makeScanRoot();
    const ledgerPath = writeLedger(root, 'queued-cancel-does-not-supersede', [
      inFlight('p1', NOW - 3000),
      inFlight('p2', NOW - 2000),
      terminal('p2', NOW - 1000, 'cancelled'),
    ]);

    expect(await readRestartRecoveryState(ledgerPath)).toEqual(
      interrupted(NOW - 1000, 'in_flight'),
    );
  });

  it('does not supersede an in_flight when the completed prompt admission fell outside the tail', async () => {
    const root = makeScanRoot();
    const ledgerPath = writeLedger(root, 'tail-truncated-completed', [
      inFlight('p2', NOW - 2000),
      terminal('p1', NOW - 1000, 'completed'),
    ]);

    expect(await readRestartRecoveryState(ledgerPath)).toEqual(
      interrupted(NOW - 1000, 'in_flight'),
    );
  });

  it('does not let an out-of-Date-range completed terminal supersede an earlier orphan in_flight', async () => {
    const root = makeScanRoot();
    const ledgerPath = writeLedger(root, 'corrupt-completed-terminal', [
      inFlight('p1', NOW - 3000),
      inFlight('p2', NOW - 2000),
      terminal('p2', 8.64e15 + 1, 'completed'),
    ]);

    expect(await readRestartRecoveryState(ledgerPath)).toEqual(
      interrupted(NOW - 3000, 'in_flight'),
    );
  });

  it('ignores a dismissal watermark whose timestamp is outside the Date range', async () => {
    const root = makeScanRoot();
    const ledgerPath = writeLedger(root, 'dismissal-invalid-at', [
      inFlight('p1', NOW - 3000),
    ]);
    appendFileSync(
      ledgerPath,
      `${JSON.stringify({ v: 1, kind: 'recovery_dismissed', at: 8.64e15 + 1 })}\n`,
      'utf8',
    );

    expect(await readRestartRecoveryState(ledgerPath)).toEqual(
      interrupted(NOW - 3000, 'in_flight'),
    );
  });

  it('treats a dismissed interruption as settled and does not resurrect it on late reconciliation', async () => {
    const root = makeScanRoot();
    const inFlightLedger = writeLedger(root, 'dismissed-in-flight', [
      inFlight('p1', NOW - 4000),
    ]);
    appendPromptLedgerRecoveryDismissed(inFlightLedger, NOW - 3000);
    expect(await readRestartRecoveryState(inFlightLedger)).toEqual({
      kind: 'settled',
    });

    // Opening the dismissed session later can append a reconciled terminal for
    // the same promptId; that must not resurrect the dismissed inbox entry.
    appendPromptLedgerRecord(
      inFlightLedger,
      terminal('p1', NOW - 2000, 'interrupted', 'daemon_lost'),
    );
    expect(await readRestartRecoveryState(inFlightLedger)).toEqual({
      kind: 'settled',
    });

    const shutdownLedger = writeLedger(root, 'dismissed-shutdown', [
      inFlight('p1', NOW - 4000),
      terminal('p1', NOW - 3000, 'error', 'daemon_shutdown'),
    ]);
    appendPromptLedgerRecoveryDismissed(shutdownLedger, NOW - 2000);
    expect(await readRestartRecoveryState(shutdownLedger)).toEqual({
      kind: 'settled',
    });
  });

  it('re-surfaces a dismissed session when a newer prompt id is interrupted later', async () => {
    const root = makeScanRoot();
    const ledgerPath = writeLedger(root, 'dismissed-then-new-crash', [
      // Skewed future timestamp on the dismissed prompt must not leak into the
      // later prompt's lastActivityAt.
      inFlight('p1', NOW + 60_000),
    ]);
    appendPromptLedgerRecoveryDismissed(ledgerPath, NOW - 2000);
    appendPromptLedgerRecord(ledgerPath, inFlight('p2', NOW - 1000));

    expect(await readRestartRecoveryState(ledgerPath)).toEqual(
      interrupted(NOW - 1000, 'in_flight'),
    );
  });

  it('uses the newest dismissal watermark so a second dismissal suppresses prompts admitted between them', async () => {
    const root = makeScanRoot();
    const ledgerPath = writeLedger(root, 'two-dismissal-watermarks', [
      inFlight('p1', NOW - 5000),
    ]);
    appendPromptLedgerRecoveryDismissed(ledgerPath, NOW - 4000);
    appendPromptLedgerRecord(ledgerPath, inFlight('p2', NOW - 3000));
    appendPromptLedgerRecoveryDismissed(ledgerPath, NOW - 2000);

    expect(await readRestartRecoveryState(ledgerPath)).toEqual({
      kind: 'settled',
    });
  });

  it('reports a lifecycle interruption admitted after a dismissal watermark', async () => {
    const root = makeScanRoot();
    const ledgerPath = writeLedger(root, 'post-watermark-interruption', [
      inFlight('p1', NOW - 5000),
    ]);
    appendPromptLedgerRecoveryDismissed(ledgerPath, NOW - 4000);
    appendPromptLedgerRecord(ledgerPath, inFlight('p2', NOW - 3000));
    appendPromptLedgerRecord(
      ledgerPath,
      terminal('p2', NOW - 2000, 'error', 'daemon_shutdown'),
    );

    expect(await readRestartRecoveryState(ledgerPath)).toEqual(
      interrupted(NOW - 2000, 'daemon_shutdown'),
    );
  });

  it('reports a completed terminal admitted after a dismissal watermark as settled', async () => {
    const root = makeScanRoot();
    const ledgerPath = writeLedger(root, 'post-watermark-completed', [
      inFlight('p1', NOW - 5000),
    ]);
    appendPromptLedgerRecoveryDismissed(ledgerPath, NOW - 4000);
    appendPromptLedgerRecord(ledgerPath, inFlight('p2', NOW - 3000));
    appendPromptLedgerRecord(
      ledgerPath,
      terminal('p2', NOW - 2000, 'completed'),
    );

    expect(await readRestartRecoveryState(ledgerPath)).toEqual({
      kind: 'settled',
    });
  });

  it('does not resurrect a dismissed prompt whose admission aged out of the tail when a terminal lands after the watermark', async () => {
    const root = makeScanRoot();
    const ledgerPath = writeLedger(root, 'dismissed-admission-aged-out', [
      inFlight('p1', NOW - 5000),
    ]);
    for (let i = 0; i < 600; i += 1) {
      const id = `filler-${i}`;
      appendPromptLedgerRecord(ledgerPath, inFlight(id, NOW - 3000 + i));
      appendPromptLedgerRecord(
        ledgerPath,
        terminal(id, NOW - 3000 + i, 'completed'),
      );
    }
    appendPromptLedgerRecoveryDismissed(ledgerPath, NOW - 1000);
    appendPromptLedgerRecord(
      ledgerPath,
      terminal('p1', NOW - 500, 'interrupted', 'daemon_lost'),
    );

    expect(await readRestartRecoveryState(ledgerPath)).toEqual({
      kind: 'settled',
    });
  });

  it('reports the newest undismissed record as lastActivityAt even when it is a superseded orphan in_flight', async () => {
    const root = makeScanRoot();
    const ledgerPath = writeLedger(root, 'superseded-future-activity', [
      inFlight('p1', NOW + 60_000),
      inFlight('p2', NOW - 2000),
      terminal('p2', NOW - 1000, 'completed'),
      inFlight('p3', NOW - 500),
    ]);

    expect(await readRestartRecoveryState(ledgerPath)).toEqual(
      interrupted(NOW + 60_000, 'in_flight'),
    );
  });

  it('pins the documented bound: a dismissal stops suppressing once its watermark leaves the tail', async () => {
    const root = makeScanRoot();
    const ledgerPath = writeLedger(root, 'dismissal-tail-bound', [
      inFlight('p1', NOW - 5000),
    ]);
    appendPromptLedgerRecoveryDismissed(ledgerPath, NOW - 4000);

    // While the watermark is inside the window a late reconciled terminal for
    // the dismissed prompt id stays suppressed.
    appendPromptLedgerRecord(
      ledgerPath,
      terminal('p1', NOW - 3500, 'interrupted', 'daemon_lost'),
    );
    expect(await readRestartRecoveryState(ledgerPath)).toEqual({
      kind: 'settled',
    });

    // Push the watermark out of the 64 KiB classification window with settled
    // traffic. The scan is deliberately single-read and bounded, so suppression
    // ends here; a later reconciled terminal for that same id re-surfaces the
    // row. Both design docs and the protocol reference state this bound.
    for (let i = 0; i < 600; i += 1) {
      const id = `filler-${i}`;
      appendPromptLedgerRecord(ledgerPath, inFlight(id, NOW - 3000 + i));
      appendPromptLedgerRecord(
        ledgerPath,
        terminal(id, NOW - 3000 + i, 'completed'),
      );
    }
    appendPromptLedgerRecord(
      ledgerPath,
      terminal('p1', NOW - 1000, 'interrupted', 'daemon_lost'),
    );

    expect(await readRestartRecoveryState(ledgerPath)).toEqual(
      interrupted(NOW - 1000, 'daemon_lost'),
    );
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

describe('evaluateRestartRecoveryEntries crash-loop and metadata invariants', () => {
  it('trips the circuit breaker on the 4th daemon_lost interruption and never false-trips on queued prompts in a single crash', () => {
    const daemonLost = evaluateRestartRecoveryEntries([
      { v: 1, promptId: 'p1', state: 'in_flight', at: NOW - 8_000 },
      {
        v: 1,
        promptId: 'p1',
        terminal: 'interrupted',
        code: 'daemon_lost',
        at: NOW - 7_000,
      },
      { v: 1, promptId: 'p2', state: 'in_flight', at: NOW - 6_000 },
      {
        v: 1,
        promptId: 'p2',
        terminal: 'interrupted',
        code: 'daemon_lost',
        at: NOW - 5_000,
      },
      { v: 1, promptId: 'p3', state: 'in_flight', at: NOW - 4_000 },
      {
        v: 1,
        promptId: 'p3',
        terminal: 'interrupted',
        code: 'daemon_lost',
        at: NOW - 3_000,
      },
      { v: 1, promptId: 'p4', state: 'in_flight', at: NOW - 2_000 },
      {
        v: 1,
        promptId: 'p4',
        terminal: 'interrupted',
        code: 'daemon_lost',
        at: NOW - 1_000,
      },
    ]);
    expect(daemonLost.unplannedRecoveryCount).toBe(3);
    expect(daemonLost.autoContinueCircuitBroken).toBe(true);

    const singleCrashQueued = evaluateRestartRecoveryEntries([
      { v: 1, promptId: 'q1', state: 'in_flight', at: NOW - 4_000 },
      { v: 1, promptId: 'q2', state: 'in_flight', at: NOW - 3_000 },
      { v: 1, promptId: 'q3', state: 'in_flight', at: NOW - 2_000 },
      { v: 1, promptId: 'q4', state: 'in_flight', at: NOW - 1_000 },
    ]);
    expect(singleCrashQueued.unplannedRecoveryCount).toBe(0);
    expect(singleCrashQueued.autoContinueCircuitBroken).toBe(false);

    for (let queued = 1; queued <= 6; queued += 1) {
      const batch = [
        ...Array.from({ length: queued }, (_, i) => ({
          v: 1 as const,
          promptId: `qc${i}`,
          state: 'in_flight' as const,
          at: NOW - 10_000 + i * 10,
        })),
        ...Array.from({ length: queued }, (_, i) => ({
          v: 1 as const,
          promptId: `qc${i}`,
          terminal: 'error' as const,
          code: 'channel_closed',
          at: NOW - 5_000 + i * 10,
        })),
      ];
      const swept = evaluateRestartRecoveryEntries(batch);
      expect(swept.unplannedRecoveryCount).toBe(0);
      expect(swept.autoContinueCircuitBroken).toBe(false);
    }

    const mixedSiblingBatch = evaluateRestartRecoveryEntries([
      { v: 1, promptId: 'm1', state: 'in_flight', at: NOW - 7_000 },
      { v: 1, promptId: 'm2', state: 'in_flight', at: NOW - 6_900 },
      {
        v: 1,
        promptId: 'm1',
        terminal: 'error',
        code: 'channel_closed',
        at: NOW - 6_000,
      },
      {
        v: 1,
        promptId: 'm2',
        terminal: 'error',
        code: 'channel_closed',
        at: NOW - 5_900,
      },
      {
        v: 1,
        kind: 'auto_continue_attempt',
        promptId: 'm2',
        cause: 'channel_closed',
        attempt: 1,
        at: NOW - 5_000,
      },
      { v: 1, promptId: 'm3', state: 'in_flight', at: NOW - 4_000 },
      {
        v: 1,
        promptId: 'm3',
        terminal: 'error',
        code: 'daemon_lost',
        at: NOW - 3_000,
      },
    ]);
    expect(mixedSiblingBatch.unplannedRecoveryCount).toBe(1);
    expect(mixedSiblingBatch.autoContinueCircuitBroken).toBe(false);
  });

  it('does not count planned auto-continue attempts toward the crash budget', () => {
    const details = evaluateRestartRecoveryEntries([
      { v: 1, promptId: 'p1', state: 'in_flight', at: NOW - 8_000 },
      {
        v: 1,
        promptId: 'p1',
        terminal: 'error',
        code: 'daemon_shutdown',
        at: NOW - 7_000,
      },
      {
        v: 1,
        kind: 'auto_continue_attempt',
        promptId: 'p1',
        cause: 'daemon_shutdown',
        attempt: 0,
        at: NOW - 6_900,
      },
      { v: 1, promptId: 'p2', state: 'in_flight', at: NOW - 6_000 },
      {
        v: 1,
        promptId: 'p2',
        terminal: 'error',
        code: 'daemon_lost',
        at: NOW - 5_000,
      },
      { v: 1, promptId: 'p3', state: 'in_flight', at: NOW - 4_000 },
    ]);
    expect(details.unplannedRecoveryCount).toBe(1);
    expect(details.autoContinueCircuitBroken).toBe(false);
  });

  it('resets crash-loop count on normal completion and settles when a continuation is user-cancelled', () => {
    const completedReset = evaluateRestartRecoveryEntries([
      { v: 1, promptId: 'c1', state: 'in_flight', at: NOW - 9_000 },
      {
        v: 1,
        kind: 'auto_continue_attempt',
        promptId: 'c1',
        cause: 'in_flight',
        attempt: 1,
        at: NOW - 8_500,
      },
      { v: 1, promptId: 'c2', state: 'in_flight', at: NOW - 8_000 },
      {
        v: 1,
        kind: 'auto_continue_attempt',
        promptId: 'c2',
        cause: 'in_flight',
        attempt: 2,
        at: NOW - 7_500,
      },
      { v: 1, promptId: 'c3', state: 'in_flight', at: NOW - 7_000 },
      {
        v: 1,
        kind: 'auto_continue_attempt',
        promptId: 'c3',
        cause: 'in_flight',
        attempt: 3,
        at: NOW - 6_500,
      },
      { v: 1, promptId: 'c3', terminal: 'completed', at: NOW - 6_000 },
      { v: 1, promptId: 'c4', state: 'in_flight', at: NOW - 5_000 },
    ]);
    expect(completedReset.unplannedRecoveryCount).toBe(0);
    expect(completedReset.autoContinueCircuitBroken).toBe(false);

    const cancelledContinuation = evaluateRestartRecoveryEntries([
      { v: 1, promptId: 'k1', state: 'in_flight', at: NOW - 5_000 },
      {
        v: 1,
        kind: 'auto_continue_attempt',
        promptId: 'k1',
        cause: 'in_flight',
        attempt: 1,
        at: NOW - 4_500,
      },
      { v: 1, promptId: 'k2', state: 'in_flight', at: NOW - 4_000 },
      { v: 1, promptId: 'k2', terminal: 'cancelled', at: NOW - 3_000 },
    ]);
    expect(cancelledContinuation.state).toEqual({ kind: 'settled' });
    expect(cancelledContinuation.unplannedRecoveryCount).toBe(0);
  });
});
