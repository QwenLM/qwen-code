// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  flush,
  mockConnection,
  mockSessionActions,
  mockWorkspace,
  renderApp,
  testState,
} from './test/app-fixture';

function managedProviderFixture() {
  return {
    storageKey: 'managed-retarget-gate-test',
    canCancel: true,
    listSessions: vi.fn(),
    getSession: vi.fn(),
    getTranscript: vi.fn(),
    createSession: vi.fn(),
    submitPrompt: vi.fn(),
    cancel: vi.fn(),
    queryCancelOperation: vi.fn(),
    async *subscribeEvents() {
      yield* [];
    },
  };
}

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
    expect(overview).not.toBeNull();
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

  it('withholds the dispatcher when send capability is absent', async () => {
    mockConnection.capabilities.features = [];
    expect(await overviewSendProp()).toBeUndefined();
  });

  it('withholds the dispatcher in managed mode', async () => {
    const { container } = renderApp({
      managedAgentProvider: managedProviderFixture() as never,
    });
    await flush();
    const button = container.querySelector<HTMLButtonElement>(
      '[data-testid="open-sessions-overview"]',
    );
    expect(button).not.toBeNull();
    act(() => button!.click());
    await flush();
    const overview = testState.latestSessionOverviewProps as
      | (typeof testState.latestSessionOverviewProps & {
          onSendStackRetarget?: unknown;
        })
      | null;
    expect(overview).not.toBeNull();
    expect(overview?.onSendStackRetarget).toBeUndefined();
  });

  it('withholds the dispatcher while a sidebar session switch is pending', async () => {
    mockSessionActions.loadSession.mockImplementation(
      () => new Promise<void>(() => {}),
    );
    const { container } = renderApp();
    await flush();
    act(() =>
      container
        .querySelector<HTMLButtonElement>('[data-testid="load-session"]')!
        .click(),
    );
    await flush();
    act(() =>
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="open-sessions-overview"]',
        )!
        .click(),
    );
    await flush();
    const overview = testState.latestSessionOverviewProps as
      | (typeof testState.latestSessionOverviewProps & {
          onSendStackRetarget?: unknown;
        })
      | null;
    expect(overview).not.toBeNull();
    expect(overview?.onSendStackRetarget).toBeUndefined();
  });

  it('withholds the dispatcher when the connection reports a missing session', async () => {
    mockConnection.missingSession = true;
    mockConnection.sessionId = undefined;
    expect(await overviewSendProp()).toBeUndefined();
  });
});
