// @vitest-environment jsdom
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../i18n';
import { getRetryableTurnError } from '../utils/promptAdmission';
import { SessionRecoveryBanner } from './SessionRecoveryBanner';
import {
  isModelTurnError,
  TurnModelSwitch,
  withModelRetry,
} from './TurnModelSwitch';
import { buildRecoveryModels } from './recoveryModels';

const state = vi.hoisted(() => ({
  current: true,
  sessionId: 'a',
  workspaceCwd: '/demo',
  currentModel: 'alpha',
  resume: vi.fn(),
  recovery: {
    kind: 'interrupted_prompt',
    canContinue: true,
    cancellationConfirmationId: 'cancel-a',
  } as {
    kind:
      | 'interrupted_prompt'
      | 'interrupted_turn'
      | 'degraded_history'
      | 'clean';
    canContinue: boolean;
    cancellationConfirmationId?: string;
  },
}));
vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useConnection: () => ({
    status: 'connected',
    sessionId: state.sessionId,
    workspaceCwd: state.workspaceCwd,
    clientId: 'tab',
    currentModel: state.currentModel,
    context: { sessionId: state.sessionId, recovery: state.recovery },
  }),
  useDaemonSessionOwnerGuard: () => ({
    capture: () => ({ isCurrent: () => state.current }),
  }),
  useActions: () => ({ continueSession: state.resume }),
  useStreamingState: () => 'idle',
}));
vi.mock('./ui/dropdown-menu', () => ({
  DropdownMenu: ({ children }: { children: ReactNode }) => (
    <div data-dropdown-menu>{children}</div>
  ),
  DropdownMenuTrigger: ({ children }: { children: ReactNode }) => children,
  DropdownMenuContent: ({
    children,
    align,
  }: {
    children: ReactNode;
    align?: string;
  }) => (
    <div data-dropdown-content data-align={align}>
      {children}
    </div>
  ),
  DropdownMenuLabel: ({ children }: { children: ReactNode }) => (
    <div data-dropdown-label>{children}</div>
  ),
  DropdownMenuItem: ({
    onSelect,
    children,
    className,
  }: {
    onSelect?: () => void;
    children: ReactNode;
    className?: string;
  }) => (
    <button
      type="button"
      data-select-item
      className={className}
      onClick={onSelect}
    >
      {children}
    </button>
  ),
}));

