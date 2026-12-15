/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom

/**
 * Routing tests for OpenTuiDialogMount (Batch 5 slice 2). The mount is the
 * exhaustive `request.dialog -> dialog component` switch; every child dialog is
 * stubbed to a text marker that also records the props it received, so the
 * wiring is observable without booting a renderer:
 *
 *  - each of the 25 OpenTuiDialogRequest kinds renders its own dialog marker;
 *  - the callbacks the mount hands a dialog do the real thing — persist through
 *    the data helpers, reach the composer owner, or report a seam this shell
 *    does not wire rather than closing over a no-op;
 *  - a dialog outcome ink writes to the transcript reaches both the transcript
 *    and the chat recording, while one ink keeps transient stays on the shell's
 *    notice slot;
 *  - the help request routes to HelpOverlay and drives tab/scroll keys through
 *    the mount's own useKeyboard handler;
 *  - an unknown dialog kind hits the never-default and throws.
 *
 * Child-dialog internals (data builders, selection semantics) are covered by
 * their own suites; the fake renderer never boots here.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen, waitFor } from '@testing-library/react';
import { useSubscriptionSignedIn } from '../hooks/use-subscription-command-visibility.js';
import { refreshSubscriptionCatalog } from '../../utils/refresh-subscription-catalog.js';
import { OpenTuiDialogMount } from './opentui-dialog-mount.js';
import { toggleHookFromDialog } from '../components/hooks/hook-toggle.js';
import { ExtensionRefreshState } from '../../config/extension-refresh-state.js';
import { loadSettings } from '../../config/settings.js';
import { computeHookKey } from '../../config/hook-management.js';
import {
  commandHook,
  createHookSettingsFixture,
  hookBlock,
} from '../../test-utils/hook-settings-fixture.js';
import type { HookConfig } from '@qwen-code/qwen-code-core/hooks/types.js';
import { AppEvent } from '../../utils/events.js';
import {
  addWorkspaceDirectory,
  applyExtensionUpdate,
  applyExtensionUpdateCheck,
  applyModelSelection,
  applyMcpServerAction,
  applyThemeSelection,
  removeWorkspaceDirectory,
} from './dialog-data.js';
import type { OpenTuiDialogRequest } from './commands-registry.js';
import type { OpenTuiAppHost } from './opentui-host.js';
import type { Config } from '@qwen-code/qwen-code-core';
import type { LoadedSettings } from '../../config/settings.js';

const mocks = vi.hoisted(() => {
  const state = {
    keyboardHandlers: [] as Array<(key: unknown) => void>,
    dialogProps: {} as Record<string, Record<string, unknown>>,
    /** Line count the stubbed help-content builders report, to pin the scroll bound. */
    helpLineCount: 0,
  };
  // Renders the dialog-name marker but keeps the props the mount passed, so
  // wiring (callbacks, data builders) stays observable from these tests.
  function stub(name: string) {
    return (props: Record<string, unknown>) => {
      state.dialogProps[name] = props;
      return name;
    };
  }
  async function buildJsxRuntime() {
    const React = await import('react');
    const jsx = (
      type: unknown,
      props: { children?: unknown; key?: React.Key } | null,
      key?: React.Key,
    ) => {
      const config = key === undefined ? props : { ...props, key };
      const children = (config?.children ?? null) as React.ReactNode;
      if (type === 'box' || type === 'text') {
        return React.createElement(
          type === 'box' ? 'div' : 'span',
          key === undefined ? null : { key },
          children,
        );
      }
      return React.createElement(
        type as React.ElementType,
        config as Record<string, unknown>,
        children,
      );
    };
    return { jsx, jsxs: jsx, jsxDEV: jsx, Fragment: React.Fragment };
  }
  return { state, buildJsxRuntime, stub };
});

vi.mock('@opentui/react', () => ({
  useKeyboard: (handler: (key: unknown) => void) => {
    // The real hook keeps one live registration; this runs per render, so drop
    // the previous render's handler instead of replaying keys through it.
    mocks.state.keyboardHandlers.length = 0;
    mocks.state.keyboardHandlers.push(handler);
  },
  useTerminalDimensions: () => ({ width: 120, height: 40 }),
  useRenderer: () => ({
    addInputHandler: () => {},
    removeInputHandler: () => {},
  }),
}));

vi.mock('@opentui/react/jsx-runtime', () => mocks.buildJsxRuntime());
vi.mock('@opentui/react/jsx-dev-runtime', () => mocks.buildJsxRuntime());
vi.mock('../hooks/use-subscription-command-visibility.js', () => ({
  useSubscriptionSignedIn: vi.fn(() => false),
}));
vi.mock('../../utils/refresh-subscription-catalog.js', () => ({
  refreshSubscriptionCatalog: vi.fn(async () => undefined),
}));

