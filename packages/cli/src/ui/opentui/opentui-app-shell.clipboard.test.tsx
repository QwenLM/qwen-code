/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom

/**
 * OpenTUI app shell transcript scrolling, selection copy, and right-click
 * paste. Split from opentui-app-shell.test.tsx, which shares this harness.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { type ReactNode } from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { OpenTuiApp } from './opentui-app-shell.js';
import { hasSlashCommandPathSeparator } from '../utils/commandUtils.js';
import { ApprovalMode } from '@qwen-code/qwen-code-core';
import type { Config } from '@qwen-code/qwen-code-core';
import type { LoadedSettings } from '../../config/settings.js';
import type { SessionStatsState } from '../contexts/SessionContext.js';
import type { SlashCommand } from '../commands/types.js';
import type { OpenTuiDispatchOutcome } from './commands-dispatch.js';
import type { StatusLineState } from '../hooks/useStatusLine.js';
import type { useProjectHooksApproval } from '../hooks/use-project-hooks-approval.js';
import type { OpenTuiSubmitOptions } from './live-turn.js';

const mocks = vi.hoisted(() => {
  const state = {
    handleResult: undefined as unknown,
    modBand: undefined as unknown,
    handleResults: [] as unknown[],
    handledTyped: [] as unknown[],
    loadCommandsOverride: null as null | (() => Promise<readonly unknown[]>),
    loadRejects: false,
    useRealDispatcher: false,
    deferDuringStreaming: false,
    deferGate: null as null | ((text: string) => boolean | Promise<boolean>),
    handledTexts: [] as string[],
    host: null as unknown,
    /** One entry per dispatcher construction: churn means the host was rebuilt. */
    hosts: [] as unknown[],
    dispatcherConstructions: 0,
    cancelCommand: vi.fn(),
    inputProps: null as Record<string, unknown> | null,
    dialogProps: null as Record<string, unknown> | null,
    toolConfirmProps: null as Record<string, unknown> | null,
    extensionSettingProps: null as Record<string, unknown> | null,
    extensionChoiceProps: null as Record<string, unknown> | null,
    shellConfirmProps: null as Record<string, unknown> | null,
    actionConfirmProps: null as Record<string, unknown> | null,
    mcpApprovalProps: null as Record<string, unknown> | null,
    /** The gated-server queue the shell's approval hook reports. */
    mcpQueue: [] as Array<Record<string, unknown>>,
    handleMcpApprovalSelect: vi.fn(),
    hooksApprovalProps: null as Record<string, unknown> | null,
    /** Hook lines the project hooks approval hook reports as pending. */
    pendingHookLines: null as string[] | null,
    handleProjectHooksApprovalSelect: vi.fn(),
    hooksAddNotice: undefined as Parameters<typeof useProjectHooksApproval>[2],
    bannerProps: null as Record<string, unknown> | null,
    footerProps: null as Record<string, unknown> | null,
    nativeLayoutProps: new WeakMap<object, Record<string, unknown>>(),
    statusLineState: null as StatusLineState | null,
    statusVimMode: undefined as string | undefined,
    worktree: null as null | {
      slug: string;
      worktreePath: string;
      worktreeBranch: string;
      originalCwd: string;
      originalBranch: string;
      originalHeadCommit: string;
    },
    loadingProps: null as Record<string, unknown> | null,
    keyboardHandlers: [] as Array<(key: unknown) => void>,
    readClipboardText: vi.fn(async (): Promise<string | null> => null),
    selectionText: null as string | null,
    selectionContainer: null as Element | null,
    selectionRenderables: null as Element[] | null,
    selectionHandlers: new Set<(selection: unknown) => void>(),
    clearSelection: vi.fn(),
    exitInProgress: false,
    /** Runs while a dispatched command is still awaiting its outcome. */
    onHandle: null as null | ((text: string) => void),
    /** Resolved immediately, so the drain never blocks on a shell lane. */
    executeUserShell: vi.fn(() => Promise.resolve()),
    /** Holds the dispatcher's busy slot on this text until released. */
    holdHandleOn: null as string | null,
    releaseHandle: null as null | (() => void),
    /** ink's AUTO entry notices, spied so the shell's call is observable. */
    emitAutoModeEntryNotices: vi.fn(),
  };
  async function buildJsxRuntime() {
    const React = await import('react');
    const jsx = (
      type: unknown,
      props: { children?: unknown; key?: React.Key } | null,
      key?: React.Key,
    ) => {
      const config = key === undefined ? props : { ...props, key };
      const children = (config?.children ?? null) as React.ReactNode;
      // Layout props are what the structural tests read, and the DOM nodes this
      // mock maps to would drop them: keep the primitives as a JSON attribute.
      const captured = JSON.stringify(
        Object.fromEntries(
          Object.entries(props ?? {}).filter(
            ([, v]) =>
              typeof v === 'string' ||
              typeof v === 'number' ||
              typeof v === 'boolean',
          ),
        ),
      );
      if (type === 'box' || type === 'text') {
        const onMouseDown = (props as Record<string, unknown> | null)?.[
          'onMouseDown'
        ] as React.MouseEventHandler | undefined;
        return React.createElement(
          type === 'box' ? 'div' : 'span',
          {
            ...(key === undefined ? {} : { key }),
            ...(onMouseDown ? { onMouseDown } : {}),
            'data-p': captured,
            ref: (node: object | null) => {
              if (node)
                state.nativeLayoutProps.set(
                  node,
                  props as Record<string, unknown>,
                );
            },
          },
          children,
        );
      }
      return React.createElement(
        type as React.ElementType,
        {
          ...(config as Record<string, unknown>),
          'data-p': captured,
        },
        children,
      );
    };
    return { jsx, jsxs: jsx, jsxDEV: jsx, Fragment: React.Fragment };
  }
  return { state, buildJsxRuntime };
});

