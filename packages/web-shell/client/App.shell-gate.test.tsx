// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import {
  mountComposerHarness,
  unmountComposerMount,
  restoreComposerPointerDevice,
} from './test/composerHarness';
import type { UseComposerCoreReturn } from './hooks/useComposerCore';
import { WebShellCustomizationProvider } from './customization';
import {
  deferred,
  flush,
  mentionApiSpy,
  mockConnection,
  mockSessionActions,
  mockWorkspace,
  renderApp,
  testState,
} from './test/app-fixture';
type ShellCapabilityProps = {
  shellModeEnabled?: boolean;
  oneShotShellMode?: boolean;
};
describe('App daemon shell capability gating', () => {
  beforeEach(() => {
    mockWorkspace.capabilities = {
      workspaces: [{ id: 'primary', cwd: '/workspace', primary: true }],
    } as typeof mockWorkspace.capabilities;
    mockSessionActions.sendPrompt.mockClear();
    mockSessionActions.sendShellCommand.mockClear();
  });
  it('disables shell mode when the daemon does not advertise session_shell_command', async () => {
    const { unmount } = renderApp();
    await flush();
    const props =
      testState.latestChatEditorProps as ShellCapabilityProps | null;
    expect(props?.shellModeEnabled).toBe(false);
    expect(props?.oneShotShellMode).toBe(true);
    unmount();
  });
  it('enables shell mode with one-shot submission when the daemon advertises the capability', async () => {
    mockWorkspace.capabilities = {
      ...mockWorkspace.capabilities,
      features: ['session_shell_command'],
    } as typeof mockWorkspace.capabilities;
    const { unmount } = renderApp();
    await flush();
    const props =
      testState.latestChatEditorProps as ShellCapabilityProps | null;
    expect(props?.shellModeEnabled).toBe(true);
    expect(props?.oneShotShellMode).toBe(true);
    unmount();
  });
  it('routes bang-prefixed submissions to shell commands only when the capability is advertised', async () => {
    mockWorkspace.capabilities = {
      ...mockWorkspace.capabilities,
      features: ['session_shell_command'],
    } as typeof mockWorkspace.capabilities;
    const enabled = renderApp();
    await flush();
    await act(async () => {
      testState.latestChatEditorProps?.onSubmit('!ls');
      await Promise.resolve();
    });
    await flush();
    expect(mockSessionActions.sendShellCommand).toHaveBeenCalledWith('ls');
    expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
    enabled.unmount();
  });
  it('routes full-width bang submissions to shell commands when the capability is advertised', async () => {
    mockWorkspace.capabilities = {
      ...mockWorkspace.capabilities,
      features: ['session_shell_command'],
    } as typeof mockWorkspace.capabilities;
    const { unmount } = renderApp();
    try {
      await flush();
      await act(async () => {
        testState.latestChatEditorProps?.onSubmit('！pwd');
        await Promise.resolve();
      });
      await flush();
      expect(mockSessionActions.sendShellCommand).toHaveBeenCalledWith('pwd');
      expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
      mockSessionActions.sendShellCommand.mockClear();
      await act(async () => {
        testState.latestChatEditorProps?.onSubmit('！git\nstatus');
        await Promise.resolve();
      });
      await flush();
      expect(mockSessionActions.sendShellCommand).not.toHaveBeenCalled();
      expect(mockSessionActions.sendPrompt).toHaveBeenCalledWith(
        '！git\nstatus',
        expect.anything(),
      );
    } finally {
      unmount();
    }
  });
  it('keeps bang-prefixed text on the ordinary prompt path without the capability', async () => {
    const { unmount } = renderApp();
    await flush();
    await act(async () => {
      testState.latestChatEditorProps?.onSubmit('!ls');
      await Promise.resolve();
    });
    await flush();
    expect(mockSessionActions.sendShellCommand).not.toHaveBeenCalled();
    expect(mockSessionActions.sendPrompt).toHaveBeenCalledWith(
      '!ls',
      expect.anything(),
    );
    unmount();
  });
  it('treats multiline bang text as prose unless the composer marks shell mode', async () => {
    mockWorkspace.capabilities = {
      ...mockWorkspace.capabilities,
      features: ['session_shell_command'],
    } as typeof mockWorkspace.capabilities;
    const { unmount } = renderApp();
    try {
      await flush();
      await act(async () => {
        testState.latestChatEditorProps?.onSubmit('!git\nstatus');
        await Promise.resolve();
      });
      await flush();
      expect(mockSessionActions.sendShellCommand).not.toHaveBeenCalled();
      expect(mockSessionActions.sendPrompt).toHaveBeenCalledWith(
        '!git\nstatus',
        expect.anything(),
      );
      mockSessionActions.sendPrompt.mockClear();
      await act(async () => {
        testState.latestChatEditorProps?.onSubmit(
          '!git\nstatus',
          undefined,
          undefined,
          undefined,
          { shellMode: true },
        );
        await Promise.resolve();
      });
      await flush();
      expect(mockSessionActions.sendShellCommand).toHaveBeenCalledWith(
        'git\nstatus',
      );
      expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
    } finally {
      unmount();
    }
  });
  it('refuses staged attachments but allows the continuation reference annotation', async () => {
    mockWorkspace.capabilities = {
      ...mockWorkspace.capabilities,
      features: ['session_shell_command'],
    } as typeof mockWorkspace.capabilities;
    const onToast = vi.fn();
    const { unmount } = renderApp({ onToast });
    try {
      await flush();
      let accepted: boolean | void;
      act(() => {
        accepted = testState.latestChatEditorProps?.onSubmit('!ls', [
          { data: 'iVBORw0KGgo=', media_type: 'image/png' },
        ]);
      });
      expect(accepted).toBe(false);
      expect(mockSessionActions.sendShellCommand).not.toHaveBeenCalled();
      expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
      expect(onToast).toHaveBeenCalledWith(
        'error',
        'Remove attachments before running a shell command.',
      );
      onToast.mockClear();
      act(() => {
        accepted = testState.latestChatEditorProps?.onSubmit('!ls', undefined, [
          { name: 'notes.txt', media_type: 'text/plain', text: 'notes' },
        ]);
      });
      expect(accepted).toBe(false);
      expect(onToast).toHaveBeenCalledWith(
        'error',
        'Remove attachments before running a shell command.',
      );
      onToast.mockClear();
      act(() => {
        accepted = testState.latestChatEditorProps?.onSubmit(
          '!ls',
          undefined,
          undefined,
          undefined,
          {
            inputAnnotations: [
              {
                start: 0,
                end: 3,
                text: '@a.ts',
                type: 'file',
                data: { path: 'a.ts' },
              },
            ],
          },
        );
      });
      expect(accepted).toBe(false);
      expect(mockSessionActions.sendShellCommand).not.toHaveBeenCalled();
      expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
      expect(onToast).toHaveBeenCalledWith(
        'error',
        'Remove attachments before running a shell command.',
      );
      act(() => {
        testState.latestChatEditorProps?.onSubmit(
          '!echo hi',
          undefined,
          undefined,
          undefined,
          {
            continuationCommand: { text: '!echo hi', referenceId: 'sess-ref' },
            inputAnnotations: [{ reference: { id: 'sess-ref' } } as never],
          },
        );
      });
      await flush();
      expect(mockSessionActions.sendShellCommand).toHaveBeenCalledWith(
        'echo hi',
      );
    } finally {
      unmount();
    }
  });
  it('shows the welcome placeholder for a bang prompt when shell commands are unsupported', async () => {
    const previousSessionId = mockConnection.sessionId;
    mockConnection.sessionId = undefined;
    const createGate = deferred<{ sessionId: string }>();
    mockSessionActions.createSession.mockImplementationOnce(
      () => createGate.promise,
    );
    const { unmount } = renderApp();
    try {
      await flush();
      act(() => {
        testState.latestChatEditorProps?.onSubmit('!ls');
      });
      await flush();
      expect(
        (testState.latestMessageListProps?.messages ?? []).some(
          (m) => m.id === 'pending-welcome-user',
        ),
      ).toBe(true);
    } finally {
      await act(async () => {
        createGate.resolve({ sessionId: 'created-shell-prose' });
        await flush();
      });
      mockConnection.sessionId = previousSessionId;
      unmount();
    }
  });
  it('does not show a welcome placeholder for a shell command when the capability is advertised', async () => {
    mockWorkspace.capabilities = {
      ...mockWorkspace.capabilities,
      features: ['session_shell_command'],
    } as typeof mockWorkspace.capabilities;
    const previousSessionId = mockConnection.sessionId;
    mockConnection.sessionId = undefined;
    const createGate = deferred<{ sessionId: string }>();
    mockSessionActions.createSession.mockImplementationOnce(
      () => createGate.promise,
    );
    const { unmount } = renderApp();
    try {
      await flush();
      act(() => {
        testState.latestChatEditorProps?.onSubmit('!ls');
      });
      await flush();
      expect(
        (testState.latestMessageListProps?.messages ?? []).some(
          (m) => m.id === 'pending-welcome-user',
        ),
      ).toBe(false);
    } finally {
      await act(async () => {
        createGate.resolve({ sessionId: 'created-shell-command' });
        await flush();
      });
      mockConnection.sessionId = previousSessionId;
      unmount();
    }
  });
  it('keeps queued bang-prefixed prose insertable when the capability is absent', async () => {
    const features = mockConnection.capabilities.features;
    mockConnection.capabilities.features = [
      'session_mid_turn_message_mutation',
    ];
    testState.streamingState = 'responding';
    testState.queuedPrompts = [{ id: 1, text: '!ls' }];
    const { unmount } = renderApp();
    try {
      await flush();
      const props = testState.latestQueuedPromptDisplayProps as Record<
        string,
        unknown
      > | null;
      expect(props).not.toBeNull();
      expect(props?.shellCommandEnabled).toBe(false);
      const actual = await vi.importActual<
        typeof import('./components/QueuedPromptDisplay')
      >('./components/QueuedPromptDisplay');
      const host = document.createElement('div');
      document.body.appendChild(host);
      const displayRoot = createRoot(host);
      act(() =>
        displayRoot.render(
          <WebShellCustomizationProvider value={{}}>
            <actual.QueuedPromptDisplay {...(props as never)} />
          </WebShellCustomizationProvider>,
        ),
      );
      const translate = props?.t as (key: string) => string;
      const insert = host.querySelector<HTMLButtonElement>(
        `button[aria-label="${translate('queue.insert')}"]`,
      );
      expect(insert).not.toBeNull();
      expect(insert!.disabled).toBe(false);
      act(() => displayRoot.unmount());
      host.remove();
    } finally {
      mockConnection.capabilities.features = features;
      testState.streamingState = 'idle';
      testState.queuedPrompts = [];
      unmount();
    }
  });
  it('routes a shell-mode mention through the shell path, keeping prose mentions', async () => {
    mockWorkspace.capabilities = {
      ...mockWorkspace.capabilities,
      features: ['session_shell_command', 'agent_collaboration_v1'],
    } as typeof mockWorkspace.capabilities;
    mockSessionActions.sendShellCommand.mockClear();
    mockSessionActions.sendPrompt.mockClear();
    mentionApiSpy.mockClear();
    vi.stubGlobal('fetch', async (input: RequestInfo | URL) =>
      Response.json(
        String(input).includes('/agent/agents')
          ? {
              agents: [
                {
                  id: 'a1',
                  name: 'reviewer',
                  enabled: true,
                  status: 'idle',
                  waiting: 0,
                },
              ],
            }
          : { squads: [] },
      ),
    );
    const { unmount } = renderApp();
    try {
      await flush();
      await act(async () => {
        testState.latestChatEditorProps?.onSubmit(
          '!echo @reviewer',
          undefined,
          undefined,
          undefined,
          { shellMode: true },
        );
        await Promise.resolve();
      });
      await flush();
      expect(mentionApiSpy).not.toHaveBeenCalled();
      expect(mockSessionActions.sendShellCommand).toHaveBeenCalledWith(
        'echo @reviewer',
      );
      expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
      await act(async () => {
        testState.latestChatEditorProps?.onSubmit('@reviewer look');
        await Promise.resolve();
      });
      await flush();
      expect(mentionApiSpy).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
      unmount();
    }
  });
  it.each(['inline', 'top'] as const)(
    'runs shell commands with a real %s Codex chip and preserves literal mentions',
    async (placement) => {
      mockWorkspace.capabilities = {
        ...mockWorkspace.capabilities,
        features: ['session_shell_command'],
      } as typeof mockWorkspace.capabilities;
      mockSessionActions.sendShellCommand.mockClear();
      mockSessionActions.sendPrompt.mockClear();
      const fetched: string[] = [];
      vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
        fetched.push(String(input));
        return Response.json({});
      });
      const { unmount } = renderApp();
      try {
        await flush();
        let composer!: UseComposerCoreReturn;
        await mountComposerHarness({
          sessionId: placement,
          atWorkspaceCwd: '/w',
          shellModeEnabled: true,
          coarse: placement === 'top',
          onSubmit: (...args) =>
            testState.latestChatEditorProps!.onSubmit(...args),
          onComposer: (c) => {
            composer = c;
          },
        });
        const command = 'printf "@codex"';
        act(() => {
          composer.setText(command);
          composer.addTags(
            [
              {
                id: 'builtin:codex',
                label: '@codex',
                serialized: '@codex',
                metadata: { sessionId: placement, cwd: '/w' },
              },
            ],
            { placement },
          );
        });
        act(() => composer.setShellMode(true));
        await act(async () => {
          composer.submitText();
          await Promise.resolve();
        });
        await flush();
        expect(mockSessionActions.sendShellCommand).toHaveBeenCalledWith(
          command,
        );
        expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
        expect(fetched.some((url) => url.includes('/codex'))).toBe(false);
      } finally {
        unmountComposerMount();
        restoreComposerPointerDevice();
        vi.unstubAllGlobals();
        unmount();
      }
    },
  );
  it('does not probe local Codex runs when the workspace does not advertise localCodex', async () => {
    testState.sessionAgentListRuns.mockClear();
    const { unmount } = renderApp();
    try {
      await flush();
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(testState.sessionAgentListRuns).not.toHaveBeenCalled();
    } finally {
      unmount();
    }
  });
});
