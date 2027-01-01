// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  flush,
  mockConnection,
  mockWorkspace,
  renderApp,
  testState,
} from './test/app-fixture';

describe('App stack retarget dispatch gate', () => {
  beforeEach(() => {
    mockConnection.capabilities.features = ['session_sub_session_send'];
    mockWorkspace.capabilities = {
      workspaceCwd: '/tmp/project',
    } as typeof mockWorkspace.capabilities;
  });

  it.each([false, true])(
    'checks the locked workspace trust when capabilities omit workspaces (trusted: %s)',
    async (trusted) => {
      const { container } = renderApp({
        lockedWorkspaceCwd: '/tmp/project',
        lockedWorkspaceCapability: {
          id: 'primary',
          cwd: '/tmp/project',
          primary: true,
          trusted,
        },
      });
      await flush();
      act(() => {
        container
          .querySelector<HTMLButtonElement>(
            '[data-testid="open-sessions-overview"]',
          )!
          .click();
      });
      await flush();
      const props = testState.latestSessionOverviewProps as
        | (typeof testState.latestSessionOverviewProps & {
            onSendStackRetarget?: unknown;
          })
        | null;
      expect(typeof props?.onSendStackRetarget).toBe(
        trusted ? 'function' : 'undefined',
      );
    },
  );
});
