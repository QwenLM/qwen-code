/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  ManagedSessionStoreHttpError,
  ManagedSessionStoreTransportError,
} from '@qwen-code/qwen-code-core/managed-runtime/http-managed-session-store.js';
import { ManagedSessionConflictError } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-authority.js';
import {
  ManagedSessionAppendUnsettledError,
  ManagedSessionJournalFencedError,
  ManagedSessionRecordError,
  ManagedSessionWritesStoppedError,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';
import { namedStoreFailure } from './session-http.js';

describe('namedStoreFailure', () => {
  it.each([
    [
      'an unsettled journal append',
      new ManagedSessionAppendUnsettledError(new Error('ack lost')),
    ],
    ['a fenced journal', new ManagedSessionJournalFencedError('writer fenced')],
    [
      'a store transport failure',
      new ManagedSessionStoreTransportError('connection reset'),
    ],
    [
      'a 500 store HTTP response',
      new ManagedSessionStoreHttpError(500, 'internal_error', 'server error'),
    ],
    [
      'a 503 store HTTP outage response',
      new ManagedSessionStoreHttpError(503, 'store_unavailable', 'store down'),
    ],
  ])('classifies %s as managed_session_store_unavailable', (_, cause) => {
    expect(namedStoreFailure(cause)).toBe('managed_session_store_unavailable');
  });

  it.each([
    [
      'a contended tenant-guard 503',
      new ManagedSessionStoreHttpError(503, 'tenant_guard_contended', 'held'),
    ],
    [
      'a 4xx store HTTP conflict',
      new ManagedSessionStoreHttpError(
        409,
        'managed_session_writer_conflict',
        'another writer holds the lease',
      ),
    ],
    [
      'a locally stopped writer',
      new ManagedSessionWritesStoppedError(new Error('earlier failure')),
    ],
    [
      'a session sequence conflict',
      new ManagedSessionConflictError('sequence conflict'),
    ],
    [
      'a plain record validation error',
      new ManagedSessionRecordError('invalid record'),
    ],
    ['a generic error', new Error('unexpected')],
    ['a non-error value', 'store unavailable'],
  ])('leaves %s unattributed', (_, cause) => {
    expect(namedStoreFailure(cause)).toBeUndefined();
  });
});
