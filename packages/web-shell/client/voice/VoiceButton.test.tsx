// @vitest-environment jsdom

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import postcss, { type ChildNode, type Rule } from 'postcss';
import { act, createRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { VoiceButton, type VoiceButtonHandle } from './VoiceButton';
import { I18nProvider, type WebShellLanguage } from '../i18n';
import type {
  UseVoiceCaptureOptions,
  UseVoiceCaptureReturn,
} from './useVoiceCapture';
import type { VoiceWorkspaceTarget } from './voice-workspace-target';

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const mocks = vi.hoisted(() => ({
  settingsVersion: 0,
  connection: {
    sessionId: 'session-1',
    workspaceCwd: '/tmp/workspace',
  },
  workspaceVoice: vi.fn(),
  onFinal: undefined as UseVoiceCaptureOptions['onFinal'] | undefined,
  qualifiedWorkspaceVoice: vi.fn(),
  workspaceById: vi.fn(),
  captureOptions: undefined as UseVoiceCaptureOptions | undefined,
  workspace: {
    baseUrl: 'http://127.0.0.1:1234',
    token: undefined as string | undefined,
    capabilities: { features: ['voice_transcribe'] },
    refreshCapabilities: vi.fn(),
    client: {
      workspaceVoice: vi.fn(),
      workspaceById: vi.fn(),
    },
  },
  capture: {
    status: 'idle' as UseVoiceCaptureReturn['status'],
    interimText: '',
    audioLevel: 0,
    errorMessage: undefined as string | undefined,
    start: vi.fn(),
    stop: vi.fn(),
    abort: vi.fn(),
    flush: vi.fn(async () => ''),
  },
}));

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useConnection: () => mocks.connection,
  useWorkspace: () => mocks.workspace,
  useWorkspaceEventSignals: () => ({
    settingsVersion: mocks.settingsVersion,
  }),
}));

vi.mock('./useVoiceCapture', () => ({
  useVoiceCapture: (options: UseVoiceCaptureOptions): UseVoiceCaptureReturn => {
    mocks.onFinal = options.onFinal;
    mocks.captureOptions = options;
    return mocks.capture as unknown as UseVoiceCaptureReturn;
  },
}));

const mounted: Array<{ root: Root; container: HTMLElement }> = [];

function voiceStatus(
  enabled: boolean,
  workspaceCwd = '/tmp/workspace',
  mode: 'hold' | 'tap' = 'hold',
) {
  return {
    v: 1 as const,
    workspaceCwd,
    enabled,
    mode,
    language: 'en',
    voiceModel: null,
    availableVoiceModels: [],
  };
}

function mount(
  disabled: boolean,
  target: VoiceWorkspaceTarget | undefined = legacyTarget,
  onActiveChange?: (active: boolean) => void,
) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => {
    root.render(
      <VoiceButton
        disabled={disabled}
        onInsert={() => {}}
        target={target}
        onActiveChange={onActiveChange}
      />,
    );
  });
  mounted.push({ root, container });
  return { root, container };
}

const legacyTarget = {
  route: 'legacy-primary' as const,
  cwd: '/tmp/workspace',
  workspaceKey: 'primary',
  ownerKey: 'primary:session-1',
  sessionId: 'session-1',
  streamPath: 'voice/stream' as const,
};

async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
  });
}

async function render(disabled: boolean): Promise<HTMLButtonElement> {
  const { container } = mount(disabled);
  await flush();
  const button = container.querySelector('button');
  if (!button) throw new Error('VoiceButton did not render');
  return button;
}

const click = (button: HTMLButtonElement, detail = 1) => {
  act(() => {
    button.dispatchEvent(new MouseEvent('click', { bubbles: true, detail }));
  });
};

const pointer = (
  button: HTMLButtonElement,
  type: 'pointerdown' | 'pointerup' | 'pointercancel',
  pointerId = 1,
  mouseButton = 0,
  timeStamp?: number,
) => {
  const event = new MouseEvent(type, {
    bubbles: true,
    button: mouseButton,
  });
  Object.defineProperty(event, 'pointerId', { value: pointerId });
  if (timeStamp !== undefined) {
    Object.defineProperty(event, 'timeStamp', { value: timeStamp });
  }
  act(() => {
    button.dispatchEvent(event);
  });
};

beforeEach(() => {
  mocks.settingsVersion = 0;
  mocks.connection.sessionId = 'session-1';
  mocks.connection.workspaceCwd = '/tmp/workspace';
  mocks.workspace.capabilities.features = ['voice_transcribe'];
  mocks.workspace.refreshCapabilities.mockReset();
  mocks.workspace.refreshCapabilities.mockResolvedValue(undefined);
  mocks.workspace.client = {
    workspaceVoice: mocks.workspaceVoice,
    workspaceById: mocks.workspaceById,
  };
  mocks.workspaceVoice.mockReset();
  mocks.workspaceVoice.mockResolvedValue(voiceStatus(true));
  mocks.onFinal = undefined;
  mocks.qualifiedWorkspaceVoice.mockReset();
  mocks.qualifiedWorkspaceVoice.mockResolvedValue(
    voiceStatus(true, '/tmp/secondary'),
  );
  mocks.workspaceById.mockReset();
  mocks.workspaceById.mockReturnValue({
    workspaceVoice: mocks.qualifiedWorkspaceVoice,
  });
  mocks.captureOptions = undefined;
  mocks.capture.status = 'idle';
  mocks.capture.interimText = '';
  mocks.capture.audioLevel = 0;
  mocks.capture.errorMessage = undefined;
  mocks.capture.start.mockReset();
  mocks.capture.stop.mockReset();
  mocks.capture.abort.mockReset();
  mocks.capture.flush.mockReset().mockResolvedValue('');
});

afterEach(() => {
  for (const { root, container } of mounted.splice(0)) {
    act(() => root.unmount());
    container.remove();
  }
  vi.useRealTimers();
});