// The real theme/key-map/help-content/dialog-data modules pull the native FFI
// and heavier transitive deps; stub the surface the mount touches.
vi.mock('@opentui/core', () => ({
  SyntaxStyle: { fromStyles: () => ({}) },
  MouseButton: { LEFT: 0 },
}));
vi.mock('./key-map.js', () => ({
  toOriginalKey: (key: { name?: string; shift?: boolean }) => ({
    name: key?.name ?? '',
    shift: !!key?.shift,
  }),
}));
vi.mock('./help-content.js', () => {
  const lines = () =>
    new Array(mocks.state.helpLineCount).fill({ type: 'blank' });
  return {
    computeHelpBodyRows: (height: number) => Math.max(1, height - 6),
    HELP_TABS: [
      { tab: 'general', label: 'general' },
      { tab: 'commands', label: 'commands' },
      { tab: 'custom-commands', label: 'custom-commands' },
    ],
    buildHelpCommandsLines: lines,
    buildHelpCustomCommandLines: lines,
    helpCommandWindowRows: (bodyRows: number) =>
      Math.max(1, Math.min(18, bodyRows - 4)),
    helpScrollMax: (built: readonly unknown[], windowRows: number) =>
      Math.max(0, built.length - windowRows),
  };
});
vi.mock('./dialog-data.js', () => ({
  buildPermissionsData: () => ({
    rules: [],
    directories: [],
    initialDirectories: [],
  }),
  addPermissionRule: vi.fn(),
  deletePermissionRule: vi.fn(),
  addWorkspaceDirectory: vi.fn(),
  removeWorkspaceDirectory: vi.fn(),
  buildMcpServers: () => [],
  enrichMcpOAuthState: async () => [],
  applyMcpServerAction: vi.fn(async () => ({ message: null, changed: false })),
  getMcpServerTools: () => [],
  getMcpServerResources: () => [],
  buildExtensionRows: () => [],
  applyExtensionToggle: async () => {},
  applyExtensionFavorite: () => {},
  applyExtensionUninstall: async () => {},
  applyExtensionScopeChange: async () => {},
  applyExtensionUpdate: vi.fn(async () => {}),
  applyExtensionUpdateCheck: vi.fn(async () => null),
  buildModelEntries: () => [],
  computeModelDialogInitialKey: () => undefined,
  applyModelSelection: vi.fn(async () => ({ ok: true as const })),
  applyThemeSelection: vi.fn(() => ({ applied: undefined, error: undefined })),
}));

vi.mock('./help-overlay.js', () => ({ HelpOverlay: mocks.stub('help') }));
vi.mock('./dialogs-theme.js', () => ({
  OpenTuiThemeDialog: mocks.stub('theme'),
}));
vi.mock('./dialogs-settings.js', () => ({
  OpenTuiSettingsDialog: mocks.stub('settings'),
}));
vi.mock('./dialogs-model.js', () => ({
  OpenTuiModelDialog: mocks.stub('model'),
}));
vi.mock('./dialogs-extensions.js', () => ({
  OpenTuiExtensionsDialog: mocks.stub('extensions_manage'),
}));
vi.mock('./dialogs-mcp.js', () => ({ OpenTuiMcpDialog: mocks.stub('mcp') }));
vi.mock('./dialogs-permissions.js', () => ({
  OpenTuiPermissionsDialog: mocks.stub('permissions'),
}));
vi.mock('./dialogs-auth.js', () => ({
  OpenTuiAuthDialog: mocks.stub('auth'),
}));
vi.mock('./dialogs-arena.js', () => ({
  OpenTuiArenaDialog: mocks.stub('arena'),
}));
vi.mock('./dialogs-memory-status.js', () => ({
  OpenTuiMemoryDialog: mocks.stub('memory'),
}));
vi.mock('./dialogs-statusline.js', () => ({
  OpenTuiStatusLineDialog: mocks.stub('statusline'),
}));
vi.mock('./dialogs-modes.js', () => ({
  OpenTuiApprovalModeDialog: mocks.stub('approval-mode'),
  OpenTuiEffortDialog: mocks.stub('effort'),
  OpenTuiOutputStyleDialog: mocks.stub('output-style'),
}));
vi.mock('./dialogs-stats-skills.js', () => ({
  OpenTuiStatsDialog: mocks.stub('stats'),
  OpenTuiSkillsDialog: mocks.stub('skills_manage'),
}));
vi.mock('./dialogs-hooks.js', () => ({
  OpenTuiHooksDialog: mocks.stub('hooks'),
}));
vi.mock('./session-rewind.js', () => ({
  OpentuiRewindSelector: mocks.stub('rewind'),
}));
vi.mock('./dialogs-misc.js', () => ({
  OpenTuiDeleteDialog: mocks.stub('delete'),
  OpenTuiDiffDialog: mocks.stub('diff'),
  OpenTuiEditorDialog: mocks.stub('editor'),
  OpenTuiResumeDialog: mocks.stub('resume'),
  OpenTuiSubagentCreateDialog: mocks.stub('subagent_create'),
  OpenTuiSubagentListDialog: mocks.stub('subagent_list'),
  OpenTuiTrustDialog: mocks.stub('trust'),
}));

vi.mock('../components/hooks/hook-toggle.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../components/hooks/hook-toggle.js')>();
  return {
    ...actual,
    toggleHookFromDialog: vi.fn(actual.toggleHookFromDialog),
  };
});

const mockGetHookSystem = vi.fn<Config['getHookSystem']>();
const recordSlashCommand = vi.fn();
const CONFIG = {
  getTargetDir: () => '/owned/workspace',
  getSessionId: () => 'owned-session',
  getExtensionManager: () => undefined,
  getModel: () => 'fake-model',
  getContentGeneratorConfig: () => ({
    model: 'fake-model',
    authType: 'openai',
    reasoning: { effort: 'max' },
  }),
  getFileCheckpointingEnabled: () => true,
  getHookSystem: mockGetHookSystem,
  getChatRecordingService: () => ({ recordSlashCommand }),
} as unknown as Config;
const SETTINGS = { merged: {} } as unknown as LoadedSettings;
const addItem = vi.fn();
const HOST = {
  handleResume: async () => {},
  addItem,
} as unknown as OpenTuiAppHost;

function mount(
  request: OpenTuiDialogRequest,
  overrides: {
    notify?: (text: string) => void;
    onClose?: () => void;
    fillInput?: (text: string) => void;
    onSelectSetting?: (name: string, scope: unknown) => void;
    onRestartRequest?: () => void;
    availableTerminalHeight?: number;
    settings?: LoadedSettings;
  } = {},
) {
  return render(
    <OpenTuiDialogMount
      request={request}
      host={HOST}
      config={CONFIG}
      settings={overrides.settings ?? SETTINGS}
      commands={[]}
      onClose={overrides.onClose ?? (() => {})}
      notify={overrides.notify ?? (() => {})}
      fillInput={overrides.fillInput}
      onSelectSetting={overrides.onSelectSetting}
      onRestartRequest={overrides.onRestartRequest}
      availableTerminalHeight={overrides.availableTerminalHeight ?? 35}
    />,
  );
}

