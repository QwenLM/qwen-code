/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom
import {
  flush,
  mockConnection,
  mockSessionActions,
  mockWorkspace,
  renderApp,
  testState,
} from './test/app-fixture';
import {
  DaemonHttpError,
  type DaemonSessionClient,
} from '@qwen-code/sdk/daemon';
import { act } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { reportRetainedRestoreFailure } from './App-retained-worktree';
import { WorktreeSnapshotUnavailableError } from './daemon/session/worktree-restore-error.js';
import { OVERLOAD_REFUSAL_TTL_MS } from './daemon/workspace/hooks/useDaemonOverloadPause.js';
import { getTranslator } from './i18n';

const canLeave = vi.hoisted(() => vi.fn(() => true));
vi.mock('./hooks/useInboxLeaveGuard', () => ({
  useInboxLeaveGuard: () => ({
    canLeaveEventInbox: canLeave,
    blockRouteLeave: () => false,
    onSettingsDirtyChange: () => {},
  }),
}));

const retryableRestoreError = () =>
  new DaemonHttpError(409, { code: 'worktree_restore_active' }, 'busy');

function sendableRestoreSnapshot(target: {
  sessionId: string;
  workspaceCwd: string;
}) {
  return {
    sessionId: target.sessionId,
    workspaceCwd: target.workspaceCwd,
    isArchived: false,
    worktree: {
      path: `${target.workspaceCwd}/.qwen/worktrees/reclaimed`,
      slug: 'reclaimed',
      branch: '',
      worktreeRemoved: { archiveKey: 'archive-key' },
      canRestore: true,
    },
  };
}

async function retryRestore(
  container: HTMLElement,
  onToast: ReturnType<typeof vi.fn>,
) {
  const selector = '[data-testid="retained-worktree"] button';
  const target = mockConnection.retainedWorktree!;
  expect(container.querySelector(selector)).toBeNull();
  Object.assign(mockWorkspace.client, {
    listWorkspaceSessionsPage: vi.fn().mockResolvedValue({
      sessions: [sendableRestoreSnapshot(target)],
    }),
  });
  await act(async () => {
    testState.latestChatEditorProps!.onSubmit(
      'draft',
      undefined,
      undefined,
      vi.fn(),
      {
        isCurrentDraft: () => true,
      },
    );
  });
  for (let i = 0; i < 20 && !container.querySelector(selector); i++) {
    await act(async () => {
      await Promise.resolve();
    });
  }
  const banner = container.querySelector('[data-testid="retained-worktree"]');
  expect(banner).not.toBeNull();
  expect(banner?.firstElementChild?.textContent).toBe(
    '工作树已回收，恢复快照后可继续会话。',
  );
  expect(onToast).toHaveBeenCalledOnce();
  onToast.mockClear();
  expect(container.querySelector(selector)).not.toBeNull();
  await act(async () =>
    container.querySelector<HTMLButtonElement>(selector)!.click(),
  );
  await flush();
}

