// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act, fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type {
  DaemonSessionPrInfo,
  DaemonSessionSummary,
} from '@qwen-code/sdk/daemon';
import { I18nProvider } from '../../i18n';
import { deriveSessionCards } from '../overview/overview-model';
import {
  createInitialEventInboxEngineState,
  reconcileEventInbox,
} from './event-inbox-model';
import {
  EventInboxPrActions,
  inboxPrFresh,
  inboxPrTarget,
} from './EventInboxPrActions';

const sessionId = 'worker';
const workspaceCwd = '/secondary';
const connection: {
  sessionId: string;
  workspaceCwd: string;
  clientId?: string;
  currentModel?: string;
  models?: Array<{ id: string; label: string }>;
  status: string;
  capabilities: {
    features: string[];
    workspaces: Array<{ cwd: string; trusted: boolean; primary?: boolean }>;
  };
} = {
  sessionId,
  workspaceCwd,
  clientId: 'client-1',
  currentModel: 'qwen3.8-max',
  models: [
    { id: 'qwen3.8-max', label: 'Qwen 3.8 Max' },
    { id: 'qwen3-coder-flash', label: 'Qwen3 Coder Flash' },
  ],
  status: 'connected',
  capabilities: {
    features: ['session_pr_refresh', 'session_pr_actions', 'session_pr_merge'],
    workspaces: [
      { cwd: '/primary', trusted: true, primary: true },
      { cwd: workspaceCwd, trusted: true },
    ],
  },
};
const sendPrompt = vi.fn();
const workspaceByCwd = vi.fn();
const mockClient: {
  workspaceByCwd: typeof workspaceByCwd;
  setSessionModel?: ReturnType<typeof vi.fn>;
} = { workspaceByCwd };
const settingsRef: {
  current: {
    status?: {
      settings: Array<{
        key: string;
        values: { effective?: unknown };
      }>;
    };
    reloadWithOutcome?: () => Promise<{
      data?: {
        settings: Array<{
          key: string;
          values: { effective?: unknown };
        }>;
      };
    }>;
  };
} = { current: {} };
vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useSession: () => ({
    connection,
    actions: { sendPrompt },
    promptStatus: 'idle',
  }),
  useWorkspace: () => ({ client: mockClient }),
  useSettings: () => settingsRef.current,
}));

const now = Date.now();
const pr: DaemonSessionPrInfo = {
  url: 'https://github.com/acme/tools/pull/42',
  number: 42,
  state: 'open',
  activity: {
    observedAt: new Date(now).toISOString(),
    headSha: 'b'.repeat(40),
    checks: 'failing',
    failingChecksTotal: 2,
  },
};
const other = { ...pr, url: 'https://github.com/acme/other/pull/42' };
function scenario(
  prs: DaemonSessionPrInfo[],
  overrides: Partial<DaemonSessionSummary> = {},
) {
  const owner: DaemonSessionSummary = {
    workspaceCwd,
    sessionId,
    prs,
    ...overrides,
  };
  const cards = deriveSessionCards([owner], undefined);
  const item = reconcileEventInbox(createInitialEventInboxEngineState(), {
    cards,
    ackMap: {},
    now,
  }).activeItems.find((i) => i.kind === 'pr_attention')!;
  return {
    item,
    card: cards[0]!,
    prOwner: owner,
    narrow: false,
    onPrChange: vi.fn(),
  };
}