vi.mock('@opentui/react', () => ({
  useKeyboard: (handler: (key: unknown) => void) => {
    mocks.state.keyboardHandlers.push(handler);
  },
  useTerminalDimensions: vi.fn(() => ({ width: 120, height: 40 })),
  useRenderer: () => ({
    addInputHandler: () => {},
    removeInputHandler: () => {},
    on: (event: string, fn: (selection: unknown) => void) => {
      if (event === 'selection') mocks.state.selectionHandlers.add(fn);
    },
    off: (event: string, fn: (selection: unknown) => void) => {
      if (event === 'selection') mocks.state.selectionHandlers.delete(fn);
    },
    getSelectionContainer: () =>
      mocks.state.selectionText !== null
        ? (mocks.state.selectionContainer ??
          document.querySelector('scrollbox'))
        : null,
    getSelection: () =>
      mocks.state.selectionText !== null
        ? {
            getSelectedText: () => mocks.state.selectionText,
            selectedRenderables: mocks.state.selectionRenderables ?? [
              document.querySelector('scrollbox')!,
            ],
          }
        : null,
    clearSelection: mocks.state.clearSelection,
  }),
}));
vi.mock('@opentui/react/jsx-runtime', () => mocks.buildJsxRuntime());
vi.mock('@opentui/react/jsx-dev-runtime', () => mocks.buildJsxRuntime());
const isSubscriptionSignedIn = vi.hoisted(() => vi.fn(() => false));
vi.mock('@qwen-code/qwen-code-core/qwen/subscription-session.js', () => ({
  QwenSubscriptionSession: class {
    isSignedIn = isSubscriptionSignedIn;
    onChange = () => () => {};
  },
}));
vi.mock('@opentui/core', () => ({
  SyntaxStyle: { fromStyles: () => ({}) },
  MouseButton: { LEFT: 0, RIGHT: 2 },
}));