describe('App — overview restore handoff', () => {
  async function overview() {
    const onToast = vi.fn();
    const { container } = renderApp({ language: 'zh-CN', onToast });
    await flush();
    act(() =>
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="open-sessions-overview"]',
        )!
        .click(),
    );
    await flush();
    const open = testState.latestSessionOverviewProps!.onOpenSession!;
    const restored = { detach: vi.fn() } as unknown as DaemonSessionClient;
    const onRestoreAccepted = vi.fn();
    const restore = () =>
      open('other', '/tmp/project', undefined, restored, { onRestoreAccepted });
    return { open, restore, onToast, restored, onRestoreAccepted, container };
  }

  it('leaves cleanup with the overview when navigation is refused', async () => {
    const { restore, onRestoreAccepted, onToast } = await overview();
    canLeave.mockReturnValueOnce(false);
    await act(async () => restore());
    expect(mockSessionActions.loadSession).not.toHaveBeenCalled();
    expect(onRestoreAccepted).not.toHaveBeenCalled();
    expect(onToast).not.toHaveBeenCalled();
  });

  it.each([
    [
      new Error('private detail'),
      [['error', '快照已恢复，但未能打开会话。请刷新会话列表后重新打开。']],
    ],
    [new DOMException('cancelled', 'AbortError'), []],
    [Object.assign(new Error('turn failed'), { _daemonTurnError: true }), []],
    [Object.assign(new Error('reported'), { _alreadyDispatched: true }), []],
    [undefined, []],
  ] as const)(
    'acknowledges the client before load settles: %s',
    async (error, messages) => {
      const { restore, onRestoreAccepted, onToast, restored } =
        await overview();
      if (error) mockSessionActions.loadSession.mockRejectedValueOnce(error);
      await act(async () => {
        const opening = restore();
        expect(onRestoreAccepted).toHaveBeenCalledOnce();
        await opening;
      });
      expect(mockSessionActions.loadSession).toHaveBeenCalledExactlyOnceWith(
        'other',
        expect.objectContaining({
          restoredSession: restored,
          workspaceCwd: '/tmp/project',
        }),
      );
      expect(restored.detach).not.toHaveBeenCalled();
      expect(onToast.mock.calls).toEqual(messages);
    },
  );

  it('keeps ordinary open errors on the existing path', async () => {
    const { open, onToast } = await overview();
    mockSessionActions.loadSession.mockRejectedValueOnce(
      new Error('ordinary failure'),
    );
    act(() => {
      open('other', '/tmp/project');
    });
    await flush();
    expect(onToast.mock.calls).toEqual([['error', 'ordinary failure']]);
  });

  async function deferOverviewOpen() {
    const { open, container } = await overview();
    await act(async () =>
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="open-sidebar-settings"]',
        )
        ?.click(),
    );
    await flush();
    const restored = {
      detach: vi.fn(async () => undefined),
    } as unknown as DaemonSessionClient;
    let action: (() => void) | undefined;
    let cancel: (() => void) | undefined;
    act(() =>
      testState.latestSettingsRegisterCloseGuard?.((nextAction, nextCancel) => {
        action = nextAction;
        cancel = nextCancel;
      }),
    );
    let handedOff = false;
    const onRestoreAccepted = vi.fn(() => {
      handedOff = true;
    });
    const caller = (async () => {
      try {
        await open('other', '/tmp/project', undefined, restored, {
          onRestoreAccepted,
        });
      } finally {
        if (!handedOff) await restored.detach();
      }
    })();
    await flush();
    return { restored, onRestoreAccepted, action, cancel, caller };
  }

  it('keeps the restored client attached while the settings guard defers opening', async () => {
    const { restored, onRestoreAccepted, action, cancel, caller } =
      await deferOverviewOpen();
    expect(action).toBeDefined();
    expect(restored.detach).not.toHaveBeenCalled();
    expect(mockSessionActions.loadSession).not.toHaveBeenCalled();
    await act(async () => {
      cancel?.();
      await caller;
    });
    expect(restored.detach).toHaveBeenCalledOnce();
    expect(mockSessionActions.loadSession).not.toHaveBeenCalled();
    expect(onRestoreAccepted).not.toHaveBeenCalled();
  });

  it('opens the restored client after confirming the settings guard', async () => {
    const { restored, onRestoreAccepted, action, caller } =
      await deferOverviewOpen();
    expect(action).toBeDefined();
    expect(restored.detach).not.toHaveBeenCalled();
    await act(async () => {
      action?.();
      await caller;
    });
    expect(mockSessionActions.loadSession).toHaveBeenCalledExactlyOnceWith(
      'other',
      expect.objectContaining({ restoredSession: restored }),
    );
    expect(onRestoreAccepted).toHaveBeenCalledOnce();
    expect(restored.detach).not.toHaveBeenCalled();
  });
});