describe('inbox PR owner and freshness', () => {
  it('locks the signal URL even across same-number repositories and separates acknowledgements', () => {
    const { card, prOwner, item } = scenario([pr, other]);
    expect(inboxPrTarget(card, prOwner)).toEqual({ pr, owned: false });
    expect(item.fingerprint).not.toBe(scenario([other]).item.fingerprint);
    expect(inboxPrTarget(card, { ...prOwner, prs: [other] })?.owned).toBe(
      false,
    );
    expect(inboxPrTarget({ ...card, prs: [other] }, prOwner)).toBeUndefined();
  });
  it('rejects inconsistent numbers and stale, missing or archived ownership', () => {
    const { card, prOwner } = scenario([pr]);
    expect(inboxPrTarget(card, structuredClone(prOwner))?.owned).toBe(true);
    for (const owner of [
      undefined,
      { ...prOwner, workspaceCwd: '/primary' },
      { ...prOwner, sessionId: 'another' },
      { ...prOwner, isArchived: true },
      { ...prOwner, prsUnreadable: true },
    ])
      expect(inboxPrTarget(card, owner)?.owned).toBe(false);
    const bad = scenario([{ ...pr, number: 3 }]);
    expect(inboxPrTarget(bad.card, bad.prOwner)?.owned).toBe(false);
  });
  it('requires fresh head and independent thread evidence', () => {
    expect(inboxPrFresh(pr, now - 1, false)).toBe(false);
    expect(inboxPrFresh(pr, now + 299999, false)).toBe(true);
    expect(inboxPrFresh(pr, now + 300000, false)).toBe(false);
    expect(inboxPrFresh(pr, now, true)).toBe(false);
    expect(
      inboxPrFresh(
        {
          ...pr,
          activity: {
            ...pr.activity!,
            commentsObservedAt: new Date(now).toISOString(),
          },
        },
        now,
        true,
      ),
    ).toBe(true);
  });
  it('drops an open confirmation on role, busy, trust or owner changes without submission', () => {
    const view = (props: ReturnType<typeof scenario>) => (
      <I18nProvider language="en">
        <EventInboxPrActions {...props} />
      </I18nProvider>
    );
    const { rerender, unmount } = render(view(scenario([pr])));
    fireEvent.click(screen.getByTestId('event-inbox-pr-fix'));
    expect(screen.getByRole('alertdialog').textContent).toContain(pr.url);
    for (const props of [
      scenario([{ ...pr, role: 'verify' }]),
      scenario([{ ...pr, role: 'review' }]),
      scenario([{ ...pr, source: 'review' }]),
      scenario([pr], { hasActivePrompt: true }),
      scenario([pr], { pendingPromptCount: 1 }),
      scenario([pr], { hasRunningBackgroundTasks: true }),
      scenario([pr], { workspaceCwd: '/other' }),
    ]) {
      rerender(view(props));
      expect(screen.queryByTestId('event-inbox-pr-fix')).toBeNull();
      expect(screen.queryByRole('alertdialog')).toBeNull();
    }
    expect(sendPrompt).not.toHaveBeenCalled();
    expect(workspaceByCwd).not.toHaveBeenCalled();
    const secondary = connection.capabilities.workspaces[1]!;
    secondary.trusted = false;
    try {
      rerender(view(scenario([pr])));
      expect(screen.queryByTestId('event-inbox-pr-fix')).toBeNull();
    } finally {
      secondary.trusted = true;
      unmount();
    }
  });

  it('preselects and resets the playbook recommended by the PR signal', () => {
    const conflict = {
      ...pr,
      activity: { ...pr.activity!, mergeable: 'conflicting' as const },
    };
    const changesRequested = {
      ...pr,
      activity: {
        observedAt: pr.activity!.observedAt,
        headSha: pr.activity!.headSha,
        reviewDecision: 'changes_requested' as const,
      },
    };
    const unresolvedThreads = {
      ...pr,
      activity: {
        observedAt: pr.activity!.observedAt,
        headSha: pr.activity!.headSha,
        commentsObservedAt: pr.activity!.observedAt,
        unresolvedReviewThreads: 2,
      },
    };
    const view = (props: ReturnType<typeof scenario>) => (
      <I18nProvider language="en">
        <EventInboxPrActions {...props} />
      </I18nProvider>
    );
    const select = () =>
      screen.getByTestId('event-inbox-pr-playbook-select') as HTMLSelectElement;
    const { rerender, unmount } = render(view(scenario([conflict])));
    try {
      fireEvent.click(screen.getByTestId('event-inbox-pr-triple-fix'));
      expect(select().value).toBe('fix_conflicts');

      fireEvent.change(select(), { target: { value: 'triple_fix' } });
      rerender(view(scenario([pr])));
      expect(select().value).toBe('fix_ci_and_verify');

      rerender(view(scenario([changesRequested])));
      expect(select().value).toBe('address_review');

      rerender(view(scenario([unresolvedThreads])));
      expect(select().value).toBe('address_review');
    } finally {
      unmount();
    }
  });

  it('submits a confirmed conflict prompt once and suppresses another action until settlement', async () => {
    const conflict = {
      ...pr,
      activity: { ...pr.activity!, mergeable: 'conflicting' as const },
    };
    const request = Promise.withResolvers<void>();
    sendPrompt.mockReturnValueOnce(request.promise);
    const { unmount } = render(
      <I18nProvider language="en">
        <EventInboxPrActions {...scenario([conflict])} />
      </I18nProvider>,
    );
    fireEvent.click(screen.getByTestId('event-inbox-pr-fix'));
    const send = screen.getByTestId('event-inbox-pr-send');
    await act(async () => {
      send.click();
      send.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(sendPrompt).toHaveBeenCalledTimes(1);
    expect(sendPrompt).toHaveBeenCalledWith(
      expect.stringMatching(/acme\/tools\/pull\/42/i),
      expect.objectContaining({ onAdmitted: expect.any(Function) }),
    );
    const sentPrompt = String(sendPrompt.mock.calls[0]?.[0]);
    expect(sentPrompt).toContain('https://github.com/acme/tools/pull/42');
    expect(sentPrompt).toMatch(/conflict/i);
    expect(sentPrompt).toContain("Verify the PR's base repository");
    expect(sentPrompt).toContain('git diff --name-only --diff-filter=U');
    expect(sentPrompt).toContain('Do not auto-merge the PR');
    expect(screen.queryByTestId('event-inbox-pr-fix')).toBeNull();
    await act(async () => {
      request.resolve();
      await request.promise;
    });
    unmount();
  });

  it('includes preflight conflict details and resolves the prompt language from output settings', async () => {
    sendPrompt.mockReset();
    sendPrompt.mockResolvedValue(undefined);
    settingsRef.current = {
      status: {
        settings: [
          {
            key: 'general.outputLanguage',
            values: { effective: '中文' },
          },
        ],
      },
    };
    const conflict = {
      ...pr,
      headRefName: 'feat/fix',
      baseRefName: 'main',
      activity: {
        ...pr.activity!,
        mergeable: 'conflicting' as const,
        observedAt: new Date().toISOString(),
      },
    };
    const getGitConflictPreflight = vi.fn(
      async (options?: { baseRef?: string }) => ({
        status: 'conflicting' as const,
        headSha: conflict.activity.headSha,
        headRef: 'feat/fix',
        baseRef: options?.baseRef ?? 'refs/remotes/origin/main',
        baseRefRemoteName: 'origin',
        behindCount: 404,
        conflictedFiles: ['packages/app.ts', 'packages/web.ts'],
        totalConflictedFiles: 2,
      }),
    );
    workspaceByCwd.mockReset();
    workspaceByCwd.mockReturnValue({
      workspaceGitRemotes: vi.fn(async () => ({
        available: true,
        remotes: [
          { name: 'origin', fetchUrl: 'https://github.com/acme/tools.git' },
        ],
      })),
      getGitConflictPreflight,
    });
    try {
      const { unmount } = render(
        <I18nProvider language="en">
          <EventInboxPrActions {...scenario([conflict])} />
        </I18nProvider>,
      );
      fireEvent.click(screen.getByTestId('event-inbox-pr-fix'));
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      const dialog = screen.getByRole('alertdialog');
      expect(dialog.textContent).toContain('packages/app.ts');
      expect(dialog.textContent).toContain('404');
      expect(dialog.textContent).toContain('源分支：feat/fix');
      expect(dialog.textContent).toContain('本地预检冲突文件清单');
      await act(async () => {
        screen.getByTestId('event-inbox-pr-send').click();
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(getGitConflictPreflight).toHaveBeenCalledWith(
        expect.objectContaining({
          sessionId,
          baseRef: 'refs/remotes/origin/main',
        }),
      );
      const sentPrompt = String(sendPrompt.mock.calls[0]?.[0]);
      expect(sentPrompt).toContain('源分支：feat/fix');
      expect(sentPrompt).toContain('packages/app.ts');
      expect(sentPrompt).toContain('落后基线 404 个提交');
      expect(sentPrompt).toContain('解决');
      unmount();
    } finally {
      workspaceByCwd.mockReset();
      settingsRef.current = {};
    }
  });

  it('dispatches triple-fix playbook with transient model switch and fails closed on switch errors', async () => {
    sendPrompt.mockReset();
    const order: string[] = [];
    const setSessionModel = vi.fn(async () => {
      order.push('switch');
      return {};
    });
    mockClient.setSessionModel = setSessionModel;
    sendPrompt.mockImplementation(async () => {
      order.push('send');
    });

    const { unmount } = render(
      <I18nProvider language="en">
        <EventInboxPrActions {...scenario([pr])} />
      </I18nProvider>,
    );
    try {
      fireEvent.click(screen.getByTestId('event-inbox-pr-triple-fix'));
      fireEvent.change(screen.getByTestId('event-inbox-pr-playbook-select'), {
        target: { value: 'triple_fix' },
      });
      const modelSelect = screen.getByTestId(
        'event-inbox-pr-model-select',
      ) as HTMLSelectElement;
      fireEvent.change(modelSelect, { target: { value: 'qwen3-coder-flash' } });
      await act(async () => {
        fireEvent.click(screen.getByTestId('event-inbox-pr-playbook-send'));
      });

      expect(setSessionModel).toHaveBeenCalledWith(
        sessionId,
        'qwen3-coder-flash',
        'client-1',
        { persistDefault: false },
      );
      expect(sendPrompt).toHaveBeenCalledTimes(1);
      expect(sendPrompt).toHaveBeenCalledWith(
        expect.stringMatching(/acme\/tools\/pull\/42.*adversarial audit/i),
        expect.objectContaining({ onAdmitted: expect.any(Function) }),
      );
      expect(order).toEqual(['switch', 'send']);
      expect(screen.queryByRole('alert')).toBeNull();

      // Fail-closed: model switch rejection must abort before sendPrompt.
      sendPrompt.mockClear();
      setSessionModel.mockRejectedValueOnce(new Error('quota exhausted'));
      fireEvent.click(screen.getByTestId('event-inbox-pr-triple-fix'));
      fireEvent.change(screen.getByTestId('event-inbox-pr-model-select'), {
        target: { value: 'qwen3-coder-flash' },
      });
      await act(async () => {
        fireEvent.click(screen.getByTestId('event-inbox-pr-playbook-send'));
      });
      expect(sendPrompt).not.toHaveBeenCalled();
      expect(screen.getByRole('alert').textContent).toContain(
        'quota exhausted',
      );
    } finally {
      delete mockClient.setSessionModel;
      unmount();
    }
  });

  it('degrades gracefully without setSessionModel when keeping current model, and fails closed when override is selected', async () => {
    sendPrompt.mockReset();
    delete mockClient.setSessionModel;
    sendPrompt.mockResolvedValue(undefined);

    const { unmount } = render(
      <I18nProvider language="en">
        <EventInboxPrActions {...scenario([pr])} />
      </I18nProvider>,
    );
    try {
      // Keeping current session model dispatches directly even on older daemons.
      fireEvent.click(screen.getByTestId('event-inbox-pr-triple-fix'));
      fireEvent.change(screen.getByTestId('event-inbox-pr-playbook-select'), {
        target: { value: 'fix_ci_and_verify' },
      });
      await act(async () => {
        fireEvent.click(screen.getByTestId('event-inbox-pr-playbook-send'));
      });
      expect(sendPrompt).toHaveBeenCalledTimes(1);
      expect(sendPrompt).toHaveBeenCalledWith(
        expect.stringMatching(/failing CI checks/i),
        expect.objectContaining({ onAdmitted: expect.any(Function) }),
      );
      expect(screen.queryByRole('alert')).toBeNull();

      // Selecting an override model on an older daemon fails closed without sending.
      sendPrompt.mockClear();
      fireEvent.click(screen.getByTestId('event-inbox-pr-triple-fix'));
      fireEvent.change(screen.getByTestId('event-inbox-pr-model-select'), {
        target: { value: 'qwen3-coder-flash' },
      });
      await act(async () => {
        fireEvent.click(screen.getByTestId('event-inbox-pr-playbook-send'));
      });
      expect(sendPrompt).not.toHaveBeenCalled();
      expect(screen.getByRole('alert').textContent).toContain('unavailable');
    } finally {
      unmount();
    }
  });

  it('loads output-language settings before sending when they were not loaded yet', async () => {
    sendPrompt.mockReset();
    sendPrompt.mockResolvedValue(undefined);
    workspaceByCwd.mockReset();
    settingsRef.current = {
      reloadWithOutcome: async () => ({
        data: {
          settings: [
            { key: 'general.outputLanguage', values: { effective: '中文' } },
          ],
        },
      }),
    };
    const conflict = {
      ...pr,
      activity: {
        ...pr.activity!,
        mergeable: 'conflicting' as const,
        observedAt: new Date().toISOString(),
      },
    };
    try {
      const { unmount } = render(
        <I18nProvider language="en">
          <EventInboxPrActions {...scenario([conflict])} />
        </I18nProvider>,
      );
      fireEvent.click(screen.getByTestId('event-inbox-pr-fix'));
      await act(async () => {
        screen.getByTestId('event-inbox-pr-send').click();
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      const sentPrompt = String(sendPrompt.mock.calls[0]?.[0]);
      expect(sentPrompt).toContain('解决');
      expect(sentPrompt).toContain('不要自动合并 PR');
      unmount();
    } finally {
      settingsRef.current = {};
    }
  });

  it('retries a failed preflight probe on send instead of caching null permanently', async () => {
    sendPrompt.mockReset();
    sendPrompt.mockResolvedValue(undefined);
    workspaceByCwd.mockReset();
    settingsRef.current = {};
    const conflict = {
      ...pr,
      headRefName: 'feat/fix',
      baseRefName: 'main',
      activity: {
        ...pr.activity!,
        mergeable: 'conflicting' as const,
        observedAt: new Date().toISOString(),
      },
    };
    const getGitConflictPreflight = vi
      .fn()
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({
        status: 'conflicting' as const,
        headSha: conflict.activity.headSha,
        headRef: 'feat/fix',
        baseRef: 'refs/remotes/origin/main',
        baseRefRemoteName: 'origin',
        behindCount: 404,
        conflictedFiles: ['packages/app.ts'],
      });
    workspaceByCwd.mockReturnValue({
      workspaceGitRemotes: vi.fn(async () => ({
        available: true,
        remotes: [
          { name: 'origin', fetchUrl: 'https://github.com/acme/tools.git' },
        ],
      })),
      getGitConflictPreflight,
    });
    try {
      const { unmount } = render(
        <I18nProvider language="en">
          <EventInboxPrActions {...scenario([conflict])} />
        </I18nProvider>,
      );
      fireEvent.click(screen.getByTestId('event-inbox-pr-fix'));
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(getGitConflictPreflight).toHaveBeenCalledTimes(1);
      await act(async () => {
        screen.getByTestId('event-inbox-pr-send').click();
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(getGitConflictPreflight).toHaveBeenCalledTimes(2);
      const sentPrompt = String(sendPrompt.mock.calls[0]?.[0]);
      expect(sentPrompt).toContain('packages/app.ts');
      expect(sentPrompt).toContain('behind base by 404 commits');
      unmount();
    } finally {
      workspaceByCwd.mockReset();
    }
  });

  it('keeps a confirmed conflict send across a benign PR observation refresh', async () => {
    sendPrompt.mockReset();
    sendPrompt.mockResolvedValue(undefined);
    workspaceByCwd.mockReset();
    settingsRef.current = {};
    const now = Date.now();
    const conflict = {
      ...pr,
      headRefName: 'feat/fix',
      baseRefName: 'main',
      activity: {
        ...pr.activity!,
        mergeable: 'conflicting' as const,
        observedAt: new Date(now - 3000).toISOString(),
      },
    };
    const deferred = Promise.withResolvers<{
      status: 'conflicting';
      headSha: string;
      headRef: string;
      baseRef: string;
      baseRefRemoteName: string;
      behindCount: number;
      conflictedFiles: string[];
    }>();
    const getGitConflictPreflight = vi.fn(() => deferred.promise);
    workspaceByCwd.mockReturnValue({
      workspaceGitRemotes: vi.fn(async () => ({
        available: true,
        remotes: [
          { name: 'origin', fetchUrl: 'https://github.com/acme/tools.git' },
        ],
      })),
      getGitConflictPreflight,
    });
    try {
      const { rerender, unmount } = render(
        <I18nProvider language="en">
          <EventInboxPrActions {...scenario([conflict])} />
        </I18nProvider>,
      );
      fireEvent.click(screen.getByTestId('event-inbox-pr-fix'));
      await act(async () => {
        screen.getByTestId('event-inbox-pr-send').click();
        await Promise.resolve();
      });
      expect(sendPrompt).not.toHaveBeenCalled();
      const refreshed = {
        ...conflict,
        activity: {
          ...conflict.activity,
          observedAt: new Date(now - 1000).toISOString(),
        },
      };
      await act(async () => {
        rerender(
          <I18nProvider language="en">
            <EventInboxPrActions {...scenario([refreshed])} />
          </I18nProvider>,
        );
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(sendPrompt).not.toHaveBeenCalled();
      expect(getGitConflictPreflight).toHaveBeenCalledTimes(1);
      await act(async () => {
        deferred.resolve({
          status: 'conflicting',
          headSha: conflict.activity.headSha,
          headRef: 'feat/fix',
          baseRef: 'refs/remotes/origin/main',
          baseRefRemoteName: 'origin',
          behindCount: 404,
          conflictedFiles: ['packages/app.ts'],
        });
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(sendPrompt).toHaveBeenCalledTimes(1);
      const sentPrompt = String(sendPrompt.mock.calls[0]?.[0]);
      expect(sentPrompt).toContain('packages/app.ts');
      expect(sentPrompt).toContain('behind base by 404 commits');
      unmount();
    } finally {
      workspaceByCwd.mockReset();
    }
  });

  it('builds model options from the session connection', () => {
    const { unmount } = render(
      <I18nProvider language="en">
        <EventInboxPrActions {...scenario([pr])} />
      </I18nProvider>,
    );
    try {
      fireEvent.click(screen.getByTestId('event-inbox-pr-triple-fix'));
      const modelSelect = screen.getByTestId(
        'event-inbox-pr-model-select',
      ) as HTMLSelectElement;
      expect([...modelSelect.options].map((option) => option.value)).toEqual([
        '',
        'qwen3.8-max',
        'qwen3-coder-flash',
      ]);
    } finally {
      unmount();
    }
  });

  it.each([
    ['fix', 'send'],
    ['triple-fix', 'playbook-send'],
  ])(
    'acknowledges %s only on admission, before the turn finishes',
    async (action, confirm) => {
      sendPrompt.mockReset();
      const onHandled = vi.fn();
      const props = scenario([pr]);
      const { unmount } = render(
        <I18nProvider language="en">
          <EventInboxPrActions {...props} onHandled={onHandled} />
        </I18nProvider>,
      );
      const submit = async () => {
        fireEvent.click(screen.getByTestId(`event-inbox-pr-${action}`));
        await act(async () => {
          fireEvent.click(screen.getByTestId(`event-inbox-pr-${confirm}`));
        });
      };
      try {
        sendPrompt.mockRejectedValueOnce(new Error('network down'));
        await submit();
        expect(onHandled).not.toHaveBeenCalled();
        sendPrompt.mockResolvedValueOnce({ stopReason: 'cancelled' });
        await submit();
        expect(onHandled).not.toHaveBeenCalled();

        const turn = Promise.withResolvers<void>();
        sendPrompt.mockReturnValueOnce(turn.promise);
        await submit();
        expect(onHandled).not.toHaveBeenCalled();
        sendPrompt.mock.calls.at(-1)![1].onAdmitted({ promptId: 'accepted' });
        expect(onHandled).toHaveBeenCalledExactlyOnceWith(props.item, {
          headSha: 'b'.repeat(40),
        });
        await act(async () => {
          turn.resolve();
          await turn.promise;
        });
        expect(onHandled).toHaveBeenCalledOnce();
      } finally {
        unmount();
      }
    },
  );
});
