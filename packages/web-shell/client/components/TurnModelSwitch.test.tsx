// @vitest-environment jsdom
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../i18n';
import { getRetryableTurnError } from '../utils/promptAdmission';
import { SessionRecoveryBanner } from './SessionRecoveryBanner';
import { isModelTurnError, TurnModelSwitch } from './TurnModelSwitch';
import { buildRecoveryModels } from './recoveryModels';

const state = vi.hoisted(() => ({
  current: true,
  resume: vi.fn(),
  recovery: {
    kind: 'interrupted_prompt' as const,
    canContinue: true,
    cancellationConfirmationId: 'cancel-a',
  },
}));
vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useConnection: () => ({
    status: 'connected',
    sessionId: 'a',
    clientId: 'tab',
    currentModel: 'alpha',
    context: { sessionId: 'a', recovery: state.recovery },
  }),
  useDaemonSessionOwnerGuard: () => ({
    capture: () => ({ isCurrent: () => state.current }),
  }),
  useActions: () => ({ continueSession: state.resume }),
  useStreamingState: () => 'idle',
}));
vi.mock('./ui/select', () => ({
  Select: ({
    onValueChange,
    children,
  }: {
    onValueChange: (value: string) => void;
    children: ReactNode;
  }) => (
    <button data-select onClick={() => onValueChange('beta(openai)')}>
      {children}
    </button>
  ),
  SelectTrigger: ({ children }: { children: ReactNode }) => children,
  SelectItem: () => null,
  SelectContent: () => null,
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
  for (const text of [
    'Error: 429 Too Many Requests',
    'Request failed with status code 404 Not Found',
    'HTTP 429 Too Many Requests',
    'The model demo does not exist',
    'You exceeded your current quota, please check your plan and billing details',
    'You have exceeded your current quota',
    'quota exceeded',
    'insufficient quota',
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
it('builds recovery models only when enabled and ignores refresh failures', async () => {
  const client = {} as Parameters<typeof buildRecoveryModels>[1];
  const lock = { current: false };
  const ok = vi.fn().mockResolvedValue(undefined);
  expect(buildRecoveryModels(false, client, [], lock, ok)).toBeUndefined();
  buildRecoveryModels(true, client, [], lock, ok)?.refreshContext?.();
  expect(ok).toHaveBeenCalledOnce();
  const failed = vi.fn().mockRejectedValue(new Error('unavailable'));
  buildRecoveryModels(true, client, [], lock, failed)?.refreshContext?.();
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
  const fresh = {
    v: 1 as const,
    sessionId: 'a',
    workspaceCwd: '/demo',
    state: { models: { currentModelId: 'beta(openai)' } },
    recovery: state.recovery,
  };
  const client = {
    sessionStatus: vi.fn(async () => idle),
    setSessionModel: vi.fn(async () => ({})),
    sessionContext: vi.fn(async () => fresh),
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
    return document.querySelector<HTMLButtonElement>('[data-select]')!;
  }
  beforeEach(() => {
    state.current = true;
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
    const trigger = render();
    expect(trigger.textContent).toBe('换模型重试');
    await act(async () => {
      trigger.click();
      trigger.click();
    });
    expect(window.confirm).toHaveBeenCalledWith(
      expect.stringContaining('Beta · beta(openai)'),
    );
    expect(window.confirm).toHaveBeenCalledWith(
      expect.stringContaining('可能造成重复'),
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
      client.sessionContext.mockResolvedValueOnce({ ...fresh, sessionId: 'b' });
    if (scenario === 'pending' || scenario === 'wrong provider')
      client.sessionContext.mockResolvedValueOnce({
        ...fresh,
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
    const trigger = render(true);
    expect(trigger.textContent).toBe('换模型继续');
    client.sessionContext.mockResolvedValueOnce({
      ...fresh,
      recovery: { ...state.recovery, cancellationConfirmationId: 'other' },
    });
    await act(async () => trigger.click());
    expect(state.resume).not.toHaveBeenCalled();
    await act(async () => trigger.click());
    expect(window.confirm).toHaveBeenCalledTimes(4);
    expect(state.resume).toHaveBeenCalledExactlyOnceWith({
      confirmCancellation: 'cancel-a',
    });
    expect(retry).not.toHaveBeenCalled();
    expect(refresh).toHaveBeenCalledOnce();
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
});