describe('App — retained worktree restore', () => {
  it.each([
    [
      'restore',
      new WorktreeSnapshotUnavailableError(),
      'worktreeRestore.unavailable',
    ],
    ['send', new Error('private submit detail'), 'chat.failedToSend'],
  ] as const)(
    'uses the localized %s feedback for local failures',
    (stage, error, key) => {
      const t = getTranslator('en');
      const onToast = vi.fn();
      reportRetainedRestoreFailure(error, t, vi.fn(), onToast, stage);
      expect(onToast).toHaveBeenCalledExactlyOnceWith('error', t(key));
    },
  );

  it('announces progress and retry in the same portal live region', async () => {
    const target = {
      sessionId: 'session-1',
      workspaceCwd: mockConnection.workspaceCwd,
    };
    const connection = Object.assign(mockConnection, {
      status: 'error' as const,
      sessionContext: { kind: 'workspace' as const, cwd: target.workspaceCwd },
      retainedWorktree: target,
    });
    connection.capabilities.features = ['session_worktree_restore_v1'];
    let rejectRestore!: (error: unknown) => void;
    const actions = Object.assign(mockSessionActions, {
      restoreWorktreeSession: vi
        .fn()
        .mockRejectedValueOnce(retryableRestoreError())
        .mockImplementationOnce(
          () =>
            new Promise<never>((_, reject) => {
              rejectRestore = reject;
            }),
        ),
    });
    Object.assign(mockWorkspace.client, {
      listWorkspaceSessionsPage: vi.fn().mockResolvedValue({
        sessions: [sendableRestoreSnapshot(target)],
      }),
    });
    const onToast = vi.fn();
    try {
      const { container } = renderApp({ language: 'zh-CN', onToast });
      await flush();
      const live = () =>
        document.querySelector(
          '[data-web-shell-portal-root] [data-testid="retained-worktree-status"]',
        );
      const node = live();
      expect(node?.textContent).toBe('');
      expect(node?.getAttribute('aria-live')).toBe('polite');
      expect(node?.getAttribute('aria-atomic')).toBe('true');
      expect(
        container.querySelector('[data-testid="retained-worktree"]'),
      ).toBeNull();
      await act(async () => {
        testState.latestChatEditorProps!.onSubmit(
          'draft',
          undefined,
          undefined,
          vi.fn(),
          { isCurrentDraft: () => true },
        );
      });
      const retrySelector = '[data-testid="retained-worktree"] button';
      for (let i = 0; i < 20 && !container.querySelector(retrySelector); i++) {
        await act(async () => {
          await Promise.resolve();
        });
      }
      expect(onToast).toHaveBeenCalledOnce();
      const retry = '可通过输入框上方的“恢复快照”按钮重试。';
      expect(live()).toBe(node);
      expect(node?.textContent).toBe(retry);
      const retryBanner = container.querySelector(
        '[data-testid="retained-worktree"]',
      );
      expect(retryBanner?.firstElementChild?.textContent).toBe(
        '工作树已回收，恢复快照后可继续会话。',
      );
      onToast.mockClear();
      await act(async () => {
        container.querySelector<HTMLButtonElement>(retrySelector)!.click();
      });
      expect(live()).toBe(node);
      expect(live()?.textContent).toBe('恢复中…');
      const banner = container.querySelector(
        '[data-testid="retained-worktree"]',
      );
      expect(banner?.textContent).toContain('恢复中…');
      expect(banner?.firstElementChild?.getAttribute('aria-hidden')).toBe(
        'true',
      );
      expect(banner?.querySelector('button')).toBeNull();
      await act(async () => {
        rejectRestore(new Error('restore failed'));
        await Promise.resolve();
      });
      await flush();
      expect(live()).toBe(node);
      expect(node?.textContent).toBe(retry);
      expect(onToast).toHaveBeenCalledOnce();
      expect(
        container
          .querySelector('[data-testid="retained-worktree"]')
          ?.firstElementChild?.getAttribute('aria-hidden'),
      ).toBeNull();
      expect(
        container.querySelector('[data-testid="retained-worktree"]')
          ?.firstElementChild?.textContent,
      ).toBe('工作树已回收，恢复快照后可继续会话。');
      expect(
        container.querySelector('[data-testid="retained-worktree"] button'),
      ).not.toBeNull();
    } finally {
      Reflect.deleteProperty(connection, 'retainedWorktree');
      Reflect.deleteProperty(actions, 'restoreWorktreeSession');
    }
  });

  it('announces an unavailable restoration in the persistent live region', async () => {
    const target = {
      sessionId: 'session-1',
      workspaceCwd: mockConnection.workspaceCwd,
    };
    const connection = Object.assign(mockConnection, {
      status: 'error' as const,
      sessionContext: { kind: 'workspace' as const, cwd: target.workspaceCwd },
      retainedWorktree: target,
    });
    connection.capabilities.features = [];
    try {
      const { container } = renderApp({ language: 'zh-CN' });
      await flush();
      const text = '当前工作区没有可用的 Worktree 快照';
      expect(
        document.querySelector('[data-testid="retained-worktree-status"]')
          ?.textContent,
      ).toBe(text);
      const banner = container.querySelector(
        '[data-testid="retained-worktree"]',
      );
      expect(banner?.textContent).toContain(text);
      expect(banner?.firstElementChild?.getAttribute('aria-hidden')).toBe(
        'true',
      );
      expect(banner?.querySelector('button')).toBeNull();
    } finally {
      Reflect.deleteProperty(connection, 'retainedWorktree');
    }
  });

  it('shows unavailable feedback without retry when the snapshot lookup fails', async () => {
    const target = {
      sessionId: 'session-1',
      workspaceCwd: mockConnection.workspaceCwd,
    };
    const connection = Object.assign(mockConnection, {
      status: 'error' as const,
      sessionContext: { kind: 'workspace' as const, cwd: target.workspaceCwd },
      retainedWorktree: target,
    });
    connection.capabilities.features = ['session_worktree_restore_v1'];
    const actions = Object.assign(mockSessionActions, {
      restoreWorktreeSession: vi.fn(),
    });
    const lookup = vi.fn().mockResolvedValue({ sessions: [] });
    Object.assign(mockWorkspace.client, { listWorkspaceSessionsPage: lookup });
    const onToast = vi.fn();
    try {
      const { container } = renderApp({ language: 'zh-CN', onToast });
      await flush();
      const submit = () =>
        testState.latestChatEditorProps!.onSubmit(
          'draft',
          undefined,
          undefined,
          vi.fn(),
          { isCurrentDraft: () => true },
        );
      await act(async () => {
        submit();
      });
      for (let i = 0; i < 20 && onToast.mock.calls.length === 0; i++) {
        await act(async () => {
          await Promise.resolve();
        });
      }
      expect(onToast).toHaveBeenCalledWith(
        'error',
        '当前无法恢复快照。请刷新会话列表，在原工作区确认快照是否可用。',
      );
      const unavailable = '当前工作区没有可用的 Worktree 快照';
      expect(
        document.querySelector('[data-testid="retained-worktree-status"]')
          ?.textContent,
      ).toBe(unavailable);
      const banner = container.querySelector(
        '[data-testid="retained-worktree"]',
      );
      expect(banner?.firstElementChild?.textContent).toBe(unavailable);
      expect(banner?.querySelector('button')).toBeNull();
      expect(actions.restoreWorktreeSession).not.toHaveBeenCalled();
      await act(async () => {
        submit();
      });
      await flush();
      expect(lookup).toHaveBeenCalledTimes(1);
      expect(actions.restoreWorktreeSession).not.toHaveBeenCalled();
    } finally {
      Reflect.deleteProperty(connection, 'retainedWorktree');
      Reflect.deleteProperty(actions, 'restoreWorktreeSession');
    }
  });

  it.each([
    [
      new DaemonHttpError(
        409,
        { code: 'worktree_restore_active' },
        'private detail',
      ),
      '会话正忙。请等待当前操作结束，再刷新会话列表。',
    ],
    [
      new Error('private detail'),
      '无法确认快照是否已恢复。请检查连接并刷新会话列表，再决定是否重试。',
    ],
    [new DOMException('cancelled', 'AbortError'), undefined],
    [
      new DaemonHttpError(503, { code: 'system_overloaded' }, 'private detail'),
      '服务器负载过高。请稍后再查看会话状态。',
    ],
    [
      Object.assign(new Error('turn failed'), { _daemonTurnError: true }),
      undefined,
    ],
    [
      Object.assign(new Error('handled'), { _alreadyDispatched: true }),
      undefined,
    ],
  ] as const)(
    'reports a manual restore failure once: %s',
    async (error, message) => {
      const target = {
        sessionId: 'session-1',
        workspaceCwd: mockConnection.workspaceCwd,
      };
      const connection = Object.assign(mockConnection, {
        status: 'error' as const,
        sessionContext: {
          kind: 'workspace' as const,
          cwd: target.workspaceCwd,
        },
        retainedWorktree: target,
      });
      connection.capabilities.features = ['session_worktree_restore_v1'];
      const actions = Object.assign(mockSessionActions, {
        restoreWorktreeSession: vi
          .fn()
          .mockRejectedValueOnce(retryableRestoreError())
          .mockRejectedValueOnce(error),
      });
      const onToast = vi.fn();
      try {
        const { container, rerender } = renderApp({
          language: 'zh-CN',
          onToast,
        });
        await flush();
        await retryRestore(container, onToast);
        const overloaded =
          error instanceof DaemonHttpError && error.status === 503;
        const tone = overloaded ? 'warning' : 'error';
        expect(onToast.mock.calls).toEqual(message ? [[tone, message]] : []);
        if (overloaded) {
          onToast.mockClear();
          testState.notices = [
            {
              id: 'overloaded',
              severity: 'warning',
              category: 'user_action',
              operation: 'load_session',
              code: 'system_overloaded',
              message: 'Ordinary load refused',
              createdAt: Date.now(),
            },
          ];
          rerender();
          await flush();
          expect(onToast.mock.calls).toEqual([
            ['warning', 'Ordinary load refused'],
          ]);
        }
        expect(actions.restoreWorktreeSession).toHaveBeenCalledTimes(2);
        expect(actions.loadSession).not.toHaveBeenCalled();
      } finally {
        Reflect.deleteProperty(connection, 'retainedWorktree');
        Reflect.deleteProperty(actions, 'restoreWorktreeSession');
      }
    },
  );

  it('sets and expires the 15-second overload refusal state on retained restore 503', async () => {
    vi.useFakeTimers();
    const now = new Date('2026-12-31T12:00:00Z').getTime();
    vi.setSystemTime(now);
    const t = getTranslator('zh-CN');
    const setOverloadRefusal = vi.fn();
    const unitToast = vi.fn();
    const overloadError = new DaemonHttpError(
      503,
      { code: 'system_overloaded' },
      'private detail',
    );
    reportRetainedRestoreFailure(
      overloadError,
      t,
      setOverloadRefusal,
      unitToast,
      'restore',
    );
    expect(setOverloadRefusal).toHaveBeenCalledExactlyOnceWith({
      message: t('worktreeRestore.overloaded'),
      expiresAt: now + OVERLOAD_REFUSAL_TTL_MS,
    });
    expect(unitToast).toHaveBeenCalledExactlyOnceWith(
      'warning',
      t('worktreeRestore.overloaded'),
    );

    const target = {
      sessionId: 'session-1',
      workspaceCwd: mockConnection.workspaceCwd,
    };
    const connection = Object.assign(mockConnection, {
      status: 'error' as const,
      sessionContext: {
        kind: 'workspace' as const,
        cwd: target.workspaceCwd,
      },
      retainedWorktree: target,
    });
    connection.capabilities.features = ['session_worktree_restore_v1'];
    const actions = Object.assign(mockSessionActions, {
      restoreWorktreeSession: vi
        .fn()
        .mockRejectedValueOnce(retryableRestoreError())
        .mockRejectedValueOnce(overloadError),
    });
    const onToast = vi.fn();
    try {
      const { container, rerender } = renderApp({ language: 'zh-CN', onToast });
      await act(async () => {
        await Promise.resolve();
      });
      act(() => {
        container
          .querySelector<HTMLButtonElement>(
            `button[aria-label="${t('chatHeader.toggleRightPanel')}"]`,
          )
          ?.click();
      });
      await act(async () => {
        await Promise.resolve();
      });
      expect(testState.latestArtifactPanelProps?.overloadPaused).toBe(false);

      await retryRestore(container, onToast);
      expect(testState.latestArtifactPanelProps?.overloadPaused).toBe(true);

      vi.setSystemTime(now + OVERLOAD_REFUSAL_TTL_MS - 1);
      rerender();
      expect(testState.latestArtifactPanelProps?.overloadPaused).toBe(true);

      vi.setSystemTime(now + OVERLOAD_REFUSAL_TTL_MS);
      rerender();
      expect(testState.latestArtifactPanelProps?.overloadPaused).toBe(false);
    } finally {
      Reflect.deleteProperty(connection, 'retainedWorktree');
      Reflect.deleteProperty(actions, 'restoreWorktreeSession');
      vi.useRealTimers();
    }
  });

  it.each([
    [
      new Error('private load detail'),
      '快照已恢复，但未能打开会话。请刷新会话列表后重新打开。',
    ],
    [new DOMException('cancelled', 'AbortError'), undefined],
    [
      Object.assign(new Error('turn failed'), { _daemonTurnError: true }),
      undefined,
    ],
    [
      Object.assign(new Error('handled'), { _alreadyDispatched: true }),
      undefined,
    ],
  ] as const)(
    'reports a load failure after a returned restore client as an open failure: %s',
    async (error, message) => {
      const target = {
        sessionId: 'session-1',
        workspaceCwd: mockConnection.workspaceCwd,
      };
      const connection = Object.assign(mockConnection, {
        status: 'error' as const,
        sessionContext: {
          kind: 'workspace' as const,
          cwd: target.workspaceCwd,
        },
        retainedWorktree: target,
      });
      connection.capabilities.features = ['session_worktree_restore_v1'];
      const restored = {
        sessionId: target.sessionId,
        workspaceCwd: target.workspaceCwd,
        clientId: 'restored-client',
        worktreeState: 'persisted-v1',
        worktree: {
          path: `${target.workspaceCwd}/.qwen/worktrees/reclaimed`,
          slug: 'reclaimed',
          branch: '',
        },
        restoreStrategy: { kind: 'workspace' },
        detach: vi.fn(async () => undefined),
      };
      const actions = Object.assign(mockSessionActions, {
        restoreWorktreeSession: vi
          .fn()
          .mockRejectedValueOnce(retryableRestoreError())
          .mockResolvedValueOnce(restored),
      });
      mockSessionActions.loadSession.mockImplementationOnce(async () => {
        Object.assign(mockConnection, {
          status: 'connecting',
          sessionId: target.sessionId,
          retainedWorktree: undefined,
        });
        throw error;
      });
      const onToast = vi.fn();
      try {
        const { container } = renderApp({ language: 'zh-CN', onToast });
        await flush();
        await retryRestore(container, onToast);
        await flush();
        expect(onToast.mock.calls).toEqual(message ? [['error', message]] : []);
        expect(actions.restoreWorktreeSession).toHaveBeenCalledTimes(2);
        expect(mockSessionActions.loadSession).toHaveBeenCalledOnce();
        const openFailed =
          '快照已恢复，但未能打开会话。请刷新会话列表后重新打开。';
        expect(
          document.querySelector('[data-testid="retained-worktree-status"]')
            ?.textContent,
        ).toBe(openFailed);
        const banner = container.querySelector(
          '[data-testid="retained-worktree"]',
        );
        expect(banner?.firstElementChild?.textContent).toBe(openFailed);
        expect(banner?.firstElementChild?.getAttribute('aria-hidden')).toBe(
          'true',
        );
        expect(banner?.querySelector('button')).toBeNull();
      } finally {
        Reflect.deleteProperty(connection, 'retainedWorktree');
        Reflect.deleteProperty(actions, 'restoreWorktreeSession');
      }
    },
  );

  it('keeps retry available when the restore endpoint reports worktree_restore_unavailable', async () => {
    const target = {
      sessionId: 'session-1',
      workspaceCwd: mockConnection.workspaceCwd,
    };
    const connection = Object.assign(mockConnection, {
      status: 'error' as const,
      sessionContext: { kind: 'workspace' as const, cwd: target.workspaceCwd },
      retainedWorktree: target,
    });
    connection.capabilities.features = ['session_worktree_restore_v1'];
    const actions = Object.assign(mockSessionActions, {
      restoreWorktreeSession: vi
        .fn()
        .mockRejectedValueOnce(retryableRestoreError())
        .mockRejectedValueOnce(
          new DaemonHttpError(
            409,
            { code: 'worktree_restore_unavailable' },
            'restore state changed',
          ),
        ),
    });
    const onToast = vi.fn();
    try {
      const { container } = renderApp({ language: 'zh-CN', onToast });
      await flush();
      await retryRestore(container, onToast);
      expect(onToast.mock.calls).toEqual([
        [
          'error',
          '当前无法恢复快照。请刷新会话列表，在原工作区确认快照是否可用。',
        ],
      ]);
      expect(actions.restoreWorktreeSession).toHaveBeenCalledTimes(2);
      expect(
        document.querySelector('[data-testid="retained-worktree-status"]')
          ?.textContent,
      ).toBe('可通过输入框上方的“恢复快照”按钮重试。');
      const banner = container.querySelector(
        '[data-testid="retained-worktree"]',
      );
      expect(banner?.firstElementChild?.textContent).toBe(
        '工作树已回收，恢复快照后可继续会话。',
      );
      expect(banner?.querySelector('button')).not.toBeNull();
    } finally {
      Reflect.deleteProperty(connection, 'retainedWorktree');
      Reflect.deleteProperty(actions, 'restoreWorktreeSession');
    }
  });

  it.each([
    [
      new DaemonHttpError(403, { code: 'untrusted_workspace' }, 'denied'),
      '工作区未受信任。请核对原目录并检查信任设置。',
    ],
    [
      new DaemonHttpError(
        501,
        { code: 'ssh_workspace_operation_unsupported' },
        'denied',
      ),
      '此处不支持恢复快照。请在原工作区查看会话。',
    ],
    [
      new DaemonHttpError(409, { code: 'session_archived' }, 'archived'),
      '无法在活跃列表中唯一定位会话。请刷新列表并检查已归档会话。',
    ],
    [
      new DaemonHttpError(
        409,
        { code: 'worktree_checkout_missing' },
        'missing',
      ),
      '工作树不存在或无法访问。请检查原目录及其访问权限。',
    ],
  ] as const)(
    'shows permanent restore failures without retry: %s',
    async (error, message) => {
      const target = {
        sessionId: 'session-1',
        workspaceCwd: mockConnection.workspaceCwd,
      };
      const connection = Object.assign(mockConnection, {
        status: 'error' as const,
        sessionContext: {
          kind: 'workspace' as const,
          cwd: target.workspaceCwd,
        },
        retainedWorktree: target,
      });
      connection.capabilities.features = ['session_worktree_restore_v1'];
      const actions = Object.assign(mockSessionActions, {
        restoreWorktreeSession: vi
          .fn()
          .mockRejectedValueOnce(retryableRestoreError())
          .mockRejectedValueOnce(error),
      });
      const onToast = vi.fn();
      try {
        const { container } = renderApp({ language: 'zh-CN', onToast });
        await flush();
        await retryRestore(container, onToast);
        expect(onToast.mock.calls).toEqual([['error', message]]);
        expect(actions.restoreWorktreeSession).toHaveBeenCalledTimes(2);
        expect(
          document.querySelector('[data-testid="retained-worktree-status"]')
            ?.textContent,
        ).toBe(message);
        const banner = container.querySelector(
          '[data-testid="retained-worktree"]',
        );
        expect(banner?.firstElementChild?.textContent).toBe(message);
        expect(banner?.firstElementChild?.getAttribute('aria-hidden')).toBe(
          'true',
        );
        expect(banner?.querySelector('button')).toBeNull();
      } finally {
        Reflect.deleteProperty(connection, 'retainedWorktree');
        Reflect.deleteProperty(actions, 'restoreWorktreeSession');
      }
    },
  );
});

