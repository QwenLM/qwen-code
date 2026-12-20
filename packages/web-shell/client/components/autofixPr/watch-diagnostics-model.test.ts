/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type {
  DaemonPrWatchDiagnosticEntry,
  DaemonPrWatchDiagnosticsSnapshot,
} from '../../daemon/workspace/types';
import {
  hasUnconfirmedWatchChecks,
  normalizeWatchDiagnosticKey,
  summarizeWatchDiagnostics,
} from './watch-diagnostics-model';

function entry(
  over: Partial<DaemonPrWatchDiagnosticEntry> = {},
): DaemonPrWatchDiagnosticEntry {
  return {
    key: 'github.com/Owner/Repo#42',
    ended: false,
    pendingCount: 0,
    pendingKinds: [],
    ...over,
  };
}

function snapshot(
  over: Partial<DaemonPrWatchDiagnosticsSnapshot> = {},
): DaemonPrWatchDiagnosticsSnapshot {
  return {
    v: 1,
    now: '2026-12-18T01:00:00.000Z',
    watches: [],
    unreadableCount: 0,
    invalidCount: 0,
    truncated: false,
    ...over,
  };
}

describe('summarizeWatchDiagnostics', () => {
  it('reports no issues for a missing, empty, or clean snapshot', () => {
    expect(summarizeWatchDiagnostics(null).hasIssues).toBe(false);
    expect(summarizeWatchDiagnostics(snapshot()).hasIssues).toBe(false);
    const clean = summarizeWatchDiagnostics(
      snapshot({
        watches: [
          entry({
            eval: { checksPending: false, conflicting: false },
          }),
        ],
      }),
    );
    expect(clean.hasIssues).toBe(false);
    expect(clean.byKey.size).toBe(1);
  });

  it('counts pending events, unconfirmed checks per watch, and file problems', () => {
    const pendingAndUnconfirmed = entry({
      pendingCount: 2,
      pendingKinds: ['checks_passed'],
      eval: {
        awaitingBaseline: 'checks',
        checksPending: true,
        checksAwaitedSince: '2026-12-18T00:40:00.000Z',
        conflicting: false,
      },
    });
    const unconfirmedOnly = entry({
      key: 'github.com/owner/repo#43',
      eval: { awaitingBaseline: 'checks', conflicting: false },
    });
    const view = summarizeWatchDiagnostics(
      snapshot({
        watches: [
          pendingAndUnconfirmed,
          unconfirmedOnly,
          entry({ key: 'github.com/owner/repo#44' }),
        ],
        unreadableCount: 1,
        invalidCount: 2,
      }),
    );
    expect(view.hasIssues).toBe(true);
    expect(view.pendingEvents).toBe(2);
    expect(view.checksUnconfirmed).toBe(2);
    expect(view.fileProblems).toBe(3);
    expect(view.entries).toEqual([pendingAndUnconfirmed, unconfirmedOnly]);
    expect(view.byKey.get('github.com/owner/repo#42')).toBe(
      pendingAndUnconfirmed,
    );
  });

  it('treats an unavailable store as an issue and detects issue flags', () => {
    const view = summarizeWatchDiagnostics(snapshot({ unavailable: true }));
    expect(view.hasIssues).toBe(true);
    expect(view.unavailable).toBe(true);
    const truncated = summarizeWatchDiagnostics(snapshot({ truncated: true }));
    expect(truncated.hasIssues).toBe(true);
    expect(truncated.truncated).toBe(true);
    expect(hasUnconfirmedWatchChecks(entry())).toBe(false);
    expect(
      hasUnconfirmedWatchChecks(
        entry({ eval: { checksPending: true, conflicting: false } }),
      ),
    ).toBe(true);
    expect(normalizeWatchDiagnosticKey('GitHub.com/Owner/Repo#42')).toBe(
      'github.com/owner/repo#42',
    );
  });
});
