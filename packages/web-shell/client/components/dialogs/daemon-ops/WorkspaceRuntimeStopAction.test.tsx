// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { StrictMode, act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import {
  DaemonHttpError,
  type DaemonRuntimeStopOption,
  type DaemonRuntimeStopOptions,
  type DaemonWorkspaceRuntimeStopResult,
} from '@qwen-code/sdk/daemon';
import { I18nProvider, type Language } from '../../../i18n';
import { WorkspacesCard } from '../DaemonStatusOverviewSections';
import {
  WorkspaceRuntimeStopAction,
  type DaemonWorkspaceRuntimeStopClient,
} from './WorkspaceRuntimeStopAction';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

function makeStopOption(
  overrides: Partial<DaemonRuntimeStopOption> = {},
): DaemonRuntimeStopOption {
  return {
    workspaceId: 'ws-sec',
    cwd: '/work/secondary',
    displayName: 'secondary',
    primary: false,
    state: 'running',
    canStop: true,
    enabledTaskCount: 0,
    channelId: 'ch-42',
    runtimeEpoch: 3,
    stopToken: 'tok-abc',
    blockedReasons: [],
    sessions: [
      {
        sessionId: 'sess-1',
        displayName: 'Refactor API',
        hasActivePrompt: true,
        queuedPrompts: 1,
        isWaitingForPermission: false,
        isWaitingForUserQuestion: false,
        hasRunningBackgroundTasks: true,
      },
    ],
    ...overrides,
  };
}

function makeStopResult(
  overrides: Partial<DaemonWorkspaceRuntimeStopResult> = {},
): DaemonWorkspaceRuntimeStopResult {
  return {
    workspaceId: 'ws-sec',
    committedAcpChildren: 1,
    maxConcurrentChildren: 4,
    channelId: 'ch-42',
    runtimeEpoch: 3,
    stopToken: 'tok-abc',
    state: 'stopped',
    stopped: true,
    released: true,
    affectedSessionIds: ['sess-1'],
    closedSessionIds: ['sess-1'],
    interruptedSessionIds: ['sess-1'],
    remainingSessionIds: [],
    ...overrides,
  };
}

let container: HTMLDivElement | null = null;
let root: Root | null = null;

function mount(
  node: React.ReactNode,
  {
    language = 'en',
    strict = false,
  }: { language?: Language; strict?: boolean } = {},
): HTMLDivElement {
  if (root) {
    act(() => root!.unmount());
    root = null;
  }
  container?.remove();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  const content = <I18nProvider language={language}>{node}</I18nProvider>;
  act(() => {
    root!.render(strict ? <StrictMode>{content}</StrictMode> : content);
  });
  return container;
}

afterEach(() => {
  if (root) {
    act(() => root!.unmount());
    root = null;
  }
  container?.remove();
  container = null;
});

