/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { describe, expect, it } from 'vitest';
import {
  canRetrySideTaskCatalog,
  isLocalOverloadPaused,
} from './side-task-retry-guard';

describe('canRetrySideTaskCatalog', () => {
  it('only pauses retries for local overload', () => {
    expect(isLocalOverloadPaused(true, false)).toBe(true);
    expect(isLocalOverloadPaused(true, true)).toBe(false);
    expect(isLocalOverloadPaused(false, false)).toBe(false);
  });

  it('blocks retries while overload is paused in local mode', () => {
    expect(
      canRetrySideTaskCatalog({
        overloadPaused: true,
        managedMode: false,
        requestGeneration: 1,
        failedGeneration: 1,
      }),
    ).toBe(false);
  });

  it('allows matching retries while overload is paused in managed mode', () => {
    expect(
      canRetrySideTaskCatalog({
        overloadPaused: true,
        managedMode: true,
        requestGeneration: 1,
        failedGeneration: 1,
      }),
    ).toBe(true);
  });

  it('requires the current failure generation', () => {
    expect(
      canRetrySideTaskCatalog({
        overloadPaused: false,
        managedMode: false,
        requestGeneration: 2,
        failedGeneration: 1,
      }),
    ).toBe(false);
    expect(
      canRetrySideTaskCatalog({
        overloadPaused: false,
        managedMode: false,
        requestGeneration: 1,
        failedGeneration: undefined,
      }),
    ).toBe(false);
    expect(
      canRetrySideTaskCatalog({
        overloadPaused: false,
        managedMode: false,
        requestGeneration: 1,
        failedGeneration: 1,
      }),
    ).toBe(true);
  });
});
