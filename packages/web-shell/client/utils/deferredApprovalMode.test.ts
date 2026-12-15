/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  clearConfirmedStagedApprovalMode,
  getApprovalModeStorageKey,
  getApprovalModeToApply,
  getConfirmedApprovalMode,
  resolveApprovalModeView,
  updateStagedApprovalModeMap,
  type StagedApprovalMode,
} from './deferredApprovalMode';

describe('deferredApprovalMode', () => {
  it('isolates staged selections across existing sessions and new-session drafts', () => {
    const keyA = getApprovalModeStorageKey('session-a', '/ws/1');
    const keyB = getApprovalModeStorageKey('session-b', '/ws/1');
    const draftKey = getApprovalModeStorageKey(undefined, '/ws/1');
    const confirmed = getConfirmedApprovalMode('default', undefined);

    let map = new Map<string, StagedApprovalMode>();
    map = updateStagedApprovalModeMap(
      map,
      keyA,
      { mode: 'auto', planMode: false },
      confirmed,
    );
    map = updateStagedApprovalModeMap(
      map,
      draftKey,
      { mode: 'yolo', planMode: false },
      confirmed,
    );

    expect(map.get(keyA)).toEqual({ mode: 'auto', planMode: false });
    expect(map.get(keyB)).toBeUndefined();
    expect(map.get(draftKey)).toEqual({ mode: 'yolo', planMode: false });
  });

  it('keeps the latest selection on consecutive switches and clears when returning to confirmed mode with empty queue', () => {
    const key = getApprovalModeStorageKey('session-a', '/ws/1');
    const confirmed = getConfirmedApprovalMode('default', undefined);

    let map = new Map<string, StagedApprovalMode>();
    map = updateStagedApprovalModeMap(
      map,
      key,
      { mode: 'auto-edit', planMode: false },
      confirmed,
    );
    map = updateStagedApprovalModeMap(
      map,
      key,
      { mode: 'auto', planMode: false },
      confirmed,
    );
    expect(map.get(key)).toEqual({ mode: 'auto', planMode: false });

    const view = resolveApprovalModeView({
      confirmed,
      staged: map.get(key),
    });
    expect(view).toEqual({
      displayedMode: 'auto',
      displayedExecutionMode: 'auto',
      displayedPlanMode: false,
      isPendingNextPrompt: true,
    });

    // Switching back to the confirmed mode with no queued prompts clears staging.
    map = updateStagedApprovalModeMap(
      map,
      key,
      { mode: 'default', planMode: false },
      confirmed,
      false,
    );
    expect(map.get(key)).toBeUndefined();
    expect(
      resolveApprovalModeView({ confirmed, staged: map.get(key) })
        .isPendingNextPrompt,
    ).toBe(false);
  });

  it('retains a switch back to the current confirmed mode while queued prompts with another mode are pending', () => {
    const key = getApprovalModeStorageKey('session-a', '/ws/1');
    const confirmed = getConfirmedApprovalMode('default', undefined);

    let map = new Map<string, StagedApprovalMode>();
    map = updateStagedApprovalModeMap(
      map,
      key,
      { mode: 'auto', planMode: false },
      confirmed,
      false,
    );
    // A queued prompt snapshotted `auto`, then the user switched back to `default`.
    map = updateStagedApprovalModeMap(
      map,
      key,
      { mode: 'default', planMode: false },
      confirmed,
      true,
    );
    expect(map.get(key)).toEqual({ mode: 'default', planMode: false });

    // Pending queued mode differences keep the next-prompt indicator active.
    expect(
      resolveApprovalModeView({
        confirmed,
        staged: map.get(key),
        hasPendingQueuedModeDiff: true,
      }).isPendingNextPrompt,
    ).toBe(true);

    // Once the queued prompt confirms `auto`, preserve the user's later `default` choice.
    map = clearConfirmedStagedApprovalMode(map, key, {
      mode: 'auto',
      planMode: false,
    });
    expect(map.get(key)).toEqual({ mode: 'default', planMode: false });
  });

  it('clears staged selection only when the server confirms the matching selection', () => {
    const key = getApprovalModeStorageKey('session-a', '/ws/1');
    const confirmed = getConfirmedApprovalMode('default', undefined);
    let map = updateStagedApprovalModeMap(
      new Map(),
      key,
      { mode: 'auto', planMode: false },
      confirmed,
    );

    // Keep when staged value does not match.
    map = clearConfirmedStagedApprovalMode(map, key, {
      mode: 'yolo',
      planMode: false,
    });
    expect(map.get(key)).toEqual({ mode: 'auto', planMode: false });

    // Clear when staged value matches.
    map = clearConfirmedStagedApprovalMode(map, key, {
      mode: 'auto',
      planMode: false,
    });
    expect(map.get(key)).toBeUndefined();
  });

  it('computes whether a prompt submission must apply an approval mode change', () => {
    const confirmed = getConfirmedApprovalMode('default', undefined);
    expect(
      getApprovalModeToApply({ mode: 'default', planMode: false }, confirmed),
    ).toBeUndefined();
    expect(
      getApprovalModeToApply({ mode: 'auto', planMode: false }, confirmed),
    ).toEqual({ mode: 'auto', planMode: false });
    expect(
      getApprovalModeToApply({ mode: 'default', planMode: true }, confirmed),
    ).toEqual({ mode: 'default', planMode: true });
  });
});
