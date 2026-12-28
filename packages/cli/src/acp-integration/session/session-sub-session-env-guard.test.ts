/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi } from 'vitest';
import { Session } from './Session.js';
import {
  setupSessionTests,
  mockConfig,
  mockClient,
  mockSettings,
} from './__tests__/session-test-fixture.js';

// Topic sibling of session-prompt-background.test.ts: pins the
// QWEN_CODE_SERVE guard on the sub-session QUERIER wiring. The spawner and
// scheduled-task creator guards are asserted there; moving the querier
// registration above the early return must turn this file red.

describe('Session — sub-session querier serve-env guard', () => {
  setupSessionTests();

  it('wires the querier on the daemon-stamped session', () => {
    // Positive control: without it, deleting the querier wiring entirely
    // would still satisfy the non-serve assertion below.
    expect(mockConfig.setSubSessionQuerier).toHaveBeenCalledTimes(1);
    expect(
      vi.mocked(mockConfig.setSubSessionQuerier).mock.calls[0][0],
    ).toBeTypeOf('function');
  });

  it('does not wire the querier on a standalone (non-serve) session', () => {
    // The beforeEach session carries the daemon stamp; a standalone `--acp`
    // session has no bridge to answer `qwen/control/query-sub-sessions`, so
    // no querier may be wired there.
    expect(mockConfig.setSubSessionQuerier).toHaveBeenCalledTimes(1);

    delete process.env['QWEN_CODE_SERVE'];
    vi.mocked(mockConfig.setSubSessionQuerier).mockClear();
    const standalone = new Session(
      'standalone-acp-session',
      mockConfig,
      mockClient,
      mockSettings,
    );
    expect(standalone).toBeDefined();
    expect(mockConfig.setSubSessionQuerier).not.toHaveBeenCalled();
  });
});