// A callback the mount handed to a stubbed dialog.
function dialogProp(dialog: string, key: string): (...args: unknown[]) => void {
  const value = mocks.state.dialogProps[dialog]?.[key];
  expect(value, `${dialog} received no '${key}' prop`).toBeInstanceOf(Function);
  return value as (...args: unknown[]) => void;
}

/** What the mount handed the stubbed help overlay on its last render. */
function helpOverlay(): {
  tab: string;
  scroll: number;
  width: number;
  bodyRows: number;
} {
  return mocks.state.dialogProps['help']! as unknown as {
    tab: string;
    scroll: number;
    width: number;
    bodyRows: number;
  };
}

// Every OpenTuiDialogRequest kind the mount must route, with the exact object a
// dispatcher would produce.
const REQUESTS: Array<[string, OpenTuiDialogRequest]> = [
  ['help', { dialog: 'help' }],
  ['theme', { dialog: 'theme' }],
  ['editor', { dialog: 'editor' }],
  ['settings', { dialog: 'settings' }],
  ['statusline', { dialog: 'statusline' }],
  ['memory', { dialog: 'memory' }],
  ['auth', { dialog: 'auth' }],
  ['trust', { dialog: 'trust' }],
  ['permissions', { dialog: 'permissions' }],
  ['approval-mode', { dialog: 'approval-mode' }],
  ['effort', { dialog: 'effort' }],
  ['output-style', { dialog: 'output-style' }],
  ['delete', { dialog: 'delete' }],
  ['resume', { dialog: 'resume' }],
  ['extensions_manage', { dialog: 'extensions_manage' }],
  ['hooks', { dialog: 'hooks' }],
  ['mcp', { dialog: 'mcp' }],
  ['rewind', { dialog: 'rewind' }],
  ['diff', { dialog: 'diff' }],
  ['stats', { dialog: 'stats' }],
  ['arena', { dialog: 'arena', mode: 'start' }],
  ['subagent_create', { dialog: 'subagent_create' }],
  ['subagent_list', { dialog: 'subagent_list' }],
  ['skills_manage', { dialog: 'skills_manage' }],
  ['model', { dialog: 'model', mode: 'primary' }],
];