describe('VoiceButton', () => {
  const localizedVoice = (language: WebShellLanguage, disabled = false) => (
    <I18nProvider language={language}>
      <VoiceButton
        disabled={disabled}
        onInsert={() => {}}
        target={legacyTarget}
      />
    </I18nProvider>
  );

  it.each(['en', 'zh-CN'] as const)(
    'localizes error feedback and restores the microphone on dismissal in %s',
    async (language) => {
      const { root, container } = mount(true);
      await flush();
      mocks.capture.status = 'error';
      mocks.capture.errorMessage =
        'No voice model is configured for this workspace.';
      act(() => root.render(localizedVoice(language, true)));
      await flush();
      const message =
        language === 'en'
          ? 'No voice model is configured for this workspace.'
          : '当前工作区未配置语音模型。';
      const microphone = container.querySelector('button')!;
      expect(container.querySelector('[role="status"]')?.textContent).toBe(
        message,
      );
      expect(microphone.title).toBe(message);
      expect(microphone.getAttribute('aria-label')).toContain(message);
      expect(microphone.className).toContain('error');

      const dismiss = container.querySelector<HTMLButtonElement>(
        '[data-slot="button"]',
      )!;
      expect(dismiss.getAttribute('aria-label')).toBe(
        language === 'en' ? 'Dismiss voice message' : '关闭语音提示',
      );
      expect(dismiss.disabled).toBe(false);
      mocks.capture.abort.mockImplementation(() => {
        mocks.capture.status = 'idle';
        mocks.capture.errorMessage = undefined;
        root.render(localizedVoice(language, true));
      });
      click(dismiss);

      expect(mocks.capture.abort).toHaveBeenCalledOnce();
      expect(mocks.capture.start).not.toHaveBeenCalled();
      expect(container.querySelector('[role="status"]')).toBeNull();
      expect(microphone.className).not.toContain('error');
      expect(microphone.title).toBe(
        language === 'en' ? 'Start voice dictation' : '开始语音输入',
      );
    },
  );

  it('updates a visible error in all three presentation sites when language changes', async () => {
    const { root, container } = mount(false);
    await flush();
    mocks.capture.status = 'error';
    mocks.capture.errorMessage = 'Transcription timed out.';
    act(() => root.render(localizedVoice('en')));
    await flush();
    expect(container.querySelector('[role="status"]')?.textContent).toBe(
      'Transcription timed out.',
    );

    act(() => root.render(localizedVoice('zh-CN')));
    const microphone = container.querySelector('button')!;
    expect(container.querySelector('[role="status"]')?.textContent).toBe(
      '语音转写超时，请重试。',
    );
    expect(microphone.title).toBe('语音转写超时，请重试。');
    expect(microphone.getAttribute('aria-label')).toBe(
      '语音错误 — 点击重试：语音转写超时，请重试。',
    );
    expect(mocks.capture.abort).not.toHaveBeenCalled();
  });

  it('updates a visible no-speech notice on language change and dismisses without aborting', async () => {
    const { root, container } = mount(false);
    await flush();
    act(() => root.render(localizedVoice('en')));
    await flush();
    act(() => mocks.onFinal?.(''));
    expect(container.querySelector('[role="status"]')?.textContent).toBe(
      'No speech detected.',
    );

    act(() => root.render(localizedVoice('zh-CN')));
    expect(container.querySelector('[role="status"]')?.textContent).toBe(
      '未检测到语音。',
    );
    expect(container.querySelector('button')?.title).toBe('未检测到语音。');
    click(container.querySelector<HTMLButtonElement>('[data-slot="button"]')!);

    expect(container.querySelector('[role="status"]')).toBeNull();
    expect(container.querySelector('button')?.title).toBe('开始语音输入');
    expect(document.activeElement).toBe(container.querySelector('button'));
    expect(mocks.capture.abort).not.toHaveBeenCalled();
    expect(mocks.capture.start).not.toHaveBeenCalled();
  });

  it('keeps live interim transcripts as recording content', async () => {
    mocks.capture.status = 'recording';
    mocks.capture.interimText = 'Dictated words';
    const { container } = mount(false);
    await flush();

    expect(container.querySelector('[role="status"]')?.textContent).toBe(
      'Dictated words',
    );
    expect(container.querySelector('[data-slot="button"]')).toBeNull();
  });

  it('renders only when workspace voice is enabled', async () => {
    expect(await render(false)).not.toBeNull();

    mocks.workspaceVoice.mockResolvedValue(voiceStatus(false));
    const { container } = mount(false);
    await flush();

    expect(container.querySelector('button')).toBeNull();
  });

  it('stays hidden while the workspace voice request is pending or fails', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    let rejectVoice: (reason?: unknown) => void = () => undefined;
    mocks.workspaceVoice.mockReturnValue(
      new Promise((_, reject) => {
        rejectVoice = reject;
      }),
    );
    const { container } = mount(false);

    expect(container.querySelector('button')).toBeNull();

    await act(async () => {
      rejectVoice(new Error('voice status unavailable'));
      await Promise.resolve();
    });
    expect(container.querySelector('button')).toBeNull();
    expect(warn).toHaveBeenCalledWith(
      '[web-shell] Voice status probe failed:',
      expect.any(Error),
    );
    warn.mockRestore();
  });

  it('does not request workspace voice without the daemon capability', async () => {
    mocks.workspace.capabilities.features = [];
    const { container } = mount(false);
    await flush();

    expect(container.querySelector('button')).toBeNull();
    expect(mocks.workspaceVoice).not.toHaveBeenCalled();
  });

  it('uses the qualified status and stream path without legacy capability tags', async () => {
    mocks.workspace.capabilities.features = ['workspace_qualified_voice'];
    const target: VoiceWorkspaceTarget = {
      route: 'workspace-qualified',
      cwd: '/tmp/secondary',
      workspaceKey: 'secondary',
      ownerKey: 'secondary:session-2',
      sessionId: 'session-2',
      selector: { kind: 'id', value: 'secondary-id' },
      streamPath: 'workspaces/secondary-id/voice/stream',
    };
    mocks.connection.sessionId = 'session-2';
    mocks.connection.workspaceCwd = '/tmp/secondary';

    const { container } = mount(false, target);
    await flush();

    expect(container.querySelector('button')).not.toBeNull();
    expect(mocks.workspaceById).toHaveBeenCalledWith('secondary-id');
    expect(mocks.qualifiedWorkspaceVoice).toHaveBeenCalledOnce();
    expect(mocks.workspaceVoice).not.toHaveBeenCalled();
    expect(mocks.captureOptions?.target).toEqual({
      ownerKey: target.ownerKey,
      streamPath: target.streamPath,
    });
  });

  it('reloads workspace voice when settings change', async () => {
    mocks.workspaceVoice.mockResolvedValue(voiceStatus(false));
    const { root, container } = mount(false);
    await flush();
    expect(container.querySelector('button')).toBeNull();

    mocks.settingsVersion = 1;
    mocks.workspaceVoice.mockResolvedValue(voiceStatus(true));
    act(() => {
      root.render(
        <VoiceButton
          disabled={false}
          onInsert={() => {}}
          target={legacyTarget}
        />,
      );
    });
    expect(container.querySelector('button')).toBeNull();
    await flush();
    expect(container.querySelector('button')).not.toBeNull();

    mocks.settingsVersion = 2;
    mocks.workspaceVoice.mockResolvedValue(voiceStatus(false));
    act(() => {
      root.render(
        <VoiceButton
          disabled={false}
          onInsert={() => {}}
          target={legacyTarget}
        />,
      );
    });
    expect(container.querySelector('button')).toBeNull();
    await flush();
    expect(container.querySelector('button')).toBeNull();
  });

  it('ignores a stale workspace voice response', async () => {
    let resolveFirst: (value: ReturnType<typeof voiceStatus>) => void = () =>
      undefined;
    mocks.workspaceVoice.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveFirst = resolve;
      }),
    );
    const { root, container } = mount(false);

    mocks.settingsVersion = 1;
    mocks.workspaceVoice.mockResolvedValueOnce(voiceStatus(false));
    act(() => {
      root.render(
        <VoiceButton
          disabled={false}
          onInsert={() => {}}
          target={legacyTarget}
        />,
      );
    });
    await flush();

    await act(async () => {
      resolveFirst(voiceStatus(true));
      await Promise.resolve();
    });
    expect(container.querySelector('button')).toBeNull();
  });

  it('waits for the current workspace client voice status', async () => {
    const { root, container } = mount(false);
    await flush();
    expect(container.querySelector('button')).not.toBeNull();

    let resolveNext: (value: ReturnType<typeof voiceStatus>) => void = () =>
      undefined;
    const workspaceVoice = vi.fn(
      () =>
        new Promise<ReturnType<typeof voiceStatus>>((resolve) => {
          resolveNext = resolve;
        }),
    );
    mocks.workspace.client = { workspaceVoice };
    act(() => {
      root.render(
        <VoiceButton
          disabled={false}
          onInsert={() => {}}
          target={legacyTarget}
        />,
      );
    });

    expect(container.querySelector('button')).toBeNull();
    expect(workspaceVoice).toHaveBeenCalledOnce();

    await act(async () => {
      resolveNext(voiceStatus(true));
      await Promise.resolve();
    });
    expect(container.querySelector('button')).not.toBeNull();
  });

  it('aborts active capture when the voice gate reloads', async () => {
    const { root, container } = mount(false);
    await flush();
    expect(container.querySelector('button')).not.toBeNull();

    mocks.capture.status = 'recording';
    act(() => {
      root.render(
        <VoiceButton
          disabled={false}
          onInsert={() => {}}
          target={legacyTarget}
        />,
      );
    });
    expect(mocks.capture.abort).not.toHaveBeenCalled();

    mocks.settingsVersion = 1;
    mocks.workspaceVoice.mockReturnValue(new Promise(() => undefined));
    act(() => {
      root.render(
        <VoiceButton
          disabled={false}
          onInsert={() => {}}
          target={legacyTarget}
        />,
      );
    });

    expect(container.querySelector('button')).toBeNull();
    expect(mocks.capture.abort).toHaveBeenCalledOnce();
    expect(mocks.captureOptions?.target).toEqual({
      ownerKey: legacyTarget.ownerKey,
      streamPath: legacyTarget.streamPath,
    });
  });

  it('keeps recording when an equivalent target object is rebuilt', async () => {
    const { root, container } = mount(false);
    await flush();
    expect(container.querySelector('button')).not.toBeNull();

    mocks.capture.status = 'recording';
    act(() => {
      root.render(
        <VoiceButton
          disabled={false}
          onInsert={() => {}}
          target={{ ...legacyTarget }}
        />,
      );
    });

    expect(container.querySelector('button')).not.toBeNull();
    expect(mocks.workspaceVoice).toHaveBeenCalledOnce();
    expect(mocks.capture.abort).not.toHaveBeenCalled();
  });

  it('keeps the capture owner while an unexpected close revalidates status', async () => {
    const { container } = mount(false);
    await flush();
    expect(container.querySelector('button')).not.toBeNull();
    mocks.workspaceVoice.mockReturnValue(new Promise(() => undefined));

    act(() => {
      mocks.captureOptions?.onUnexpectedClose?.({
        code: 1006,
        reason: 'network',
      });
    });

    expect(container.querySelector('button')).toBeNull();
    expect(mocks.captureOptions?.target).toEqual({
      ownerKey: legacyTarget.ownerKey,
      streamPath: legacyTarget.streamPath,
    });
  });

  it('keeps the status gate and retry visible after a capacity close', async () => {
    mocks.capture.status = 'error';
    mocks.capture.errorMessage = 'Voice is busy';
    const { container } = mount(false);
    await flush();
    expect(container.querySelector('button')).not.toBeNull();
    expect(mocks.workspaceVoice).toHaveBeenCalledOnce();

    act(() => {
      mocks.captureOptions?.onUnexpectedClose?.({
        code: 1013,
        reason: 'capacity',
      });
    });

    expect(container.querySelector('button')).not.toBeNull();
    expect(mocks.workspaceVoice).toHaveBeenCalledOnce();
    expect(mocks.captureOptions?.target).toEqual({
      ownerKey: legacyTarget.ownerKey,
      streamPath: legacyTarget.streamPath,
    });
  });

  it('ignores a completed capability refresh from a previous owner', async () => {
    mocks.workspace.capabilities.features = ['workspace_qualified_voice'];
    mocks.qualifiedWorkspaceVoice.mockResolvedValue(
      voiceStatus(true, '/tmp/secondary-a'),
    );
    let resolveRefresh: () => void = () => undefined;
    mocks.workspace.refreshCapabilities.mockReturnValue(
      new Promise<void>((resolve) => {
        resolveRefresh = resolve;
      }),
    );
    const targetA: VoiceWorkspaceTarget = {
      route: 'workspace-qualified',
      cwd: '/tmp/secondary-a',
      workspaceKey: 'secondary-a',
      ownerKey: 'secondary-a:session-a',
      sessionId: 'session-a',
      selector: { kind: 'id', value: 'secondary-a' },
      streamPath: 'workspaces/secondary-a/voice/stream',
    };
    const targetB: VoiceWorkspaceTarget = {
      route: 'workspace-qualified',
      cwd: '/tmp/secondary-b',
      workspaceKey: 'secondary-b',
      ownerKey: 'secondary-b:session-b',
      sessionId: 'session-b',
      selector: { kind: 'id', value: 'secondary-b' },
      streamPath: 'workspaces/secondary-b/voice/stream',
    };
    const { root, container } = mount(false, targetA);
    await flush();
    expect(container.querySelector('button')).not.toBeNull();

    act(() => {
      mocks.captureOptions?.onUnexpectedClose?.({
        code: 1012,
        reason: 'workspace removed',
      });
    });
    expect(mocks.workspace.refreshCapabilities).toHaveBeenCalledOnce();

    mocks.connection.sessionId = 'session-b';
    mocks.connection.workspaceCwd = '/tmp/secondary-b';
    mocks.qualifiedWorkspaceVoice.mockResolvedValue(
      voiceStatus(true, '/tmp/secondary-b'),
    );
    act(() => {
      root.render(
        <VoiceButton disabled={false} onInsert={() => {}} target={targetB} />,
      );
    });
    await flush();
    expect(container.querySelector('button')).not.toBeNull();

    mocks.capture.status = 'recording';
    act(() => {
      root.render(
        <VoiceButton disabled={false} onInsert={() => {}} target={targetB} />,
      );
    });
    mocks.capture.abort.mockClear();
    const statusRequestCount = mocks.qualifiedWorkspaceVoice.mock.calls.length;

    await act(async () => {
      resolveRefresh();
      await Promise.resolve();
    });

    expect(container.querySelector('button')).not.toBeNull();
    expect(mocks.capture.abort).not.toHaveBeenCalled();
    expect(mocks.qualifiedWorkspaceVoice).toHaveBeenCalledTimes(
      statusRequestCount,
    );
    expect(mocks.captureOptions?.target).toEqual({
      ownerKey: targetB.ownerKey,
      streamPath: targetB.streamPath,
    });
  });

  it('revalidates the same owner after a successful 1012 refresh', async () => {
    const { container } = mount(false);
    await flush();
    expect(container.querySelector('button')).not.toBeNull();
    mocks.workspaceVoice.mockResolvedValue(voiceStatus(false));

    act(() => {
      mocks.captureOptions?.onUnexpectedClose?.({
        code: 1012,
        reason: 'daemon restart',
      });
    });
    await flush();

    expect(mocks.workspace.refreshCapabilities).toHaveBeenCalledOnce();
    expect(mocks.workspaceVoice).toHaveBeenCalledTimes(2);
    expect(container.querySelector('button')).toBeNull();
  });

  it('revalidates the same owner when a 1012 refresh fails', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    mocks.workspace.refreshCapabilities.mockRejectedValue(
      new Error('refresh failed'),
    );
    const { root, container } = mount(false);
    await flush();
    expect(container.querySelector('button')).not.toBeNull();
    mocks.workspaceVoice.mockRejectedValueOnce(
      new Error('voice status still unavailable'),
    );

    act(() => {
      mocks.captureOptions?.onUnexpectedClose?.({
        code: 1012,
        reason: 'workspace removed',
      });
    });
    await flush();

    expect(mocks.workspace.refreshCapabilities).toHaveBeenCalledOnce();
    expect(mocks.workspaceVoice).toHaveBeenCalledTimes(2);
    expect(container.querySelector('button')).toBeNull();

    mocks.settingsVersion += 1;
    act(() => {
      root.render(
        <VoiceButton
          disabled={false}
          onInsert={() => {}}
          target={legacyTarget}
        />,
      );
    });
    await flush();

    expect(mocks.workspaceVoice).toHaveBeenCalledTimes(3);
    expect(container.querySelector('button')).not.toBeNull();
    expect(mocks.captureOptions?.target).toEqual({
      ownerKey: legacyTarget.ownerKey,
      streamPath: legacyTarget.streamPath,
    });
    warn.mockRestore();
  });

  it('lets a disabled composer stop active dictation', async () => {
    mocks.workspaceVoice.mockResolvedValue(
      voiceStatus(true, '/tmp/workspace', 'tap'),
    );
    mocks.capture.status = 'recording';
    const button = await render(true);

    expect(button.disabled).toBe(false);
    click(button);

    expect(mocks.capture.stop).toHaveBeenCalledOnce();
  });

  it('lets a disabled composer abort a connecting dictation', async () => {
    mocks.workspaceVoice.mockResolvedValue(
      voiceStatus(true, '/tmp/workspace', 'tap'),
    );
    mocks.capture.status = 'connecting';
    const button = await render(true);
    mocks.capture.abort.mockClear();

    expect(button.disabled).toBe(false);
    click(button);

    expect(mocks.capture.abort).toHaveBeenCalledOnce();
  });

  it('holds to start and releases to stop dictation', async () => {
    const { root, container } = mount(false);
    await flush();
    let button = container.querySelector('button');
    if (!button) throw new Error('VoiceButton did not render');
    const heldButton = button;

    pointer(button, 'pointerdown', 1, 0, 1_000);
    expect(mocks.capture.start).toHaveBeenCalledOnce();

    mocks.capture.status = 'recording';
    act(() => {
      root.render(
        <VoiceButton
          disabled={false}
          onInsert={() => {}}
          target={legacyTarget}
        />,
      );
    });
    button = container.querySelector('button');
    if (!button) throw new Error('VoiceButton did not render');
    // The recording pill reuses the icon button's DOM node, so the pointer
    // capture set on pointerdown survives the status change and the release
    // still lands on this element.
    expect(button).toBe(heldButton);
    pointer(button, 'pointerup', 1, 0, 1_500);
    click(button);

    expect(mocks.capture.stop).toHaveBeenCalledOnce();
  });

  it('keeps the hold click suppressed after a rejected pointerdown', async () => {
    const { root, container } = mount(false);
    await flush();
    let button = container.querySelector('button');
    if (!button) throw new Error('VoiceButton did not render');

    pointer(button, 'pointerdown', 1, 0, 1_000);
    mocks.capture.status = 'connecting';
    act(() => {
      root.render(
        <VoiceButton
          disabled={false}
          onInsert={() => {}}
          target={legacyTarget}
        />,
      );
    });
    button = container.querySelector('button');
    if (!button) throw new Error('VoiceButton did not render');
    pointer(button, 'pointerdown', 2, 0, 1_100);
    pointer(button, 'pointerup', 1, 0, 1_500);
    click(button);

    expect(mocks.capture.stop).toHaveBeenCalledOnce();
    expect(mocks.capture.abort).not.toHaveBeenCalled();
  });

  it('keeps a quick hold active as a tap', async () => {
    const { root, container } = mount(false);
    await flush();
    let button = container.querySelector('button');
    if (!button) throw new Error('VoiceButton did not render');
    pointer(button, 'pointerdown', 1, 0, 1_000);

    mocks.capture.status = 'recording';
    act(() => {
      root.render(
        <VoiceButton
          disabled={false}
          onInsert={() => {}}
          target={legacyTarget}
        />,
      );
    });
    button = container.querySelector('button');
    if (!button) throw new Error('VoiceButton did not render');
    pointer(button, 'pointerup', 1, 0, 1_100);
    click(button);

    expect(mocks.capture.stop).not.toHaveBeenCalled();
    expect(mocks.capture.abort).not.toHaveBeenCalled();
    click(button);
    expect(mocks.capture.stop).toHaveBeenCalledOnce();
  });

  it('honours a stop click after a quick hold released outside', async () => {
    const { root, container } = mount(false);
    await flush();
    let button = container.querySelector('button');
    if (!button) throw new Error('VoiceButton did not render');
    pointer(button, 'pointerdown', 1, 0, 1_000);

    mocks.capture.status = 'recording';
    act(() => {
      root.render(
        <VoiceButton
          disabled={false}
          onInsert={() => {}}
          target={legacyTarget}
        />,
      );
    });
    button = container.querySelector('button');
    if (!button) throw new Error('VoiceButton did not render');
    // Release outside: pointer capture delivers pointerup to the button, but
    // the trailing click lands elsewhere — ignoreNextClickRef leaks.
    mocks.capture.stop.mockClear();
    pointer(button, 'pointerup', 1, 0, 1_100);
    const outside = document.createElement('button');
    click(outside);

    // A real click on the button must still stop the recording.
    button = container.querySelector('button');
    if (!button) throw new Error('VoiceButton did not render');
    pointer(button, 'pointerdown', 1, 0, 2_000);
    click(button);
    expect(mocks.capture.stop).toHaveBeenCalledOnce();
  });

  it('aborts a hold when the pointer is cancelled', async () => {
    const { root, container } = mount(false);
    await flush();
    let button = container.querySelector('button');
    if (!button) throw new Error('VoiceButton did not render');
    pointer(button, 'pointerdown');

    mocks.capture.status = 'connecting';
    act(() => {
      root.render(
        <VoiceButton
          disabled={false}
          onInsert={() => {}}
          target={legacyTarget}
        />,
      );
    });
    button = container.querySelector('button');
    if (!button) throw new Error('VoiceButton did not render');
    pointer(button, 'pointercancel');

    expect(mocks.capture.abort).toHaveBeenCalledOnce();
  });

  it('aborts a hold cancelled during recording', async () => {
    const { root, container } = mount(false);
    await flush();
    let button = container.querySelector('button');
    if (!button) throw new Error('VoiceButton did not render');
    pointer(button, 'pointerdown');

    mocks.capture.status = 'recording';
    act(() => {
      root.render(
        <VoiceButton
          disabled={false}
          onInsert={() => {}}
          target={legacyTarget}
        />,
      );
    });
    button = container.querySelector('button');
    if (!button) throw new Error('VoiceButton did not render');
    pointer(button, 'pointercancel');

    expect(mocks.capture.abort).toHaveBeenCalledOnce();
  });

  it('ignores a pointerup from a different pointer', async () => {
    const { root, container } = mount(false);
    await flush();
    let button = container.querySelector('button');
    if (!button) throw new Error('VoiceButton did not render');
    pointer(button, 'pointerdown', 1);

    mocks.capture.status = 'recording';
    act(() => {
      root.render(
        <VoiceButton
          disabled={false}
          onInsert={() => {}}
          target={legacyTarget}
        />,
      );
    });
    button = container.querySelector('button');
    if (!button) throw new Error('VoiceButton did not render');
    pointer(button, 'pointerup', 2);

    expect(mocks.capture.stop).not.toHaveBeenCalled();
  });

  it('ignores a pointercancel from a different pointer', async () => {
    const { root, container } = mount(false);
    await flush();
    let button = container.querySelector('button');
    if (!button) throw new Error('VoiceButton did not render');
    pointer(button, 'pointerdown', 1);

    mocks.capture.status = 'connecting';
    act(() => {
      root.render(
        <VoiceButton
          disabled={false}
          onInsert={() => {}}
          target={legacyTarget}
        />,
      );
    });
    button = container.querySelector('button');
    if (!button) throw new Error('VoiceButton did not render');
    pointer(button, 'pointercancel', 2);

    expect(mocks.capture.abort).not.toHaveBeenCalled();
  });

  it('keeps click-to-toggle behavior in tap mode', async () => {
    mocks.workspaceVoice.mockResolvedValue(
      voiceStatus(true, '/tmp/workspace', 'tap'),
    );
    const { root, container } = mount(false);
    await flush();
    let button = container.querySelector('button');
    if (!button) throw new Error('VoiceButton did not render');

    click(button);
    expect(mocks.capture.start).toHaveBeenCalledOnce();

    mocks.capture.status = 'recording';
    act(() => {
      root.render(
        <VoiceButton
          disabled={false}
          onInsert={() => {}}
          target={legacyTarget}
        />,
      );
    });
    button = container.querySelector('button');
    if (!button) throw new Error('VoiceButton did not render');
    click(button);

    expect(mocks.capture.stop).toHaveBeenCalledOnce();
  });

  it('ignores pointer hold in tap mode', async () => {
    mocks.workspaceVoice.mockResolvedValue(
      voiceStatus(true, '/tmp/workspace', 'tap'),
    );
    const button = await render(false);
    pointer(button, 'pointerdown');
    expect(mocks.capture.start).not.toHaveBeenCalled();
  });

  it('ignores mouse click in hold mode', async () => {
    const button = await render(false);

    click(button); // detail defaults to 1 (real pointer click)

    expect(mocks.capture.start).not.toHaveBeenCalled();
  });

  it('allows keyboard activation in hold mode', async () => {
    const button = await render(false);

    click(button, 0);

    expect(mocks.capture.start).toHaveBeenCalledOnce();
  });

  it('ignores a non-primary pointer in hold mode', async () => {
    const button = await render(false);
    pointer(button, 'pointerdown', 1, 2);
    expect(mocks.capture.start).not.toHaveBeenCalled();
  });

  it('reports whether voice capture is active', async () => {
    const onActiveChange = vi.fn();
    const { root } = mount(false, legacyTarget, onActiveChange);
    await flush();
    expect(onActiveChange).toHaveBeenLastCalledWith(false);

    mocks.capture.status = 'connecting';
    act(() => {
      root.render(
        <VoiceButton
          disabled={false}
          onInsert={() => {}}
          target={legacyTarget}
          onActiveChange={onActiveChange}
        />,
      );
    });
    expect(onActiveChange).toHaveBeenLastCalledWith(true);

    mocks.capture.status = 'idle';
    act(() => {
      root.render(
        <VoiceButton
          disabled={false}
          onInsert={() => {}}
          target={legacyTarget}
          onActiveChange={onActiveChange}
        />,
      );
    });
    expect(onActiveChange).toHaveBeenLastCalledWith(false);
  });

  it('preserves the unavailable-service reason from capture', async () => {
    mocks.capture.status = 'error';
    mocks.capture.errorMessage = 'Cannot reach the service.';
    const { container } = mount(false);
    await flush();
    expect(container.querySelector('[role="status"]')?.textContent).toBe(
      'daemon.connection.unavailable',
    );
  });

  it('clears the no-speech notice after two seconds', async () => {
    vi.useFakeTimers();
    const { container } = mount(false);
    await flush();

    act(() => {
      mocks.onFinal?.('');
    });
    expect(container.querySelector('[role="status"]')?.textContent).toBe(
      'voice.noSpeech',
    );

    act(() => {
      vi.advanceTimersByTime(2_000);
    });
    expect(container.querySelector('[role="status"]')).toBeNull();
  });

  it('keeps disabled idle dictation from starting', async () => {
    const button = await render(true);

    expect(button.disabled).toBe(true);

    expect(mocks.capture.start).not.toHaveBeenCalled();
  });

  it('exposes capture flush through the imperative handle', async () => {
    mocks.capture.flush.mockResolvedValue('final transcript');
    const ref = createRef<VoiceButtonHandle>();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });
    act(() => {
      root.render(
        <I18nProvider language="en">
          <VoiceButton
            ref={ref}
            disabled={false}
            onInsert={() => {}}
            target={legacyTarget}
          />
        </I18nProvider>,
      );
    });
    await flush();

    expect(ref.current).not.toBeNull();
    expect(await ref.current!.flush()).toBe('final transcript');
    expect(mocks.capture.flush).toHaveBeenCalledOnce();
  });

  it('surfaces the no-speech notice when a send finalizes an empty transcript', async () => {
    mocks.capture.status = 'recording';
    mocks.capture.flush.mockResolvedValue('');
    const ref = createRef<VoiceButtonHandle>();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });
    act(() => {
      root.render(
        <I18nProvider language="en">
          <VoiceButton
            ref={ref}
            disabled={false}
            onInsert={() => {}}
            target={legacyTarget}
          />
        </I18nProvider>,
      );
    });
    await flush();

    await act(async () => {
      expect(await ref.current!.flush()).toBe('');
    });
    expect(container.querySelector('[role="status"]')?.textContent).toBe(
      'No speech detected.',
    );
  });

  it('does not show the no-speech notice for a flush while idle', async () => {
    mocks.capture.flush.mockResolvedValue('');
    const ref = createRef<VoiceButtonHandle>();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });
    act(() => {
      root.render(
        <I18nProvider language="en">
          <VoiceButton
            ref={ref}
            disabled={false}
            onInsert={() => {}}
            target={legacyTarget}
          />
        </I18nProvider>,
      );
    });
    await flush();

    await act(async () => {
      expect(await ref.current!.flush()).toBe('');
    });
    expect(container.querySelector('[role="status"]')).toBeNull();
  });

  it('does not raise the no-speech notice when the owner changes mid-flush', async () => {
    mocks.capture.status = 'recording';
    let resolveFlush!: (text: string) => void;
    mocks.capture.flush.mockImplementation(
      () =>
        new Promise<string>((resolve) => {
          resolveFlush = resolve;
        }),
    );
    const ref = createRef<VoiceButtonHandle>();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });
    act(() => {
      root.render(
        <I18nProvider language="en">
          <VoiceButton
            ref={ref}
            disabled={false}
            onInsert={() => {}}
            target={legacyTarget}
          />
        </I18nProvider>,
      );
    });
    await flush();

    let pending!: Promise<string>;
    act(() => {
      pending = ref.current!.flush();
    });
    // Session switch mid-flush: the app tears the capture down (abort
    // settles ''), so the empty result is not the user's silence.
    act(() => {
      root.render(
        <I18nProvider language="en">
          <VoiceButton
            ref={ref}
            disabled={false}
            onInsert={() => {}}
            target={{
              ...legacyTarget,
              ownerKey: 'primary:session-2',
              sessionId: 'session-2',
            }}
          />
        </I18nProvider>,
      );
    });
    await act(async () => {
      resolveFlush('');
      expect(await pending).toBe('');
    });
    expect(container.querySelector('[role="status"]')).toBeNull();
  });

  it('portals into the collapsed slot, preserves the button element across hold capture, suppresses hold contextmenu, and wires collapsed Direct Send', async () => {
    mocks.workspace.client.workspaceVoice.mockResolvedValue(
      voiceStatus(true, '/tmp/workspace', 'hold'),
    );
    const slot = document.createElement('div');
    document.body.appendChild(slot);
    const onAvailableChange = vi.fn();
    const onSend = vi.fn();

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });
    const renderCollapsed = (opts?: {
      sendDisabled?: boolean;
      sendLoading?: boolean;
    }) => {
      act(() => {
        root.render(
          <I18nProvider language="en">
            <VoiceButton
              disabled={false}
              onInsert={() => {}}
              onAvailableChange={onAvailableChange}
              target={legacyTarget}
              portalContainer={slot}
              portalVariant="collapsed"
              onSend={onSend}
              sendDisabled={opts?.sendDisabled}
              sendLoading={opts?.sendLoading}
            />
          </I18nProvider>,
        );
      });
    };

    renderCollapsed();
    await flush();

    expect(onAvailableChange).toHaveBeenLastCalledWith(true);
    expect(container.querySelector('button')).toBeNull();
    const idleBtn = slot.querySelector<HTMLButtonElement>(
      '[data-web-shell-collapsed-voice-trigger]',
    );
    expect(idleBtn).not.toBeNull();
    expect(
      slot.querySelector('[data-web-shell-collapsed-voice-send]'),
    ).toBeNull();

    // Suppresses long-press contextmenu in hold mode.
    const ctxEvent = new MouseEvent('contextmenu', {
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      idleBtn!.dispatchEvent(ctxEvent);
    });
    expect(ctxEvent.defaultPrevented).toBe(true);

    // Transition idle -> connecting -> recording while preserving the exact
    // same DOM <button> node so setPointerCapture survives mid-hold on iOS.
    act(() => {
      pointer(idleBtn!, 'pointerdown', 7, 0, 100);
    });
    expect(mocks.capture.start).toHaveBeenCalledOnce();
    mocks.capture.status = 'connecting';
    renderCollapsed();
    expect(slot.querySelector('button')).toBe(idleBtn);

    mocks.capture.status = 'recording';
    mocks.capture.interimText = '';
    renderCollapsed();
    const recordingBtn = slot.querySelector<HTMLButtonElement>(
      '[data-web-shell-collapsed-voice-pill]',
    );
    expect(recordingBtn).toBe(idleBtn);
    expect(
      slot.querySelectorAll('[data-web-shell-voice-waveform] > span').length,
    ).toBe(8);

    // Without interim text (e.g. non-streaming ASR), Direct Send stays hidden
    // so users never send blind before reviewing text.
    expect(
      slot.querySelector('[data-web-shell-collapsed-voice-send]'),
    ).toBeNull();

    // Once streaming interim text arrives, the multi-line interim card and
    // Direct Send both render.
    mocks.capture.interimText = 'Streaming multi-line preview sentence';
    renderCollapsed();
    const interimCard = slot.querySelector<HTMLElement>(
      '[data-web-shell-collapsed-voice-interim]',
    );
    expect(interimCard).not.toBeNull();
    expect(interimCard!.textContent).toContain(
      'Streaming multi-line preview sentence',
    );
    const sendBtn = slot.querySelector<HTMLButtonElement>(
      '[data-web-shell-collapsed-voice-send]',
    );
    expect(sendBtn).not.toBeNull();
    expect(sendBtn!.disabled).toBe(false);
    click(sendBtn!);
    expect(onSend).toHaveBeenCalledOnce();

    // sendDisabled / sendLoading disable Direct Send cleanly.
    renderCollapsed({ sendDisabled: true });
    expect(
      slot.querySelector<HTMLButtonElement>(
        '[data-web-shell-collapsed-voice-send]',
      )!.disabled,
    ).toBe(true);
    renderCollapsed({ sendLoading: true });
    expect(
      slot.querySelector<HTMLButtonElement>(
        '[data-web-shell-collapsed-voice-send]',
      )!.disabled,
    ).toBe(true);

    mocks.capture.status = 'idle';
    mocks.capture.interimText = '';
    act(() => root.unmount());
    mounted.pop();
    container.remove();
    slot.remove();
    expect(onAvailableChange).toHaveBeenLastCalledWith(false);
  });

  it('shows the collapsed post-recording review card with Discard, Edit, Send, expand handoff, and session-switch isolation', async () => {
    mocks.workspace.client.workspaceVoice.mockResolvedValue(
      voiceStatus(true, '/tmp/workspace', 'tap'),
    );
    const slot = document.createElement('div');
    document.body.appendChild(slot);
    const onInsert = vi.fn();
    const onSendTranscript = vi.fn();

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });
    const voiceRef = createRef<VoiceButtonHandle>();

    const renderWith = (opts?: {
      collapsed?: boolean;
      sessionKey?: string;
      target?: VoiceWorkspaceTarget;
      sendDisabled?: boolean;
      statusRevision?: { user: number; workspace: number };
    }) => {
      const collapsed = opts?.collapsed ?? true;
      act(() => {
        root.render(
          <I18nProvider language="en">
            <VoiceButton
              ref={voiceRef}
              disabled={false}
              onInsert={onInsert}
              onSendTranscript={onSendTranscript}
              target={opts?.target ?? legacyTarget}
              statusRevision={opts?.statusRevision}
              portalContainer={collapsed ? slot : null}
              portalVariant={collapsed ? 'collapsed' : undefined}
              sessionKey={opts?.sessionKey ?? 'session-1'}
              sendDisabled={opts?.sendDisabled}
            />
          </I18nProvider>,
        );
      });
    };

    renderWith();
    await flush();

    // Final transcript while collapsed opens the in-place review card instead
    // of immediately calling onInsert.
    act(() => {
      mocks.onFinal?.('Full dictated sentence to review.');
    });
    expect(onInsert).not.toHaveBeenCalled();
    expect(
      slot.querySelector('[data-web-shell-collapsed-voice-review-text]')
        ?.textContent,
    ).toBe('Full dictated sentence to review.');

    // 1) Discard drops the pending transcript without inserting or sending.
    click(
      slot.querySelector<HTMLButtonElement>(
        '[data-web-shell-collapsed-voice-discard]',
      )!,
    );
    expect(
      slot.querySelector('[data-web-shell-collapsed-voice-review]'),
    ).toBeNull();
    expect(onInsert).not.toHaveBeenCalled();
    expect(onSendTranscript).not.toHaveBeenCalled();

    // 2) Edit clears the card and inserts with { focus: false } to expand for editing.
    act(() => {
      mocks.onFinal?.('Sentence to edit before sending');
    });
    click(
      slot.querySelector<HTMLButtonElement>(
        '[data-web-shell-collapsed-voice-edit]',
      )!,
    );
    expect(
      slot.querySelector('[data-web-shell-collapsed-voice-review]'),
    ).toBeNull();
    expect(onInsert).toHaveBeenCalledWith('Sentence to edit before sending', {
      focus: false,
    });

    // 3) Send submits directly via onSendTranscript and respects sendDisabled.
    act(() => {
      mocks.onFinal?.('Ready to send from review card');
    });
    renderWith({ sendDisabled: true });
    expect(
      slot.querySelector<HTMLButtonElement>(
        '[data-web-shell-collapsed-voice-review-send]',
      )!.disabled,
    ).toBe(true);
    renderWith({ sendDisabled: false });
    click(
      slot.querySelector<HTMLButtonElement>(
        '[data-web-shell-collapsed-voice-review-send]',
      )!,
    );
    expect(onSendTranscript).toHaveBeenCalledWith(
      'Ready to send from review card',
    );
    expect(
      slot.querySelector('[data-web-shell-collapsed-voice-review]'),
    ).toBeNull();

    // 4) Manually expanding in the same session flushes pendingTranscript without losing words.
    onInsert.mockClear();
    act(() => {
      mocks.onFinal?.('Preserve on manual expand');
    });
    renderWith({ collapsed: false, sessionKey: 'session-1' });
    expect(onInsert).toHaveBeenCalledWith('Preserve on manual expand', {
      focus: false,
    });

    // 5) Switching sessions while expanding discards pendingTranscript instead of leaking it.
    onInsert.mockClear();
    renderWith({ collapsed: true, sessionKey: 'session-1' });
    act(() => {
      mocks.onFinal?.('Must not leak to session 2');
    });
    renderWith({ collapsed: false, sessionKey: 'session-2' });
    await flush();
    expect(onInsert).not.toHaveBeenCalled();

    // 6) Suppresses the review card while capture is still active (transcribing, kills M2).
    renderWith({ collapsed: true, sessionKey: 'session-2' });
    mocks.capture.status = 'transcribing';
    renderWith({ collapsed: true, sessionKey: 'session-2' });
    act(() => {
      mocks.onFinal?.('Arrived while still transcribing');
    });
    expect(
      slot.querySelector('[data-web-shell-collapsed-voice-review]'),
    ).toBeNull();
    mocks.capture.status = 'idle';
    renderWith({ collapsed: true, sessionKey: 'session-2' });
    expect(
      slot.querySelector('[data-web-shell-collapsed-voice-review-text]')
        ?.textContent,
    ).toBe('Arrived while still transcribing');

    // 7) Suppresses no-speech feedback while the review card is displayed (kills M11).
    act(() => {
      mocks.onFinal?.('');
    });
    expect(
      slot.querySelector('[data-web-shell-collapsed-voice-review-text]')
        ?.textContent,
    ).toBe('Arrived while still transcribing');
    expect(
      slot.querySelector('[aria-label="Dismiss voice message"]'),
    ).toBeNull();

    // 8) Drops a late onFinal belonging to a previous session started in-flight.
    click(
      slot.querySelector<HTMLButtonElement>(
        '[data-web-shell-collapsed-voice-discard]',
      )!,
    );
    click(
      slot.querySelector<HTMLButtonElement>(
        '[data-web-shell-collapsed-voice-trigger]',
      )!,
    );
    mocks.capture.status = 'transcribing';
    renderWith({ collapsed: true, sessionKey: 'session-2' });
    renderWith({ collapsed: true, sessionKey: 'session-3' });
    mocks.capture.status = 'idle';
    act(() => {
      mocks.onFinal?.('Late final from session 2');
    });
    renderWith({ collapsed: true, sessionKey: 'session-3' });
    await flush();
    expect(
      slot.querySelector('[data-web-shell-collapsed-voice-review]'),
    ).toBeNull();
    expect(onInsert).not.toHaveBeenCalled();

    // 9) Disabling and re-enabling voice clears pendingTranscript instead of resurrecting stale text (kills D7).
    act(() => {
      mocks.onFinal?.('Must clear when voice is disabled');
    });
    expect(
      slot.querySelector('[data-web-shell-collapsed-voice-review-text]')
        ?.textContent,
    ).toBe('Must clear when voice is disabled');
    mocks.workspace.client.workspaceVoice.mockResolvedValueOnce(
      voiceStatus(false, '/tmp/workspace', 'tap'),
    );
    renderWith({
      collapsed: true,
      sessionKey: 'session-3',
      statusRevision: { user: 1, workspace: 0 },
    });
    await flush();
    expect(
      slot.querySelector('[data-web-shell-collapsed-voice-trigger]'),
    ).toBeNull();
    mocks.workspace.client.workspaceVoice.mockResolvedValueOnce(
      voiceStatus(true, '/tmp/workspace', 'tap'),
    );
    renderWith({
      collapsed: true,
      sessionKey: 'session-3',
      statusRevision: { user: 2, workspace: 0 },
    });
    await flush();
    expect(
      slot.querySelector('[data-web-shell-collapsed-voice-trigger]'),
    ).not.toBeNull();
    expect(
      slot.querySelector('[data-web-shell-collapsed-voice-review]'),
    ).toBeNull();

    // 10) Preserves pendingTranscript across a transient capability re-probe that settles back enabled.
    act(() => {
      mocks.onFinal?.('Survives transient re-probe');
    });
    expect(
      slot.querySelector('[data-web-shell-collapsed-voice-review-text]')
        ?.textContent,
    ).toBe('Survives transient re-probe');
    let resolveReprobe!: (value: ReturnType<typeof voiceStatus>) => void;
    mocks.workspace.client.workspaceVoice.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveReprobe = resolve;
      }),
    );
    renderWith({
      collapsed: true,
      sessionKey: 'session-3',
      statusRevision: { user: 3, workspace: 0 },
    });
    await flush();
    expect(
      slot.querySelector('[data-web-shell-collapsed-voice-trigger]'),
    ).toBeNull();
    await act(async () => {
      resolveReprobe(voiceStatus(true, '/tmp/workspace', 'tap'));
      await Promise.resolve();
    });
    await flush();
    expect(
      slot.querySelector('[data-web-shell-collapsed-voice-review-text]')
        ?.textContent,
    ).toBe('Survives transient re-probe');

    // 10b) Preserves pendingTranscript across a transient probe rejection and restores it once a later probe resolves enabled.
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      mocks.workspace.client.workspaceVoice.mockRejectedValueOnce(
        new Error('transient network blip'),
      );
      renderWith({
        collapsed: true,
        sessionKey: 'session-3',
        statusRevision: { user: 4, workspace: 0 },
      });
      await flush();
      expect(
        slot.querySelector('[data-web-shell-collapsed-voice-trigger]'),
      ).toBeNull();
      mocks.workspace.client.workspaceVoice.mockResolvedValueOnce(
        voiceStatus(true, '/tmp/workspace', 'tap'),
      );
      renderWith({
        collapsed: true,
        sessionKey: 'session-3',
        statusRevision: { user: 5, workspace: 0 },
      });
      await flush();
      expect(
        slot.querySelector('[data-web-shell-collapsed-voice-review-text]')
          ?.textContent,
      ).toBe('Survives transient re-probe');
    } finally {
      warnSpy.mockRestore();
    }

    // 11) Switching workspace owner (ownerChanged) with the same sessionKey discards pendingTranscript without inserting or sending.
    onInsert.mockClear();
    onSendTranscript.mockClear();
    const otherWorkspaceTarget: VoiceWorkspaceTarget = {
      ...legacyTarget,
      workspaceKey: 'secondary',
      ownerKey: 'secondary:/tmp/other-workspace',
      cwd: '/tmp/other-workspace',
    };
    mocks.workspace.client.workspaceVoice.mockResolvedValueOnce(
      voiceStatus(true, '/tmp/other-workspace', 'tap'),
    );
    renderWith({
      collapsed: true,
      sessionKey: 'session-3',
      target: otherWorkspaceTarget,
      statusRevision: { user: 5, workspace: 0 },
    });
    await flush();
    expect(
      slot.querySelector('[data-web-shell-collapsed-voice-review]'),
    ).toBeNull();
    expect(onInsert).not.toHaveBeenCalled();
    expect(onSendTranscript).not.toHaveBeenCalled();

    // 12) Starting a fresh capture that synchronously errors clears pendingTranscript so dismissing the error does not resurrect it.
    act(() => {
      mocks.onFinal?.('Prior review text before error');
    });
    expect(
      slot.querySelector('[data-web-shell-collapsed-voice-review-text]')
        ?.textContent,
    ).toBe('Prior review text before error');
    mocks.capture.start.mockImplementationOnce(() => {
      mocks.capture.status = 'error';
      mocks.capture.errorMessage = 'Microphone blocked';
    });
    click(
      slot.querySelector<HTMLButtonElement>(
        '[data-web-shell-collapsed-voice-trigger]',
      )!,
    );
    renderWith({
      collapsed: true,
      sessionKey: 'session-3',
      target: otherWorkspaceTarget,
      statusRevision: { user: 5, workspace: 0 },
    });
    expect(
      slot.querySelector('[data-web-shell-collapsed-voice-review]'),
    ).toBeNull();
    mocks.capture.status = 'idle';
    mocks.capture.errorMessage = undefined;
    renderWith({
      collapsed: true,
      sessionKey: 'session-3',
      target: otherWorkspaceTarget,
      statusRevision: { user: 5, workspace: 0 },
    });
    expect(
      slot.querySelector('[data-web-shell-collapsed-voice-review]'),
    ).toBeNull();

    // 13) Actively flushed send drops stale text when the session switches mid-flush.
    let resolveFlush!: (text: string) => void;
    mocks.capture.flush.mockImplementationOnce(
      () =>
        new Promise<string>((resolve) => {
          resolveFlush = resolve;
        }),
    );
    click(
      slot.querySelector<HTMLButtonElement>(
        '[data-web-shell-collapsed-voice-trigger]',
      )!,
    );
    mocks.capture.status = 'recording';
    renderWith({
      collapsed: true,
      sessionKey: 'session-3',
      target: otherWorkspaceTarget,
      statusRevision: { user: 5, workspace: 0 },
    });
    const pendingFlush = voiceRef.current!.flush();
    mocks.workspace.client.workspaceVoice.mockResolvedValueOnce(
      voiceStatus(true, '/tmp/other-workspace', 'tap'),
    );
    renderWith({
      collapsed: true,
      sessionKey: 'session-4',
      target: otherWorkspaceTarget,
      statusRevision: { user: 5, workspace: 0 },
    });
    mocks.capture.status = 'idle';
    await act(async () => {
      resolveFlush('Stale flushed text from session 3');
      expect(await pendingFlush).toBe('');
    });
    expect(
      slot.querySelector('[aria-label="Dismiss voice message"]'),
    ).toBeNull();

    // 14) Drops a late onFinal belonging to a previous workspace owner while sessionKey stays unchanged.
    renderWith({
      collapsed: true,
      sessionKey: 'session-4',
      target: otherWorkspaceTarget,
      statusRevision: { user: 5, workspace: 0 },
    });
    onInsert.mockClear();
    click(
      slot.querySelector<HTMLButtonElement>(
        '[data-web-shell-collapsed-voice-trigger]',
      )!,
    );
    mocks.capture.status = 'transcribing';
    renderWith({
      collapsed: true,
      sessionKey: 'session-4',
      target: otherWorkspaceTarget,
      statusRevision: { user: 5, workspace: 0 },
    });
    mocks.workspace.client.workspaceVoice.mockResolvedValueOnce(
      voiceStatus(true, '/tmp/workspace', 'tap'),
    );
    renderWith({
      collapsed: true,
      sessionKey: 'session-4',
      target: legacyTarget,
      statusRevision: { user: 5, workspace: 0 },
    });
    await flush();
    mocks.capture.status = 'idle';
    act(() => {
      mocks.onFinal?.('Late final from previous workspace owner');
    });
    renderWith({
      collapsed: true,
      sessionKey: 'session-4',
      target: legacyTarget,
      statusRevision: { user: 5, workspace: 0 },
    });
    expect(
      slot.querySelector('[data-web-shell-collapsed-voice-review]'),
    ).toBeNull();
    expect(onInsert).not.toHaveBeenCalled();

    act(() => root.unmount());
    mounted.pop();
    container.remove();
    slot.remove();
  });

  it('hardens VoiceButton.module.css against iOS Safari long-press text selection and pins unmeasured collapsed layout invariants', () => {
    const cssPath = join(
      dirname(fileURLToPath(import.meta.url)),
      'VoiceButton.module.css',
    );
    const cssRoot = postcss.parse(readFileSync(cssPath, 'utf8'), {
      from: cssPath,
    });
    const declsFor = (selector: string): Map<string, string> => {
      const merged = new Map<string, string>();
      cssRoot.walkRules((rule: Rule) => {
        if (
          rule.selectors.some((s) => s.replace(/\s+/g, ' ').trim() === selector)
        ) {
          for (const node of (rule.nodes ?? []) as ChildNode[]) {
            if (node.type === 'decl') {
              merged.set(node.prop, node.value);
            }
          }
        }
      });
      return merged;
    };
    for (const selector of ['.iconBtn', '.pill']) {
      const decls = declsFor(selector);
      expect(decls.get('touch-action')).toBe('none');
      expect(decls.get('user-select')).toBe('none');
      expect(decls.get('-webkit-user-select')).toBe('none');
      expect(decls.get('-webkit-touch-callout')).toBe('none');
    }
    expect(declsFor('.collapsedRoot').get('position')).toBe('static');
    expect(declsFor('.reviewText').get('overflow-y')).toBe('auto');
  });

  it('probes with includeModels=false and coalesces concurrent mounts on the same workspace', async () => {
    let resolveProbe!: (value: ReturnType<typeof voiceStatus>) => void;
    mocks.workspaceVoice.mockReturnValue(
      new Promise((resolve) => {
        resolveProbe = resolve;
      }),
    );

    const first = mount(false);
    const second = mount(false);
    expect(first.container.querySelector('button')).toBeNull();
    expect(second.container.querySelector('button')).toBeNull();
    expect(mocks.workspaceVoice).toHaveBeenCalledTimes(1);
    expect(mocks.workspaceVoice).toHaveBeenCalledWith(undefined, {
      includeModels: false,
    });

    await act(async () => {
      resolveProbe(voiceStatus(true, '/tmp/workspace', 'tap'));
    });
    await flush();
    expect(first.container.querySelector('button')).not.toBeNull();
    expect(second.container.querySelector('button')).not.toBeNull();

    act(() => {
      first.root.unmount();
      second.root.unmount();
    });
    first.container.remove();
    second.container.remove();
  });
});