// Slash dispatcher: a submission resolves to the next queued handleResults
// entry, or to handleResult when that queue is empty; the constructor captures
// the host so history can be driven from a test.
vi.mock('./commands-dispatch.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('./commands-dispatch.js')>();
  class StubDispatcher {
    constructor(
      host: unknown,
      _services: unknown,
      commands: readonly unknown[],
    ) {
      mocks.state.host = host;
      mocks.state.hosts.push(host);
      mocks.state.dispatcherConstructions += 1;
      this._commands = commands;
    }
    _commands: readonly unknown[];
    get commands() {
      return this._commands;
    }
    async loadCommands() {
      if (mocks.state.loadRejects) throw new Error('registry exploded');
      if (mocks.state.loadCommandsOverride)
        this._commands = await mocks.state.loadCommandsOverride();
    }
    async mustDeferDuringStreaming(text: string) {
      const gate = mocks.state.deferGate;
      return gate ? gate(text) : mocks.state.deferDuringStreaming;
    }
    // The shell's entry tag asks this predicate; mirror the real rule.
    takesAsSlashCommand(text: string) {
      const trimmed = text.trim();
      if (!trimmed.startsWith('/') && !trimmed.startsWith('?')) {
        return false;
      }
      return !(
        trimmed.startsWith('/') && hasSlashCommandPathSeparator(trimmed)
      );
    }
    cancel() {
      mocks.state.cancelCommand();
      mocks.state.releaseHandle?.();
    }
    dispose() {}
    async handle(text: string, typed?: unknown) {
      if (
        mocks.state.holdHandleOn === text &&
        mocks.state.releaseHandle === null
      ) {
        await new Promise<void>((resolve) => {
          mocks.state.releaseHandle = resolve;
        });
      }
      mocks.state.handledTexts.push(text);
      mocks.state.handledTyped.push(typed);
      mocks.state.onHandle?.(text);
      const queued = mocks.state.handleResults;
      return queued.length > 0 ? queued.shift() : mocks.state.handleResult;
    }
  }
  return {
    OpenTuiSlashDispatcher: vi
      .fn()
      .mockImplementation(
        (
          ...args: ConstructorParameters<typeof actual.OpenTuiSlashDispatcher>
        ) => {
          if (!mocks.state.useRealDispatcher)
            return new StubDispatcher(...args);
          mocks.state.host = args[0];
          mocks.state.hosts.push(args[0]);
          mocks.state.dispatcherConstructions += 1;
          return new actual.OpenTuiSlashDispatcher(...args);
        },
      ),
  };
});

vi.mock('./clipboard.js', () => ({
  copyText: vi.fn().mockResolvedValue(true),
}));

vi.mock('./live-session.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./live-session.js')>();
  return { ...actual, livePromptEvents: vi.fn(actual.livePromptEvents) };
});

