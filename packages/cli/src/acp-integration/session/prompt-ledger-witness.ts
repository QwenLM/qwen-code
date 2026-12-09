/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { statSync } from 'node:fs';
import {
  readPromptLedgerRecordsAsync,
  type PromptLedgerRecord,
} from '@qwen-code/acp-bridge/promptLedger';
import type { ChatRecord } from '@qwen-code/qwen-code-core';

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
 * A MISSING ledger file reads as `[]` (no records): only the caller can
 * decide whether that emptiness proves "no prompt was ever admitted" — the
 * serve sink is the only writer, so a missing file also happens for
 * sessions that ran without a sink or whose first append failed before
 * creating the file. A file that EXISTS but coerces to zero records —
 * including the zero-byte file a first append leaves when it creates the
 * file and then fails — is the opposite signal (swallowed append, lost
 * sidecar, torn-only tail, garbage content) and reads as `undefined` so
 * the classification stays conservative.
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
): () => Promise<readonly PromptLedgerRecord[] | undefined> {
  const ledgerWired = options.ledgerWired ?? true;
  return async () => {
    if (!ledgerWired) return undefined;
    try {
      const ledgerPath = config
        .getSessionService()
        .getPromptLedgerPath(sessionId);
      try {
        statSync(ledgerPath);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
        throw error;
      }
      const records = await readPromptLedgerRecordsAsync(ledgerPath, {
        tailBytes: RECOVERY_LEDGER_TAIL_BYTES,
      });
      return records.length === 0 ? undefined : records;
    } catch {
      return undefined;
    }
  };
}

/**
 * Whether the last VISIBLE record of a resumed transcript carries the
 * `forkedFrom` stamp that `SessionService.forkSession` puts on every
 * record it copies — positive proof the classified tail was inherited
 * from the forked source session rather than admitted in this one. A
 * prompt admitted after the fork writes an unstamped record, so the stamp
 * on the tail record only survives while the forked tail is still the
 * tail. Without resumed data (a fresh session) or without any visible
 * record the answer is `false`: the empty-ledger case must not be treated
 * as inherited on anything short of positive fork evidence.
 */
export function transcriptTailIsForked(
  messages: readonly ChatRecord[] | undefined,
): boolean {
  if (!messages) return false;
  for (let i = messages.length - 1; i >= 0; i--) {
    const record = messages[i];
    if (!record?.message || record.subtype === 'realtime_message') continue;
    return record.forkedFrom !== undefined;
  }
  return false;
}
