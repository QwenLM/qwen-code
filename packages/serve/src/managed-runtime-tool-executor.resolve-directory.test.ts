/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { ManagedToolExecutor } from './managed-runtime-tool-executor.js';

const RETIREMENT_ID = '550e8400-e29b-41d4-a716-446655440000';
const SESSION_ID = 'session-directory';

function executorFor(
  context:
    | { readonly directory: string; readonly isActive?: () => boolean }
    | undefined,
) {
  const directoryForSession = vi.fn(async () => context);
  const executor = new ManagedToolExecutor(
    async () => undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    { directoryForSession },
  );
  return { executor, directoryForSession };
}

describe('ManagedToolExecutor.resolveSessionDirectory admission', () => {
  it('returns the active session directory', async () => {
    const { executor, directoryForSession } = executorFor({
      directory: '/workspace/nested',
      isActive: () => true,
    });
    await expect(executor.resolveSessionDirectory(SESSION_ID)).resolves.toBe(
      '/workspace/nested',
    );
    expect(directoryForSession).toHaveBeenCalledWith(SESSION_ID);
    await executor.close();
  });

  it('returns undefined when the session context is inactive', async () => {
    const { executor } = executorFor({
      directory: '/workspace/nested',
      isActive: () => false,
    });
    await expect(
      executor.resolveSessionDirectory(SESSION_ID),
    ).resolves.toBeUndefined();
    await executor.close();
  });

  it('returns undefined after the session admission closes', async () => {
    const { executor, directoryForSession } = executorFor({
      directory: '/workspace/nested',
      isActive: () => true,
    });
    executor.closeConfinedSessionAdmission(SESSION_ID);
    await expect(
      executor.resolveSessionDirectory(SESSION_ID),
    ).resolves.toBeUndefined();
    expect(directoryForSession).not.toHaveBeenCalled();
    await executor.close();
  });

  it('returns undefined after executor admission is sealed', async () => {
    const { executor, directoryForSession } = executorFor({
      directory: '/workspace/nested',
      isActive: () => true,
    });
    executor.sealAdmission(RETIREMENT_ID);
    await expect(
      executor.resolveSessionDirectory(SESSION_ID),
    ).resolves.toBeUndefined();
    expect(directoryForSession).not.toHaveBeenCalled();
    await executor.close();
  });
});
