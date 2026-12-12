/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import type {
  WorkspaceRegistry,
  WorkspaceRuntime,
} from '../workspace-registry.js';
import { captureRuntimeGenerationAssertion } from './runtime-generation-assertion.js';

function makeRuntime(guard?: { assertOpen: () => void }): WorkspaceRuntime {
  return {
    workspaceId: 'ws-a',
    generationGuard: guard,
  } as unknown as WorkspaceRuntime;
}

function makeRegistry(current?: {
  runtime: WorkspaceRuntime;
  guard?: { assertOpen: () => void };
}): WorkspaceRegistry {
  return {
    getManagedEntryByWorkspaceId: () => (current ? { current } : undefined),
  } as unknown as WorkspaceRegistry;
}

describe('captureRuntimeGenerationAssertion', () => {
  it('uses the registered generation guard while it still owns the runtime', () => {
    const runtime = makeRuntime({ assertOpen: vi.fn() });
    const registeredGuard = { assertOpen: vi.fn() };
    const registry = makeRegistry({ runtime, guard: registeredGuard });

    const assert = captureRuntimeGenerationAssertion(registry, runtime);
    assert?.();

    expect(registeredGuard.assertOpen).toHaveBeenCalledOnce();
  });

  it('falls back to the runtime guard when the registered generation was replaced', () => {
    const runtimeGuard = { assertOpen: vi.fn() };
    const runtime = makeRuntime(runtimeGuard);
    const registeredGuard = { assertOpen: vi.fn() };
    const registry = makeRegistry({
      runtime: makeRuntime(),
      guard: registeredGuard,
    });

    const assert = captureRuntimeGenerationAssertion(registry, runtime);
    assert?.();

    expect(runtimeGuard.assertOpen).toHaveBeenCalledOnce();
    expect(registeredGuard.assertOpen).not.toHaveBeenCalled();
  });

  it('returns undefined when neither generation exposes a guard', () => {
    const runtime = makeRuntime(undefined);
    const registry = makeRegistry(undefined);

    expect(
      captureRuntimeGenerationAssertion(registry, runtime),
    ).toBeUndefined();
  });
});
