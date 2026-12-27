/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  DaemonStandaloneProtocolError,
  parseStandaloneSummary,
} from '../../src/daemon/standalone-sessions.js';

const BASE_SUMMARY = {
  sessionId: '11111111-2222-4333-8444-555555555555',
  workspaceCwd: '/tmp/standalone',
  sourceType: 'standalone',
  context: { kind: 'standalone' },
  isArchived: true,
};

describe('parseStandaloneSummary archivedAt validation', () => {
  it('preserves valid archivedAt strings and allows absence', () => {
    const withArchivedAt = parseStandaloneSummary(
      { ...BASE_SUMMARY, archivedAt: '2026-11-25T10:00:00.000Z' },
      'GET /standalone/sessions',
    );
    expect(withArchivedAt.archivedAt).toBe('2026-11-25T10:00:00.000Z');

    const legacy = parseStandaloneSummary(
      BASE_SUMMARY,
      'GET /standalone/sessions',
    );
    expect(legacy.archivedAt).toBeUndefined();
  });

  it('rejects non-string archivedAt values', () => {
    expect(() =>
      parseStandaloneSummary(
        { ...BASE_SUMMARY, archivedAt: 1732528800000 },
        'GET /standalone/sessions',
      ),
    ).toThrow(DaemonStandaloneProtocolError);
  });
});
