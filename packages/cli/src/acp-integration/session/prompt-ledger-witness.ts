/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import type { SessionRecoveryPlan } from '@qwen-code/qwen-code-core';
import { statSync } from 'node:fs';
import {
  danglingInFlightPromptIds,
  isPromptLedgerTerminalRecord,
  readPromptLedgerRecordsAsync,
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

export type PromptLedgerWitness = ReturnType<typeof createPromptLedgerWitness>;

/**
 * A turn may legitimately settle end_turn on
 * a closed tool pair (a final `todo_write` with no trailing model
 * text); the tail classifier reads that `user` `functionResponse` as
 * an interrupted tool-result submission, and the ledger is the only
 * witness that the turn settled. A tail carrying a real prompt text is
 * a genuine interrupted prompt and keeps the banner.
 *
 * Accepted residual: self-driven turns (notification / cron / goal)
 * write no `in_flight` record — the ledger records control-plane prompt
 * admissions only — so a self-driven turn that crashed on a closed tool
 * pair is indistinguishable from the settled case (its newest record is
 * an earlier prompt's terminal) and is cleared too. A clear reports
 * `kind: 'clean'`, `canContinue: false`, which hides the whole recovery
 * banner; a pending user prompt carries text (or a dangling call) and
 * keeps its banner.
 */
export async function isLedgerClearedInterruptedTail(
  witness: PromptLedgerWitness | undefined,
  plan: SessionRecoveryPlan,
): Promise<boolean> {
  if (plan.kind !== 'interrupted_prompt') return false;
  if (witness === undefined) return false;
  let records: readonly PromptLedgerRecord[] | undefined;
  try {
    records = await witness();
  } catch {
    return false;
  }
  if (records === undefined) return false;
  // A prompt admitted in this session that never settled: the dangling
  // tail may belong to ITS turn, and a terminal written by an EARLIER
  // prompt cannot certify it — any dangling `in_flight` record vetoes.
  // (`in_flight` is written at admission, before dispatch, so a
  // later-admitted prompt legitimately has no terminal yet.)
  if (danglingInFlightPromptIds(records).length > 0) return false;
  if (!isClosedToolResultTail(plan)) return false;
  const newest = records.at(-1);
  return (
    newest !== undefined &&
    isPromptLedgerTerminalRecord(newest) &&
    newest.terminal === 'completed' &&
    newest.stopReason === 'end_turn'
  );
}

/**
 * Whether the trailing user run of an `interrupted_prompt` plan is a pure
 * closed tool-result submission: every part is a `functionResponse` whose
 * `functionCall` exists in the history. A tail carrying any other part (a
 * real prompt text) is not one.
 */
function isClosedToolResultTail(plan: SessionRecoveryPlan): boolean {
  const parts = plan.continuation?.parts;
  if (!parts || parts.length === 0) return false;
  const callIds = new Set<string>();
  for (const entry of plan.originalApiHistory) {
    for (const part of entry.parts ?? []) {
      const id = part.functionCall?.id;
      if (id) callIds.add(id);
    }
  }
  return parts.every((part) => {
    const id = part.functionResponse?.id;
    return id !== undefined && callIds.has(id);
  });
}
