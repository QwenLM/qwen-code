// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { MutableRefObject } from 'react';
import { act, renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { CommandInfo } from '../../adapters/types';
import type { EditorHandle } from '../../hooks/useComposerCore';
import type { CommandPaletteContextProps } from './command-palette-items';
import {
  mergeSidebarCommandPalette,
  navInfo,
  runPaletteSlashCommand,
  useAppCommandPalette,
  useSidebarPalette,
  type SidebarPaletteBridge,
  type UseAppCommandPaletteArgs,
} from './command-palette-app-wiring';
import {
  continueGuardedNavigation,
  registerUnsavedNavigationGuard,
} from '../../unsaved-navigation-guard';

const insertCommand: CommandInfo = {
  name: 'review',
  description: 'Run code review',
  source: 'custom-command',
  displayCategory: 'custom',
  argumentHint: '<pr-number>',
};

const executeCommand: CommandInfo = {
  name: 'compress',
  description: 'Compress context',
  source: 'builtin-command',
  displayCategory: 'system',
  autoSubmit: true,
};

function makeEditor() {
  return {
    submit: vi.fn(),
    setText: vi.fn(),
    focus: vi.fn(),
  };
}

function makeRunDeps(
  overrides: Partial<Parameters<typeof runPaletteSlashCommand>[2]> = {},
) {
  const editor = makeEditor();
  return {
    editor,
    deps: {
      editorRef: {
        current: editor as unknown as EditorHandle,
      } as MutableRefObject<EditorHandle | null>,
      guardLeave: vi.fn((action: () => void) => action()),
      closePanel: vi.fn(),
      showChat: vi.fn(),
      closeMobileDrawer: vi.fn(),
      expandMobileComposerIfCollapsed: vi.fn(),
      ...overrides,
    },
  };
}

function makeAppPalette(
  overrides: Partial<CommandPaletteContextProps> = {},
): CommandPaletteContextProps {
  return {
    workspaceSettings: [],
    settingsAvailable: true,
    projectFeaturesAvailable: true,
    workspaceSettingsWritable: true,
    hasLiveSetup: false,
    hasModelManagement: false,
    commands: [insertCommand, executeCommand],
    onOpenSettingTarget: vi.fn(),
    onRunCommand: vi.fn(),
    onNewSession: vi.fn(() => true),
    onOpenTokenUsage: vi.fn(),
    shortcutDisabled: false,
    ...overrides,
  };
}

function makeBridge(
  overrides: Partial<SidebarPaletteBridge> = {},
): SidebarPaletteBridge {
  return {
    onNewSession: vi.fn(() => true),
    onOpenSettings: vi.fn(),
    onOpenPlugins: vi.fn(),
    onOpenScheduledTasks: vi.fn(),
    onOpenEventInbox: vi.fn(),
    onOpenSessions: vi.fn(),
    onOpenWorkspacesOverview: vi.fn(),
    onOpenPrWatches: vi.fn(),
    onOpenGoals: vi.fn(),
    onOpenWorkflows: vi.fn(),
    onOpenArtifacts: vi.fn(),
    onOpenDaemonStatus: vi.fn(),
    ...overrides,
  };
}

function makeAppPaletteArgs(
  overrides: Partial<UseAppCommandPaletteArgs> = {},
): UseAppCommandPaletteArgs {
  const { deps } = makeRunDeps();
  return {
    ...deps,
    workspaceSettings: [],
    settingsAvailable: true,
    settingsPresentation: undefined,
    workspaceSettingsWritable: true,
    hasLiveSetup: false,
    hasModelManagement: false,
    commands: [insertCommand, executeCommand],
    onOpenSettingTarget: vi.fn(),
    projectFeaturesAvailable: true,
    setPluginInitialTab: vi.fn(),
    setPluginWorkspaceCwd: vi.fn(),
    setPluginNavigationRequest: vi.fn(),
    openPanel: vi.fn(),
    onOpenTokenUsage: vi.fn(),
    onOpenContextUsage: vi.fn(),
    onSelectWorkspace: vi.fn(),
    selectedWorkspaceCwd: '/repo-a',
    shortcutDisabled: false,
    ...overrides,
  };
}

describe('runPaletteSlashCommand', () => {
  it('closes panels and inserts a trailing-space command in insert mode', () => {
    vi.useFakeTimers();
    try {
      const { editor, deps } = makeRunDeps();
      runPaletteSlashCommand(insertCommand, 'insert', deps);

      expect(deps.closePanel).toHaveBeenCalledOnce();
      expect(deps.showChat).toHaveBeenCalledOnce();
      expect(deps.closeMobileDrawer).toHaveBeenCalledOnce();
      expect(deps.expandMobileComposerIfCollapsed).toHaveBeenCalledOnce();
      expect(editor.setText).not.toHaveBeenCalled();
      expect(editor.submit).not.toHaveBeenCalled();

      vi.runAllTimers();
      expect(editor.setText).toHaveBeenCalledExactlyOnceWith('/review ', {
        prepend: true,
        exitShellMode: true,
      });
      expect(editor.submit).not.toHaveBeenCalled();
      expect(editor.focus).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it('submits a self-contained command immediately in execute mode', () => {
    vi.useFakeTimers();
    try {
      const { editor, deps } = makeRunDeps();
      runPaletteSlashCommand(executeCommand, 'execute', deps);

      expect(deps.closePanel).toHaveBeenCalledOnce();
      expect(deps.showChat).toHaveBeenCalledOnce();
      expect(deps.closeMobileDrawer).toHaveBeenCalledOnce();
      expect(deps.expandMobileComposerIfCollapsed).toHaveBeenCalledOnce();

      vi.runAllTimers();
      expect(editor.submit).toHaveBeenCalledExactlyOnceWith({
        text: '/compress',
        forceSlash: true,
        preserveDraft: true,
      });
      expect(editor.setText).not.toHaveBeenCalled();
      expect(editor.focus).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });
  it('defers every palette command side effect until the leave guard allows it', () => {
    vi.useFakeTimers();
    try {
      const { editor, deps } = makeRunDeps();
      const guardLeave = deps.guardLeave as ReturnType<typeof vi.fn>;
      guardLeave.mockImplementation(() => {});
      runPaletteSlashCommand(insertCommand, 'insert', deps);
      expect(guardLeave).toHaveBeenCalledOnce();
      expect(deps.closePanel).not.toHaveBeenCalled();
      expect(deps.showChat).not.toHaveBeenCalled();
      expect(deps.closeMobileDrawer).not.toHaveBeenCalled();
      expect(deps.expandMobileComposerIfCollapsed).not.toHaveBeenCalled();
      vi.runAllTimers();
      expect(editor.setText).not.toHaveBeenCalled();
      expect(editor.focus).not.toHaveBeenCalled();
      guardLeave.mock.calls[0]![0]();
      expect(deps.closePanel).toHaveBeenCalledOnce();
      expect(deps.showChat).toHaveBeenCalledOnce();
      vi.runAllTimers();
      expect(editor.setText).toHaveBeenCalledExactlyOnceWith('/review ', {
        prepend: true,
        exitShellMode: true,
      });
      expect(editor.focus).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('mergeSidebarCommandPalette', () => {
  it('returns undefined when there is no app palette', () => {
    expect(mergeSidebarCommandPalette(undefined, makeBridge())).toBeUndefined();
  });

  it('prefers app callbacks, fills missing ones from the sidebar, and defaults project features to enabled', () => {
    const appNewSession = vi.fn(() => true);
    const appOpenSettings = vi.fn();
    const appOpenPlugins = vi.fn();
    const sidebar = makeBridge();
    const merged = mergeSidebarCommandPalette(
      makeAppPalette({
        projectFeaturesAvailable: undefined,
        onNewSession: appNewSession,
        onOpenSettings: appOpenSettings,
        onOpenPlugins: appOpenPlugins,
      }),
      sidebar,
    );

    expect(merged?.onNewSession).toBe(appNewSession);
    expect(merged?.onOpenSettings).toBe(appOpenSettings);
    expect(merged?.onOpenPlugins).toBe(appOpenPlugins);
    expect(merged?.onOpenDaemonStatus).toBe(sidebar.onOpenDaemonStatus);
    expect(merged?.onOpenEventInbox).toBe(sidebar.onOpenEventInbox);
    expect(merged?.onOpenWorkspacesOverview).toBe(
      sidebar.onOpenWorkspacesOverview,
    );
    expect(merged?.onOpenSessions).toBe(sidebar.onOpenSessions);
  });

  it('suppresses sidebar settings actions when either settings gate is closed', () => {
    const appOpenSettings = vi.fn();
    const sidebar = makeBridge();
    expect(
      mergeSidebarCommandPalette(
        makeAppPalette({ onOpenSettings: appOpenSettings }),
        makeBridge({ canOpenSettings: false }),
      )?.onOpenSettings,
    ).toBe(appOpenSettings);
    expect(
      mergeSidebarCommandPalette(
        makeAppPalette(),
        makeBridge({ canOpenSettings: false }),
      )?.onOpenSettings,
    ).toBeUndefined();
    expect(
      mergeSidebarCommandPalette(
        makeAppPalette({ settingsAvailable: false }),
        sidebar,
      )?.onOpenSettings,
    ).toBeUndefined();
  });

  it('gates sidebar callbacks by the host-visible primary nav and footer sets', () => {
    const allowed = mergeSidebarCommandPalette(
      makeAppPalette(),
      makeBridge({
        paletteNav: navInfo(
          true,
          new Set([
            'plugins',
            'scheduledTasks',
            'eventInbox',
            'prWatches',
            'goals',
            'workflows',
            'artifacts',
          ]),
          new Set([
            'settings',
            'sessionsOverview',
            'workspacesOverview',
            'daemonStatus',
          ]),
        ),
      }),
    )!;
    expect(allowed.onOpenPlugins).toBeDefined();
    expect(allowed.onOpenScheduledTasks).toBeDefined();
    expect(allowed.onOpenEventInbox).toBeDefined();
    expect(allowed.onOpenPrWatches).toBeDefined();
    expect(allowed.onOpenGoals).toBeDefined();
    expect(allowed.onOpenWorkflows).toBeDefined();
    expect(allowed.onOpenArtifacts).toBeDefined();
    expect(allowed.onOpenSessions).toBeDefined();
    expect(allowed.onOpenWorkspacesOverview).toBeDefined();
    expect(allowed.onOpenDaemonStatus).toBeDefined();
    expect(allowed.onOpenSettings).toBeDefined();

    const restricted = mergeSidebarCommandPalette(
      makeAppPalette(),
      makeBridge({
        paletteNav: navInfo(true, new Set(['plugins']), new Set(['settings'])),
      }),
    )!;
    expect(restricted.onOpenPlugins).toBeDefined();
    expect(restricted.onOpenSettings).toBeDefined();
    for (const key of [
      'onOpenScheduledTasks',
      'onOpenEventInbox',
      'onOpenPrWatches',
      'onOpenGoals',
      'onOpenWorkflows',
      'onOpenArtifacts',
      'onOpenSessions',
      'onOpenWorkspacesOverview',
      'onOpenDaemonStatus',
    ] as const) {
      expect(restricted[key]).toBeUndefined();
    }

    const noSettingsFooter = mergeSidebarCommandPalette(
      makeAppPalette(),
      makeBridge({ paletteNav: navInfo(true, new Set(), new Set()) }),
    )!;
    expect(noSettingsFooter.onOpenSettings).toBeUndefined();
  });

  it('gates the app skills action with the resolved plugins action', () => {
    const onOpenSkills = vi.fn();
    const allowed = mergeSidebarCommandPalette(
      makeAppPalette({ onOpenSkills }),
      makeBridge({
        paletteNav: navInfo(true, new Set(['plugins']), new Set(['settings'])),
      }),
    )!;
    expect(allowed.onOpenSkills).toBe(onOpenSkills);

    const hidden = mergeSidebarCommandPalette(
      makeAppPalette({ onOpenSkills }),
      makeBridge({
        paletteNav: navInfo(true, new Set(['newTask']), new Set(['settings'])),
      }),
    )!;
    expect(hidden.onOpenPlugins).toBeUndefined();
    expect(hidden.onOpenSkills).toBeUndefined();

    const appPlugins = vi.fn();
    const appOverride = mergeSidebarCommandPalette(
      makeAppPalette({ onOpenSkills, onOpenPlugins: appPlugins }),
      makeBridge({
        paletteNav: navInfo(true, new Set(['newTask']), new Set(['settings'])),
      }),
    )!;
    expect(appOverride.onOpenPlugins).toBe(appPlugins);
    expect(appOverride.onOpenSkills).toBe(onOpenSkills);
  });

  it('gates project-scoped sidebar callbacks behind project features and session overview state', () => {
    const sidebar = makeBridge();
    const projectOff = mergeSidebarCommandPalette(
      makeAppPalette({ projectFeaturesAvailable: false }),
      sidebar,
    )!;
    expect(projectOff.onOpenPlugins).toBeUndefined();
    expect(projectOff.onOpenScheduledTasks).toBeUndefined();
    expect(projectOff.onOpenSessions).toBeUndefined();
    expect(projectOff.onOpenPrWatches).toBeUndefined();
    expect(projectOff.onOpenGoals).toBeUndefined();
    expect(projectOff.onOpenWorkflows).toBeUndefined();
    expect(projectOff.onOpenArtifacts).toBeUndefined();
    expect(projectOff.onOpenSettings).toBe(sidebar.onOpenSettings);
    expect(projectOff.onOpenEventInbox).toBeUndefined();
    expect(projectOff.onOpenWorkspacesOverview).toBe(
      sidebar.onOpenWorkspacesOverview,
    );
    expect(projectOff.onOpenDaemonStatus).toBe(sidebar.onOpenDaemonStatus);

    const sidebarOverrideOnBridge = makeBridge({
      projectFeaturesEnabled: true,
    });
    const sidebarOverrideOn = mergeSidebarCommandPalette(
      makeAppPalette({ projectFeaturesAvailable: false }),
      sidebarOverrideOnBridge,
    )!;
    expect(sidebarOverrideOn.onOpenPlugins).toBe(
      sidebarOverrideOnBridge.onOpenPlugins,
    );
    expect(sidebarOverrideOn.onOpenScheduledTasks).toBe(
      sidebarOverrideOnBridge.onOpenScheduledTasks,
    );

    const sidebarOverrideOff = mergeSidebarCommandPalette(
      makeAppPalette({ projectFeaturesAvailable: true }),
      makeBridge({ projectFeaturesEnabled: false }),
    )!;
    expect(sidebarOverrideOff.onOpenPlugins).toBeUndefined();
    expect(sidebarOverrideOff.onOpenScheduledTasks).toBeUndefined();
    expect(sidebarOverrideOff.onOpenPrWatches).toBeUndefined();

    const noOverviewBridge = makeBridge({ canOpenSessionsOverview: false });
    const noOverview = mergeSidebarCommandPalette(
      makeAppPalette(),
      noOverviewBridge,
    )!;
    expect(noOverview.onOpenSessions).toBeUndefined();
    expect(noOverview.onOpenPlugins).toBe(noOverviewBridge.onOpenPlugins);
  });

  it('preserves app workspace wiring even when the app explicitly provides an undefined current workspace', () => {
    const appSelect = vi.fn();
    const sidebar = makeBridge({
      onSelectWorkspace: vi.fn(),
      selectedWorkspaceCwd: '/sidebar-current',
    });
    const appPalette = makeAppPalette({ onSelectWorkspace: appSelect });
    appPalette.selectedWorkspaceCwd = undefined;

    const merged = mergeSidebarCommandPalette(appPalette, sidebar)!;
    expect(merged.onSelectWorkspace).toBe(appSelect);
    expect(merged.selectedWorkspaceCwd).toBeUndefined();

    const fallback = mergeSidebarCommandPalette(makeAppPalette(), sidebar)!;
    expect(fallback.onSelectWorkspace).toBe(sidebar.onSelectWorkspace);
    expect(fallback.selectedWorkspaceCwd).toBe('/sidebar-current');
  });
});

describe('useAppCommandPalette', () => {
  it('gates skills behind project features, delegates skills open, and passes context through', () => {
    const args = makeAppPaletteArgs({ shortcutDisabled: true });
    const { result, rerender } = renderHook(
      (props: UseAppCommandPaletteArgs) => useAppCommandPalette(props),
      { initialProps: args },
    );

    expect(result.current.shortcutDisabled).toBe(true);
    expect(result.current.commands).toEqual([insertCommand, executeCommand]);
    expect(result.current.onSelectWorkspace).toBe(args.onSelectWorkspace);
    expect(result.current.selectedWorkspaceCwd).toBe('/repo-a');
    expect(result.current.onOpenSkills).toBeTypeOf('function');
    act(() => result.current.onOpenSkills?.());
    expect(args.setPluginInitialTab).toHaveBeenCalledExactlyOnceWith('skills');
    expect(args.setPluginNavigationRequest).toHaveBeenCalledOnce();
    expect(args.closeMobileDrawer).toHaveBeenCalledOnce();
    expect(args.openPanel).toHaveBeenCalledExactlyOnceWith('plugins');

    rerender({ ...args, projectFeaturesAvailable: false });
    expect(result.current.onOpenSkills).toBeUndefined();
  });

  it('defers skills opening side effects until the leave guard allows it', () => {
    const guardLeave = vi.fn<(action: () => void) => void>();
    const args = makeAppPaletteArgs({ guardLeave });
    const { result } = renderHook(() => useAppCommandPalette(args));
    act(() => result.current.onOpenSkills?.());
    expect(guardLeave).toHaveBeenCalledOnce();
    expect(args.setPluginInitialTab).not.toHaveBeenCalled();
    expect(args.closeMobileDrawer).not.toHaveBeenCalled();
    expect(args.openPanel).not.toHaveBeenCalled();
    guardLeave.mock.calls[0]![0]();
    expect(args.setPluginInitialTab).toHaveBeenCalledExactlyOnceWith('skills');
    expect(args.closeMobileDrawer).toHaveBeenCalledOnce();
    expect(args.openPanel).toHaveBeenCalledExactlyOnceWith('plugins');
  });
  it('defers opening skills while an unsaved navigation guard is active', () => {
    const args = makeAppPaletteArgs();
    const { result } = renderHook(() => useAppCommandPalette(args));
    const guarded: Array<() => void> = [];
    const unregister = registerUnsavedNavigationGuard((proceed) => {
      guarded.push(proceed);
    });
    try {
      act(() => result.current.onOpenSkills?.());
      expect(args.setPluginInitialTab).not.toHaveBeenCalled();
      expect(args.setPluginNavigationRequest).not.toHaveBeenCalled();
      expect(args.openPanel).not.toHaveBeenCalled();
      expect(guarded).toHaveLength(1);
      act(() => continueGuardedNavigation(guarded[0]!));
      expect(args.setPluginInitialTab).toHaveBeenCalledExactlyOnceWith(
        'skills',
      );
      expect(args.setPluginNavigationRequest).toHaveBeenCalledOnce();
      expect(args.openPanel).toHaveBeenCalledExactlyOnceWith('plugins');
    } finally {
      unregister();
    }
  });
  it('runs palette commands through the shared editor and closes panels', () => {
    vi.useFakeTimers();
    try {
      const args = makeAppPaletteArgs();
      const { result } = renderHook(() => useAppCommandPalette(args));

      act(() => {
        result.current.onRunCommand?.(insertCommand, 'insert');
      });
      expect(args.closePanel).toHaveBeenCalledOnce();
      expect(args.showChat).toHaveBeenCalledOnce();
      expect(args.closeMobileDrawer).toHaveBeenCalledOnce();
      expect(args.expandMobileComposerIfCollapsed).toHaveBeenCalledOnce();

      vi.runAllTimers();
      const editor = args.editorRef.current as unknown as ReturnType<
        typeof makeEditor
      >;
      expect(editor.setText).toHaveBeenCalledExactlyOnceWith('/review ', {
        prepend: true,
        exitShellMode: true,
      });
      expect(editor.submit).not.toHaveBeenCalled();
      expect(editor.focus).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('useSidebarPalette', () => {
  it('opens on Cmd/Ctrl+K with the active trigger, clears query and restores focus on close, and honors shortcutDisabled', async () => {
    const rafSpy = vi
      .spyOn(window, 'requestAnimationFrame')
      .mockImplementation((cb) => {
        cb(0);
        return 1;
      });
    const trigger = document.createElement('button');
    trigger.textContent = 'Trigger';
    const other = document.createElement('button');
    other.textContent = 'Other';
    document.body.append(trigger, other);
    const searchTriggerRef: MutableRefObject<HTMLElement | null> = {
      current: null,
    };
    const setSearchOpen = vi.fn();
    const onSearchQueryChange = vi.fn();
    const sidebar = makeBridge();
    const appPalette = makeAppPalette();

    try {
      trigger.focus();
      const { result, rerender, unmount } = renderHook(
        ({
          searchOpen,
          app,
        }: {
          searchOpen: boolean;
          app: CommandPaletteContextProps;
        }) =>
          useSidebarPalette(
            app,
            true,
            searchOpen,
            setSearchOpen,
            searchTriggerRef,
            onSearchQueryChange,
            sidebar,
          ),
        {
          initialProps: {
            searchOpen: false,
            app: appPalette,
          },
        },
      );

      expect(result.current?.onOpenSettings).toBe(sidebar.onOpenSettings);
      expect(result.current?.onOpenDaemonStatus).toBe(
        sidebar.onOpenDaemonStatus,
      );
      const initialMerged = result.current;
      rerender({ searchOpen: false, app: appPalette });
      expect(result.current).toBe(initialMerged);

      await act(async () => {
        window.dispatchEvent(
          new KeyboardEvent('keydown', {
            key: 'k',
            code: 'KeyK',
            ctrlKey: true,
            bubbles: true,
            cancelable: true,
          }),
        );
      });
      expect(setSearchOpen).toHaveBeenCalledExactlyOnceWith(true);
      expect(searchTriggerRef.current).toBe(trigger);

      other.focus();
      expect(document.activeElement).toBe(other);
      setSearchOpen.mockClear();
      onSearchQueryChange.mockClear();
      rerender({ searchOpen: true, app: appPalette });
      await act(async () => {
        window.dispatchEvent(
          new KeyboardEvent('keydown', {
            key: 'k',
            code: 'KeyK',
            metaKey: true,
            bubbles: true,
            cancelable: true,
          }),
        );
      });
      expect(setSearchOpen).toHaveBeenCalledExactlyOnceWith(false);
      expect(onSearchQueryChange).toHaveBeenCalledExactlyOnceWith('');
      expect(document.activeElement).toBe(trigger);

      setSearchOpen.mockClear();
      onSearchQueryChange.mockClear();
      rerender({
        searchOpen: false,
        app: { ...appPalette, shortcutDisabled: true },
      });
      trigger.focus();
      await act(async () => {
        window.dispatchEvent(
          new KeyboardEvent('keydown', {
            key: 'k',
            code: 'KeyK',
            ctrlKey: true,
            bubbles: true,
            cancelable: true,
          }),
        );
      });
      expect(setSearchOpen).not.toHaveBeenCalled();

      unmount();
    } finally {
      rafSpy.mockRestore();
      trigger.remove();
      other.remove();
    }
  });
});