describe('WorkspaceRuntimeStopAction', () => {
  it('renders nothing for primary, untrusted, or unsupported clients', () => {
    const client: DaemonWorkspaceRuntimeStopClient = {
      runtimeStopOptions: vi.fn(),
      workspaceById: vi.fn(() => ({ stopRuntime: vi.fn() })),
    };

    expect(
      mount(
        <WorkspaceRuntimeStopAction
          workspaceId="ws-primary"
          primary={true}
          trusted={true}
          client={client}
        />,
      ).innerHTML,
    ).toBe('');

    expect(
      mount(
        <WorkspaceRuntimeStopAction
          workspaceId="ws-untrusted"
          primary={false}
          trusted={false}
          client={client}
        />,
      ).innerHTML,
    ).toBe('');

    expect(
      mount(
        <WorkspaceRuntimeStopAction
          workspaceId="ws-sec"
          primary={false}
          trusted={true}
          client={{}}
        />,
      ).innerHTML,
    ).toBe('');
  });

  it('completes two-step preflight -> confirm -> stop with exact confirmation fields and triggers refresh', async () => {
    const stopRuntime = vi.fn().mockResolvedValue(makeStopResult());
    const runtimeStopOptions = vi
      .fn<() => Promise<DaemonRuntimeStopOptions>>()
      .mockResolvedValue({
        committedAcpChildren: 2,
        maxConcurrentChildren: 4,
        workspaces: [makeStopOption()],
      });
    const workspaceById = vi.fn(() => ({ stopRuntime }));
    const onStopped = vi.fn();

    const el = mount(
      <WorkspaceRuntimeStopAction
        workspaceId="ws-sec"
        primary={false}
        trusted={true}
        client={{ runtimeStopOptions, workspaceById }}
        onStopped={onStopped}
      />,
      { strict: true },
    );

    const trigger = el.querySelector<HTMLButtonElement>(
      '[data-workspace-stop-trigger="ws-sec"]',
    )!;
    expect(trigger.textContent).toContain('Stop runtime');
    expect(stopRuntime).not.toHaveBeenCalled();

    await act(async () => {
      trigger.click();
    });

    expect(runtimeStopOptions).toHaveBeenCalledTimes(1);
    expect(stopRuntime).not.toHaveBeenCalled();

    const panel = el.querySelector('[data-workspace-stop-panel="ws-sec"]')!;
    expect(panel.textContent).toContain('1 active session will be interrupted');
    expect(panel.textContent).toContain('Refactor API');

    const confirmBtn = el.querySelector<HTMLButtonElement>(
      '[data-workspace-stop-confirm="ws-sec"]',
    )!;
    expect(confirmBtn.disabled).toBe(false);

    await act(async () => {
      confirmBtn.click();
    });

    expect(workspaceById).toHaveBeenCalledWith('ws-sec');
    expect(stopRuntime).toHaveBeenCalledTimes(1);
    expect(stopRuntime).toHaveBeenCalledWith({
      confirmInterruptions: true,
      expectedChannelId: 'ch-42',
      expectedRuntimeEpoch: 3,
      expectedStopToken: 'tok-abc',
      expectedSessionIds: ['sess-1'],
    });
    expect(onStopped).toHaveBeenCalledTimes(1);
    expect(el.textContent).toContain(
      'Workspace runtime stopped (1 session closed).',
    );
  });

  it('guards against same-tick double clicks on both preflight and confirm', async () => {
    let resolveOptions!: (value: DaemonRuntimeStopOptions) => void;
    let resolveStop!: (value: DaemonWorkspaceRuntimeStopResult) => void;

    const runtimeStopOptions = vi.fn(
      () =>
        new Promise<DaemonRuntimeStopOptions>((resolve) => {
          resolveOptions = resolve;
        }),
    );
    const stopRuntime = vi.fn(
      () =>
        new Promise<DaemonWorkspaceRuntimeStopResult>((resolve) => {
          resolveStop = resolve;
        }),
    );

    const el = mount(
      <WorkspaceRuntimeStopAction
        workspaceId="ws-sec"
        primary={false}
        trusted={true}
        client={{
          runtimeStopOptions,
          workspaceById: () => ({ stopRuntime }),
        }}
      />,
    );

    const trigger = el.querySelector<HTMLButtonElement>(
      '[data-workspace-stop-trigger="ws-sec"]',
    )!;
    await act(async () => {
      trigger.click();
      trigger.click();
    });
    expect(runtimeStopOptions).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveOptions({
        committedAcpChildren: 1,
        maxConcurrentChildren: 4,
        workspaces: [makeStopOption()],
      });
    });

    const confirmBtn = el.querySelector<HTMLButtonElement>(
      '[data-workspace-stop-confirm="ws-sec"]',
    )!;
    await act(async () => {
      confirmBtn.click();
      confirmBtn.click();
    });
    expect(stopRuntime).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveStop(makeStopResult());
    });
    expect(el.textContent).toContain('Workspace runtime stopped');
  });

  it('shows localized blockers and disables confirm when the workspace cannot be stopped', async () => {
    const stopRuntime = vi.fn();
    const runtimeStopOptions = vi.fn().mockResolvedValue({
      committedAcpChildren: 1,
      maxConcurrentChildren: 4,
      workspaces: [
        makeStopOption({
          canStop: false,
          blockedReasons: ['enabled_scheduled_tasks', 'voiceSessions'],
          sessions: [],
        }),
      ],
    });

    const el = mount(
      <WorkspaceRuntimeStopAction
        workspaceId="ws-sec"
        primary={false}
        trusted={true}
        client={{
          runtimeStopOptions,
          workspaceById: () => ({ stopRuntime }),
        }}
      />,
    );

    await act(async () => {
      el.querySelector<HTMLButtonElement>(
        '[data-workspace-stop-trigger="ws-sec"]',
      )!.click();
    });

    const panel = el.querySelector('[data-workspace-stop-panel="ws-sec"]')!;
    expect(panel.textContent).toContain('Runtime cannot be stopped right now:');
    expect(panel.textContent).toContain('Voice session active');
    const confirmBtn = el.querySelector<HTMLButtonElement>(
      '[data-workspace-stop-confirm="ws-sec"]',
    )!;
    expect(confirmBtn.disabled).toBe(true);

    await act(async () => {
      confirmBtn.click();
    });
    expect(stopRuntime).not.toHaveBeenCalled();
  });

  it('shows conflict error on 409 stale token and lets the operator re-check for a fresh token', async () => {
    const runtimeStopOptions = vi
      .fn<() => Promise<DaemonRuntimeStopOptions>>()
      .mockResolvedValueOnce({
        committedAcpChildren: 2,
        maxConcurrentChildren: 4,
        workspaces: [
          makeStopOption({ stopToken: 'tok-stale', runtimeEpoch: 3 }),
        ],
      })
      .mockResolvedValueOnce({
        committedAcpChildren: 2,
        maxConcurrentChildren: 4,
        workspaces: [
          makeStopOption({ stopToken: 'tok-fresh', runtimeEpoch: 4 }),
        ],
      });

    const stopRuntime = vi
      .fn()
      .mockRejectedValueOnce(
        new DaemonHttpError(
          409,
          {
            code: 'workspace_runtime_stop_stale',
            error: 'Workspace generation changed.',
          },
          'Workspace generation changed.',
        ),
      )
      .mockResolvedValueOnce(
        makeStopResult({ stopToken: 'tok-fresh', runtimeEpoch: 4 }),
      );

    const onStopped = vi.fn();
    const el = mount(
      <WorkspaceRuntimeStopAction
        workspaceId="ws-sec"
        primary={false}
        trusted={true}
        client={{
          runtimeStopOptions,
          workspaceById: () => ({ stopRuntime }),
        }}
        onStopped={onStopped}
      />,
    );

    await act(async () => {
      el.querySelector<HTMLButtonElement>(
        '[data-workspace-stop-trigger="ws-sec"]',
      )!.click();
    });
    await act(async () => {
      el.querySelector<HTMLButtonElement>(
        '[data-workspace-stop-confirm="ws-sec"]',
      )!.click();
    });

    const alert = el.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain(
      'Workspace state changed since preview',
    );
    expect(
      el.querySelector('[data-workspace-stop-confirm="ws-sec"]'),
    ).toBeNull();
    expect(onStopped).not.toHaveBeenCalled();

    await act(async () => {
      el.querySelector<HTMLButtonElement>(
        '[data-workspace-stop-recheck="ws-sec"]',
      )!.click();
    });
    await act(async () => {
      el.querySelector<HTMLButtonElement>(
        '[data-workspace-stop-confirm="ws-sec"]',
      )!.click();
    });

    expect(stopRuntime).toHaveBeenLastCalledWith(
      expect.objectContaining({
        expectedStopToken: 'tok-fresh',
        expectedRuntimeEpoch: 4,
      }),
    );
    expect(onStopped).toHaveBeenCalledTimes(1);
  });

  it('shows unsupported notice when daemon responds with 501 or pre-route 404', async () => {
    const runtimeStopOptions = vi
      .fn()
      .mockRejectedValueOnce(
        new DaemonHttpError(
          501,
          { code: 'workspace_runtime_stop_not_supported' },
          'Not supported',
        ),
      )
      .mockRejectedValueOnce(
        new DaemonHttpError(404, { error: 'Not Found' }, 'HTTP 404'),
      );

    const el = mount(
      <WorkspaceRuntimeStopAction
        workspaceId="ws-sec"
        primary={false}
        trusted={true}
        client={{
          runtimeStopOptions,
          workspaceById: () => ({ stopRuntime: vi.fn() }),
        }}
      />,
      { language: 'zh-CN' },
    );

    await act(async () => {
      el.querySelector<HTMLButtonElement>(
        '[data-workspace-stop-trigger="ws-sec"]',
      )!.click();
    });
    expect(el.querySelector('[role="alert"]')?.textContent).toContain(
      '当前 Daemon 不支持停止工作区 Runtime',
    );

    await act(async () => {
      el.querySelector<HTMLButtonElement>(
        '[data-workspace-stop-recheck="ws-sec"]',
      )!.click();
    });
    expect(el.querySelector('[role="alert"]')?.textContent).toContain(
      '当前 Daemon 不支持停止工作区 Runtime',
    );
  });

  it('reports terminal non-2xx stop outcomes (409 incomplete, 503 in_progress/failed) as incomplete and maps 400 invalid confirmation to conflict', async () => {
    const runtimeStopOptions = vi.fn().mockResolvedValue({
      committedAcpChildren: 2,
      maxConcurrentChildren: 4,
      workspaces: [makeStopOption()],
    });
    const stopRuntime = vi
      .fn()
      .mockRejectedValueOnce(
        new DaemonHttpError(
          409,
          {
            code: 'workspace_runtime_stop_incomplete',
            error:
              'Session close budget exhausted; remaining sessions were not closed.',
          },
          'POST /workspaces/:workspace/runtime/stop: Session close budget exhausted; remaining sessions were not closed.',
        ),
      )
      .mockRejectedValueOnce(
        new DaemonHttpError(
          503,
          {
            code: 'workspace_runtime_stop_in_progress',
            error: 'Workspace stop is still in progress.',
          },
          'POST /workspaces/:workspace/runtime/stop: Workspace stop is still in progress.',
        ),
      )
      .mockRejectedValueOnce(
        new DaemonHttpError(
          503,
          {
            code: 'workspace_runtime_stop_failed',
            error: 'Bridge failed to stop.',
          },
          'POST /workspaces/:workspace/runtime/stop: Bridge failed to stop.',
        ),
      )
      .mockRejectedValueOnce(
        new DaemonHttpError(
          400,
          {
            code: 'invalid_runtime_stop_confirmation',
            error: 'Confirmation payload is invalid.',
          },
          'POST /workspaces/:workspace/runtime/stop: Confirmation payload is invalid.',
        ),
      );

    const onStopped = vi.fn();
    const el = mount(
      <WorkspaceRuntimeStopAction
        workspaceId="ws-sec"
        primary={false}
        trusted={true}
        client={{
          runtimeStopOptions,
          workspaceById: () => ({ stopRuntime }),
        }}
        onStopped={onStopped}
      />,
    );

    // 1. 409 workspace_runtime_stop_incomplete -> incomplete notice + refresh
    await act(async () => {
      el.querySelector<HTMLButtonElement>(
        '[data-workspace-stop-trigger="ws-sec"]',
      )!.click();
    });
    await act(async () => {
      el.querySelector<HTMLButtonElement>(
        '[data-workspace-stop-confirm="ws-sec"]',
      )!.click();
    });
    expect(el.querySelector('[role="alert"]')?.textContent).toContain(
      'Runtime stop did not complete cleanly',
    );
    expect(el.querySelector('[role="alert"]')?.textContent).not.toContain(
      'Workspace state changed since preview',
    );
    expect(onStopped).toHaveBeenCalledTimes(1);

    // 2. 503 workspace_runtime_stop_in_progress -> incomplete notice + refresh
    await act(async () => {
      el.querySelector<HTMLButtonElement>(
        '[data-workspace-stop-recheck="ws-sec"]',
      )!.click();
    });
    await act(async () => {
      el.querySelector<HTMLButtonElement>(
        '[data-workspace-stop-confirm="ws-sec"]',
      )!.click();
    });
    expect(el.querySelector('[role="alert"]')?.textContent).toContain(
      'Runtime stop did not complete cleanly',
    );
    expect(el.querySelector('[role="alert"]')?.textContent).toContain(
      'Workspace stop is still in progress',
    );
    expect(onStopped).toHaveBeenCalledTimes(2);

    // 3. 503 workspace_runtime_stop_failed -> incomplete notice, no extra onStopped
    await act(async () => {
      el.querySelector<HTMLButtonElement>(
        '[data-workspace-stop-recheck="ws-sec"]',
      )!.click();
    });
    await act(async () => {
      el.querySelector<HTMLButtonElement>(
        '[data-workspace-stop-confirm="ws-sec"]',
      )!.click();
    });
    expect(el.querySelector('[role="alert"]')?.textContent).toContain(
      'Runtime stop did not complete cleanly',
    );
    expect(el.querySelector('[role="alert"]')?.textContent).toContain(
      'Bridge failed to stop',
    );
    expect(onStopped).toHaveBeenCalledTimes(2);

    // 4. 400 invalid_runtime_stop_confirmation -> conflict (pins CONFLICT_ERROR_CODES)
    await act(async () => {
      el.querySelector<HTMLButtonElement>(
        '[data-workspace-stop-recheck="ws-sec"]',
      )!.click();
    });
    await act(async () => {
      el.querySelector<HTMLButtonElement>(
        '[data-workspace-stop-confirm="ws-sec"]',
      )!.click();
    });
    expect(el.querySelector('[role="alert"]')?.textContent).toContain(
      'Workspace state changed since preview',
    );
  });

  it('disables confirm when stopToken or channelId is missing and handles absent workspaces and sync throws', async () => {
    const stopRuntime = vi.fn();
    const runtimeStopOptions = vi
      .fn<() => Promise<DaemonRuntimeStopOptions>>()
      .mockImplementationOnce(() => {
        throw new Error('sync boom');
      })
      .mockResolvedValueOnce({
        committedAcpChildren: 1,
        maxConcurrentChildren: 4,
        workspaces: [],
      })
      .mockResolvedValueOnce({
        committedAcpChildren: 1,
        maxConcurrentChildren: 4,
        workspaces: [makeStopOption({ canStop: true, stopToken: undefined })],
      });

    const el = mount(
      <WorkspaceRuntimeStopAction
        workspaceId="ws-sec"
        primary={false}
        trusted={true}
        client={{
          runtimeStopOptions,
          workspaceById: () => ({ stopRuntime }),
        }}
      />,
    );

    await act(async () => {
      el.querySelector<HTMLButtonElement>(
        '[data-workspace-stop-trigger="ws-sec"]',
      )!.click();
    });
    expect(el.querySelector('[role="alert"]')?.textContent).toContain(
      'sync boom',
    );

    await act(async () => {
      el.querySelector<HTMLButtonElement>(
        '[data-workspace-stop-recheck="ws-sec"]',
      )!.click();
    });
    expect(el.querySelector('[role="status"]')?.textContent).toContain(
      'no stoppable managed runtime',
    );

    await act(async () => {
      el.querySelector<HTMLButtonElement>(
        '[data-workspace-stop-recheck="ws-sec"]',
      )!.click();
    });
    const confirmBtn = el.querySelector<HTMLButtonElement>(
      '[data-workspace-stop-confirm="ws-sec"]',
    )!;
    expect(confirmBtn.disabled).toBe(true);
    expect(stopRuntime).not.toHaveBeenCalled();
  });

  it('wires into WorkspacesCard only for non-primary trusted rows', () => {
    const client: DaemonWorkspaceRuntimeStopClient = {
      runtimeStopOptions: vi.fn(),
      workspaceById: vi.fn(() => ({ stopRuntime: vi.fn() })),
    };

    const el = mount(
      <WorkspacesCard
        workspaces={[
          { id: 'ws-main', cwd: '/work/main', primary: true, trusted: true },
          { id: 'ws-sec', cwd: '/work/sec', primary: false, trusted: true },
          {
            id: 'ws-untrusted',
            cwd: '/work/other',
            primary: false,
            trusted: false,
          },
        ]}
        runtimeStopClient={client}
      />,
    );

    expect(
      el.querySelector('[data-workspace-stop-trigger="ws-main"]'),
    ).toBeNull();
    expect(
      el.querySelector('[data-workspace-stop-trigger="ws-sec"]'),
    ).not.toBeNull();
    expect(
      el.querySelector('[data-workspace-stop-trigger="ws-untrusted"]'),
    ).toBeNull();
  });

  it('refreshes status via onStopped when stopRuntime resolves with incomplete state', async () => {
    const runtimeStopOptions = vi.fn().mockResolvedValue({
      committedAcpChildren: 1,
      maxConcurrentChildren: 4,
      workspaces: [makeStopOption()],
    });
    const stopRuntime = vi
      .fn()
      .mockResolvedValue(
        makeStopResult({ state: 'incomplete', error: 'partial close' }),
      );
    const onStopped = vi.fn();
    const el = mount(
      <WorkspaceRuntimeStopAction
        workspaceId="ws-sec"
        primary={false}
        trusted={true}
        client={{
          runtimeStopOptions,
          workspaceById: () => ({ stopRuntime }),
        }}
        onStopped={onStopped}
      />,
    );

    await act(async () => {
      el.querySelector<HTMLButtonElement>(
        '[data-workspace-stop-trigger="ws-sec"]',
      )!.click();
    });
    await act(async () => {
      el.querySelector<HTMLButtonElement>(
        '[data-workspace-stop-confirm="ws-sec"]',
      )!.click();
    });
    expect(el.querySelector('[role="status"]')?.textContent).toContain(
      'Runtime stop did not complete cleanly',
    );
    expect(onStopped).toHaveBeenCalledTimes(1);
  });
});
