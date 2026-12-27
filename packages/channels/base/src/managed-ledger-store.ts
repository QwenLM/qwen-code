/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { getGlobalQwenDir, getWorkspaceScopeDirName } from './paths.js';

export interface ManagedLedgerStoreOptions<TState> {
  readonly directory: string;
  readonly identityKey?: string;
  readonly label: string;
  readonly validate: (value: unknown) => value is TState;
}

export interface StrandedLegacyLedgerRaw {
  readonly path: string;
  readonly readable: boolean;
  readonly parsed?: unknown;
}

/**
 * Derive the entry-scoped directory that serializes concurrent instances of
 * the same configured channel entry within a workspace.
 *
 * The lock directory is keyed by the configured entry (channel name + the
 * provider's identity: botId / clientId / endpoint baseUrl) per workspace — NOT
 * by destination — so two instances of the same entry contend for one connection
 * lock even when they target different control-plane destinations. Providers that
 * admit one connection per identity kick the other, so a per-destination lock
 * would let both reach connect() and displace each other. Credentials never define
 * identity.
 */
export function managedChannelEntryDir(
  cwd: string,
  prefix: string,
  entryKeyParts: readonly string[],
): string {
  const entryKey = createHash('sha256')
    .update(entryKeyParts.join('\u0000'))
    .digest('hex')
    .slice(0, 16);
  return join(
    getGlobalQwenDir(),
    'channels',
    getWorkspaceScopeDirName(cwd),
    `${prefix}-${entryKey}`,
  );
}

/**
 * Derive the registration-scoped ledger file beneath an entry directory.
 *
 * The ledger FILE is keyed by the full registration identity (control plane +
 * tenant + channel + actor + workspace + cwd-relative), so a pending message
 * staged under one registration is never loaded or replayed under another — the
 * cross-ownership replay hazard the keying prevents. Identity keying changes only
 * the ledger file beneath the shared entry lock, never the lock itself: a
 * per-destination lock would let a managed and a Legacy owner (or two
 * registrations) run concurrently on one provider identity.
 */
export function managedChannelLedgerFile(
  directory: string,
  identityKey = '',
): string {
  const ledgerKey = createHash('sha256')
    .update(identityKey)
    .digest('hex')
    .slice(0, 16);
  return join(directory, `managed-state-${ledgerKey}.json`);
}

const SIBLING_LEDGER_FILE_PATTERN =
  /^managed-state(-[0-9a-f]{16})?\.json(\.stranded-.+)?$/;

/**
 * Count outbound segments in a stranded legacy ledger whose delivery status is
 * still unknown.
 *
 * Only segments whose status is UNKNOWN are a loss: a definitive receipt
 * (accepted/rejected) proves the outcome, but an absent receipt — or one whose
 * outcome is 'unknown' — does not, so both count toward the unknown-status clause
 * (an `{outcome:'unknown'}` receipt is not a known outcome).
 */
export function countUnsettledManagedOutbound(outboundList: unknown): number {
  if (!Array.isArray(outboundList)) return 0;
  return outboundList.filter((segment) => {
    const receipt =
      segment && typeof segment === 'object'
        ? (segment as { receipt?: { outcome?: unknown } }).receipt
        : undefined;
    return !(
      receipt &&
      (receipt.outcome === 'accepted' || receipt.outcome === 'rejected')
    );
  }).length;
}

/**
 * Check whether a parsed legacy JSON value carries the basic managed ledger
 * arrays (`pending` and `outbound`).
 *
 * A parseable non-ledger (`{}`, `[]`, `null`, or an object without the
 * pending/outbound arrays) is not a quiescent empty ledger: it is an unrecognized
 * file whose claims are unknown. Flag it unreadable so the notice reports a
 * possible loss, never a loss-free "0 pending / 0 outbound" all-clear.
 */
export function isManagedLegacyLedgerShape(
  value: unknown,
): value is { pending: unknown[]; outbound: unknown[] } {
  return (
    !!value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Array.isArray((value as { pending?: unknown }).pending) &&
    Array.isArray((value as { outbound?: unknown }).outbound)
  );
}

/**
 * Atomic, fail-closed JSON ledger store shared by managed channel adapters.
 * Every provider supplies only its directory keying, state schema validator,
 * and display label; atomic tmp+fsync+rename persistence, read/parse/validate
 * error framing, and legacy `managed-state.json` archival live here once.
 */
export class ManagedLedgerStore<TState> {
  readonly directory: string;
  readonly file: string;
  private readonly label: string;
  private readonly validate: (value: unknown) => value is TState;

  constructor(options: ManagedLedgerStoreOptions<TState>) {
    this.directory = options.directory;
    this.file = managedChannelLedgerFile(
      options.directory,
      options.identityKey ?? '',
    );
    this.label = options.label;
    this.validate = options.validate;
  }

