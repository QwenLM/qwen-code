/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { appendPromptLedgerRecord } from '@qwen-code/acp-bridge/promptLedger';
import type { ChatRecord } from '@qwen-code/qwen-code-core';
import {
  createPromptLedgerWitness,
  RECOVERY_LEDGER_TAIL_BYTES,
  transcriptTailIsForked,
  type PromptLedgerWitnessConfig,
} from './prompt-ledger-witness.js';

const tmpRoot = mkdtempSync(path.join(tmpdir(), 'prompt-ledger-witness-'));
afterAll(() => {
  rmSync(tmpRoot, { recursive: true, force: true });
});

function ledgerPath(sessionId: string): string {
  return path.join(tmpRoot, `${sessionId}.ledger.jsonl`);
}

function makeConfig(
  sessionId: string,
  overrides: {
    getSessionService?: () => {
      getPromptLedgerPath(sessionId: string): string;
    };
    getPromptLedgerPath?: (id: string) => string;
  } = {},
): {
  config: PromptLedgerWitnessConfig;
  getPromptLedgerPath: ReturnType<typeof vi.fn>;
} {
  const getPromptLedgerPath = vi.fn(
    overrides.getPromptLedgerPath ?? ((id: string) => ledgerPath(id)),
  );
  const config: PromptLedgerWitnessConfig = {
    getSessionService:
      overrides.getSessionService ?? (() => ({ getPromptLedgerPath })),
  };
  return { config, getPromptLedgerPath };
}

describe('createPromptLedgerWitness (recovery classification production wiring)', () => {
  it('resolves the ledger path through the session service for the session id and returns the tail', async () => {
    const { config, getPromptLedgerPath } = makeConfig('session-a');
    appendPromptLedgerRecord(ledgerPath('session-a'), {
      v: 1,
      promptId: 'p1',
      state: 'in_flight',
      at: 1,
    });
    appendPromptLedgerRecord(ledgerPath('session-a'), {
      v: 1,
      promptId: 'p1',
      terminal: 'completed',
      stopReason: 'end_turn',
      at: 2,
    });

    const witness = createPromptLedgerWitness(config, 'session-a');
    const records = await witness();

    expect(getPromptLedgerPath).toHaveBeenCalledWith('session-a');
    expect(records).toEqual([
      { v: 1, promptId: 'p1', state: 'in_flight', at: 1 },
      {
        v: 1,
        promptId: 'p1',
        terminal: 'completed',
        stopReason: 'end_turn',
        at: 2,
      },
    ]);
  });

  it('binds the session id: two witnesses read their own ledgers', async () => {
    const { config } = makeConfig('session-x');
    appendPromptLedgerRecord(ledgerPath('session-x'), {
      v: 1,
      promptId: 'px',
      state: 'in_flight',
      at: 1,
    });
    appendPromptLedgerRecord(ledgerPath('session-y'), {
      v: 1,
      promptId: 'py',
      terminal: 'completed',
      stopReason: 'end_turn',
      at: 2,
    });

    expect(await createPromptLedgerWitness(config, 'session-x')()).toEqual([
      { v: 1, promptId: 'px', state: 'in_flight', at: 1 },
    ]);
    expect(await createPromptLedgerWitness(config, 'session-y')()).toEqual([
      {
        v: 1,
        promptId: 'py',
        terminal: 'completed',
        stopReason: 'end_turn',
        at: 2,
      },
    ]);
  });

  it('reads a missing ledger as an empty tail (no prompt ever admitted), not as a failure', async () => {
    const { config } = makeConfig('session-missing');
    expect(
      await createPromptLedgerWitness(config, 'session-missing')(),
    ).toEqual([]);
  });

  it('maps a failed path resolution to "no evidence" (undefined), never a throw', async () => {
    const throwingConfig: PromptLedgerWitnessConfig = {
      getSessionService: () => {
        throw new Error('session service unwired');
      },
    };
    expect(
      await createPromptLedgerWitness(throwingConfig, 'session-a')(),
    ).toBeUndefined();

    const badPathConfig: PromptLedgerWitnessConfig = {
      getSessionService: () => ({
        getPromptLedgerPath: () => {
          throw new Error('no storage layout');
        },
      }),
    };
    expect(
      await createPromptLedgerWitness(badPathConfig, 'session-a')(),
    ).toBeUndefined();
  });

  it('reads only the bounded tail window on large ledgers', async () => {
    const { config } = makeConfig('session-large');
    // One record is ~100 bytes; write enough to exceed the window.
    const count = Math.ceil((RECOVERY_LEDGER_TAIL_BYTES * 2) / 100);
    for (let i = 0; i < count; i++) {
      appendPromptLedgerRecord(ledgerPath('session-large'), {
        v: 1,
        promptId: `p-${i}`,
        terminal: 'completed',
        stopReason: 'end_turn',
        at: i + 1,
      });
    }

    const records = await createPromptLedgerWitness(config, 'session-large')();
    expect(records).toBeDefined();
    // The newest record survives the window read; the tail is bounded.
    expect(records?.at(-1)).toEqual({
      v: 1,
      promptId: `p-${count - 1}`,
      terminal: 'completed',
      stopReason: 'end_turn',
      at: count,
    });
    expect(records!.length).toBeLessThan(count);
  });

  it('drops a torn tail line and keeps the records before it', async () => {
    const { config } = makeConfig('session-torn');
    appendPromptLedgerRecord(ledgerPath('session-torn'), {
      v: 1,
      promptId: 'p1',
      state: 'in_flight',
      at: 1,
    });
    writeFileSync(ledgerPath('session-torn'), 'garbage', {
      flag: 'a',
      encoding: 'utf8',
    });

    expect(await createPromptLedgerWitness(config, 'session-torn')()).toEqual([
      { v: 1, promptId: 'p1', state: 'in_flight', at: 1 },
    ]);
  });

  it('reports no evidence (undefined) when the runtime wires no ledger sink', async () => {
    const { config } = makeConfig('session-unwired');
    appendPromptLedgerRecord(ledgerPath('session-unwired'), {
      v: 1,
      promptId: 'p1',
      terminal: 'completed',
      stopReason: 'end_turn',
      at: 1,
    });

    const witness = createPromptLedgerWitness(config, 'session-unwired', {
      ledgerWired: false,
    });
    expect(await witness()).toBeUndefined();
  });

  it('reports no evidence for a file that exists but yields no usable record', async () => {
    // A file that was created (or lost) but never coerced to a record —
    // swallowed append, torn-only tail, garbage — is not evidence that no
    // prompt was admitted: the classification must stay conservative.
    const { config } = makeConfig('session-garbage');
    writeFileSync(ledgerPath('session-garbage'), 'not a ledger line\n', {
      encoding: 'utf8',
    });

    expect(
      await createPromptLedgerWitness(config, 'session-garbage')(),
    ).toBeUndefined();
  });

  it('reads a zero-byte ledger file as no evidence, not as an empty tail', async () => {
    // appendFileSync creates the file before writing, so a first
    // admission whose append fails (ENOSPC/EIO, swallowed by the
    // best-effort wrapper) can leave a 0-byte file for a session that
    // DID admit a prompt: it must read as "no evidence", not as the
    // "never admitted" empty tail.
    const { config } = makeConfig('session-zero-byte');
    writeFileSync(ledgerPath('session-zero-byte'), '', { encoding: 'utf8' });

    expect(
      await createPromptLedgerWitness(config, 'session-zero-byte')(),
    ).toBeUndefined();
  });
});

