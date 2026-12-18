/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import {
  mockBackgroundShellRegistry,
  mockChat,
  session,
  setupSessionTests,
} from './__tests__/session-test-fixture.js';

describe('Session unattached sub-session shell lifetime (#19252)', () => {
  setupSessionTests();

  it('ignores running background shells only when ignoreRunningBackgroundShells is set, while preserving queued shell notifications (#19252)', async () => {
    mockBackgroundShellRegistry.hasRunningEntries.mockReturnValue(true);
    expect(
      session.collectActiveWorkHolds({ includeScheduledTasks: true }),
    ).toEqual([{ category: 'shell', id: 'background-shells' }]);
    expect(
      session.collectActiveWorkHolds({
        includeScheduledTasks: true,
        ignoreRunningBackgroundShells: true,
      }),
    ).toEqual([]);

    let releaseNotification!: () => void;
    vi.mocked(mockChat.sendMessageStream).mockImplementationOnce(async () =>
      (async function* () {
        await new Promise<void>((resolve) => {
          releaseNotification = resolve;
        });
        yield* [] as never[];
      })(),
    );
    const onShellNotification = mockBackgroundShellRegistry
      .setNotificationCallback.mock.calls[0]?.[0] as
      | ((
          displayText: string,
          modelText: string,
          meta: { shellId: string; status: string },
        ) => void)
      | undefined;
    expect(onShellNotification).toBeTypeOf('function');
    onShellNotification?.('build done', 'build done', {
      shellId: 'shell-bg-build',
      status: 'completed',
    });
    await vi.waitFor(() =>
      expect(mockChat.sendMessageStream).toHaveBeenCalledOnce(),
    );

    // Even with ignoreRunningBackgroundShells: true, an active/queued shell
    // completion notification must keep holding conditional close.
    expect(
      session.collectActiveWorkHolds({
        includeScheduledTasks: true,
        ignoreRunningBackgroundShells: true,
      }),
    ).toEqual([{ category: 'shell', id: 'background-shells' }]);

    releaseNotification();
    mockBackgroundShellRegistry.hasRunningEntries.mockReturnValue(false);
    await vi.waitFor(() =>
      expect(session.collectActiveWorkHolds()).toEqual([]),
    );
    session.dispose();
  });
});
