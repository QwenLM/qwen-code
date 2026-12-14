// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from 'vitest';
import { act } from 'react';
import {
  flush,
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
});