const error = {
  kind: 'error',
  source: 'turn_error',
  text: 'terminated',
  id: 'e',
  createdAt: 1,
  updatedAt: 1,
  clientReceivedAt: 1,
} as const;
it('only offers model retry for recognized turn failures', () => {
  expect(isModelTurnError(error)).toBe(true);
  expect(
    isModelTurnError({
      ...error,
      text: 'interrupted',
      errorKind: 'model_stream_interrupted',
    }),
  ).toBe(true);
  expect(isModelTurnError({ ...error, text: 'limited', code: '429' })).toBe(
    true,
  );
  expect(isModelTurnError({ ...error, source: 'tool', code: '429' })).toBe(
    false,
  );
  expect(isModelTurnError({ ...error, errorKind: 'loop_detected' })).toBe(
    false,
  );
  expect(
    isModelTurnError({ ...error, text: 'tool failed: 429', code: '-32603' }),
  ).toBe(false);
  expect(
    isModelTurnError({
      ...error,
      code: '-32603',
      text: 'model_not_found: The model demo does not exist',
    }),
  ).toBe(true);
  expect(
    isModelTurnError({
      ...error,
      code: '-32603',
      text: 'OpenAI API error: 401 Incorrect API key provided',
    }),
  ).toBe(true);
  expect(
    isModelTurnError({
      ...error,
      code: '-32603',
      text: 'got status: 404 Not Found',
    }),
  ).toBe(true);
  expect(
    isModelTurnError({
      ...error,
      code: '-32603',
      text: 'provider request failed',
      data: { subscriptionQuota: { remaining: 0 } },
    }),
  ).toBe(true);
  expect(
    isModelTurnError({
      ...error,
      code: '-32603',
      text: 'provider request failed',
      data: { subscriptionQuota: null },
    }),
  ).toBe(false);
  for (const text of [
    'Error: 429 Too Many Requests',
    'Request failed with status code 404 Not Found',
    'HTTP 429 Too Many Requests',
    'The model demo does not exist',
    'You exceeded your current quota, please check your plan and billing details',
    'You have exceeded your current quota',
    'quota exceeded',
    'insufficient quota',
    'Rate limit reached',
    'The engine is currently overloaded',
    'Server currently overloaded',
    'terminated (cause: UND_ERR_SOCKET: other side closed)',
  ]) {
    expect(isModelTurnError({ ...error, code: '-32603', text })).toBe(true);
  }
  for (const text of [
    'terminated (cause: tool failed while reading)',
    'terminated by user',
    'file not found',
    'tool failed: unauthorized',
    'tool failed: request failed with status: 429',
    'tool failed: engine is currently overloaded',
    'tool error: 429',
    'mcp error: 401',
    'script error: 404',
    'model request failed: tool schema not found',
    'disk quota exceeded',
    'Error: tool failed: 429',
  ]) {
    expect(isModelTurnError({ ...error, code: '-32603', text })).toBe(false);
  }
  expect(
    isModelTurnError({
      ...error,
      code: '429',
      errorKind: 'repetitive_tool_calls',
      text: 'tool failed',
    }),
  ).toBe(false);
});
it('wraps only recognized model turn errors with the recovery selector', () => {
  const tail = <span data-tail />;
  const recovery = {
    client: {} as never,
    models: [],
    lock: { current: false },
  };
  expect(
    withModelRetry(tail, { ...error, source: 'tool' }, recovery, vi.fn()),
  ).toBe(tail);
  expect(withModelRetry(tail, undefined, recovery, vi.fn())).toBe(tail);
  expect(withModelRetry(tail, error, undefined, vi.fn())).toBe(tail);
});
it('builds recovery models only when enabled and ignores refresh failures', async () => {
  const client = {} as Parameters<typeof buildRecoveryModels>[1];
  const lock = { current: false };
  const ok = vi.fn().mockResolvedValue(undefined);
  expect(buildRecoveryModels(false, client, [], lock, ok)).toBeUndefined();
  buildRecoveryModels(true, client, [], lock, ok)?.refreshContext?.();
  expect(ok).toHaveBeenCalledOnce();
  const rejected = Promise.reject(new Error('unavailable'));
  const catchSpy = vi.spyOn(rejected, 'catch');
  const failed = vi.fn().mockReturnValueOnce(rejected);
  buildRecoveryModels(true, client, [], lock, failed)?.refreshContext?.();
  expect(catchSpy).toHaveBeenCalledOnce();
  await Promise.resolve();
  expect(failed).toHaveBeenCalledOnce();
});
it('preserves the original error only through hidden model status', () => {
  const status = {
    ...error,
    id: 's',
    kind: 'status' as const,
    source: undefined,
    text: 'Model switched: beta(openai)',
  };
  expect(getRetryableTurnError([error, status])).toBe(error);
  expect(
    getRetryableTurnError([error, { ...status, source: 'tool' }]),
  ).toBeUndefined();
  expect(
    getRetryableTurnError([
      error,
      { ...status, source: 'model_switch_summary', text: 'Other' },
    ]),
  ).toBe(error);
  expect(
    getRetryableTurnError([error, { ...status, text: 'Other' }]),
  ).toBeUndefined();
});