  load(): TState | undefined {
    // Name the file and keep the cause, and keep an I/O failure distinguishable
    // from a corrupt state: the directory holds a ledger per registration, so the
    // operator must know WHICH file is unreadable (e.g. EISDIR) versus merely
    // invalid, while a sibling registration's healthy ledger sits beside it.
    let raw: string;
    try {
      raw = readFileSync(this.file, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw new Error(
        `Managed ${this.label} state at ${this.file} could not be read; restore it before restarting.`,
        { cause: error },
      );
    }
    let value: unknown;
    try {
      value = JSON.parse(raw);
    } catch (error) {
      throw new Error(
        `Managed ${this.label} state at ${this.file} is not valid JSON; restore it before restarting.`,
        { cause: error },
      );
    }
    if (!this.validate(value)) {
      throw new Error(
        `Managed ${this.label} state at ${this.file} is invalid; restore it before restarting.`,
      );
    }
    return value;
  }

  save(state: TState): void {
    mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    const temporary = join(this.directory, `${randomUUID()}.tmp`);
    try {
      const fd = openSync(temporary, 'wx', 0o600);
      try {
        writeFileSync(fd, JSON.stringify(state));
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      renameSync(temporary, this.file);
    } catch (error) {
      // Keep the underlying fs error (ENOSPC/EACCES/EIO…) as the cause so the
      // adapter's loss diagnostic names the real fault instead of only the fixed
      // sentence (#17432 R1-3). The fixed sentence keeps platform data out of the
      // message.
      throw new Error(
        `Managed ${this.label} state could not be saved; admission stopped.`,
        { cause: error },
      );
    } finally {
      rmSync(temporary, { force: true });
    }
  }

  /**
   * The pre-registration-identity ledger this entry used before the upgrade.
   *
   * A sibling `managed-state.json` is stranded by the upgrade: its
   * staged-but-unadmitted claims were never seen by the control plane (only
   * `submitInbound` makes a claim visible), and the fresh ledger's cursor starts at
   * the current provider tip, so the claims' older events are never re-fetched.
   * Report the path and its counts so the drop is explicit, never silent.
   *
   * Detection is NOT gated on the identity-keyed ledger being absent: a rollback to
   * the pre-upgrade build can stage fresh claims into `managed-state.json` after a
   * keyed ledger already exists, and those must still be reported (R2-6). The legacy
   * ledger is NOT adopted — adopting it would replay one registration's pending
   * into another, the cross-ownership hazard the identity keying prevents.
   *
   * `readable` distinguishes a legacy whose contents could not be read or parsed
   * (counts unknown, reported as 0 but flagged) from one that parsed to an empty
   * ledger: an unreadable legacy certainly strands whatever it held, so the caller
   * must not render it as a quiescent "nothing was lost" (R3-1).
   */
  readStrandedLegacy(): StrandedLegacyLedgerRaw | undefined {
    const legacyPath = join(this.directory, 'managed-state.json');
    if (!existsSync(legacyPath)) return undefined;
    try {
      const parsed: unknown = JSON.parse(readFileSync(legacyPath, 'utf8'));
      return { path: legacyPath, readable: true, parsed };
    } catch {
      return { path: legacyPath, readable: false };
    }
  }

  /**
   * Archive a reported legacy ledger so it is not re-announced on every later start
   * (and a second registration of the entry is not told the first registration's
   * claims were its own, R2-6). Renaming — not deleting — keeps the stranded claims
   * inspectable, and a rollback that stages a fresh `managed-state.json` is detected
   * again on the next upgrade. This never adopts the claims into the keyed ledger.
   *
   * The caller archives only once the start succeeds, so a failed first start leaves
   * the file for a rollback to recover (R3-2); the notice then simply repeats on the
   * retry. Returns the archived path, or undefined when there is nothing to archive
   * or the rename fails (the file then stays and is reported again next start —
   * degraded, never a startup failure).
   */
  archiveStrandedLegacy(): string | undefined {
    const legacyPath = join(this.directory, 'managed-state.json');
    if (!existsSync(legacyPath)) return undefined;
    const archived = `${legacyPath}.stranded-${randomUUID()}`;
    try {
      renameSync(legacyPath, archived);
      return archived;
    } catch {
      return undefined;
    }
  }

  /**
   * Scan every managed ledger file in this entry directory — the live legacy, each
   * registration's identity-keyed ledger, and the `.stranded-*` archives — invoking
   * `visit` for each parsed JSON payload.
   *
   * Reading the archives and siblings, not just the live legacy, is what makes a
   * carried counter survive the first start's rename: registration A adopts the
   * counters and archives the legacy, then registration B must still resume them
   * rather than restart at 0 and re-derive an already-admitted input id (a silently
   * deduped recurrence, R3-1).
   *
   * Best-effort: an unreadable or corrupt sibling contributes nothing and never
   * fails startup, but its path is returned in `skipped` so the caller can log that a
   * source was unreadable rather than dropping it silently.
   */
  scanSiblingLedgers(visit: (parsed: unknown, filePath: string) => void): {
    skipped: string[];
  } {
    const skipped: string[] = [];
    let names: string[];
    try {
      names = readdirSync(this.directory);
    } catch {
      return { skipped };
    }
    for (const name of names) {
      // The legacy ledger, the identity-keyed ledgers, and the legacy archives —
      // never an in-flight <uuid>.tmp or the lock metadata.
      if (!SIBLING_LEDGER_FILE_PATTERN.test(name)) continue;
      const filePath = join(this.directory, name);
      let parsed: unknown;
      try {
        parsed = JSON.parse(readFileSync(filePath, 'utf8'));
      } catch {
        skipped.push(filePath);
        continue;
      }
      visit(parsed, filePath);
    }
    return { skipped };
  }
}

/**
 * Acquire an exclusive directory lock (`proper-lockfile` with `retries: 0`)
 * for a managed channel's entry-scoped state directory, creating the directory
 * with mode 0o700 if absent. Shared across providers so new channels do not
 * duplicate the lock dependency or boilerplate.
 */
export async function acquireManagedChannelLock(
  directory: string,
  onCompromised: () => void,
): Promise<() => Promise<void>> {
  const { default: lockfile } = await import('proper-lockfile');
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  return lockfile.lock(directory, { retries: 0, onCompromised });
}
