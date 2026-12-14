/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom

/**
 * Wiring tests for the OpenTUI app shell (Batch 5 — backend composition root).
 *
 * The shell is kept real together with the pieces it composes — the concrete
 * {@link OpenTuiAppHost}, the {@link OpenTuiSlashGateway} routing gate, and the
 * {@link OpenTuiErrorBoundary}. Only the collaborators the shell delegates to
 * are stubbed: the slash dispatcher (so a submission resolves to a chosen
 * outcome without running a real command) and the child widgets it renders (the
 * dialog mount and the composer, reduced to string markers that also capture
 * their props). This asserts the seams the design names for this batch:
 *
 *  - composer input flows through the gateway and the outcome is applied:
 *    `open_dialog` swaps the composer for the dialog mount, `submit_prompt`
 *    reaches the live-turn seam, `quit` reaches the entry, a non-slash input
 *    (dispatcher returns false) is sent as a prompt, with pasted image paths
 *    forwarded as a structured argument rather than folded into the text;
 *  - a submission that arrives while a turn responds is held unless the command
 *    opted into running mid-turn, then replayed in order on the idle edge;
 *  - a prompt reaches the live-turn seam as typed, with the raw text also
 *    riding along as provenance — `@path` expansion belongs to the stream
 *    layer, so text queued mid-turn is expanded too;
 *  - a failed dispatcher initialization rejects later submissions with the
 *    recorded reason instead of misrouting to the model;
 *  - the confirmation bridge renders a real modal (shell / action) and the
 *    returned promise settles with the dialog's resolution, so a command can
 *    never hang waiting for a renderer;
 *  - the session re-key reaches the entry seam, or reports that no owner is
 *    wired to re-key the UI-side session state;
 *  - host history writes reach the live transcript as projected events and a
 *    host clear arrives as an empty reset;
 *  - user history rows drive the composer's history, and an error thrown in the
 *    subtree is caught by the boundary.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { type ReactNode } from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { OpenTuiApp } from './opentui-app-shell.js';
import { useTerminalDimensions } from '@opentui/react';
import { STATUS_LINE_COMPOSER_ROWS } from '../status-line-model.js';
import {
  getDialogMaxHeight,
  STATIC_EXTRA_HEIGHT,
} from '../utils/layoutUtils.js';
import { hasSlashCommandPathSeparator } from '../utils/commandUtils.js';
import {
  ApprovalMode,
  ToolConfirmationOutcome,
} from '@qwen-code/qwen-code-core';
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

describe('OpenTuiApp approval-mode cycling (F-2)', () => {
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

  function fakeConfig(
    initial: ApprovalMode,
    options: { refuse?: boolean } = {},
  ) {
    let mode = initial;
    const writes: ApprovalMode[] = [];
    const config = {
      ...CONFIG,
      getApprovalMode: () => mode,
      setApprovalMode(next: ApprovalMode) {
        if (options.refuse) throw new Error('approval mode is pinned');
        writes.push(next);
        mode = next;
      },
    } as unknown as Config;
    return { config, writes };
  }

  /** The Windows bare-Tab fallback is the one cycle route the composer keeps. */
  async function cycleOnce() {
    const cycle = mocks.state.inputProps?.['onCycleApprovalMode'] as
      | (() => void)
      | undefined;
    if (typeof cycle !== 'function') {
      throw new Error('composer was not given a cycle handler');
    }
    await act(async () => {
      cycle();
    });
  }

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

  const pressShiftTab = () =>
    pressKey({ name: 'tab', shift: true, sequence: '\x1b[Z' });

  it('cycles the mode on Shift+Tab', async () => {
    const { config, writes } = fakeConfig(ApprovalMode.DEFAULT);
    renderApp({ config, approvalMode: ApprovalMode.DEFAULT });
    await settle();
    await pressShiftTab();
    expect(writes).toEqual([ApprovalMode.AUTO_EDIT]);
  });

  it('leaves a bare Tab to the composer', async () => {
    const { config, writes } = fakeConfig(ApprovalMode.DEFAULT);
    renderApp({ config, approvalMode: ApprovalMode.DEFAULT });
    await settle();
    await pressKey({ name: 'tab', sequence: '\t' });
    expect(writes).toEqual([]);
  });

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

  it('still cycles while a dialog has the composer unmounted', async () => {
    // ink keeps useAutoAcceptIndicator mounted at App level, so Shift+Tab cycles
    // through /help too. The composer owning the keystroke dropped it: the
    // ternary unmounts the composer whenever a dialog is open.
    const { config, writes } = fakeConfig(ApprovalMode.YOLO);
    renderApp({ config, approvalMode: ApprovalMode.YOLO });
    await settle();
    mocks.state.handleResult = {
      kind: 'open_dialog',
      request: { dialog: 'help' },
    } satisfies OpenTuiDispatchOutcome;
    await submit('/help');
    expect(screen.getByText('dialog:help')).toBeTruthy();
    expect(screen.queryByText('input-prompt')).toBeNull();

    await pressShiftTab();
    // YOLO is the last entry of core's APPROVAL_MODES, so it wraps to PLAN.
    expect(writes).toEqual([ApprovalMode.PLAN]);
  });

  it('releases a parked call when the cycle reaches YOLO', async () => {
    // ink pairs the mode switch with confirming whatever is already parked.
    // Which calls qualify is selectAutoApprovals' rule, covered in
    // live-session.test.ts; this pins the wiring, which had no caller.
    const onToolCallSettled = vi.fn();
    const onConfirm = vi.fn().mockResolvedValue(undefined);
    const { config } = fakeConfig(ApprovalMode.AUTO_EDIT);
    renderApp({
      config,
      approvalMode: ApprovalMode.AUTO_EDIT,
      waitingToolCalls: [
        {
          callId: 'call-1',
          name: 'run_shell_command',
          confirmationDetails: { type: 'info', title: 'ok?', onConfirm },
        } as never,
      ],
      onToolCallSettled,
    });
    await settle();
    // AUTO_EDIT → AUTO releases nothing: ink's rule names only AUTO_EDIT and
    // YOLO, and a shell call is not an edit either way.
    await pressShiftTab();
    expect(onConfirm).not.toHaveBeenCalled();
    expect(onToolCallSettled).not.toHaveBeenCalled();
    // AUTO → YOLO does.
    await pressShiftTab();
    expect(onConfirm).toHaveBeenCalledWith(ToolConfirmationOutcome.ProceedOnce);
    expect(onToolCallSettled).toHaveBeenCalledWith('call-1');
  });

  it('writes the next mode and repaints both chrome rows', async () => {
    const { config, writes } = fakeConfig(ApprovalMode.DEFAULT);
    renderApp({ config, approvalMode: ApprovalMode.DEFAULT });
    await settle();
    await cycleOnce();
    expect(writes).toEqual([ApprovalMode.AUTO_EDIT]);
    // The shell holds the mode locally, so the cycle repaints without waiting
    // for the entry to re-render with a fresh `approvalMode` prop.
    expect(mocks.state.inputProps?.['approvalMode']).toBe(
      ApprovalMode.AUTO_EDIT,
    );
    expect(mocks.state.footerProps?.['approvalMode']).toBe(
      ApprovalMode.AUTO_EDIT,
    );
  });

  it('explains entering AUTO the way ink does', async () => {
    const { config } = fakeConfig(ApprovalMode.AUTO_EDIT);
    renderApp({ config, approvalMode: ApprovalMode.AUTO_EDIT });
    await settle();
    await cycleOnce();
    expect(mocks.state.emitAutoModeEntryNotices).toHaveBeenCalledTimes(1);
  });

  it('stays quiet when the cycle does not enter AUTO', async () => {
    const { config } = fakeConfig(ApprovalMode.DEFAULT);
    renderApp({ config, approvalMode: ApprovalMode.DEFAULT });
    await settle();
    await cycleOnce();
    expect(mocks.state.emitAutoModeEntryNotices).not.toHaveBeenCalled();
  });

  it('reports a refused change instead of repainting a mode it does not hold', async () => {
    const { config, writes } = fakeConfig(ApprovalMode.DEFAULT, {
      refuse: true,
    });
    const events: unknown[] = [];
    renderApp({
      config,
      approvalMode: ApprovalMode.DEFAULT,
      onTranscriptEvent: (event) => {
        events.push(event);
      },
    });
    await settle();
    await cycleOnce();
    expect(writes).toEqual([]);
    expect(mocks.state.footerProps?.['approvalMode']).toBe(
      ApprovalMode.DEFAULT,
    );
    expect(events).toContainEqual({
      type: 'info',
      text: 'approval mode is pinned',
    });
  });

  it('takes the dialog’s choice into the same state the composer cycles', async () => {
    const { config } = fakeConfig(ApprovalMode.DEFAULT);
    renderApp({ config, approvalMode: ApprovalMode.DEFAULT });
    await settle();
    mocks.state.handleResult = {
      kind: 'open_dialog',
      request: { dialog: 'approval-mode' },
    } satisfies OpenTuiDispatchOutcome;
    await submit('/approval-mode');

    const onChanged = mocks.state.dialogProps?.['onApprovalModeChanged'] as
      | ((mode: ApprovalMode) => void)
      | undefined;
    if (typeof onChanged !== 'function') {
      throw new Error('dialog mount was not given onApprovalModeChanged');
    }
    await act(async () => {
      onChanged(ApprovalMode.YOLO);
    });
    // The footer is unmounted while a dialog is open, so close it first: the
    // staleness this guards against is the chrome the user sees afterwards.
    await act(async () => {
      (mocks.state.dialogProps?.['onClose'] as () => void)();
    });
    expect(mocks.state.footerProps?.['approvalMode']).toBe(ApprovalMode.YOLO);
    expect(mocks.state.inputProps?.['approvalMode']).toBe(ApprovalMode.YOLO);
  });

  it('does not re-announce when the dialog re-picks the AUTO it already holds', async () => {
    const { config } = fakeConfig(ApprovalMode.AUTO);
    renderApp({ config, approvalMode: ApprovalMode.AUTO });
    await settle();
    expect(mocks.state.emitAutoModeEntryNotices).toHaveBeenCalledTimes(1);

    mocks.state.handleResult = {
      kind: 'open_dialog',
      request: { dialog: 'approval-mode' },
    } satisfies OpenTuiDispatchOutcome;
    await submit('/approval-mode');

    const onChanged = mocks.state.dialogProps?.['onApprovalModeChanged'] as
      | ((mode: ApprovalMode) => void)
      | undefined;
    if (typeof onChanged !== 'function') {
      throw new Error('dialog mount was not given onApprovalModeChanged');
    }
    // The dialog opens with the mode it already holds selected, so a bare Enter
    // re-picks AUTO. The stripped-rules notice is not idempotent, and ink
    // guards both of its routes against reprinting it.
    await act(async () => {
      onChanged(ApprovalMode.AUTO);
    });
    expect(mocks.state.emitAutoModeEntryNotices).toHaveBeenCalledTimes(1);
  });
});