// Child widgets: string markers that also record their props for assertions.
vi.mock('../utils/clipboardUtils.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  readClipboardText: () => mocks.state.readClipboardText(),
}));
vi.mock('./shell-mode.js', () => ({
  executeUserShell: mocks.state.executeUserShell,
}));
vi.mock('./opentui-dialog-mount.js', () => ({
  OpenTuiDialogMount: (props: Record<string, unknown>) => {
    mocks.state.dialogProps = props;
    const request = props['request'] as { dialog: string };
    return `dialog:${request.dialog}`;
  },
}));
vi.mock('./mod-band.js', () => ({
  OpenTuiModBand: ({
    band,
    maxRows,
  }: {
    band?: { tree: { children?: string[] } };
    maxRows: number;
  }) =>
    band ? (
      <span>{`mod-band:${band.tree.children?.[0]}:${maxRows}`}</span>
    ) : null,
}));
vi.mock('../hooks/use-mod-band.js', () => ({
  useModBand: () => mocks.state.modBand,
}));
vi.mock('./input-prompt.js', () => ({
  OpenTuiInputPrompt: (props: Record<string, unknown>) => {
    mocks.state.inputProps = props;
    return 'input-prompt';
  },
}));
vi.mock('./opentui-header.js', () => ({
  OpenTuiBanner: (props: Record<string, unknown>) => {
    mocks.state.bannerProps = props;
    return <span>banner</span>;
  },
}));
vi.mock('./opentui-footer.js', () => ({
  OpenTuiFooter: (props: Record<string, unknown>) => {
    mocks.state.footerProps = props;
    return <span>footer</span>;
  },
  OpenTuiLoadingIndicator: (props: Record<string, unknown>) => {
    mocks.state.loadingProps = props;
    return <span>loading-indicator</span>;
  },
}));
vi.mock('./dialogs-confirm.js', () => ({
  OpenTuiToolConfirmation: (props: Record<string, unknown>) => {
    mocks.state.toolConfirmProps = props;
    return 'tool-confirm';
  },
  OpenTuiShellConfirmation: (props: Record<string, unknown>) => {
    mocks.state.shellConfirmProps = props;
    return 'shell-confirm';
  },
  OpenTuiActionConfirmation: (props: Record<string, unknown>) => {
    mocks.state.actionConfirmProps = props;
    return (
      <>
        <span>action-confirm</span>
        <span>{props['prompt'] as ReactNode}</span>
      </>
    );
  },
  OpenTuiMcpApprovalDialog: (props: Record<string, unknown>) => {
    mocks.state.mcpApprovalProps = props;
    return 'mcp-approval';
  },
  OpenTuiProjectHooksApprovalDialog: (props: Record<string, unknown>) => {
    mocks.state.hooksApprovalProps = props;
    return 'hooks-approval';
  },
}));
vi.mock('./ExtensionAcquisition.js', () => ({
  ExtensionPluginChoice: (props: Record<string, unknown>) => {
    mocks.state.extensionChoiceProps = props;
    const permission = props['permission'] as { marketplace: { name: string } };
    return <span>{`extension-choice:${permission.marketplace.name}`}</span>;
  },
  ExtensionSettingInput: (props: Record<string, unknown>) => {
    mocks.state.extensionSettingProps = props;
    const permission = props['permission'] as { setting: { name: string } };
    return <span>{`extension-setting:${permission.setting.name}`}</span>;
  },
}));
vi.mock('../hooks/useMcpApproval.js', () => ({
  useMcpApproval: () => ({
    isMcpApprovalDialogOpen: mocks.state.mcpQueue.length > 0,
    currentMcpApproval: mocks.state.mcpQueue[0],
    pendingMcpApprovals: mocks.state.mcpQueue,
    mcpApprovalRemaining: Math.max(0, mocks.state.mcpQueue.length - 1),
    handleMcpApprovalSelect: mocks.state.handleMcpApprovalSelect,
  }),
}));
vi.mock('../hooks/use-project-hooks-approval.js', () => ({
  useProjectHooksApproval: (
    _config: unknown,
    _settings: unknown,
    addNotice?: Parameters<typeof useProjectHooksApproval>[2],
  ) => {
    mocks.state.hooksAddNotice = addNotice;
    return {
      isProjectHooksApprovalDialogOpen: mocks.state.pendingHookLines !== null,
      pendingProjectHooks: mocks.state.pendingHookLines
        ? { hooks: {}, lines: mocks.state.pendingHookLines }
        : undefined,
      handleProjectHooksApprovalSelect:
        mocks.state.handleProjectHooksApprovalSelect,
    };
  },
}));
vi.mock('./exit-lifecycle.js', () => ({
  isExitInProgress: () => mocks.state.exitInProgress,
}));
vi.mock('../hooks/useAutoAcceptIndicator.js', () => ({
  emitAutoModeEntryNotices: mocks.state.emitAutoModeEntryNotices,
}));
vi.mock('../hooks/useWorktreeSession.js', () => ({
  useWorktreeSession: () => mocks.state.worktree,
}));
vi.mock('../hooks/useGitBranchName.js', () => ({
  useGitBranchName: () => 'current-branch',
}));
vi.mock('../hooks/useStatusLine.js', () => ({
  useStatusLineState: ({
    state,
    vimMode,
  }: {
    state: StatusLineState;
    vimMode?: string;
  }) => {
    mocks.state.statusLineState = state;
    mocks.state.statusVimMode = vimMode;
    return {
      lines: [],
      useThemeColors: true,
      respectUserColors: false,
      hideContextIndicator: false,
    };
  },
}));

