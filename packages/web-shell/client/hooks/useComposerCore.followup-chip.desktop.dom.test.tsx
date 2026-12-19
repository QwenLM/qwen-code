// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import type {
  ComposerSubmitCommit,
  UseComposerCoreReturn,
} from './useComposerCore';
import {
  mountComposerHarness,
  restoreComposerPointerDevice,
  unmountComposerMount,
} from '../test/composerHarness';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let latest: UseComposerCoreReturn | null = null;

afterEach(() => {
  unmountComposerMount();
  latest = null;
  restoreComposerPointerDevice();
});

describe('useComposerCore selectFollowupChip desktop path', () => {
  it('commits a synchronous chip once but waits for deferred admission', async () => {
    let deferred: ComposerSubmitCommit | undefined;
    const onSubmit = vi.fn(
      (
        text: string,
        _images?: unknown,
        _files?: unknown,
        commit?: ComposerSubmitCommit,
      ) => {
        if (text === 'sync') return true;
        deferred = commit;
        return false;
      },
    );
    await mountComposerHarness({
      sessionId: 'desktop-chip-admission',
      onSubmit,
      coarse: false,
      onComposer: (composer) => {
        latest = composer;
      },
    });
    expect(latest!.mobileComposer).toBeNull();
    expect(document.querySelector('.cm-editor')).not.toBeNull();
    const commit = vi.fn();

    act(() => {
      latest!.selectFollowupChip('sync', commit);
    });
    expect(commit).toHaveBeenCalledOnce();

    act(() => {
      latest!.selectFollowupChip('deferred', commit);
    });
    expect(commit).toHaveBeenCalledOnce();

    act(() => {
      deferred?.();
      deferred?.();
    });
    expect(commit).toHaveBeenCalledTimes(2);
  });
});