describe('App — worktree restore integrity toast surfacing', () => {
  it('surfaces localized actionable toasts from the production notice effect', async () => {
    const onToast = vi.fn();
    testState.notices = [
      {
        id: 'notice-checkout-missing',
        severity: 'error',
        category: 'user_action',
        operation: 'load_session',
        code: 'worktree_checkout_missing',
        message: 'Load session failed: raw server English message',
        createdAt: Date.now(),
      },
      {
        id: 'notice-sidecar-foreign',
        severity: 'error',
        category: 'user_action',
        operation: 'load_session',
        code: 'worktree_sidecar_foreign_workspace',
        message: 'Load session failed: raw server English message',
        createdAt: Date.now() + 1,
      },
    ];

    renderApp({ language: 'zh-CN', onToast });
    await flush();

    expect(onToast).toHaveBeenCalledWith(
      'error',
      '该会话的 worktree 已不存在。请归档或删除该会话，或重建 worktree 后重试。',
    );
    expect(onToast).toHaveBeenCalledWith(
      'error',
      '该会话的 worktree 属于另一个工作区。请归档或删除该会话，或从其原始工作区打开。',
    );
  });

  it('surfaces localized actionable toasts from reportError', async () => {
    mockConnection.sessionId = undefined;
    mockSessionActions.createSession.mockRejectedValueOnce(
      new DaemonHttpError(
        409,
        {
          error: 'The worktree checkout is missing or inaccessible',
          code: 'worktree_checkout_missing',
          sessionId: 'session-1',
          path: '.qwen/worktrees/task',
        },
        'worktree checkout missing',
      ),
    );
    const onToast = vi.fn();
    renderApp({ language: 'zh-CN', onToast });
    await flush();
    const prompt = 'hello from welcome';
    testState.prompt = prompt;
    const commit = vi.fn(() => {
      testState.prompt = '';
    });
    act(() => {
      testState.latestChatEditorProps?.onSubmit(
        prompt,
        undefined,
        undefined,
        commit,
      );
    });
    await flush();
    expect(onToast).toHaveBeenCalledWith(
      'error',
      '该会话的 worktree 已不存在。请归档或删除该会话，或重建 worktree 后重试。',
    );
    expect(commit).toHaveBeenCalledOnce();
    expect(testState.prompt).toBe(prompt);
  });
});
