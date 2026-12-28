/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import type { AnyToolInvocation } from '../tools/tools.js';
import { releaseInvocation } from './invocation-release.js';

const invocation = (release: () => Promise<void>) =>
  ({ release }) as unknown as AnyToolInvocation;

describe('releaseInvocation', () => {
  it('keeps the call pending until every release it queued settles', async () => {
    const releases = new Map<string, Promise<void>>();
    let finishFirst!: () => void;
    const first = () =>
      new Promise<void>((resolve) => {
        finishFirst = resolve;
      });
    const second = vi.fn(async () => {});
    releaseInvocation(releases, 'call', invocation(first));
    releaseInvocation(releases, 'call', invocation(second));
    let settled = false;
    void releases.get('call')!.then(() => {
      settled = true;
    });

    await vi.waitFor(() => expect(second).toHaveBeenCalledOnce());
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(settled).toBe(false);
    finishFirst();
    await vi.waitFor(() => expect(settled).toBe(true));
  });

  it('settles when a release fails', async () => {
    const releases = new Map<string, Promise<void>>();
    const failing = async () => {
      throw new Error('cleanup failed');
    };
    releaseInvocation(releases, 'call', invocation(failing));

    await expect(releases.get('call')).resolves.toBeUndefined();
  });
});