function transcriptRecord(overrides: Partial<ChatRecord> = {}): ChatRecord {
  return {
    uuid: 'record-1',
    parentUuid: null,
    sessionId: 'session-a',
    timestamp: '2026-01-01T00:00:00.000Z',
    cwd: '/tmp',
    version: '1',
    type: 'user',
    message: { role: 'user', parts: [{ text: 'a prompt' }] },
    ...overrides,
  };
}

describe('transcriptTailIsForked', () => {
  it('reports a forked tail when the last visible record carries the fork stamp', () => {
    expect(
      transcriptTailIsForked([
        transcriptRecord({ uuid: 'r1' }),
        transcriptRecord({
          uuid: 'r2',
          forkedFrom: { sessionId: 'source', messageUuid: 'r2' },
        }),
      ]),
    ).toBe(true);
  });

  it('reports a non-forked tail for an unstamped record', () => {
    expect(transcriptTailIsForked([transcriptRecord({ uuid: 'r1' })])).toBe(
      false,
    );
  });

  it('skips trailing system and realtime records to the last visible one', () => {
    expect(
      transcriptTailIsForked([
        transcriptRecord({
          uuid: 'r2',
          forkedFrom: { sessionId: 'source', messageUuid: 'r2' },
        }),
        transcriptRecord({
          uuid: 'r3',
          type: 'system',
          subtype: 'ui_telemetry',
          message: undefined,
        }),
        transcriptRecord({
          uuid: 'r4',
          type: 'user',
          subtype: 'realtime_message',
          message: undefined,
        }),
      ]),
    ).toBe(true);
  });

  it('reports false without resumed data or without any visible record', () => {
    expect(transcriptTailIsForked(undefined)).toBe(false);
    expect(transcriptTailIsForked([])).toBe(false);
    expect(
      transcriptTailIsForked([
        transcriptRecord({
          uuid: 'r1',
          type: 'system',
          subtype: 'ui_telemetry',
          message: undefined,
        }),
      ]),
    ).toBe(false);
  });
});
