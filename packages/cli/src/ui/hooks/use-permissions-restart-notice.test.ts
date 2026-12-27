/** @vitest-environment jsdom */

/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { appEvents, AppEvent } from '../../utils/events.js';
import { MessageType } from '../types.js';
import { usePermissionsRestartNotice } from './use-permissions-restart-notice.js';

describe('usePermissionsRestartNotice', () => {
  it('shows a restart warning until unmounted', () => {
    const addItem = vi.fn();
    const { unmount } = renderHook(() => usePermissionsRestartNotice(addItem));

    appEvents.emit(AppEvent.PermissionsRestartRequired);
    expect(addItem).toHaveBeenCalledExactlyOnceWith(
      {
        type: MessageType.WARNING,
        text: 'Permission rules changed on disk. Restart Qwen Code to apply them.',
      },
      expect.any(Number),
    );

    unmount();
    appEvents.emit(AppEvent.PermissionsRestartRequired);
    expect(addItem).toHaveBeenCalledOnce();
  });

  it('does not listen until it is ready', () => {
    const addItem = vi.fn();
    const { rerender, unmount } = renderHook(
      ({ isReady }) => usePermissionsRestartNotice(addItem, isReady),
      { initialProps: { isReady: false } },
    );
    expect(appEvents.emit(AppEvent.PermissionsRestartRequired)).toBe(false);

    rerender({ isReady: true });
    expect(appEvents.emit(AppEvent.PermissionsRestartRequired)).toBe(true);
    expect(addItem).toHaveBeenCalledOnce();
    unmount();
  });
});
