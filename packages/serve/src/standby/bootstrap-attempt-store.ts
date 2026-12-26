/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export interface BootstrapAndPromptReceipt {
  readonly sessionId: string;
  readonly promptId: string;
  readonly promptAttemptId: string;
  readonly clientId: string;
  readonly lastEventId: string;
  readonly eventEpoch: string;
  readonly bootstrapHit: boolean;
  readonly observedModel: string;
  readonly observedMode: string;
  readonly sourceType: string;
  readonly sourcePersisted: boolean;
  readonly t3_container_in_ms: number;
  readonly t4_llm_request_sent_ms?: number;
}

export type FusedAttemptOutcome =
  | { readonly kind: 'admitted'; readonly receipt: BootstrapAndPromptReceipt }
  | { readonly kind: 'rolled_back' };

export interface BootstrapAttemptClaim {
  commit(receipt: BootstrapAndPromptReceipt): void;
  rollback(): void;
}

export type BootstrapAttemptClaimResult =
  | { readonly ok: true; readonly claim: BootstrapAttemptClaim }
  | {
      readonly ok: false;
      readonly code: 'ATTEMPT_IN_FLIGHT' | 'SESSION_ALREADY_EXISTS';
    };

export type FusedAttemptLookupResult =
  | {
      readonly kind: 'admitted';
      readonly receipt: BootstrapAndPromptReceipt;
      readonly workspaceCwd: string;
    }
  | {
      readonly kind: 'in_flight';
      readonly promise: Promise<FusedAttemptOutcome>;
      readonly workspaceCwd: string;
    }
  | { readonly kind: 'none' };

interface InFlightAttempt {
  readonly sessionKey: string;
  readonly attemptKey: string;
  readonly workspaceCwd: string;
  readonly promise: Promise<FusedAttemptOutcome>;
  readonly resolve: (outcome: FusedAttemptOutcome) => void;
}

interface FinalizedAttempt {
  readonly sessionKey: string;
  readonly attemptKey: string;
  readonly workspaceCwd: string;
  readonly receipt: BootstrapAndPromptReceipt;
  readonly expiresAtMs: number;
}

const MAX_FINALIZED_RECEIPTS = 512;
const FINALIZED_RECEIPT_TTL_MS = 15 * 60_000;

function makeCompositeKey(sessionKey: string, attemptKey: string): string {
  return `${sessionKey}\0${attemptKey}`;
}

export class BootstrapAttemptStore {
  private readonly inFlightBySession = new Map<string, InFlightAttempt>();
  private readonly finalizedByKey = new Map<string, FinalizedAttempt>();
  private readonly finalizedAttemptKeyBySession = new Map<string, string>();

  claim(
    sessionId: string,
    promptAttemptId: string,
    workspaceCwd: string,
  ): BootstrapAttemptClaimResult {
    const now = Date.now();
    this.pruneExpired(now);
    const sessionKey = sessionId.toLowerCase();
    const attemptKey = promptAttemptId.toLowerCase();

    const active = this.inFlightBySession.get(sessionKey);
    if (active) {
      return {
        ok: false,
        code:
          active.attemptKey === attemptKey
            ? 'ATTEMPT_IN_FLIGHT'
            : 'SESSION_ALREADY_EXISTS',
      };
    }

    if (this.finalizedAttemptKeyBySession.has(sessionKey)) {
      return { ok: false, code: 'SESSION_ALREADY_EXISTS' };
    }

    let resolvePromise!: (outcome: FusedAttemptOutcome) => void;
    const promise = new Promise<FusedAttemptOutcome>((resolve) => {
      resolvePromise = resolve;
    });

    const record: InFlightAttempt = {
      sessionKey,
      attemptKey,
      workspaceCwd,
      promise,
      resolve: resolvePromise,
    };
    this.inFlightBySession.set(sessionKey, record);

    let settled = false;
    const claim: BootstrapAttemptClaim = {
      commit: (receipt) => {
        if (settled) return;
        settled = true;
        if (this.inFlightBySession.get(sessionKey) === record) {
          this.inFlightBySession.delete(sessionKey);
        }
        const compositeKey = makeCompositeKey(sessionKey, attemptKey);
        const finalized: FinalizedAttempt = {
          sessionKey,
          attemptKey,
          workspaceCwd,
          receipt,
          expiresAtMs: Date.now() + FINALIZED_RECEIPT_TTL_MS,
        };
        this.finalizedByKey.delete(compositeKey);
        this.finalizedByKey.set(compositeKey, finalized);
        this.finalizedAttemptKeyBySession.set(sessionKey, attemptKey);
        this.enforceCapacity();
        record.resolve({ kind: 'admitted', receipt });
      },
      rollback: () => {
        if (settled) return;
        settled = true;
        if (this.inFlightBySession.get(sessionKey) === record) {
          this.inFlightBySession.delete(sessionKey);
        }
        record.resolve({ kind: 'rolled_back' });
      },
    };
    return { ok: true, claim };
  }

  lookup(sessionId: string, promptAttemptId: string): FusedAttemptLookupResult {
    const now = Date.now();
    this.pruneExpired(now);
    const sessionKey = sessionId.toLowerCase();
    const attemptKey = promptAttemptId.toLowerCase();
    const compositeKey = makeCompositeKey(sessionKey, attemptKey);

    const finalized = this.finalizedByKey.get(compositeKey);
    if (finalized) {
      // Touch LRU order.
      this.finalizedByKey.delete(compositeKey);
      this.finalizedByKey.set(compositeKey, finalized);
      return {
        kind: 'admitted',
        receipt: finalized.receipt,
        workspaceCwd: finalized.workspaceCwd,
      };
    }

    const active = this.inFlightBySession.get(sessionKey);
    if (active && active.attemptKey === attemptKey) {
      return {
        kind: 'in_flight',
        promise: active.promise,
        workspaceCwd: active.workspaceCwd,
      };
    }

    return { kind: 'none' };
  }

  async waitForAllInFlight(): Promise<void> {
    const pending = [...this.inFlightBySession.values()].map((entry) =>
      entry.promise.then(
        () => undefined,
        () => undefined,
      ),
    );
    if (pending.length > 0) {
      await Promise.all(pending);
    }
  }

  private enforceCapacity(): void {
    while (this.finalizedByKey.size > MAX_FINALIZED_RECEIPTS) {
      const oldestKey = this.finalizedByKey.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = this.finalizedByKey.get(oldestKey);
      this.finalizedByKey.delete(oldestKey);
      if (
        oldest &&
        this.finalizedAttemptKeyBySession.get(oldest.sessionKey) ===
          oldest.attemptKey
      ) {
        this.finalizedAttemptKeyBySession.delete(oldest.sessionKey);
      }
    }
  }

  private pruneExpired(now: number): void {
    for (const [key, entry] of this.finalizedByKey) {
      if (entry.expiresAtMs <= now) {
        this.finalizedByKey.delete(key);
        if (
          this.finalizedAttemptKeyBySession.get(entry.sessionKey) ===
          entry.attemptKey
        ) {
          this.finalizedAttemptKeyBySession.delete(entry.sessionKey);
        }
      }
    }
  }
}
