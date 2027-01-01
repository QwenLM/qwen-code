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

  async function overviewSendProp(
    props: Parameters<typeof renderApp>[0] = {},
  ): Promise<unknown> {
    const { container } = renderApp(props);
    await flush();
    act(() => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="open-sessions-overview"]',
        )!
        .click();
    });
    await flush();
    const overview = testState.latestSessionOverviewProps as
      | (typeof testState.latestSessionOverviewProps & {
          onSendStackRetarget?: unknown;
        })
      | null;
    return overview?.onSendStackRetarget;
  }

  it('offers the dispatcher for a connected writable session', async () => {
    expect(typeof (await overviewSendProp())).toBe('function');
  });

  it.each([false, true])(
    'checks the locked workspace trust when capabilities omit workspaces (trusted: %s)',
    async (trusted) => {
      expect(
        typeof (await overviewSendProp({
          lockedWorkspaceCwd: '/tmp/project',
          lockedWorkspaceCapability: {
            id: 'primary',
            cwd: '/tmp/project',
            primary: true,
            trusted,
          },
        })),
      ).toBe(trusted ? 'function' : 'undefined');
    },
  );

  it.each<[string, () => void]>([
    ['runtime stopped', () => (mockConnection.runtimeStopped = true)],
    ['session write blocked', () => (mockConnection.loadingTranscript = true)],
    ['disconnected status', () => (mockConnection.status = 'disconnected')],
    ['goal gate blocked', () => (mockConnection.goalState = undefined)],
  ])('withholds the dispatcher when %s', async (_label, prepare) => {
    prepare();
    expect(await overviewSendProp()).toBeUndefined();
  });
});
