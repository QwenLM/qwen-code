// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from 'vitest';
import { act } from 'react';
import {
  editorClear,
  editorCommit,
  editorFocus,
  editorSaveDraftHistory,
  flush,
  mockConnection,
  mockReleaseWebTerminal,
  mockSessionActions,
  mockWorkspace,
  renderApp,
  testState,
} from './test/app-fixture';

type ShellActions = {
  clientId?: string;
  onRerunCommand?: (command: string) => void;
  onEditCommand?: (command: string) => void;
  onCancelCommand?: (command?: string, executionId?: string) => void;
  onOpenTerminal?: () => void;
};

function latestShellActions(): ShellActions | undefined {
  return (
    testState.latestMessageListProps as
      | ({ userShellActions?: ShellActions } & Record<string, unknown>)
      | null
  )?.userShellActions;
}

describe('App user shell card actions', () => {
  beforeEach(() => {
    mockWorkspace.capabilities = {
      ...mockWorkspace.capabilities,
      features: [
        ...(mockWorkspace.capabilities?.features ?? []),
        'session_shell_command',
      ],
    } as typeof mockWorkspace.capabilities;
  });
  it('hides shell rerun and edit actions when the capability is off', () => {
    mockWorkspace.capabilities = {
      ...mockWorkspace.capabilities,
      features: [],
    } as typeof mockWorkspace.capabilities;
    renderApp();
    const actions = latestShellActions();
    expect(actions?.onRerunCommand).toBeUndefined();
    expect(actions?.onEditCommand).toBeUndefined();
    expect(actions?.onCancelCommand).toEqual(expect.any(Function));
  });
  it('runs again directly without consuming the draft or attached image', async () => {
    renderApp();
    const actions = latestShellActions();
    expect(actions?.clientId).toBe('client-1');

    testState.prompt = 'unsent prompt';
    testState.promptImages = [
      { data: 'data:image/png;base64,AA==', media_type: 'image/png' },
    ];
    await act(async () => {
      actions?.onRerunCommand?.('make test');
      await Promise.resolve();
    });
    await flush();

    expect(mockSessionActions.sendShellCommand).toHaveBeenCalledWith(
      'make test',
    );
    expect(testState.prompt).toBe('unsent prompt');
    expect(testState.promptImages).toHaveLength(1);
    expect(editorCommit).not.toHaveBeenCalled();
    expect(editorClear).not.toHaveBeenCalled();
  });

  it('reruns a multiline shell command through sendShellCommand', async () => {
    renderApp();
    await act(async () => {
      latestShellActions()?.onRerunCommand?.('git\nstatus');
    });
    await flush();
    expect(mockSessionActions.sendShellCommand).toHaveBeenCalledWith(
      'git\nstatus',
    );
    expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
  });
  it('saves the current draft to history before filling a command for editing', async () => {
    renderApp();
    const actions = latestShellActions();
    testState.prompt = 'unsent prompt';
    testState.promptImages = [
      { data: 'data:image/png;base64,AA==', media_type: 'image/png' },
    ];

    await act(async () => {
      actions?.onEditCommand?.('make test');
      await flush();
    });

    expect(editorSaveDraftHistory).toHaveBeenCalledOnce();
    expect(testState.promptDraftHistory).toEqual(['unsent prompt']);
    expect(testState.prompt).toBe('make test');
    expect(testState.chatEditorShellMode).toBe(true);
    expect(testState.promptImages).toBeUndefined();
    expect(editorFocus).toHaveBeenCalledOnce();
    expect(editorCommit).not.toHaveBeenCalled();
  });

  it('clears staged top tags so editing a command still runs it', async () => {
    const { container } = renderApp();
    const actions = latestShellActions();
    testState.prompt = 'unsent prompt';
    testState.chatEditorTags = [{ id: 'tag-1' }];

    await act(async () => {
      actions?.onEditCommand?.('make test');
      await flush();
    });

    expect(testState.chatEditorTags).toEqual([]);
    expect(testState.chatEditorShellMode).toBe(true);
    expect(testState.prompt).toBe('make test');
    expect(testState.promptDraftHistory).toContain('unsent prompt');

    const submit = container.querySelector<HTMLButtonElement>(
      '[data-testid="submit"]',
    );
    expect(submit).not.toBeNull();
    await act(async () => {
      submit!.click();
      await flush();
    });
    expect(mockSessionActions.sendShellCommand).toHaveBeenCalledWith(
      'make test',
    );
    expect(testState.promptDraftHistory).toContain('unsent prompt');
  });

  it('stashes a shell-mode draft in the shell history bucket before editing', async () => {
    const { container } = renderApp();
    const actions = latestShellActions();
    testState.chatEditorShellMode = true;
    testState.prompt = 'unsent shell command';

    await act(async () => {
      actions?.onEditCommand?.('make test');
      await flush();
    });

    expect(testState.shellDraftHistory).toEqual(['unsent shell command']);
    expect(testState.promptDraftHistory).toEqual([]);
    expect(testState.prompt).toBe('make test');
    expect(testState.chatEditorShellMode).toBe(true);
    expect(editorSaveDraftHistory).toHaveBeenCalledOnce();

    const submit = container.querySelector<HTMLButtonElement>(
      '[data-testid="submit"]',
    );
    await act(async () => {
      submit!.click();
      await flush();
    });
    expect(mockSessionActions.sendShellCommand).toHaveBeenCalledWith(
      'make test',
    );
    expect(testState.shellDraftHistory).toEqual(['unsent shell command']);
  });

  it('forwards card cancellation and terminal opening to the host', async () => {
    mockConnection.capabilities.features = ['web_terminal'];
    mockWorkspace.capabilities = {
      workspaceCwd: '/tmp/project',
      workspaces: [
        { id: 'primary', cwd: '/tmp/project', primary: true, trusted: true },
      ],
    } as typeof mockWorkspace.capabilities;
    const { container } = renderApp({
      rightPanel: { items: ['terminal'] },
    });
    await flush();
    const actions = latestShellActions();
    expect(actions?.onCancelCommand).toEqual(expect.any(Function));
    expect(actions?.onOpenTerminal).toEqual(expect.any(Function));

    await act(async () => {
      actions?.onCancelCommand?.('make test');
      await Promise.resolve();
    });
    expect(mockSessionActions.cancelShellCommand).toHaveBeenCalledWith(
      'make test',
    );
    mockSessionActions.cancelShellCommand.mockClear();
    await act(async () => {
      actions?.onCancelCommand?.('make test', 'exec-1');
      await Promise.resolve();
    });
    expect(mockSessionActions.cancelShellCommand).toHaveBeenCalledWith(
      'make test',
      'exec-1',
    );

    expect(container.querySelector('[data-terminal-id]')).toBeNull();
    act(() => {
      actions?.onOpenTerminal?.();
    });
    const terminal = container.querySelector('[data-terminal-id]');
    expect(terminal).not.toBeNull();
    act(() => actions?.onOpenTerminal?.());
    expect(container.querySelectorAll('[data-terminal-id]')).toHaveLength(1);
    expect(container.querySelector('[data-terminal-id]')).toBe(terminal);
    const id = terminal!.getAttribute('data-terminal-id')!;
    act(() =>
      testState.latestArtifactPanelProps!.onTerminalUnavailable!(id, true),
    );
    act(() => actions?.onOpenTerminal?.());
    expect(container.querySelectorAll('[data-terminal-id]')).toHaveLength(2);
  });

  it('toggles the same terminal without taking shortcuts from focused controls', async () => {
    mockConnection.capabilities.features = ['web_terminal'];
    mockWorkspace.capabilities = {
      workspaceCwd: '/tmp/project',
      workspaces: [
        { id: 'primary', cwd: '/tmp/project', primary: true, trusted: true },
      ],
    } as typeof mockWorkspace.capabilities;
    const { container } = renderApp({
      rightPanel: { items: ['files', 'terminal'] },
    });
    await flush();
    const toggle = (target: EventTarget) => {
      const event = new KeyboardEvent('keydown', {
        code: 'Backquote',
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      });
      act(() => {
        target.dispatchEvent(event);
      });
      return event.defaultPrevented;
    };
    const input = document.createElement('input');
    container.append(input);
    expect(toggle(input)).toBe(false);
    input.remove();
    expect(toggle(document.body)).toBe(true);
    const terminal = container.querySelector('[data-web-terminal]')!;
    const id = terminal.getAttribute('data-terminal-id');
    expect(id).toBeTruthy();
    const panel = () => testState.latestArtifactPanelProps!;
    act(() => panel().onOpenFiles!());
    expect(panel().activeTabId).not.toBe(id);
    expect(toggle(document.body)).toBe(true);
    expect(panel().activeTabId).toBe(id);
    act(() => panel().onToggleFullscreen!());
    expect(panel().fullscreen).toBe(true);
    expect(toggle(terminal)).toBe(false);
    expect(toggle(document.body)).toBe(true);
    expect(container.querySelector('[data-web-terminal]')).toBeNull();
    expect(toggle(document.body)).toBe(true);
    expect(
      container
        .querySelector('[data-web-terminal]')
        ?.getAttribute('data-terminal-id'),
    ).toBe(id);
    expect(panel().fullscreen).toBe(false);
    expect(mockReleaseWebTerminal).not.toHaveBeenCalled();
  });

  it('omits terminal opening when the web terminal is unavailable', async () => {
    mockConnection.capabilities.features = [];
    renderApp({ rightPanel: { items: ['terminal'] } });
    await flush();
    expect(latestShellActions()?.onOpenTerminal).toBeUndefined();
  });
});
