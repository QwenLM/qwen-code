/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { statSync } from 'node:fs';
import {
  readPromptLedgerRecords,
  type PromptLedgerRecord,
} from '@qwen-code/acp-bridge/promptLedger';

/**
 * Trailing bytes of the session's prompt terminal ledger read on the
 * recovery-status path. Records are ~150 bytes, so 32 KiB retains a few
 * hundred records — far more than the newest-record evidence the recovery
 * classification needs. (The 256 KiB load-response window is sized for
 * embedding up to 64 terminal records; a different requirement.)
 */
export const RECOVERY_LEDGER_TAIL_BYTES = 32 * 1024;

/**
 * The minimal config surface the witness factory needs from the daemon
 * process: the session service that owns the per-session ledger layout.
 */
export interface PromptLedgerWitnessConfig {
  getSessionService(): {
    getPromptLedgerPath(sessionId: string): string;
  };
}

/**
 * Options for {@link createPromptLedgerWitness}.
 */
export interface PromptLedgerWitnessOptions {
  /**
   * Whether the runtime hosting this session wires a ledger sink at prompt
   * admission. `false` on non-serve runtimes (the sink is a serve-layer
   * bridge option) and on the daemon's Conversations (live-conversation)
   * runtime, whose children deliberately carry no sink. Without a sink the
   * ledger file is never written, so its absence proves nothing — the
   * witness reads `undefined` (no evidence) instead of `[]`.
   */
  ledgerWired?: boolean;
}

/**
 * Builds the recovery-classification witness for one session: a closure
 * returning the bounded tail of that session's prompt terminal ledger, or
 * `undefined` without usable ledger evidence (unwired session service,
 * unwired sink, I/O error, a file that exists but yields no usable record).
 * A MISSING ledger file reads as `[]` — that is evidence too: on a
 * ledger-wired runtime, a session whose ledger file does not exist never
 * admitted a prompt. A file that EXISTS but coerces to zero records is the
 * opposite signal (swallowed append, lost sidecar, torn-only tail, garbage
 * content) and reads as `undefined` so the classification stays
 * conservative.
 *
 * The read side must degrade to "no evidence" on every failure: a failed
 * read leaves recovery classification conservative (the banner stays), and
 * that is the only safe direction.
 *
 * Extracted from the `QwenAgent` session-construction site so the production
 * wiring (config → session service → ledger path → bounded tail read) is the
 * code under test, not an inline closure that no test executes.
 */
export function createPromptLedgerWitness(
  config: PromptLedgerWitnessConfig,
  sessionId: string,
  options: PromptLedgerWitnessOptions = {},
): () => readonly PromptLedgerRecord[] | undefined {
  const ledgerWired = options.ledgerWired ?? true;
  return () => {
    if (!ledgerWired) return undefined;
    try {
      const ledgerPath = config
        .getSessionService()
        .getPromptLedgerPath(sessionId);
      let size: number;
      try {
        size = statSync(ledgerPath).size;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
        throw error;
      }
      const records = readPromptLedgerRecords(ledgerPath, {
        tailBytes: RECOVERY_LEDGER_TAIL_BYTES,
      });
      return size > 0 && records.length === 0 ? undefined : records;
    } catch {
      return undefined;
    }
  };
}
