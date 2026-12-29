/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { SkillStateRefresh } from './skillStateRefresh.js';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

describe('Skill state publication barrier', () => {
  it('does not publish old on or resolve a later off request after only the old build', async () => {
    const old = deferred<() => void>();
    const latest = deferred<() => void>();
    let state = 'on';
    const stalePublish = vi.fn(() => {
      state = 'on';
    });
    const build = vi
      .fn()
      .mockReturnValueOnce(old.promise)
      .mockReturnValueOnce(latest.promise);
    const refresh = new SkillStateRefresh(build);
    const first = refresh.request();
    const secondDone = vi.fn();
    const second = refresh.request().then(secondDone);
    old.resolve(stalePublish);
    await vi.waitFor(() => expect(build).toHaveBeenCalledTimes(2));
    expect(stalePublish).not.toHaveBeenCalled();
    expect(secondDone).not.toHaveBeenCalled();
    expect(() => refresh.assertCurrent()).toThrow('still refreshing');
    latest.resolve(() => {
      state = 'off';
    });
    await Promise.all([first, second]);
    await refresh.wait();
    expect(state).toBe('off');
  });

  it('keeps a failed refresh blocked until a successful retry publishes', async () => {
    let state = 'on';
    const build = vi
      .fn()
      .mockRejectedValueOnce(new Error('invalid settings'))
      .mockResolvedValueOnce(() => {
        state = 'off';
      });
    const refresh = new SkillStateRefresh(build);
    await expect(refresh.request()).rejects.toThrow('invalid settings');
    expect(state).toBe('on');
    expect(() => refresh.assertCurrent()).toThrow('invalid settings');
    await expect(refresh.wait()).rejects.toThrow('invalid settings');
    await refresh.request();
    expect(state).toBe('off');
    expect(() => refresh.assertCurrent()).not.toThrow();
  });

  it('continues waiting if a newer request arrives before the waiting caller resumes', async () => {
    const first = deferred<() => void>();
    const second = deferred<() => void>();
    const build = vi
      .fn()
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    const refresh = new SkillStateRefresh(build);
    const requested = refresh.request();
    const completed = vi.fn();
    const waiting = refresh.wait().then(completed);
    let newer: Promise<void> | undefined;
    first.resolve(() => {
      queueMicrotask(() => {
        newer = refresh.request();
      });
    });
    await requested;
    expect(completed).not.toHaveBeenCalled();
    second.resolve(() => {});
    await waiting;
    await newer;
    expect(completed).toHaveBeenCalledOnce();
  });

  it('does not publish into a disposed session or leave waiters pending', async () => {
    const candidate = deferred<() => void>();
    const publish = vi.fn();
    const refresh = new SkillStateRefresh(() => candidate.promise);
    const request = refresh.request();
    refresh.dispose();
    candidate.resolve(publish);
    await expect(request).rejects.toThrow('closed');
    expect(publish).not.toHaveBeenCalled();
    await expect(refresh.request()).rejects.toThrow('closed');
  });

  it('can coalesce on/off/on inputs without publishing the obsolete off state', async () => {
    const stale = deferred<() => void>();
    const obsoletePublish = vi.fn();
    let input = 'off';
    let state = 'on';
    const build = vi
      .fn()
      .mockImplementationOnce(() => stale.promise)
      .mockImplementation(async () => {
        const captured = input;
        return () => {
          state = captured;
        };
      });
    const refresh = new SkillStateRefresh(build);
    const first = refresh.request();
    input = 'on';
    const second = refresh.request();
    stale.resolve(obsoletePublish);
    await Promise.all([first, second]);
    expect(obsoletePublish).not.toHaveBeenCalled();
    expect(state).toBe('on');
  });
});