describe('OpenTuiApp transcript scroll region', () => {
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
  });

  const layoutOf = (
    node: Element | null | undefined,
  ): Record<string, unknown> =>
    JSON.parse(node?.getAttribute('data-p') ?? '{}') as Record<string, unknown>;

  const readLayout = () => {
    const region = document.querySelector('scrollbox');
    const column = region?.parentElement;
    return { region, column, chrome: column?.lastElementChild };
  };

  const renderWithTranscript = async () => {
    renderApp({
      renderMain: () => <div data-testid="transcript">TRANSCRIPT-ROWS</div>,
    });
    await settle();
  };

  it('bounds the app column by the terminal and anchors the transcript region to its tail', async () => {
    // ink needs no viewport maths: Static writes to the terminal's own
    // scrollback, so the dynamic area always sits at the bottom row. Alt-screen
    // OpenTUI has to say the same thing in layout. Without the bounded column a
    // conversation longer than the terminal pushed the composer, the waiting row
    // and the footer past the last row, where nothing repaints them.
    await renderWithTranscript();
    const { region, column, chrome } = readLayout();
    expect(region).not.toBeNull();
    expect(layoutOf(column)).toMatchObject({ height: 40 });
    expect(layoutOf(region)).toMatchObject({
      flexGrow: 1,
      flexShrink: 1,
      minHeight: 0,
      stickyScroll: true,
      stickyStart: 'bottom',
    });
    // The split is the fix: the conversation scrolls, the chrome does not.
    expect(region?.textContent).toContain('TRANSCRIPT-ROWS');
    expect(chrome?.textContent).toContain('input-prompt');
    // And the chrome has to hold its own rows. Measured with the shrink unlocked,
    // the scroll region took the composer's border rows and painted all three of
    // them over one terminal row.
    expect(layoutOf(chrome)).toMatchObject({ flexShrink: 0 });
  });

  it('keeps the transcript region out of the focus chain', async () => {
    // A ScrollBox is focusable by default and the renderer auto-focuses the
    // first focusable ancestor under a left mouse-down, so one click on the
    // conversation moved the focus off the composer's editor for the rest of
    // the session: the caret stopped moving and pastes stopped landing there.
    await renderWithTranscript();
    const { region } = readLayout();
    expect(layoutOf(region)).toMatchObject({ focusable: false });
  });

  it('keeps the dialog out of the scroll region', async () => {
    await renderWithTranscript();
    mocks.state.handleResult = {
      kind: 'open_dialog',
      request: { dialog: 'theme' },
    } satisfies OpenTuiDispatchOutcome;
    await submit('/theme');
    const { region, chrome } = readLayout();
    expect(screen.getByText('dialog:theme')).toBeTruthy();
    expect(region?.textContent).not.toContain('dialog:theme');
    expect(chrome?.textContent).toContain('dialog:theme');
  });

  it("gives the dialog region ink's fixed, clipped row budget", async () => {
    // ink renders every popup inside a region of exactly
    // `rows - STATIC_EXTRA_HEIGHT(3) - MAIN_CONTENT_HEIGHT_RESERVATION(2)`
    // rows, clipped and top-aligned, with the composer swapped out. A
    // content-height region bottom-anchors the popup instead: a dialog ink
    // stretches to fill the viewport stayed short, and a picker taller than
    // the region pushed the composer off screen. The expectation is derived
    // from the shared constant rather than written as a literal, so the two
    // renderers' budgets cannot drift apart with the suite green.
    const regionHeight = getDialogMaxHeight(40, STATIC_EXTRA_HEIGHT);
    await renderWithTranscript();
    mocks.state.handleResult = {
      kind: 'open_dialog',
      request: { dialog: 'theme' },
    } satisfies OpenTuiDispatchOutcome;
    await submit('/theme');
    // The mount stub returns a bare string, so its parent is the region box.
    expect(layoutOf(screen.getByText('dialog:theme'))).toMatchObject({
      flexDirection: 'column',
      height: regionHeight,
      overflow: 'hidden',
    });
    // The same budget has to reach the dialogs: a list that sized itself to the
    // full terminal would push its footer hint out of the clipped region.
    expect(mocks.state.dialogProps?.['availableTerminalHeight']).toBe(
      regionHeight,
    );
  });

  it('reserves the live footer when the status-line picker opens at 80x24', async () => {
    vi.mocked(useTerminalDimensions).mockReturnValue({ width: 80, height: 24 });
    try {
      const regionHeight =
        getDialogMaxHeight(24, STATIC_EXTRA_HEIGHT) - STATUS_LINE_COMPOSER_ROWS;
      await renderWithTranscript();
      mocks.state.handleResult = {
        kind: 'open_dialog',
        request: { dialog: 'statusline' },
      } satisfies OpenTuiDispatchOutcome;
      await submit('/statusline');
      const { column, chrome } = readLayout();
      expect(layoutOf(column)).toMatchObject({ height: 24 });
      expect(layoutOf(screen.getByText('dialog:statusline'))).toMatchObject({
        height: regionHeight,
        overflow: 'hidden',
      });
      expect(mocks.state.dialogProps?.['availableTerminalHeight']).toBe(
        regionHeight,
      );
      expect(chrome?.textContent).toContain('input-prompt');
      expect(chrome?.textContent).toContain('footer');
      expect(mocks.state.footerProps).not.toBeNull();
      const measureChrome = async (height: number) => {
        const props = mocks.state.nativeLayoutProps.get(readLayout().chrome!)!;
        await act(async () => {
          (props['ref'] as (node: { height: number }) => void)({ height });
          (props['onSizeChange'] as () => void)();
        });
      };
      await measureChrome(regionHeight + 13);
      expect(mocks.state.dialogProps?.['availableTerminalHeight']).toBe(
        getDialogMaxHeight(24, STATIC_EXTRA_HEIGHT) - 13,
      );
      await measureChrome(6 + STATUS_LINE_COMPOSER_ROWS);
      expect(mocks.state.dialogProps?.['availableTerminalHeight']).toBe(
        regionHeight,
      );
    } finally {
      vi.mocked(useTerminalDimensions).mockReturnValue({
        width: 120,
        height: 40,
      });
    }
  });

  it('shows queued prompts in the chrome, above the composer itself', async () => {
    // ink prints them inside the Composer column, so they must share the
    // non-scrolling rows rather than scroll away with the conversation.
    renderApp({
      renderMain: () => <div data-testid="transcript">TRANSCRIPT-ROWS</div>,
      messageQueue: ['QUEUE_ROW_MARKER'],
    });
    await settle();
    const { region, chrome } = readLayout();
    const chromeText = chrome?.textContent ?? '';
    expect(chromeText).toContain('QUEUE_ROW_MARKER');
    expect(chromeText).toContain('input-prompt');
    // The title says "above", so order it and not just contain it: text runs in
    // document order, so the queue row's offset is its placement.
    expect(chromeText.indexOf('QUEUE_ROW_MARKER')).toBeLessThan(
      chromeText.indexOf('input-prompt'),
    );
    expect(region?.textContent).not.toContain('QUEUE_ROW_MARKER');
  });
});
