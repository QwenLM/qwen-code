// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DaemonSettingDescriptor } from '@qwen-code/web-shell/daemon-react-sdk';
import {
  cleanupMounted,
  makeState,
  renderPanel,
} from '../../test/settingsMessageHarness';

vi.mock('@qwen-code/web-shell/daemon-react-sdk', async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import('@qwen-code/web-shell/daemon-react-sdk')
    >();
  return {
    ...actual,
    useWorkspace: () => ({
      baseUrl: 'http://127.0.0.1:8080/',
      token: 'test-token',
    }),
  };
});

const browserNotificationsStub = vi.hoisted(() => ({
  current: undefined as
    | ReturnType<
        typeof import('../../browser-turn-notifications').useBrowserNotificationSettings
      >
    | undefined,
}));
vi.mock('../../browser-turn-notifications', () => ({
  useBrowserNotificationSettings: () => browserNotificationsStub.current,
}));

afterEach(() => {
  browserNotificationsStub.current = undefined;
  cleanupMounted();
});

describe('SettingsMessage worktree.defaultForNewSessions row', () => {
  it('shows the worktree default setting as a user-editable boolean row', () => {
    const setting: DaemonSettingDescriptor = {
      key: 'worktree.defaultForNewSessions',
      type: 'boolean',
      label: 'Default new sessions to worktree',
      category: 'General',
      requiresRestart: false,
      default: true,
      values: { effective: true },
    };

    const container = renderPanel(makeState([setting], vi.fn()), {
      initialCategory: 'General',
    });

    expect(container.textContent).toContain(
      'Use a worktree by default for new sessions',
    );
    expect(container.querySelector('button[role="switch"]')).not.toBeNull();
  });
});
