/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { managedToolDigest } from '../tools/managed-tool-protocol.js';
import {
  MANAGED_SESSION_LIMITS,
  decodedManagedSessionCommitDigest,
  parseManagedSessionCommitMarkerFromRecordJson,
} from './managed-session-records.js';

const digest = 'a'.repeat(64);
const lastSafe = Number.MAX_SAFE_INTEGER - 1;

describe('decoded commit marker digest', () => {
  it.each<[string, Record<string, unknown>]>([
    ['a first commit', {}],
    ['a later commit', { previousCommitDigest: 'b'.repeat(64) }],
    ['a range', { firstSequence: 7, lastSequence: 9, eventCount: 3 }],
    [
      'the largest sequence',
      { firstSequence: lastSafe, lastSequence: lastSafe },
    ],
    ['escaped and non-ASCII text', { operation: 'say "hi" \\ ü 中文 😀' }],
    ['a lone surrogate', { operation: 'a\ud800' }],
    [
      'the longest escaped fields',
      {
        transactionId: '"'.repeat(MANAGED_SESSION_LIMITS.maxIdBytes),
        commandId: '\\'.repeat(MANAGED_SESSION_LIMITS.maxIdBytes),
        operation: '"'.repeat(MANAGED_SESSION_LIMITS.maxTextBytes),
      },
    ],
  ])('matches the tool digest for %s', (_, fields) => {
    const marker = parseManagedSessionCommitMarkerFromRecordJson({
      transactionId: 'tx-1',
      commandId: 'cmd-1',
      operation: 'append',
      contentDigest: digest,
      firstSequence: 1,
      lastSequence: 1,
      eventCount: 1,
      eventsDigest: digest,
      previousCommitDigest: null,
      ...fields,
    });
    expect(decodedManagedSessionCommitDigest(marker)).toBe(
      managedToolDigest(marker, MANAGED_SESSION_LIMITS.maxCommitMarkerBytes),
    );
  });
});
