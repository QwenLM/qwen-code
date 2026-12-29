/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ChatRecord } from './chatRecordingService.js';
import { wasToolResultDisplayRestored } from '../utils/tool-result-display-envelope.js';

/**
 * Page selection budgets records by their on-disk segment bytes. Restoring a
 * tool-result display envelope inflates a line back to its pre-envelope size,
 * which can be far larger than the compressed segment; without restored-byte
 * accounting a physically small page can serialize past the workspace route's
 * response cap and fail with a permanent 413 for that cursor anchor.
 */
export function restoredPageByteBudget(
  maxBytes: number | undefined,
  expandedPageBytes: number,
): number {
  return maxBytes === undefined
    ? expandedPageBytes
    : Math.min(2 * maxBytes, expandedPageBytes);
}

function serializedRecordBytes(record: ChatRecord): number {
  return Buffer.byteLength(JSON.stringify(record), 'utf8');
}

interface BudgetEntry {
  readonly record: ChatRecord;
  bytes: number;
}

/**
 * Accumulates records in the direction they will be kept (newest-first for a
 * backward page, oldest-first for a forward page) and stops once an inflated
 * page would exceed its budget. Pages without a restored envelope are kept
 * verbatim so legacy selection behavior is unchanged.
 */
export class RestoredPageBudgetTracker {
  private readonly entries: BudgetEntry[] = [];
  private readonly anchorUuid: string | undefined;
  private anchorSeen: boolean;
  private sawRestored = false;
  private measured = false;
  private totalBytes = 0;
  private trimmed = false;

  constructor(
    private readonly budget: number,
    anchorUuid?: string,
  ) {
    this.anchorUuid = anchorUuid;
    this.anchorSeen = anchorUuid === undefined;
  }

  accept(record: ChatRecord): boolean {
    if (wasToolResultDisplayRestored(record)) this.sawRestored = true;
    if (this.entries.length === 0 || !this.anchorSeen) {
      this.entries.push({ record, bytes: -1 });
      if (record.uuid === this.anchorUuid) this.anchorSeen = true;
      return true;
    }
    if (!this.measured) {
      if (!this.sawRestored) {
        this.entries.push({ record, bytes: -1 });
        return true;
      }
      this.measureEntries();
      const bytes = serializedRecordBytes(record);
      if (!this.fitsWithPrefixTrim(bytes)) {
        this.trimmed = true;
        return false;
      }
      this.entries.push({ record, bytes });
      this.totalBytes += bytes;
      return true;
    }
    const bytes = serializedRecordBytes(record);
    if (!this.fitsWithPrefixTrim(bytes)) {
      this.trimmed = true;
      return false;
    }
    this.entries.push({ record, bytes });
    this.totalBytes += bytes;
    return true;
  }

  /**
   * For an anchored page the target record is mandatory; drop optional prefix
   * expansion from the front when the restored page is over budget without
   * dropping the target itself or newer records that still fit once the
   * prefix is gone.
   */
  finish(): void {
    if (this.anchorUuid === undefined) return;
    if (!this.measured && this.sawRestored) this.measureEntries();
    if (this.measured) this.fitsWithPrefixTrim(0);
  }

  get records(): readonly ChatRecord[] {
    return this.entries.map((entry) => entry.record);
  }

  get wasTrimmed(): boolean {
    return this.trimmed;
  }

  private fitsWithPrefixTrim(additionalBytes: number): boolean {
    if (this.totalBytes + additionalBytes <= this.budget) return true;
    if (this.anchorUuid === undefined) return false;
    while (
      this.entries.length > 1 &&
      this.entries[0]!.record.uuid !== this.anchorUuid &&
      this.totalBytes + additionalBytes > this.budget
    ) {
      const removed = this.entries.shift()!;
      this.totalBytes -= removed.bytes;
      this.trimmed = true;
    }
    return this.totalBytes + additionalBytes <= this.budget;
  }

  private measureEntries(): void {
    let total = 0;
    for (const entry of this.entries) {
      entry.bytes = serializedRecordBytes(entry.record);
      total += entry.bytes;
    }
    this.totalBytes = total;
    this.measured = true;
  }
}

export interface RestoredPageReadOptions {
  readonly pageUuids: readonly string[];
  readonly direction: 'forward' | 'backward';
  readonly maxBytes: number | undefined;
  readonly expandedPageBytes: number;
  readonly anchorUuid?: string;
  readonly pageStartPosition: number;
  readonly nextPosition: number;
  readonly backwardStartPosition?: number;
  readonly forEachRecord: (
    uuids: readonly string[],
    onRecord: (record: ChatRecord) => boolean | void | Promise<boolean | void>,
  ) => Promise<void>;
}

export interface RestoredPageReadResult {
  readonly records: ChatRecord[];
  readonly pageStartPosition: number;
  readonly nextPosition: number;
}

export async function readRestoredPageRecords(
  options: RestoredPageReadOptions,
): Promise<RestoredPageReadResult> {
  const tracker = new RestoredPageBudgetTracker(
    restoredPageByteBudget(options.maxBytes, options.expandedPageBytes),
    options.anchorUuid,
  );
  const readOrder =
    options.direction === 'backward'
      ? [...options.pageUuids].reverse()
      : [...options.pageUuids];
  await options.forEachRecord(readOrder, (record) =>
    tracker.accept(record) ? undefined : false,
  );
  tracker.finish();
  const records =
    options.direction === 'backward'
      ? [...tracker.records].reverse()
      : [...tracker.records];
  let pageStartPosition = options.pageStartPosition;
  let nextPosition = options.nextPosition;
  if (tracker.wasTrimmed && records.length > 0) {
    const firstIdx = options.pageUuids.indexOf(records[0]!.uuid);
    const lastIdx = options.pageUuids.indexOf(
      records[records.length - 1]!.uuid,
    );
    if (
      options.direction === 'backward' &&
      firstIdx > 0 &&
      options.backwardStartPosition !== undefined
    ) {
      nextPosition = options.backwardStartPosition + firstIdx;
    } else if (options.direction !== 'backward') {
      const originalStart = pageStartPosition;
      if (options.anchorUuid !== undefined && firstIdx > 0) {
        pageStartPosition = originalStart + firstIdx;
      }
      if (lastIdx >= 0) nextPosition = originalStart + lastIdx + 1;
    }
  }
  return { records, pageStartPosition, nextPosition };
}