describe('session-only recovery', () => {
  let root: Root;
  const idle = {
    sessionId: 'a',
    workspaceCwd: '/demo',
    hasActivePrompt: false,
    pendingPromptCount: 0,
    hasRunningBackgroundTasks: false,
    activeWorkState: 'idle' as 'active' | 'idle' | 'unknown' | 'unsupported',
    hasTurnError: true,
  };
  type IdleStatus = typeof idle & {
    backgroundTurn?: {
      turnId: string;
      taskId: string;
      kind: 'agent';
      startedAt: number;
    };
    pendingInteractionCount?: number;
  };
  const freshContext = () => ({
    v: 1 as const,
    sessionId: 'a',
    workspaceCwd: '/demo',
    state: { models: { currentModelId: 'beta(openai)' } },
    recovery: { ...state.recovery },
  });
  const client = {
    sessionStatus: vi.fn(async (): Promise<IdleStatus> => idle),
    setSessionModel: vi.fn(async () => ({})),
    sessionContext: vi.fn(async () => freshContext()),
  };
  const retry = vi.fn();
  const refresh = vi.fn();
  const models = [{ id: 'beta(openai)', label: 'Beta' }];
  const lock = { current: false };
  const recoveryModels = { client, models, lock, refreshContext: refresh };
  function render(resume = false) {
    act(() =>
      root.render(
        <I18nProvider language="zh-CN">
          {resume ? (
            <SessionRecoveryBanner
              recoveryModels={recoveryModels}
              recoveryLock={lock}
            />
          ) : (
            <TurnModelSwitch
              {...recoveryModels}
              action="retry"
              onRecover={retry}
            />
          )}
        </I18nProvider>,
      ),
    );
    return document.querySelector<HTMLButtonElement>('[data-select-item]')!;
  }
  beforeEach(() => {
    state.current = true;
    state.sessionId = 'a';
    state.workspaceCwd = '/demo';
    state.currentModel = 'alpha';
    state.recovery.kind = 'interrupted_prompt';
    state.recovery.canContinue = true;
    state.recovery.cancellationConfirmationId = 'cancel-a';
    lock.current = false;
    client.sessionStatus.mockReset().mockImplementation(async () => idle);
    client.setSessionModel.mockReset().mockResolvedValue({});
    client.sessionContext
      .mockReset()
      .mockImplementation(async () => freshContext());
    retry.mockReset();
    refresh.mockReset();
    state.resume.mockReset();
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    root = createRoot(document.body.appendChild(document.createElement('div')));
  });
  afterEach(() => {
    act(() => root.unmount());
    document.body.replaceChildren();
    vi.restoreAllMocks();
    vi.clearAllMocks();
  });
  it('confirms the risk and retries once after the exact selector is active', async () => {
    const item = render();
    const trigger = document.querySelector<HTMLButtonElement>(
      '[data-testid="turn-model-switch-trigger"]',
    )!;
    expect(trigger.textContent).toBe('换模型重试');
    expect(trigger.className).toContain('pointer-coarse:min-h-[44px]');
    expect(item.className).toContain('pointer-coarse:min-h-[44px]');
    expect(
      document
        .querySelector('[data-dropdown-content]')
        ?.getAttribute('data-align'),
    ).toBe('start');
    await act(async () => {
      item.click();
      item.click();
    });
    expect(window.confirm).toHaveBeenCalledWith(
      expect.stringContaining('Beta · beta(openai)'),
    );
    expect(window.confirm).toHaveBeenCalledWith(
      expect.stringContaining('操作可能重复'),
    );
    expect(client.setSessionModel).toHaveBeenCalledExactlyOnceWith(
      'a',
      'beta(openai)',
      'tab',
      { persistDefault: false },
    );
    expect(client.sessionContext).toHaveBeenCalledWith('a', 'tab');
    expect(retry).toHaveBeenCalledOnce();
    expect(refresh).toHaveBeenCalledOnce();
  });
  it('never switches on declined confirmation or queued work', async () => {
    const trigger = render();
    vi.mocked(window.confirm).mockReturnValueOnce(false);
    await act(async () => trigger.click());
    expect(client.sessionStatus).not.toHaveBeenCalled();
    client.sessionStatus.mockResolvedValueOnce({
      ...idle,
      pendingPromptCount: 1,
    });
    await act(async () => trigger.click());
    expect(client.setSessionModel).not.toHaveBeenCalled();
    expect(retry).not.toHaveBeenCalled();
    expect(refresh).not.toHaveBeenCalled();
  });
  it.each([
    ['unsupported', true],
    ['idle', true],
    ['active', false],
    ['unknown', false],
  ])('handles activeWorkState %s', async (workState, allowed) => {
    client.sessionStatus.mockResolvedValueOnce({
      ...idle,
      activeWorkState: workState as typeof idle.activeWorkState,
    });
    const trigger = render();
    await act(async () => trigger.click());
    expect(client.setSessionModel).toHaveBeenCalledTimes(allowed ? 1 : 0);
    expect(retry).toHaveBeenCalledTimes(allowed ? 1 : 0);
  });
  it('does not switch while background tasks run', async () => {
    client.sessionStatus.mockResolvedValueOnce({
      ...idle,
      activeWorkState: 'unsupported',
      hasRunningBackgroundTasks: true,
    });
    const trigger = render();
    await act(async () => trigger.click());
    expect(client.setSessionModel).not.toHaveBeenCalled();
    expect(retry).not.toHaveBeenCalled();
  });
  it.each([
    'owner',
    'wrong session',
    'pending',
    'busy',
    'failure',
    'wrong provider',
  ])('does not replay after %s', async (scenario) => {
    const trigger = render();
    if (scenario === 'owner')
      client.setSessionModel.mockImplementationOnce(async () => {
        state.current = false;
        return {};
      });
    if (scenario === 'wrong session')
      client.sessionContext.mockResolvedValueOnce({
        ...freshContext(),
        sessionId: 'b',
      });
    if (scenario === 'pending' || scenario === 'wrong provider')
      client.sessionContext.mockResolvedValueOnce({
        ...freshContext(),
        state: {
          models: {
            currentModelId: scenario === 'pending' ? 'alpha' : 'beta(other)',
          },
        },
      });
    if (scenario === 'busy')
      client.sessionStatus
        .mockResolvedValueOnce(idle)
        .mockResolvedValueOnce({ ...idle, hasActivePrompt: true });
    if (scenario === 'failure')
      client.setSessionModel.mockRejectedValueOnce(new Error('failed'));
    await act(async () => trigger.click());
    expect(client.setSessionModel).toHaveBeenCalledOnce();
    expect(retry).not.toHaveBeenCalled();
    expect(refresh).not.toHaveBeenCalled();
  });
  it('continues only with the original cancellation identity and confirmation', async () => {
    const item = render(true);
    const trigger = document.querySelector<HTMLButtonElement>(
      '[data-testid="turn-model-switch-trigger"]',
    )!;
    expect(trigger.getAttribute('aria-label')).toBe('换模型继续');
    expect(trigger.getAttribute('title')).toBe('换模型继续');
    expect(trigger.textContent).toBe('');
    expect(document.querySelector('[data-dropdown-label]')?.textContent).toBe(
      '换模型继续',
    );
    client.sessionContext.mockResolvedValueOnce({
      ...freshContext(),
      recovery: { ...state.recovery, cancellationConfirmationId: 'other' },
    });
    await act(async () => item.click());
    expect(state.resume).not.toHaveBeenCalled();
    const alert = document.querySelector('[role="alert"]');
    expect(alert?.textContent).toBe('当前会话暂时无法切换模型，请稍后重试。');
    expect(
      alert?.closest('[data-testid="session-recovery-actions"]'),
    ).toBeNull();
    await act(async () => item.click());
    expect(window.confirm).toHaveBeenCalledTimes(4);
    expect(state.resume).toHaveBeenCalledExactlyOnceWith({
      confirmCancellation: 'cancel-a',
    });
    expect(retry).not.toHaveBeenCalled();
    expect(refresh).toHaveBeenCalledOnce();
  });
  it('clears a failed switch alert when the workspace changes', async () => {
    client.sessionStatus.mockResolvedValueOnce({
      ...idle,
      hasActivePrompt: true,
    });
    const item = render(true);
    await act(async () => item.click());
    expect(document.querySelector('[role="alert"]')?.textContent).toBe(
      '当前会话暂时无法切换模型，请稍后重试。',
    );
    state.workspaceCwd = '/other';
    render(true);
    expect(document.querySelector('[role="alert"]')).toBeNull();
  });
  it('clears a failed switch alert when the session changes', async () => {
    client.sessionStatus.mockResolvedValueOnce({
      ...idle,
      hasActivePrompt: true,
    });
    const item = render(true);
    await act(async () => item.click());
    expect(document.querySelector('[role="alert"]')?.textContent).toBe(
      '当前会话暂时无法切换模型，请稍后重试。',
    );
    state.sessionId = 'b';
    render(true);
    expect(document.querySelector('[role="alert"]')).toBeNull();
  });
  it('cancels before switching when cancellation confirmation declines', async () => {
    vi.mocked(window.confirm)
      .mockReturnValueOnce(true)
      .mockReturnValueOnce(false);
    const trigger = render(true);
    await act(async () => trigger.click());
    expect(client.setSessionModel).not.toHaveBeenCalled();
    expect(state.resume).not.toHaveBeenCalled();
    expect(lock.current).toBe(false);
  });
  it('keeps the lock blocking continuation when model options disappear', async () => {
    lock.current = true;
    act(() =>
      root.render(
        <I18nProvider language="zh-CN">
          <SessionRecoveryBanner recoveryLock={lock} />
        </I18nProvider>,
      ),
    );
    const button = document.querySelector<HTMLButtonElement>(
      '[role="status"] button',
    )!;
    await act(async () => button.click());
    expect(window.confirm).not.toHaveBeenCalled();
    expect(state.resume).not.toHaveBeenCalled();
    lock.current = false;
    await act(async () => button.click());
    expect(state.resume).toHaveBeenCalledOnce();
  });
  it('holds the shared lock while the original continuation is pending', async () => {
    let resolve!: () => void;
    const pending = new Promise<void>((done) => {
      resolve = done;
    });
    state.resume.mockReturnValueOnce(pending);
    render(true);
    const button = document.querySelector<HTMLButtonElement>(
      '[role="status"] button',
    )!;
    await act(async () => {
      button.click();
      await Promise.resolve();
    });
    expect(lock.current).toBe(true);
    expect(state.resume).toHaveBeenCalledOnce();
    await act(async () => {
      resolve();
      await pending;
    });
    expect(lock.current).toBe(false);
  });
  it.each<[string, Partial<IdleStatus>]>([
    ['a different status session', { sessionId: 'other' }],
    [
      'a background turn',
      {
        backgroundTurn: {
          turnId: 'turn-1',
          taskId: 'task-1',
          kind: 'agent',
          startedAt: 1,
        },
      },
    ],
    ['a pending interaction', { pendingInteractionCount: 1 }],
    ['no turn error on retry', { hasTurnError: false }],
  ])('blocks the switch on %s', async (_name, patch) => {
    client.sessionStatus.mockResolvedValueOnce({ ...idle, ...patch });
    const trigger = render();
    await act(async () => trigger.click());
    expect(client.setSessionModel).not.toHaveBeenCalled();
    expect(retry).not.toHaveBeenCalled();
  });
  it('shows the busy alert when the switch fails', async () => {
    client.setSessionModel.mockRejectedValueOnce(new Error('failed'));
    const trigger = render();
    await act(async () => trigger.click());
    expect(document.querySelector('[role="alert"]')?.textContent).toBe(
      '当前会话暂时无法切换模型，请稍后重试。',
    );
    expect(retry).not.toHaveBeenCalled();
  });
  it('does not switch after the session changes during precheck', async () => {
    let resolve!: (status: IdleStatus) => void;
    client.sessionStatus.mockReturnValueOnce(
      new Promise<IdleStatus>((done) => {
        resolve = done;
      }),
    );
    const trigger = render();
    await act(async () => {
      trigger.click();
      await Promise.resolve();
    });
    expect(lock.current).toBe(true);
    state.sessionId = 'b';
    render();
    await act(async () => {
      resolve(idle);
      await Promise.resolve();
    });
    expect(client.setSessionModel).not.toHaveBeenCalled();
    expect(retry).not.toHaveBeenCalled();
    expect(lock.current).toBe(false);
  });
  it('does not switch if the active model changes during precheck', async () => {
    let resolve!: (status: IdleStatus) => void;
    client.sessionStatus.mockReturnValueOnce(
      new Promise<IdleStatus>((done) => {
        resolve = done;
      }),
    );
    const trigger = render();
    await act(async () => {
      trigger.click();
      await Promise.resolve();
    });
    state.currentModel = 'gamma';
    render();
    await act(async () => {
      resolve(idle);
      await Promise.resolve();
    });
    expect(client.setSessionModel).not.toHaveBeenCalled();
    expect(retry).not.toHaveBeenCalled();
    expect(document.querySelector('[role="alert"]')).not.toBeNull();
  });
  it('does not recover if the active model changes during the switch', async () => {
    let finish!: () => void;
    client.setSessionModel.mockImplementationOnce(
      () =>
        new Promise<Record<string, never>>((resolve) => {
          finish = () => resolve({});
        }),
    );
    const trigger = render();
    await act(async () => {
      trigger.click();
      await Promise.resolve();
    });
    expect(client.setSessionModel).toHaveBeenCalledOnce();
    state.currentModel = 'gamma';
    render();
    await act(async () => {
      finish();
      await Promise.resolve();
    });
    expect(client.sessionContext).toHaveBeenCalledOnce();
    expect(retry).not.toHaveBeenCalled();
    expect(refresh).not.toHaveBeenCalled();
    expect(document.querySelector('[role="alert"]')).not.toBeNull();
  });
  it.each<[string, Partial<typeof state.recovery>]>([
    ['kind', { kind: 'interrupted_turn', canContinue: true }],
    ['continuation', { kind: 'interrupted_prompt', canContinue: false }],
  ])('does not continue when recovery %s changes', async (_name, recovery) => {
    client.sessionContext.mockResolvedValueOnce({
      ...freshContext(),
      recovery: { ...state.recovery, ...recovery },
    });
    const trigger = render(true);
    await act(async () => trigger.click());
    expect(state.resume).not.toHaveBeenCalled();
    expect(retry).not.toHaveBeenCalled();
    expect(refresh).not.toHaveBeenCalled();
  });
  it('does not offer a switch for degraded history', () => {
    state.recovery.kind = 'degraded_history';
    state.recovery.canContinue = true;
    act(() =>
      root.render(
        <I18nProvider language="zh-CN">
          <SessionRecoveryBanner
            recoveryModels={recoveryModels}
            recoveryLock={lock}
          />
        </I18nProvider>,
      ),
    );
    expect(document.querySelector('[data-select-item]')).toBeNull();
    expect(document.querySelector('[role="status"]')?.textContent).toContain(
      '会话历史不完整',
    );
  });
  it('offers no switch when the only model is already active', () => {
    state.currentModel = 'beta(openai)';
    act(() =>
      root.render(
        <I18nProvider language="zh-CN">
          <TurnModelSwitch
            {...recoveryModels}
            action="retry"
            onRecover={retry}
          />
        </I18nProvider>,
      ),
    );
    expect(document.querySelector('[data-select-item]')).toBeNull();
  });
  it('joins Continue and the model switch into one split button only when alternate models exist', () => {
    render(true);
    const group = document.querySelector(
      '[data-testid="session-recovery-actions"]',
    );
    expect(group).not.toBeNull();
    const continueButton = group!.querySelector('button')!;
    const splitTrigger = group!.querySelector(
      '[data-testid="turn-model-switch-trigger"]',
    )!;
    expect(continueButton.className).toContain('rounded-e-none');
    expect(continueButton.className).toContain('pointer-coarse:min-h-[44px]');
    expect(splitTrigger.className).toContain('rounded-s-none');
    expect(splitTrigger.className).toContain('pointer-coarse:min-h-[44px]');
    expect(splitTrigger.className).toContain('pointer-coarse:min-w-[44px]');
    expect(
      document
        .querySelector('[data-dropdown-content]')
        ?.getAttribute('data-align'),
    ).toBe('end');

    state.currentModel = 'beta(openai)';
    act(() =>
      root.render(
        <I18nProvider language="zh-CN">
          <SessionRecoveryBanner
            recoveryModels={recoveryModels}
            recoveryLock={lock}
          />
        </I18nProvider>,
      ),
    );
    const soloButton = document.querySelector(
      '[data-testid="session-recovery-actions"] button',
    )!;
    expect(soloButton.className).not.toContain('rounded-e-none');
    expect(soloButton.className).toContain('pointer-coarse:min-h-[44px]');
    expect(
      document.querySelector('[data-testid="turn-model-switch-trigger"]'),
    ).toBeNull();
  });
});