const extensionManager = {
  setRequestConsent: vi.fn(),
  setRequestSetting: vi.fn(),
  setRequestChoicePlugin: vi.fn(),
};
const CONFIG = {
  getResumedSessionData: () => undefined,
  getAuthType: () => 'openai',
  getExtensionManager: () => extensionManager,
  getSessionId: () => 'test-session',
  getContextFilePaths: () => [],
  getAccessibility: () => ({}),
  getTargetDir: () => '/repo',
  getModel: () => 'session-model',
  onModelChange: () => () => {},
  setSubscriptionPlan: () => {},
} as unknown as Config;
const SETTINGS = { merged: {} } as unknown as LoadedSettings;
const getSessionStats = () => ({}) as unknown as SessionStatsState;

type AppProps = Parameters<typeof OpenTuiApp>[0];
function renderApp(overrides: Partial<AppProps> = {}) {
  const props: AppProps = {
    config: CONFIG,
    settings: SETTINGS,
    logger: null,
    commands: [] as readonly SlashCommand[],
    getSessionStats,
    ...overrides,
  };
  return render(<OpenTuiApp {...props} />);
}

/** Flush the mount effect so the gateway attaches (or records init failure). */
async function settle() {
  await act(async () => {
    await Promise.resolve();
  });
}

/** Run one composer submission and flush the async dispatch. */
async function submit(
  text: string,
  imagePaths?: string[],
  metadata?: Pick<
    OpenTuiSubmitOptions,
    'displayText' | 'humanInput' | 'pasteExpansions' | 'restoredDraft'
  >,
): Promise<void> {
  const onSubmit = mocks.state.inputProps?.['onSubmit'] as (
    t: string,
    i?: string[],
    metadata?: OpenTuiSubmitOptions,
  ) => void;
  await act(async () => {
    onSubmit(
      text,
      imagePaths,
      metadata ?? { displayText: text, humanInput: { text } },
    );
    await Promise.resolve();
  });
}

