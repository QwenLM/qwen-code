/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs, {
  appendFileSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as promptLedger from '@qwen-code/acp-bridge/promptLedger';
import {
  appendPromptLedgerRecord,
  type PromptLedgerRecord,
} from '@qwen-code/acp-bridge/promptLedger';
import {
  hasIntactRecoverySourceTail,
  MAX_RESTART_RECOVERY_ITEMS,
  scanRestartRecoveries,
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
  sessionService: { getPromptLedgerPath(sessionId: string): string };
} {
  const root = mkdtempSync(path.join(tmpdir(), 'restart-recovery-scan-'));
  roots.push(root);
  const ledgerPath = (sessionId: string) =>
    path.join(root, `${sessionId}.ledger.jsonl`);
  return {
    root,
    ledgerPath,
    sessionService: { getPromptLedgerPath: ledgerPath },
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

describe('scanRestartRecoveries', () => {
  it('lists a crash with no terminal as in_flight', async () => {
    const root = makeScanRoot();
    writeLedger(root, 'crashed', [inFlight('p1', NOW)]);

    expect(
      await scanRestartRecoveries({
        sessionService: root.sessionService,
        sessionIds: ['crashed'],
        sinceMs: WINDOW_START,
      }),
    ).toEqual({
      items: [
        {
          sessionId: 'crashed',
          lastActivityAt: new Date(NOW).toISOString(),
          interruption: 'in_flight',
        },
      ],
      truncated: false,
    });
  });

  it('omits a session whose live prompt is still running', async () => {
    const root = makeScanRoot();
    writeLedger(root, 'running', [inFlight('p1', NOW)]);

    expect(
      (
        await scanRestartRecoveries({
          sessionService: root.sessionService,
          sessionIds: ['running'],
          sinceMs: WINDOW_START,
          isSessionLiveActive: (sessionId) => sessionId === 'running',
        })
      ).items,
    ).toEqual([]);
  });

  it.each([
    ['daemon_shutdown', 'daemon_shutdown'],
    ['daemon_lost', 'daemon_lost'],
    [undefined, 'interrupted'],
  ] as const)(
    'lists an interrupted terminal with code %s',
    async (code, expected) => {
      const root = makeScanRoot();
      writeLedger(root, 's1', [
        inFlight('p1', NOW - 1000),
        terminal('p1', NOW, 'interrupted', code),
      ]);

      expect(
        (
          await scanRestartRecoveries({
            sessionService: root.sessionService,
            sessionIds: ['s1'],
            sinceMs: WINDOW_START,
          })
        ).items,
      ).toEqual([
        {
          sessionId: 's1',
          lastActivityAt: new Date(NOW).toISOString(),
          interruption: expected,
        },
      ]);
    },
  );

  it.each(['completed', 'cancelled', 'error'] as const)(
    'skips a session whose newest prompt ended %s',
    async (outcome) => {
      const root = makeScanRoot();
      writeLedger(root, 'settled', [
        inFlight('p1', NOW - 1000),
        terminal('p1', NOW, outcome),
      ]);

      expect(
        (
          await scanRestartRecoveries({
            sessionService: root.sessionService,
            sessionIds: ['settled'],
            sinceMs: WINDOW_START,
          })
        ).items,
      ).toEqual([]);
    },
  );

  it('parses an oversized ledger whose newest record is in the tail', async () => {
    const root = makeScanRoot();
    const records = Array.from({ length: 1500 }, (_, index) =>
      inFlight(`p${index}`, NOW - (1500 - index)),
    );
    writeLedger(root, 'long-ledger', records);

    expect(
      (
        await scanRestartRecoveries({
          sessionService: root.sessionService,
          sessionIds: ['long-ledger'],
          sinceMs: WINDOW_START,
        })
      ).items,
    ).toEqual([
      {
        sessionId: 'long-ledger',
        lastActivityAt: new Date(NOW - 1).toISOString(),
        interruption: 'in_flight',
      },
    ]);
  });

  it('does not claim a stale in-flight record older than the bounded tail', async () => {
    const root = makeScanRoot();
    const records: PromptLedgerRecord[] = [
      inFlight('stale', WINDOW_START - 60_000),
    ];
    for (let index = 0; index < 2000; index += 1) {
      records.push(terminal(`p${index}`, NOW - index, 'completed'));
    }
    writeLedger(root, 'stale-beyond-tail', records);

    expect(
      (
        await scanRestartRecoveries({
          sessionService: root.sessionService,
          sessionIds: ['stale-beyond-tail'],
          sinceMs: WINDOW_START,
        })
      ).items,
    ).toEqual([]);
  });

  it.each(['daemon_shutdown', 'channel_closed'] as const)(
    'lists a terminal error caused by %s',
    async (code) => {
      const root = makeScanRoot();
      writeLedger(root, 'lifecycle-error', [
        inFlight('p1', NOW - 1000),
        terminal('p1', NOW, 'error', code),
      ]);

      expect(
        (
          await scanRestartRecoveries({
            sessionService: root.sessionService,
            sessionIds: ['lifecycle-error'],
            sinceMs: WINDOW_START,
          })
        ).items,
      ).toEqual([
        {
          sessionId: 'lifecycle-error',
          lastActivityAt: new Date(NOW).toISOString(),
          interruption: code,
        },
      ]);
    },
  );

  it('keeps a queued prompt when an older prompt completes later', async () => {
    const root = makeScanRoot();
    writeLedger(root, 'queued-behind-completion', [
      inFlight('p1', NOW - 3000),
      inFlight('p2', NOW - 2000),
      terminal('p1', NOW - 1000, 'completed'),
    ]);

    expect(
      (
        await scanRestartRecoveries({
          sessionService: root.sessionService,
          sessionIds: ['queued-behind-completion'],
          sinceMs: WINDOW_START,
        })
      ).items,
    ).toEqual([
      {
        sessionId: 'queued-behind-completion',
        lastActivityAt: new Date(NOW - 1000).toISOString(),
        interruption: 'in_flight',
      },
    ]);
  });

  it('uses the newest record for the window even when an older prompt is in flight', async () => {
    const root = makeScanRoot();
    writeLedger(root, 'old-flight-newer-terminal', [
      inFlight('p1', NOW - 2 * 60 * 60 * 1000),
      terminal('p2', NOW - 1000, 'interrupted', 'daemon_lost'),
    ]);

    expect(
      (
        await scanRestartRecoveries({
          sessionService: root.sessionService,
          sessionIds: ['old-flight-newer-terminal'],
          sinceMs: WINDOW_START,
        })
      ).items,
    ).toEqual([
      {
        sessionId: 'old-flight-newer-terminal',
        lastActivityAt: new Date(NOW - 1000).toISOString(),
        interruption: 'in_flight',
      },
    ]);
  });

  it('skips an unrelated terminal error with a code', async () => {
    const root = makeScanRoot();
    writeLedger(root, 'model-error', [
      inFlight('p1', NOW - 1000),
      terminal('p1', NOW, 'error', 'upstream_error'),
    ]);

    expect(
      (
        await scanRestartRecoveries({
          sessionService: root.sessionService,
          sessionIds: ['model-error'],
          sinceMs: WINDOW_START,
        })
      ).items,
    ).toEqual([]);
  });

  it('uses the newest prompt, not an older interrupted one', async () => {
    const root = makeScanRoot();
    writeLedger(root, 'moved-on', [
      inFlight('p1', NOW - 3000),
      terminal('p1', NOW - 2000, 'interrupted', 'daemon_lost'),
      inFlight('p2', NOW - 1000),
      terminal('p2', NOW, 'completed'),
    ]);

    expect(
      (
        await scanRestartRecoveries({
          sessionService: root.sessionService,
          sessionIds: ['moved-on'],
          sinceMs: WINDOW_START,
        })
      ).items,
    ).toEqual([]);
  });

  it('lists a session whose newest prompt is interrupted after an older clean one', async () => {
    const root = makeScanRoot();
    writeLedger(root, 'latest-interrupted', [
      inFlight('p1', NOW - 3000),
      terminal('p1', NOW - 2000, 'completed'),
      inFlight('p2', NOW - 1000),
      terminal('p2', NOW, 'interrupted', 'daemon_shutdown'),
    ]);

    expect(
      (
        await scanRestartRecoveries({
          sessionService: root.sessionService,
          sessionIds: ['latest-interrupted'],
          sinceMs: WINDOW_START,
        })
      ).items,
    ).toEqual([
      {
        sessionId: 'latest-interrupted',
        lastActivityAt: new Date(NOW).toISOString(),
        interruption: 'daemon_shutdown',
      },
    ]);
  });

  it('skips a missing ledger', async () => {
    const root = makeScanRoot();
    expect(
      (
        await scanRestartRecoveries({
          sessionService: root.sessionService,
          sessionIds: ['never-written'],
          sinceMs: WINDOW_START,
        })
      ).items,
    ).toEqual([]);
  });

  it('skips a ledger whose only record is a torn tail', async () => {
    const root = makeScanRoot();
    const ledgerPath = root.ledgerPath('torn');
    writeLedger(root, 'torn', []);
    appendFileSync(ledgerPath, '{"v":1,"promptId":"p1","state":"in_fl', 'utf8');

    expect(
      (
        await scanRestartRecoveries({
          sessionService: root.sessionService,
          sessionIds: ['torn'],
          sinceMs: WINDOW_START,
        })
      ).items,
    ).toEqual([]);
  });

  it('keeps an earlier valid record when a later tail is torn', async () => {
    const root = makeScanRoot();
    const ledgerPath = writeLedger(root, 'torn-after-flight', [
      inFlight('p1', NOW),
    ]);
    appendFileSync(ledgerPath, '{"v":1,"promptId":"p2', 'utf8');

    expect(
      (
        await scanRestartRecoveries({
          sessionService: root.sessionService,
          sessionIds: ['torn-after-flight'],
          sinceMs: WINDOW_START,
        })
      ).items,
    ).toEqual([
      {
        sessionId: 'torn-after-flight',
        lastActivityAt: new Date(NOW).toISOString(),
        interruption: 'in_flight',
      },
    ]);
  });

  it('skips a record whose timestamp cannot become an ISO string', async () => {
    const root = makeScanRoot();
    writeLedger(root, 'out-of-range', [inFlight('p1', Number.MAX_VALUE)]);

    expect(
      (
        await scanRestartRecoveries({
          sessionService: root.sessionService,
          sessionIds: ['out-of-range'],
          sinceMs: WINDOW_START,
        })
      ).items,
    ).toEqual([]);
  });

  it('falls back to `interrupted` for an oversized terminal code', async () => {
    const root = makeScanRoot();
    writeLedger(root, 'long-code', [
      inFlight('p1', NOW - 1000),
      terminal('p1', NOW, 'interrupted', 'x'.repeat(65)),
    ]);

    expect(
      (
        await scanRestartRecoveries({
          sessionService: root.sessionService,
          sessionIds: ['long-code'],
          sinceMs: WINDOW_START,
        })
      ).items,
    ).toEqual([
      {
        sessionId: 'long-code',
        lastActivityAt: new Date(NOW).toISOString(),
        interruption: 'interrupted',
      },
    ]);
  });

  it('falls back to `interrupted` for a code with control characters', async () => {
    const root = makeScanRoot();
    writeLedger(root, 'bad-code', [
      inFlight('p1', NOW - 1000),
      terminal('p1', NOW, 'interrupted', 'bad\ncode'),
    ]);

    expect(
      (
        await scanRestartRecoveries({
          sessionService: root.sessionService,
          sessionIds: ['bad-code'],
          sinceMs: WINDOW_START,
        })
      ).items,
    ).toEqual([
      {
        sessionId: 'bad-code',
        lastActivityAt: new Date(NOW).toISOString(),
        interruption: 'interrupted',
      },
    ]);
  });

  it('drops an entry older than the window', async () => {
    const root = makeScanRoot();
    writeLedger(root, 'old', [inFlight('p1', WINDOW_START - 1)]);

    expect(
      (
        await scanRestartRecoveries({
          sessionService: root.sessionService,
          sessionIds: ['old'],
          sinceMs: WINDOW_START,
        })
      ).items,
    ).toEqual([]);
  });

  it('drops a ledger whose mtime is older than the window without reading it', async () => {
    const root = makeScanRoot();
    const ledgerPath = writeLedger(root, 'stale', [inFlight('p1', NOW)]);
    const old = new Date(WINDOW_START - 60_000);
    utimesSync(ledgerPath, old, old);

    expect(
      (
        await scanRestartRecoveries({
          sessionService: root.sessionService,
          sessionIds: ['stale'],
          sinceMs: WINDOW_START,
        })
      ).items,
    ).toEqual([]);
  });

  it('sorts newest first and breaks equal-timestamp ties by input order under concurrent heterogeneous reads', async () => {
    const root = makeScanRoot();
    writeLedger(root, 'older', [inFlight('p1', NOW - 2000)]);
    writeLedger(root, 'middle', [inFlight('p1', NOW - 1000)]);
    const tiedIds: string[] = [];
    // Vary file sizes across 120 equal-timestamp ledgers so concurrent async
    // reads complete out of input order, pinning the `left.index - right.index`
    // tiebreak deterministically.
    for (let i = 0; i < 120; i += 1) {
      const id = `tie-${String(i).padStart(3, '0')}`;
      tiedIds.push(id);
      const ledgerPath = root.ledgerPath(id);
      const padLines = i % 3 === 0 ? 400 : i % 3 === 1 ? 80 : 0;
      const lines: string[] = [];
      for (let j = 0; j < padLines; j += 1) {
        lines.push(
          `${JSON.stringify({
            v: 1,
            promptId: `pad-${j}`,
            terminal: 'completed',
            at: NOW - 5000 - j,
          })}\n`,
        );
      }
      lines.push(
        `${JSON.stringify({
          v: 1,
          promptId: 'p1',
          state: 'in_flight',
          at: NOW,
        })}\n`,
      );
      writeFileSync(ledgerPath, lines.join(''), 'utf8');
    }

    const sessionIds = ['older', ...tiedIds, 'middle'];
    const result = await scanRestartRecoveries({
      sessionService: root.sessionService,
      sessionIds,
      sinceMs: WINDOW_START,
    });
    expect(result.items.map((item) => item.sessionId)).toEqual([
      ...tiedIds,
      'middle',
      'older',
    ]);
  });

  it('truncates beyond the per-workspace cap', async () => {
    const root = makeScanRoot();
    const sessionIds = Array.from(
      { length: MAX_RESTART_RECOVERY_ITEMS + 1 },
      (_, index) => `s${index}`,
    );
    for (const [index, sessionId] of sessionIds.entries()) {
      writeLedger(root, sessionId, [inFlight('p1', NOW - index * 1000)]);
    }

    const result = await scanRestartRecoveries({
      sessionService: root.sessionService,
      sessionIds,
      sinceMs: WINDOW_START,
    });
    expect(result.truncated).toBe(true);
    expect(result.items).toHaveLength(MAX_RESTART_RECOVERY_ITEMS);
    expect(result.items[0]?.sessionId).toBe('s0');
    expect(result.items.at(-1)?.sessionId).toBe(
      `s${MAX_RESTART_RECOVERY_ITEMS - 1}`,
    );

    const exact = await scanRestartRecoveries({
      sessionService: root.sessionService,
      sessionIds: sessionIds.slice(0, MAX_RESTART_RECOVERY_ITEMS),
      sinceMs: WINDOW_START,
    });
    expect(exact.truncated).toBe(false);
    expect(exact.items).toHaveLength(MAX_RESTART_RECOVERY_ITEMS);
  });

  it('performs zero main-thread sync filesystem calls and yields to the event loop while scanning', async () => {
    const root = makeScanRoot();
    const sessionIds = Array.from({ length: 64 }, (_, i) => `async-${i}`);
    for (const [index, id] of sessionIds.entries()) {
      writeLedger(root, id, [inFlight('p1', NOW - index * 10)]);
    }
    const statSyncSpy = vi.spyOn(fs, 'statSync');
    const lstatSyncSpy = vi.spyOn(fs, 'lstatSync');
    const openSyncSpy = vi.spyOn(fs, 'openSync');
    const readFileSyncSpy = vi.spyOn(fs, 'readFileSync');
    const syncLedgerSpy = vi.spyOn(promptLedger, 'readPromptLedgerRecords');
    const asyncLedgerSpy = vi.spyOn(
      promptLedger,
      'readPromptLedgerRecordsAsync',
    );

    let immediateFiredBeforeResolve = false;
    let resolved = false;
    const scanPromise = scanRestartRecoveries({
      sessionService: root.sessionService,
      sessionIds,
      sinceMs: WINDOW_START,
    }).then((result) => {
      resolved = true;
      return result;
    });
    setImmediate(() => {
      if (!resolved) immediateFiredBeforeResolve = true;
    });
    const result = await scanPromise;
    expect(result.items).toHaveLength(64);
    expect(immediateFiredBeforeResolve).toBe(true);
    expect(syncLedgerSpy).not.toHaveBeenCalled();
    expect(asyncLedgerSpy).toHaveBeenCalledTimes(64);
    expect(statSyncSpy).not.toHaveBeenCalled();
    expect(lstatSyncSpy).not.toHaveBeenCalled();
    expect(openSyncSpy).not.toHaveBeenCalled();
    expect(readFileSyncSpy).not.toHaveBeenCalled();
  });

  it('skips symlink and FIFO ledger paths safely without blocking', async () => {
    if (process.platform === 'win32') return;
    const root = makeScanRoot();
    const target = writeLedger(root, 'real-target', [inFlight('p1', NOW)]);
    symlinkSync(target, root.ledgerPath('symlink-session'));
    execFileSync('mkfifo', [root.ledgerPath('fifo-session')]);

    const result = await scanRestartRecoveries({
      sessionService: root.sessionService,
      sessionIds: ['symlink-session', 'fifo-session', 'real-target'],
      sinceMs: WINDOW_START,
    });
    expect(result.items.map((item) => item.sessionId)).toEqual(['real-target']);
  });

  it('aborts promptly when the caller signal is aborted', async () => {
    const root = makeScanRoot();
    writeLedger(root, 's1', [inFlight('p1', NOW)]);
    const controller = new AbortController();
    const reason = new Error('client gone');
    controller.abort(reason);

    await expect(
      scanRestartRecoveries({
        sessionService: root.sessionService,
        sessionIds: ['s1'],
        sinceMs: WINDOW_START,
        signal: controller.signal,
      }),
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