describe('OpenTuiDialogMount routing', () => {
  it('preserves subscription success metadata in history', () => {
    const ui = mount({ dialog: 'auth' });
    dialogProp('auth', 'notify')('new member login', 'subscription-success');
    expect(addItem).toHaveBeenCalledWith(
      expect.objectContaining({
        text: 'new member login',
        presentation: 'subscription-success',
      }),
      expect.any(Number),
    );
    ui.unmount();
  });
  beforeEach(() => {
    mocks.state.keyboardHandlers.length = 0;
    mocks.state.dialogProps = {};
    mocks.state.helpLineCount = 0;
    vi.clearAllMocks();
    mockGetHookSystem.mockReset();
    vi.mocked(useSubscriptionSignedIn).mockReturnValue(false);
    vi.mocked(refreshSubscriptionCatalog)
      .mockReset()
      .mockResolvedValue(undefined);
  });

  it.each(['primary', 'image', 'voice'] as const)(
    'refreshes every %s picker opening and blocks selection while loading',
    async (mode) => {
      vi.mocked(useSubscriptionSignedIn).mockReturnValue(true);
      for (let count = 1; count <= 2; count++) {
        let finish!: (value: undefined) => void;
        vi.mocked(refreshSubscriptionCatalog).mockReturnValueOnce(
          new Promise((resolve) => {
            finish = resolve;
          }),
        );
        const ui = mount({ dialog: 'model', mode });
        expect(mocks.state.dialogProps['model']['loading']).toBe(true);
        dialogProp('model', 'onSelect')('qwen-subscription:model');
        expect(applyModelSelection).not.toHaveBeenCalled();
        expect(refreshSubscriptionCatalog).toHaveBeenCalledTimes(count);
        expect(refreshSubscriptionCatalog).toHaveBeenLastCalledWith(
          CONFIG,
          mode !== 'primary',
          expect.any(AbortSignal),
        );
        await act(async () => finish(undefined));
        await waitFor(() =>
          expect(mocks.state.dialogProps['model']['loading']).toBe(false),
        );
        ui.unmount();
      }
    },
  );

  it.each([
    'update-available',
    'up-to-date',
    'not-updatable',
    'error',
  ] as const)('returns the extension update check state: %s', async (state) => {
    const message = `Update check result: ${state}`;
    vi.mocked(applyExtensionUpdateCheck).mockResolvedValueOnce({
      message,
      state,
    });
    mount({ dialog: 'extensions_manage' });
    let result: unknown;
    await act(async () => {
      result = await dialogProp('extensions_manage', 'onDetailAction')(
        { key: 'owned-extension' },
        'mark-update',
      );
    });
    expect(applyExtensionUpdateCheck).toHaveBeenCalledWith(
      CONFIG,
      'owned-extension',
    );
    expect(result).toBe(state);
    expect(mocks.state.dialogProps['extensions_manage']['status']).toEqual({
      type: state === 'error' ? 'error' : 'info',
      text: message,
    });
    expect(mocks.state.dialogProps['extensions_manage']['busy']).toBe(false);
  });

  it.each([true, false])(
    'settles an extension update with changed=%s',
    async (changed) => {
      vi.mocked(applyExtensionUpdate).mockResolvedValueOnce({
        message: 'Update result',
        changed,
        level: changed ? 'success' : 'error',
      });
      mount({ dialog: 'extensions_manage' });
      let state: unknown;
      await act(async () => {
        state = await dialogProp('extensions_manage', 'onDetailAction')(
          { key: 'owned-extension' },
          'update',
        );
      });
      expect(applyExtensionUpdate).toHaveBeenCalledWith(
        CONFIG,
        'owned-extension',
      );
      expect(state).toBe(changed ? 'up-to-date' : undefined);
      expect(mocks.state.dialogProps['extensions_manage']['busy']).toBe(false);
      expect(mocks.state.dialogProps['extensions_manage']['status']).toEqual({
        type: changed ? 'success' : 'error',
        text: 'Update result',
      });
    },
  );

  it('binds Memory actions to the actual selected Config/settings host', () => {
    mount({ dialog: 'memory' });
    expect(mocks.state.dialogProps['memory']).toMatchObject({
      config: CONFIG,
      settings: SETTINGS,
      host: HOST,
    });
  });

  it('routes every dialog request to its own component', () => {
    expect(REQUESTS).toHaveLength(25);
    for (const [expected, request] of REQUESTS) {
      const { unmount } = mount(request);
      expect(screen.getByText(expected)).toBeTruthy();
      unmount();
    }
  });

  it('hands the region height to the approval-mode dialog, as it does for theme/settings/model', () => {
    // The approval-mode dialog windows its list from this budget; without the
    // forwarding its five rows never window and overflow the region.
    mount(
      { dialog: 'approval-mode' },
      { notify: () => {}, availableTerminalHeight: 20 },
    );
    expect(
      mocks.state.dialogProps['approval-mode']?.['availableTerminalHeight'],
    ).toBe(20);
  });

  it('hands the region height to the settings dialog, which windows its list from it', () => {
    // The settings list windows to the region it is handed; without the
    // forwarding it silently reverts to the flat eight-row window and
    // overpaints the frame on a short terminal.
    mount({ dialog: 'settings' }, { availableTerminalHeight: 20 });
    expect(
      mocks.state.dialogProps['settings']?.['availableTerminalHeight'],
    ).toBe(20);
  });

  it('shows a footer-picked effort without recording /effort', () => {
    mount({ dialog: 'effort', openedFromFooter: true });
    const notify = mocks.state.dialogProps['effort']?.['notify'] as (
      text: string,
      level?: 'info' | 'error',
    ) => void;

    act(() => notify('Reasoning effort: max.', 'info'));

    expect(addItem).toHaveBeenCalledWith(
      expect.objectContaining({ text: 'Reasoning effort: max.' }),
      expect.any(Number),
    );
    expect(recordSlashCommand).not.toHaveBeenCalled();
  });

  it('hands the footer tier to the picker as its preselection', () => {
    mount({ dialog: 'effort', openedFromFooter: true });
    expect(mocks.state.dialogProps['effort']?.['initialEffort']).toBe('max');
  });

  it('leaves a typed /effort picker to its own preselection', () => {
    mount({ dialog: 'effort' });
    expect(
      mocks.state.dialogProps['effort']?.['initialEffort'],
    ).toBeUndefined();
  });

  it('records a /effort-opened result as the typed command', () => {
    mount({ dialog: 'effort' });
    const notify = mocks.state.dialogProps['effort']?.['notify'] as (
      text: string,
      level?: 'info' | 'error',
    ) => void;

    act(() => notify('Reasoning effort: max.', 'info'));

    expect(recordSlashCommand).toHaveBeenCalledWith(
      expect.objectContaining({ phase: 'result', rawCommand: '/effort' }),
    );
  });

  it('forwards settings restart requests to the shell owner', () => {
    const onRestartRequest = vi.fn();
    mount({ dialog: 'settings' }, { onRestartRequest });

    dialogProp('settings', 'onRestartRequest')();

    expect(onRestartRequest).toHaveBeenCalledOnce();
  });

  it('hands the region height to every region-mounted dialog leg', () => {
    // The budget is a property of the region, not of the legs that window:
    // the legs that window a list size themselves from it (the permission
    // rule and directory lists, the delete/resume session picker, the diff
    // and subagents scrollboxes, the hooks and extension lists, the MCP tool
    // and resource lists, the arena pickers, the theme/effort/output-style
    // lists) and the rest ignore it. A leg left unforwarded renders
    // content-height inside the fixed, clipped region, where the clip takes
    // rows the keys still commit.
    for (const [dialog, request] of REQUESTS) {
      // The help overlay's budget arrives as its derived bodyRows.
      if (dialog === 'help') continue;
      const { unmount } = mount(request, { availableTerminalHeight: 23 });
      expect(
        mocks.state.dialogProps[dialog]?.['availableTerminalHeight'],
        `mount did not forward the region budget to ${dialog}`,
      ).toBe(23);
      unmount();
    }
  });

  it.each([true, false])(
    'gates the hooks reload notice on hook system availability: %s',
    (available) => {
      mockGetHookSystem.mockReturnValue(
        available ? ({} as ReturnType<Config['getHookSystem']>) : undefined,
      );

      mount({ dialog: 'hooks' });

      expect(mocks.state.dialogProps['hooks']?.['notice']).toBe(
        available
          ? 'Reopen this menu to reload hook definitions.\nHook controls and HTTP security settings require a restart.'
          : undefined,
      );
    },
  );

  it('keeps only the newest hook toggle notice', async () => {
    let finishFirst: (() => void) | undefined;
    vi.mocked(toggleHookFromDialog)
      .mockImplementationOnce(
        () =>
          new Promise<string>((resolve) => {
            finishFirst = () => resolve('First toggle saved');
          }),
      )
      .mockResolvedValueOnce('Second toggle saved');
    try {
      mount({ dialog: 'hooks' });
      const toggle = dialogProp('hooks', 'onToggleHook');
      const row = {
        eventName: 'PreToolUse',
        config: { type: 'command', command: 'echo test' },
        source: 'user',
      };
      await act(async () => {
        void toggle(row);
        await Promise.resolve();
        void toggle(row);
      });
      await waitFor(() => {
        expect(mocks.state.dialogProps['hooks']?.['notice']).toBe(
          'Second toggle saved',
        );
      });
      const tokenBeforeFirstFinishes =
        mocks.state.dialogProps['hooks']?.['refreshToken'];
      await act(async () => finishFirst?.());
      expect(mocks.state.dialogProps['hooks']?.['notice']).toBe(
        'Second toggle saved',
      );
      expect(mocks.state.dialogProps['hooks']?.['refreshToken']).toBe(
        Number(tokenBeforeFirstFinishes) + 1,
      );
    } finally {
      vi.mocked(toggleHookFromDialog).mockRestore();
    }
  });

  it('persists the raw settings identity from onToggleHook', async () => {
    const fixture = createHookSettingsFixture('dialog-mount-raw-');
    let unmount: (() => void) | undefined;
    try {
      vi.stubEnv('DIALOG_MOUNT_VALUE', 'expanded-value');
      fixture.writeUser({
        hooks: hookBlock('PreToolUse', [
          commandHook('echo ${DIALOG_MOUNT_VALUE}', { name: 'raw-mount' }),
        ]),
      });
      const settings = loadSettings(fixture.workspace, {
        workspaceTrusted: true,
      });
      unmount = mount({ dialog: 'hooks' }, { settings }).unmount;
      const rawKey = computeHookKey(
        commandHook('echo ${DIALOG_MOUNT_VALUE}') as unknown as HookConfig,
        'PreToolUse',
        undefined,
      );
      const resolvedKey = computeHookKey(
        commandHook('echo expanded-value') as unknown as HookConfig,
        'PreToolUse',
        undefined,
      );
      expect(rawKey).not.toBe(resolvedKey);
      await act(async () => {
        await dialogProp(
          'hooks',
          'onToggleHook',
        )({
          eventName: 'PreToolUse',
          source: 'user',
          name: 'raw-mount',
          config: {
            type: 'command',
            command: 'echo expanded-value',
            name: 'raw-mount',
          },
        });
      });
      expect(
        vi.mocked(toggleHookFromDialog).mock.calls.at(-1)?.[2],
      ).toMatchObject({
        key: rawKey,
        name: 'raw-mount',
      });
      expect(
        (fixture.readUser()['hooks'] as Record<string, unknown>)['disabled'],
      ).toEqual([rawKey]);
    } finally {
      unmount?.();
      vi.unstubAllEnvs();
      fixture.dispose();
    }
  });

  it('forwards the authoritative resolvedIdentity (raw key, source, session) instead of re-deriving it', async () => {
    const fixture = createHookSettingsFixture('dialog-mount-identity-');
    let unmount: (() => void) | undefined;
    try {
      vi.stubEnv('DIALOG_MOUNT_ID_VALUE', 'expanded-value');
      fixture.writeUser({
        hooks: hookBlock('PreToolUse', [
          commandHook('echo ${DIALOG_MOUNT_ID_VALUE}', { name: 'raw-id' }),
        ]),
      });
      const settings = loadSettings(fixture.workspace, {
        workspaceTrusted: true,
      });
      unmount = mount({ dialog: 'hooks' }, { settings }).unmount;
      const rawKey = computeHookKey(
        commandHook('echo ${DIALOG_MOUNT_ID_VALUE}') as unknown as HookConfig,
        'PreToolUse',
        undefined,
      );
      const resolvedKey = computeHookKey(
        commandHook('echo expanded-value') as unknown as HookConfig,
        'PreToolUse',
        undefined,
      );
      expect(rawKey).not.toBe(resolvedKey);
      // The row the dialog paints carries the RESOLVED command; only the
      // authoritative identity carries the raw ${VAR} key production persists.
      const row = {
        eventName: 'PreToolUse',
        source: 'user',
        name: 'raw-id',
        config: {
          type: 'command',
          command: 'echo expanded-value',
          name: 'raw-id',
        },
      };
      await act(async () => {
        await dialogProp('hooks', 'onToggleHook')(row, {
          key: rawKey,
          name: 'raw-id',
          configDisabled: true,
        });
      });
      expect(
        vi.mocked(toggleHookFromDialog).mock.calls.at(-1)?.[2],
      ).toMatchObject({
        key: rawKey,
        name: 'raw-id',
        source: 'user',
        session: false,
        configDisabled: true,
      });
      // A session-source row must forward session:true (toggle refuses it).
      await act(async () => {
        await dialogProp('hooks', 'onToggleHook')(
          { ...row, source: 'session' },
          { key: rawKey },
        );
      });
      expect(
        vi.mocked(toggleHookFromDialog).mock.calls.at(-1)?.[2],
      ).toMatchObject({ key: rawKey, source: 'session', session: true });
    } finally {
      unmount?.();
      vi.unstubAllEnvs();
      fixture.dispose();
    }
  });

  it('persists working-directory changes made in the permissions dialog', () => {
    mount({ dialog: 'permissions' });
    // The dialog clears its input and returns to the list right after these
    // run, so an unwired callback would look like a completed change.
    dialogProp('permissions', 'onAddDirectory')('/abs/extra');
    expect(addWorkspaceDirectory).toHaveBeenCalledWith(
      CONFIG,
      SETTINGS,
      '/abs/extra',
    );
    dialogProp('permissions', 'onRemoveDirectory')('/abs/extra');
    expect(removeWorkspaceDirectory).toHaveBeenCalledWith(
      CONFIG,
      SETTINGS,
      '/abs/extra',
    );
  });

  it('reports a settings row whose sub-dialog the shell does not mount', () => {
    const notices: string[] = [];
    mount({ dialog: 'settings' }, { notify: (text) => notices.push(text) });
    dialogProp('settings', 'onSelect')('ui.theme', undefined);
    expect(notices).toEqual([
      "'ui.theme' opens a dialog this shell does not mount.",
    ]);
  });

  it('hands a settings sub-dialog row to the owner without closing (U-9)', () => {
    // The owner replaces the dialog request; a close here would clobber it.
    const onSelectSetting = vi.fn();
    const onClose = vi.fn();
    mount({ dialog: 'settings' }, { onSelectSetting, onClose });
    dialogProp('settings', 'onSelect')('ui.theme', 'user');
    expect(onSelectSetting).toHaveBeenCalledWith('ui.theme', 'user');
    expect(onClose).not.toHaveBeenCalled();
  });

  it('sends the arena start command through the composer owner', () => {
    const fillInput = vi.fn();
    mount({ dialog: 'arena', mode: 'start' }, { fillInput });
    dialogProp('arena', 'onFillInput')('/arena start --models a:b ');
    expect(fillInput).toHaveBeenCalledWith('/arena start --models a:b ');
  });

  it('reports an arena start when no composer owner is wired', () => {
    const notices: string[] = [];
    // The picker closes right after this callback, so without a report the
    // user's model selection would vanish with it.
    mount(
      { dialog: 'arena', mode: 'start' },
      { notify: (t) => notices.push(t) },
    );
    dialogProp('arena', 'onFillInput')('/arena start --models a:b ');
    expect(notices).toEqual([
      'The composer is not wired, so the arena command is lost.',
    ]);
  });

  it('drives help tab cycling and scrolling through its own keyboard handler', () => {
    // 23 lines over the 18-row window leave five offsets that actually move it.
    mocks.state.helpLineCount = 23;
    mount({ dialog: 'help' }, { availableTerminalHeight: 31 });
    expect(mocks.state.keyboardHandlers.length).toBeGreaterThan(0);
    const send = (name: string, shift = false) => {
      act(() => {
        for (const handler of mocks.state.keyboardHandlers)
          handler({ name, shift });
      });
    };
    const overlay = helpOverlay;

    // The overlay gets the popup area, not the raw terminal: the 120 columns
    // this renderer reports cap at 100, the width ink hands its Help dialog.
    expect(overlay().width).toBe(100);
    expect(overlay().bodyRows).toBe(25);
    expect(overlay().tab).toBe('general');
    // The general tab has no scrollable window, so the arrow keys are inert.
    send('down');
    expect(overlay().scroll).toBe(0);

    send('tab');
    expect(overlay().tab).toBe('commands');
    send('down');
    expect(overlay().scroll).toBe(1);
    // Paging clamps to the offsets that still move the window — an unclamped
    // offset leaves the opposite key inert until it climbs back down to one.
    send('pagedown');
    expect(overlay().scroll).toBe(5);
    send('pageup');
    expect(overlay().scroll).toBe(0);

    // The hint under the body promises Shift+Tab goes back.
    send('tab', true);
    expect(overlay().tab).toBe('general');
    send('tab', true);
    expect(overlay().tab).toBe('custom-commands');
  });

  it('pages the help command list by the window a short terminal leaves', () => {
    // The same 23 lines, but a 24-row region budgets 18 body rows and the tab
    // chrome claims four of them: the window narrows to 14, so a page covers 14
    // lines and stops at nine rather than the five offsets a roomy terminal has.
    mocks.state.helpLineCount = 23;
    mount({ dialog: 'help' }, { availableTerminalHeight: 24 });
    const send = (name: string) => {
      act(() => {
        for (const handler of mocks.state.keyboardHandlers)
          handler({ name, shift: false });
      });
    };

    expect(helpOverlay().bodyRows).toBe(18);
    send('tab');
    expect(helpOverlay().tab).toBe('commands');
    send('pagedown');
    expect(helpOverlay().scroll).toBe(9);
    send('pageup');
    expect(helpOverlay().scroll).toBe(0);
  });

  it('budgets the help overlay from the region, not the raw terminal height', () => {
    // The overlay renders inside the popup region, whose budget already accounts
    // for the banner, the status bar and the composer — none of them occupied
    // while it is open. Deriving the body from the raw terminal height instead
    // leaves those rows unused inside the region and windows the command list
    // short of ink's fixed 18.
    mocks.state.helpLineCount = 23;
    mount({ dialog: 'help' }, { availableTerminalHeight: 19 });
    expect(helpOverlay().bodyRows).toBe(13);
  });

  it('closes the help overlay on escape', () => {
    const onClose = vi.fn();
    render(
      <OpenTuiDialogMount
        request={{ dialog: 'help' }}
        host={HOST}
        config={CONFIG}
        settings={SETTINGS}
        commands={[]}
        onClose={onClose}
        notify={() => {}}
        availableTerminalHeight={19}
      />,
    );
    act(() => {
      for (const handler of mocks.state.keyboardHandlers)
        handler({ name: 'escape' });
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('writes the kept-model row once when Escape arrives twice', () => {
    const onClose = vi.fn();
    mount({ dialog: 'model', mode: 'primary' }, { onClose });
    const close = dialogProp('model', 'onClose');
    close();
    close();
    expect(addItem).toHaveBeenCalledTimes(1);
    expect(addItem.mock.calls[0]![0]).toMatchObject({
      text: expect.stringContaining('Kept model as'),
    });
    // ink ModelDialog records the row it adds, so a resumed session replays it.
    expect(recordSlashCommand).toHaveBeenCalledTimes(1);
    expect(recordSlashCommand).toHaveBeenCalledWith({
      phase: 'result',
      rawCommand: '/model',
      outputHistoryItems: [
        { type: 'info', text: expect.stringContaining('Kept model as') },
      ],
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('holds the kept-model row while a pick is still being applied', async () => {
    let settle!: (outcome: { ok: true; message?: string }) => void;
    vi.mocked(applyModelSelection).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          settle = resolve;
        }),
    );
    const onClose = vi.fn();
    mount({ dialog: 'model', mode: 'primary' }, { onClose });
    dialogProp('model', 'onSelect')('fake-model');
    dialogProp('model', 'onClose')();
    expect(addItem).not.toHaveBeenCalled();
    expect(recordSlashCommand).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    await act(async () => {
      settle({ ok: true, message: 'Model set to fake-model' });
    });
    expect(addItem).toHaveBeenCalledTimes(1);
    expect(recordSlashCommand).toHaveBeenCalledWith({
      phase: 'result',
      rawCommand: '/model',
      outputHistoryItems: [{ type: 'info', text: 'Model set to fake-model' }],
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('ignores a repeat pick while one is applying and after it lands', async () => {
    let settle!: (outcome: { ok: true; message?: string }) => void;
    vi.mocked(applyModelSelection).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          settle = resolve;
        }),
    );
    // A spy never unmounts the dialog, so the post-commit pick below is the one
    // route that reaches the committed half of the guard.
    const onClose = vi.fn();
    mount({ dialog: 'model', mode: 'primary' }, { onClose });
    const select = dialogProp('model', 'onSelect');
    select('fake-model');
    select('fake-model');
    expect(applyModelSelection).toHaveBeenCalledTimes(1);

    await act(async () => {
      settle({ ok: true, message: 'Model set to fake-model' });
    });
    select('fake-model');
    expect(applyModelSelection).toHaveBeenCalledTimes(1);
    expect(addItem).toHaveBeenCalledTimes(1);
    expect(recordSlashCommand).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('records nothing for a pick that fails to apply', async () => {
    vi.mocked(applyModelSelection).mockImplementationOnce(async () => ({
      ok: false,
      error: 'Selected model is unavailable.',
    }));
    const onClose = vi.fn();
    mount({ dialog: 'model', mode: 'primary' }, { onClose });
    dialogProp('model', 'onSelect')('fake-model');
    await act(async () => {});
    // ink keeps the dialog open with the error: a row here would let a resume
    // replay a switch that never landed.
    expect(addItem).not.toHaveBeenCalled();
    expect(recordSlashCommand).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });

  // ink's split, ported: the outcomes it writes to the transcript must survive
  // the dialog closing, and the commands it records must replay on resume.
  const persistedOutcomes: Array<{
    request: OpenTuiDialogRequest;
    args: string[];
    rawCommand: string | null;
    type: string;
  }> = [
    {
      request: { dialog: 'editor' },
      args: ['Editor set to vim.'],
      rawCommand: '/editor',
      type: 'info',
    },
    {
      request: { dialog: 'effort' },
      args: ['Reasoning effort: high (requested; clamped per model).'],
      rawCommand: '/effort',
      type: 'info',
    },
    {
      request: { dialog: 'output-style' },
      args: ['Failed to set "general.outputStyle": disk full', 'error'],
      rawCommand: '/output-style',
      type: 'error',
    },
    {
      // /delete is in SLASH_COMMANDS_SKIP_RECORDING: added, not recorded.
      request: { dialog: 'delete' },
      args: ['Failed to delete session.', 'error'],
      rawCommand: null,
      type: 'error',
    },
    {
      request: { dialog: 'auth', openedViaCommand: true },
      args: ['Authenticated with Qwen OAuth.'],
      rawCommand: '/auth',
      type: 'info',
    },
    {
      // The boot auth-error open is not a command, so ink records nothing.
      request: { dialog: 'auth', initialError: 'Token expired.' },
      args: ['Authenticated with Qwen OAuth.'],
      rawCommand: null,
      type: 'info',
    },
    {
      request: { dialog: 'arena', mode: 'select' },
      args: ['Arena session started.'],
      rawCommand: '/arena select',
      type: 'info',
    },
    {
      request: { dialog: 'arena', mode: 'stop' },
      args: ['No arena session is running.', 'error'],
      rawCommand: '/arena stop',
      type: 'error',
    },
  ];

  it.each(persistedOutcomes)(
    '%# writes the outcome ink persists for $request.dialog',
    ({ request, args, rawCommand, type }) => {
      mount(request);
      dialogProp(request.dialog, 'notify')(...args);

      const text = args[0]!;
      expect(addItem).toHaveBeenCalledTimes(1);
      expect(addItem.mock.calls[0]![0]).toEqual({ type, text });
      if (rawCommand) {
        expect(recordSlashCommand).toHaveBeenCalledWith({
          phase: 'result',
          rawCommand,
          outputHistoryItems: [{ type, text }],
        });
      } else {
        expect(recordSlashCommand).not.toHaveBeenCalled();
      }
    },
  );

  it('keeps the theme, mcp and arena-start outcomes off the transcript', async () => {
    const notices: string[] = [];
    const notify = (text: string) => notices.push(text);

    // ink reports these inside the dialog or through addItem-free paths, so a
    // transcript row here would outlive state the user can still change.
    vi.mocked(applyThemeSelection).mockReturnValueOnce({
      applied: 'Ayu',
      error: undefined,
    });
    const theme = mount({ dialog: 'theme' }, { notify });
    dialogProp('theme', 'onSelect')('Ayu', 'user');
    theme.unmount();

    vi.mocked(applyMcpServerAction).mockResolvedValueOnce({
      message: 'Auth started.',
      changed: false,
    });
    const mcp = mount({ dialog: 'mcp' }, { notify });
    await act(async () => {
      dialogProp('mcp', 'onServerAction')({ name: 'srv' }, 'auth');
    });
    mcp.unmount();

    const arena = mount({ dialog: 'arena', mode: 'start' }, { notify });
    dialogProp('arena', 'notify')('The arena session is already running.');
    arena.unmount();

    expect(notices).toEqual([
      'Theme set to Ayu.',
      'Auth started.',
      'The arena session is already running.',
    ]);
    expect(addItem).not.toHaveBeenCalled();
    expect(recordSlashCommand).not.toHaveBeenCalled();
  });

  it.each([true, undefined])(
    'passes the auth command origin %s to the dialog',
    (openedViaCommand) => {
      mount({ dialog: 'auth', openedViaCommand });
      expect(mocks.state.dialogProps['auth']?.['openedViaCommand']).toBe(
        openedViaCommand,
      );
    },
  );

  it('throws for an unhandled dialog kind', () => {
    const bad = { dialog: 'nope' } as unknown as OpenTuiDialogRequest;
    expect(() => mount(bad)).toThrow(/Unhandled OpenTUI dialog request/);
  });
});

describe('extension catalog shared refresh lifecycle', () => {
  function heldRefresh() {
    let resolve!: () => void;
    let reject!: (error: Error) => void;
    const promise = new Promise<void>((yes, no) => {
      resolve = yes;
      reject = no;
    });
    return { promise, resolve, reject };
  }

  function refreshOwnerHarness() {
    const state = new ExtensionRefreshState();
    const needed = vi.fn();
    const content = vi.fn();
    state.on(AppEvent.ExtensionRefreshNeeded, needed);
    state.on(AppEvent.ExtensionContentChanged, content);
    let cwd = '/owned/refresh-a';
    const refreshCache = vi.fn<() => Promise<void>>();
    const refreshTools = vi.fn(async () => {});
    const manager = { refreshCache, refreshTools };
    const config = {
      ...CONFIG,
      getTargetDir: () => cwd,
      getExtensionManager: () => manager,
      isSafeMode: () => false,
      getActiveExtensions: () => [],
    } as unknown as Config;
    const reloadCommands = vi.fn(async () => {});
    const host = { ...HOST, reloadCommands } as unknown as OpenTuiAppHost;
    const request: OpenTuiDialogRequest = { dialog: 'extensions_manage' };
    const element = () => (
      <OpenTuiDialogMount
        request={request}
        host={host}
        config={config}
        settings={SETTINGS}
        commands={[]}
        extensionRefreshState={state}
        onClose={() => {}}
        notify={() => {}}
        availableTerminalHeight={35}
      />
    );
    const view = render(element());
    const reload = () => {
      const catalog = mocks.state.dialogProps['extensions_manage'][
        'catalog'
      ] as {
        reload: () => Promise<void>;
        isCurrent: () => boolean;
      };
      expect(catalog.isCurrent()).toBe(true);
      return catalog.reload;
    };
    const replace = (kind: 'unmount' | 'cwd') => {
      if (kind === 'unmount') {
        view.unmount();
        return render(element());
      }
      cwd = '/owned/refresh-b';
      view.rerender(element());
      return view;
    };
    return {
      state,
      needed,
      content,
      refreshCache,
      refreshTools,
      reloadCommands,
      view,
      reload,
      replace,
      invalidate: (kind: 'unmount' | 'cwd') => {
        if (kind === 'unmount') view.unmount();
        else {
          cwd = '/owned/refresh-b';
          view.rerender(element());
        }
      },
    };
  }

  it.each(['unmount', 'cwd'] as const)(
    'settles shared refresh after the only reload owner is invalidated by %s',
    async (kind) => {
      const h = refreshOwnerHarness();
      const gate = heldRefresh();
      h.refreshCache.mockImplementationOnce(() => gate.promise);
      let settled!: Promise<unknown>;
      act(() => {
        settled = h
          .reload()()
          .then(
            () => null,
            (error: unknown) => error,
          );
      });
      expect(h.refreshCache).toHaveBeenCalledTimes(1);
      expect(h.state.isReloadInProgress()).toBe(true);
      act(() => h.invalidate(kind));
      await act(async () => {
        gate.resolve();
        await settled;
      });
      expect(await settled).toBeInstanceOf(Error);
      expect(h.reloadCommands).not.toHaveBeenCalled();
      expect(h.state.isReloadInProgress()).toBe(false);
      expect(h.state.needsExtensionRefresh()).toBe(true);
      expect(h.needed).toHaveBeenCalled();
      h.state.clearExtensionsChanged();
      expect(h.state.markExtensionContentChanged('later actual content')).toBe(
        true,
      );
      expect(h.content).toHaveBeenCalledWith('later actual content');
    },
  );

  it.each(['unmount', 'cwd'] as const)(
    'does not let old owner late failure settle the successor reload after %s',
    async (kind) => {
      const h = refreshOwnerHarness();
      const a = heldRefresh();
      const b = heldRefresh();
      h.refreshCache
        .mockImplementationOnce(() => a.promise)
        .mockImplementationOnce(() => b.promise);
      let old!: Promise<unknown>;
      act(() => {
        old = h
          .reload()()
          .then(
            () => null,
            (error: unknown) => error,
          );
      });
      expect(h.state.isReloadInProgress()).toBe(true);
      let successor!: ReturnType<typeof render>;
      act(() => {
        successor = h.replace(kind);
      });
      let next!: Promise<void>;
      act(() => {
        next = h.reload()();
      });
      expect(h.refreshCache).toHaveBeenCalledTimes(2);
      expect(h.state.isReloadInProgress()).toBe(true);
      const neededBeforeOldFailure = h.needed.mock.calls.length;
      await act(async () => {
        a.reject(new Error('old refresh failure'));
        await old;
      });
      expect(await old).toBeInstanceOf(Error);
      expect(h.state.isReloadInProgress()).toBe(true);
      expect(h.needed).toHaveBeenCalledTimes(neededBeforeOldFailure);
      expect(h.reloadCommands).not.toHaveBeenCalled();
      await act(async () => {
        b.resolve();
        await next;
      });
      expect(h.state.isReloadInProgress()).toBe(false);
      expect(h.reloadCommands).toHaveBeenCalledTimes(1);
      expect(h.state.needsExtensionRefresh()).toBe(false);
      expect(h.state.markExtensionsChanged('new owner change')).toBe(true);
      expect(h.needed).toHaveBeenCalledTimes(neededBeforeOldFailure + 1);
      expect(h.needed).toHaveBeenLastCalledWith('new owner change');
      successor.unmount();
    },
  );
});