describe('OpenTuiApp transcript scrolling, copy and right-click', () => {
  beforeEach(() => {
    mocks.state.handleResult = { kind: 'handled' };
    mocks.state.handleResults.length = 0;
    mocks.state.handledTexts.length = 0;
    mocks.state.handledTyped.length = 0;
    mocks.state.host = null;
    mocks.state.hosts.length = 0;
    mocks.state.dispatcherConstructions = 0;
    mocks.state.inputProps = null;
    mocks.state.dialogProps = null;
    mocks.state.footerProps = null;
    mocks.state.exitInProgress = false;
    mocks.state.emitAutoModeEntryNotices.mockClear();
    mocks.state.mcpApprovalProps = null;
    mocks.state.mcpQueue.length = 0;
    mocks.state.handleMcpApprovalSelect.mockClear();
    mocks.state.hooksApprovalProps = null;
    mocks.state.pendingHookLines = null;
    mocks.state.hooksAddNotice = undefined;
    mocks.state.handleProjectHooksApprovalSelect.mockClear();
    mocks.state.selectionText = null;
    mocks.state.selectionContainer = null;
    mocks.state.selectionRenderables = null;
    mocks.state.selectionHandlers.clear();
    mocks.state.clearSelection.mockClear();
    mocks.state.readClipboardText.mockReset().mockResolvedValue(null);
  });

  /** Drives the shell's own useKeyboard registration; the mock pushes a fresh
   * handler per render, so only the last one is the live subscription. */
  async function pressKey(key: Record<string, unknown>) {
    const handler = mocks.state.keyboardHandlers.at(-1);
    if (!handler) {
      throw new Error('shell registered no keyboard handler');
    }
    const event = {
      preventDefault: vi.fn(),
      stopPropagation: vi.fn(),
      ...key,
    };
    await act(async () => {
      handler(event);
    });
    return event;
  }

  it('scrolls exactly one viewport page on PageUp and PageDown', async () => {
    renderApp();
    await settle();
    const scrollbox = document.querySelector('scrollbox') as HTMLElement & {
      scrollBy: ReturnType<typeof vi.fn>;
    };
    const scrollBy = vi.fn();
    scrollbox.scrollBy = scrollBy;

    const up = await pressKey({ name: 'pageup' });
    expect(scrollBy).toHaveBeenLastCalledWith(-1, 'viewport');
    expect(up.preventDefault).toHaveBeenCalledTimes(1);
    expect(up.stopPropagation).toHaveBeenCalledTimes(1);

    const down = await pressKey({ name: 'pagedown' });
    expect(scrollBy).toHaveBeenLastCalledWith(1, 'viewport');
    expect(down.preventDefault).toHaveBeenCalledTimes(1);

    // The shared PAGE_UP/PAGE_DOWN matchers also accept Ctrl.
    await pressKey({ name: 'pageup', ctrl: true });
    expect(scrollBy).toHaveBeenLastCalledWith(-1, 'viewport');
  });

  it('jumps to the top and bottom on Ctrl+Home and Ctrl+End', async () => {
    renderApp();
    await settle();
    const scrollbox = document.querySelector('scrollbox') as HTMLElement & {
      scrollHeight: number;
      scrollTo: ReturnType<typeof vi.fn>;
    };
    Object.defineProperty(scrollbox, 'scrollHeight', {
      value: 500,
      configurable: true,
    });
    const scrollTo = vi.fn();
    scrollbox.scrollTo = scrollTo;

    const home = await pressKey({ name: 'home', ctrl: true });
    expect(scrollTo).toHaveBeenLastCalledWith(0);
    expect(home.preventDefault).toHaveBeenCalledTimes(1);

    const end = await pressKey({ name: 'end', ctrl: true });
    expect(scrollTo).toHaveBeenLastCalledWith(500);
    expect(end.preventDefault).toHaveBeenCalledTimes(1);
  });

  it('shows a copy confirmation and suppresses it while a dialog is open', async () => {
    renderApp({});
    await settle();
    expect(mocks.state.selectionHandlers.size).toBe(1);

    act(() => {
      for (const handler of mocks.state.selectionHandlers) {
        handler({ getSelectedText: () => 'hello' });
      }
    });
    await settle();
    expect(screen.getByText('Copied 5 chars')).toBeTruthy();

    mocks.state.handleResult = {
      kind: 'open_dialog',
      request: { dialog: 'statusline' },
    };
    await submit('/statusline');
    expect(screen.queryByText('Copied 5 chars')).toBeNull();

    act(() => {
      for (const handler of mocks.state.selectionHandlers) {
        handler({ getSelectedText: () => 'again' });
      }
    });
    await settle();
    expect(screen.queryByText(/Copied/)).toBeNull();
  });

  it('ignores right-click while a dialog is open', async () => {
    const pasteClipboard = vi.fn();
    renderApp({
      initialDialog: { dialog: 'auth' },
      composerHandle: {
        current: {
          getText: () => '',
          setText: () => {},
          pasteClipboard,
        },
      },
    });
    await settle();

    fireEvent.mouseDown(document.querySelector('scrollbox')!, { button: 2 });
    expect(pasteClipboard).not.toHaveBeenCalled();
    expect(mocks.state.clearSelection).not.toHaveBeenCalled();
  });

  it('pastes the clipboard on right-click without a selection', async () => {
    const pasteClipboard = vi.fn();
    renderApp({
      composerHandle: {
        current: {
          getText: () => '',
          setText: () => {},
          pasteClipboard,
        },
      },
    });
    await settle();

    fireEvent.mouseDown(document.querySelector('scrollbox')!, { button: 2 });
    expect(pasteClipboard).toHaveBeenCalledTimes(1);
    expect(mocks.state.clearSelection).not.toHaveBeenCalled();
  });

  it('clears a transcript selection on right-click instead of pasting', async () => {
    mocks.state.selectionText = 'selected text';
    const pasteClipboard = vi.fn();
    renderApp({
      composerHandle: {
        current: {
          getText: () => '',
          setText: () => {},
          pasteClipboard,
        },
      },
    });
    await settle();

    fireEvent.mouseDown(document.querySelector('scrollbox')!, { button: 2 });
    expect(mocks.state.clearSelection).toHaveBeenCalledTimes(1);
    expect(pasteClipboard).not.toHaveBeenCalled();
  });

  it('clears a cross-region selection when a selected renderable stays in the transcript', async () => {
    const pasteClipboard = vi.fn();
    renderApp({
      composerHandle: {
        current: {
          getText: () => '',
          setText: () => {},
          pasteClipboard,
        },
      },
    });
    await settle();
    const scrollbox = document.querySelector('scrollbox')!;
    mocks.state.selectionText = 'selected text';
    mocks.state.selectionContainer = document.body;
    mocks.state.selectionRenderables = [scrollbox];

    fireEvent.mouseDown(scrollbox, { button: 2 });
    expect(mocks.state.clearSelection).toHaveBeenCalledTimes(1);
    expect(pasteClipboard).not.toHaveBeenCalled();
  });

  it('pastes after a plain left-click leaves a zero-length transcript selection', async () => {
    const pasteClipboard = vi.fn();
    renderApp({
      composerHandle: {
        current: {
          getText: () => '',
          setText: () => {},
          pasteClipboard,
        },
      },
    });
    await settle();
    const scrollbox = document.querySelector('scrollbox')!;
    // OpenTUI keeps the clicked text's container as the selection container
    // after a click without a drag, but nothing is selected.
    mocks.state.selectionText = '';
    mocks.state.selectionContainer = scrollbox;
    mocks.state.selectionRenderables = [];

    fireEvent.mouseDown(scrollbox, { button: 2 });
    expect(pasteClipboard).toHaveBeenCalledTimes(1);
    expect(mocks.state.clearSelection).not.toHaveBeenCalled();
  });

  it('pastes when every selected renderable is outside the transcript', async () => {
    const pasteClipboard = vi.fn();
    renderApp({
      composerHandle: {
        current: {
          getText: () => '',
          setText: () => {},
          pasteClipboard,
        },
      },
    });
    await settle();
    const footer = screen.getByText('footer');
    mocks.state.selectionText = 'footer text';
    mocks.state.selectionContainer = footer;
    mocks.state.selectionRenderables = [footer];

    fireEvent.mouseDown(footer, { button: 2 });
    expect(pasteClipboard).toHaveBeenCalledTimes(1);
    expect(mocks.state.clearSelection).not.toHaveBeenCalled();
  });

  it('pastes into a focused foreground shell on right-click, not the chat draft', async () => {
    const owner = { callId: 'shell', pid: 4301, turn: 1 };
    const control = {
      foregroundShell: owner,
      promoteShellToBackground: vi.fn(() => false),
      writeShellInput: vi.fn((_owner: typeof owner, _input: string) => true),
      resizeShell: vi.fn(() => true),
      scrollShell: vi.fn(() => true),
    };
    const pasteClipboard = vi.fn();
    mocks.state.readClipboardText.mockResolvedValue('ls -la');
    renderApp({
      config: {
        ...CONFIG,
        getShellExecutionConfig: () => ({}),
        setShellExecutionConfig: vi.fn(),
        getApprovalMode: () => ApprovalMode.DEFAULT,
        setApprovalMode: vi.fn(),
      } as unknown as Config,
      foregroundShellControl: control,
      composerHandle: {
        current: { getText: () => '', setText: () => {}, pasteClipboard },
      },
    });
    await settle();
    act(() => {
      (mocks.state.inputProps!['onShellKey'] as (key: unknown) => boolean)({
        name: 'f',
        sequence: '\x06',
        ctrl: true,
        shift: false,
        preventDefault: vi.fn(),
        stopPropagation: vi.fn(),
      });
    });

    fireEvent.mouseDown(document.querySelector('scrollbox')!, { button: 2 });
    await settle();

    expect(control.writeShellInput).toHaveBeenLastCalledWith(owner, 'ls -la');
    expect(pasteClipboard).not.toHaveBeenCalled();
  });

  it('hands focus back to the composer when the shell write fails', async () => {
    const owner = { callId: 'shell', pid: 4301, turn: 1 };
    const control = {
      foregroundShell: owner,
      promoteShellToBackground: vi.fn(() => false),
      writeShellInput: vi.fn((_owner: typeof owner, _input: string) => false),
      resizeShell: vi.fn(() => true),
      scrollShell: vi.fn(() => true),
    };
    const pasteClipboard = vi.fn();
    mocks.state.readClipboardText.mockResolvedValue('ls -la');
    renderApp({
      config: {
        ...CONFIG,
        getShellExecutionConfig: () => ({}),
        setShellExecutionConfig: vi.fn(),
        getApprovalMode: () => ApprovalMode.DEFAULT,
        setApprovalMode: vi.fn(),
      } as unknown as Config,
      foregroundShellControl: control,
      composerHandle: {
        current: { getText: () => '', setText: () => {}, pasteClipboard },
      },
    });
    await settle();
    act(() => {
      (mocks.state.inputProps!['onShellKey'] as (key: unknown) => boolean)({
        name: 'f',
        sequence: '\x06',
        ctrl: true,
        shift: false,
        preventDefault: vi.fn(),
        stopPropagation: vi.fn(),
      });
    });

    fireEvent.mouseDown(document.querySelector('scrollbox')!, { button: 2 });
    await settle();
    expect(control.writeShellInput).toHaveBeenCalledWith(owner, 'ls -la');

    const beforeKey = control.writeShellInput.mock.calls.length;
    let handled: boolean | undefined;
    act(() => {
      handled = (
        mocks.state.inputProps!['onShellKey'] as (key: unknown) => boolean
      )({
        name: 'x',
        sequence: 'x',
        ctrl: false,
        shift: false,
        preventDefault: vi.fn(),
        stopPropagation: vi.fn(),
      });
    });
    expect(handled).toBe(false);
    expect(control.writeShellInput).toHaveBeenCalledTimes(beforeKey);
  });

  it('pastes into the composer while a foreground shell is not focused', async () => {
    const owner = { callId: 'shell', pid: 4301, turn: 1 };
    const control = {
      foregroundShell: owner,
      promoteShellToBackground: vi.fn(() => false),
      writeShellInput: vi.fn((_owner: typeof owner, _input: string) => true),
      resizeShell: vi.fn(() => true),
      scrollShell: vi.fn(() => true),
    };
    const pasteClipboard = vi.fn();
    renderApp({
      config: {
        ...CONFIG,
        getShellExecutionConfig: () => ({}),
        setShellExecutionConfig: vi.fn(),
        getApprovalMode: () => ApprovalMode.DEFAULT,
        setApprovalMode: vi.fn(),
      } as unknown as Config,
      foregroundShellControl: control,
      composerHandle: {
        current: { getText: () => '', setText: () => {}, pasteClipboard },
      },
    });
    await settle();

    fireEvent.mouseDown(document.querySelector('scrollbox')!, { button: 2 });
    await settle();

    expect(pasteClipboard).toHaveBeenCalledTimes(1);
    expect(control.writeShellInput).not.toHaveBeenCalled();
    expect(mocks.state.readClipboardText).not.toHaveBeenCalled();
  });

  it('pastes the clipboard on right-click outside the transcript', async () => {
    const pasteClipboard = vi.fn();
    renderApp({
      composerHandle: {
        current: {
          getText: () => '',
          setText: () => {},
          pasteClipboard,
        },
      },
    });
    await settle();

    fireEvent.mouseDown(screen.getByText('footer'), { button: 2 });
    expect(pasteClipboard).toHaveBeenCalledTimes(1);
    expect(mocks.state.clearSelection).not.toHaveBeenCalled();
  });

  it('leaves PageUp/PageDown to an open dialog', async () => {
    renderApp();
    await settle();
    const scrollbox = document.querySelector('scrollbox') as HTMLElement & {
      scrollBy: ReturnType<typeof vi.fn>;
    };
    const scrollBy = vi.fn();
    scrollbox.scrollBy = scrollBy;

    mocks.state.handleResult = {
      kind: 'open_dialog',
      request: { dialog: 'help' },
    } satisfies OpenTuiDispatchOutcome;
    await submit('/help');

    await pressKey({ name: 'pageup' });
    expect(scrollBy).not.toHaveBeenCalled();
  });
});
