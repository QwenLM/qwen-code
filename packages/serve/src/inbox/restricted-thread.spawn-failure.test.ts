/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SessionNotFoundError } from '../acp-session-bridge.js';
import { RestrictedNotDeliveredError } from './restricted-delivery.js';
import { createRuntimeFixture } from './restricted-runtime.test-helper.js';
import { connectRestrictedThread } from './restricted-thread.js';

const forkMock = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, fork: forkMock };
});

afterEach(() => {
  forkMock.mockReset();
  vi.restoreAllMocks();
});

describe('connectRestrictedThread pre-spawn failures', () => {
  it('cleans up without accessing stdio when fork errors with undefined streams', async () => {
    const f = await createRuntimeFixture({
      connectImpl: connectRestrictedThread,
    });
    const release = vi.fn();
    Object.assign(f.rt.bridge, {
      getSessionSummary: vi.fn(() => {
        throw new SessionNotFoundError('missing');
      }),
      reservePrivateSession: vi.fn(() => ({
        release,
        publish: vi.fn(),
      })),
    });
    const child = new EventEmitter() as unknown as ChildProcess;
    Object.assign(child, {
      stdin: undefined,
      stdout: undefined,
      stderr: undefined,
      kill: vi.fn(() => true),
    });
    let forked!: () => void;
    const forkCalled = new Promise<void>((resolve) => {
      forked = resolve;
    });
    forkMock.mockImplementationOnce(() => {
      forked();
      return child;
    });
    const op = f.makeOp();
    const pending = f.admission.admit(op);
    await forkCalled;
    child.emit(
      'error',
      Object.assign(new Error('spawn EMFILE'), { code: 'EMFILE' }),
    );
    child.emit('close', -2, null);
    await expect(pending).rejects.toBeInstanceOf(RestrictedNotDeliveredError);
    expect(f.runtime.activeCount()).toBe(0);
    expect(existsSync(join(f.stateDir, 'restricted-admission', op.key))).toBe(
      false,
    );
    expect(await f.admission.lookup(f.workspaceId, op.key)).toBeUndefined();
    expect(release).toHaveBeenCalledOnce();
  });
});
