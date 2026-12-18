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
 * the same configured channel entry within a workspace (the connection lock
 * lives here, independent of the control-plane registration destination).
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
 * Derive the registration-scoped ledger file beneath an entry directory so a
 * ledger staged under one destination/owner is never replayed under another.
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
 * still unknown (absent receipt or `{ outcome: 'unknown' }`).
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
 * arrays (`pending` and `outbound`) so unrecognized JSON files are flagged
 * unreadable rather than reported as quiescent 0/0 ledgers.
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
      throw new Error(
        `Managed ${this.label} state could not be saved; admission stopped.`,
        { cause: error },
      );
    } finally {
      rmSync(temporary, { force: true });
    }
  }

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
   * Scan every managed ledger file in this entry directory (live legacy,
   * identity-keyed ledgers, and `.stranded-*` archives), invoking `visit` for
   * each parsed JSON payload and collecting unreadable paths in `skipped`.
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
