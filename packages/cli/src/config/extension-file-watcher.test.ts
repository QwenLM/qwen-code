/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as path from 'node:path';
import type { Config, ExtensionMutationEvent } from '@qwen-code/qwen-code-core';
import { ExtensionFileWatcher } from './extension-file-watcher.js';
import { ExtensionRefreshState } from './extension-refresh-state.js';

type EventHandler = (...args: unknown[]) => void;

interface MockWatcherEntry {
  target: string | string[];
  options: Record<string, unknown>;
  handlers: Record<string, EventHandler>;
  instance: {
    on: ReturnType<typeof vi.fn>;
    close: ReturnType<typeof vi.fn>;
  };
}

const { mockWatchers, mockWatch, mockExistsSync, mockReadFileSync } =
  vi.hoisted(() => {
    const mockWatchers: MockWatcherEntry[] = [];
    const mockExistsSync = vi.fn().mockReturnValue(true);
    const mockReadFileSync = vi.fn().mockReturnValue('{"generation":1}');
    const mockWatch = vi
      .fn()
      .mockImplementation(
        (target: string | string[], options: Record<string, unknown>) => {
          const handlers: Record<string, EventHandler> = {};
          const instance = {
            on: vi
              .fn()
              .mockImplementation((event: string, handler: EventHandler) => {
                handlers[event] = handler;
                return instance;
              }),
            close: vi.fn().mockResolvedValue(undefined),
          };
          mockWatchers.push({ target, options, handlers, instance });
          return instance;
        },
      );
    return { mockWatchers, mockWatch, mockExistsSync, mockReadFileSync };
  });

vi.mock('chokidar', () => ({
  watch: mockWatch,
}));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    existsSync: mockExistsSync,
    readFileSync: mockReadFileSync,
  };
});

function configWithExtensions(extensions: unknown[]): Config {
  return {
    getExtensions: () => extensions,
    getActiveExtensions: () => extensions,
    getExtensionManager: () => ({
      addMutationListener: vi.fn(() => vi.fn()),
    }),
  } as unknown as Config;
}

function createRefreshState(): ExtensionRefreshState {
  return {
    markExtensionContentChanged: vi.fn(),
    markExtensionsChanged: vi.fn().mockReturnValue(true),
    needsExtensionRefresh: vi.fn().mockReturnValue(false),
    isSuppressed: vi.fn().mockReturnValue(false),
    beginSuppression: vi.fn((onSettle?: () => void) => () => onSettle?.()),
  } as unknown as ExtensionRefreshState;
}

function fireAllEvent(
  watcherIndex: number,
  event: string,
  changedPath: string,
) {
  mockWatchers[watcherIndex].handlers['all']?.(event, changedPath);
}

describe('ExtensionFileWatcher', () => {
  const extensionsDir = path.resolve('/home/user/.qwen/extensions');

  beforeEach(() => {
    vi.clearAllMocks();
    mockWatchers.length = 0;
    mockExistsSync.mockReturnValue(true);
    mockReadFileSync.mockReturnValue('{"generation":1}');
  });

  it('watches the extensions directory and linked extension sources', () => {
    const linkedSource = path.resolve('relative-linked-extension');
    const refreshState = createRefreshState();
    const watcher = new ExtensionFileWatcher(
      configWithExtensions([
        {
          path: linkedSource,
          config: {},
          installMetadata: {
            type: 'link',
            source: 'relative-linked-extension',
          },
          contextFiles: [],
        },
      ]),
      extensionsDir,
      refreshState,
    );

    watcher.startWatching();

    expect(mockWatch).toHaveBeenCalledOnce();
    expect(mockWatchers[0].target).toEqual([
      extensionsDir,
      path.join(path.dirname(extensionsDir), 'extension-store', 'state.json'),
      linkedSource,
    ]);
    expect(mockWatchers[0].options).toEqual(
      expect.objectContaining({
        ignoreInitial: true,
        followSymlinks: false,
      }),
    );
  });

  it('marks refresh needed for manual extension add and remove events', () => {
    const refreshState = createRefreshState();
    const watcher = new ExtensionFileWatcher(
      configWithExtensions([]),
      extensionsDir,
      refreshState,
    );
    watcher.startWatching();

    fireAllEvent(0, 'addDir', `${extensionsDir}/new-extension`);
    fireAllEvent(0, 'unlinkDir', `${extensionsDir}/old-extension`);

    expect(refreshState.markExtensionsChanged).toHaveBeenCalledTimes(2);
  });

  it('marks refresh needed when another process commits a store generation', () => {
    const refreshState = createRefreshState();
    const watcher = new ExtensionFileWatcher(
      configWithExtensions([]),
      extensionsDir,
      refreshState,
    );
    watcher.startWatching();

    fireAllEvent(
      0,
      'change',
      path.join(path.dirname(extensionsDir), 'extension-store', 'state.json'),
    );

    expect(refreshState.markExtensionsChanged).toHaveBeenCalledWith(
      'extension store generation changed',
    );
  });

  it('polls generation every 30 seconds to recover missed file events', () => {
    vi.useFakeTimers();
    const refreshState = createRefreshState();
    const watcher = new ExtensionFileWatcher(
      configWithExtensions([]),
      extensionsDir,
      refreshState,
    );
    try {
      watcher.startWatching();
      mockReadFileSync.mockReturnValue('{"generation":2}');

      vi.advanceTimersByTime(30_000);

      expect(refreshState.markExtensionsChanged).toHaveBeenCalledWith(
        'extension store generation changed',
      );
    } finally {
      watcher.stopWatching();
      vi.useRealTimers();
    }
  });

  it('retries a generation suppressed after an internal mutation', () => {
    vi.useFakeTimers();
    const refreshState = new ExtensionRefreshState();
    let mutationListener: ((event: ExtensionMutationEvent) => void) | undefined;
    const manager = {
      addMutationListener: vi.fn(
        (listener: (event: ExtensionMutationEvent) => void) => {
          mutationListener = listener;
          return vi.fn();
        },
      ),
    };
    const watcher = new ExtensionFileWatcher(
      {
        getExtensions: () => [],
        getActiveExtensions: () => [],
        getExtensionManager: () => manager,
      } as unknown as Config,
      extensionsDir,
      refreshState,
    );
    try {
      watcher.startWatching();
      mutationListener?.({
        id: 1,
        phase: 'start',
        operation: 'installExtension',
      });
      mutationListener?.({
        id: 1,
        phase: 'end',
        operation: 'installExtension',
      });
      mockReadFileSync.mockReturnValue('{"generation":2}');

      fireAllEvent(
        mockWatchers.length - 1,
        'change',
        path.join(path.dirname(extensionsDir), 'extension-store', 'state.json'),
      );
      expect(refreshState.needsExtensionRefresh()).toBe(false);

      vi.advanceTimersByTime(30_000);

      expect(refreshState.needsExtensionRefresh()).toBe(true);
    } finally {
      watcher.stopWatching();
      vi.useRealTimers();
    }
  });

  it('retries a suppressed generation after an active reload completes', () => {
    vi.useFakeTimers();
    const refreshState = new ExtensionRefreshState();
    const watcher = new ExtensionFileWatcher(
      configWithExtensions([]),
      extensionsDir,
      refreshState,
    );
    try {
      watcher.startWatching();
      refreshState.markExtensionsChanged('reload pending');
      refreshState.notifyExtensionsReloadStarted();
      const endSuppression = refreshState.beginSuppression();
      mockReadFileSync.mockReturnValue('{"generation":2}');

      vi.advanceTimersByTime(30_000);
      endSuppression();
      refreshState.clearExtensionsChanged();
      expect(refreshState.needsExtensionRefresh()).toBe(false);

      vi.advanceTimersByTime(30_000);

      expect(refreshState.needsExtensionRefresh()).toBe(true);
    } finally {
      watcher.stopWatching();
      vi.useRealTimers();
    }
  });

  it('establishes baseline on first successful generation read and detects subsequent changes', () => {
    vi.useFakeTimers();
    mockReadFileSync.mockImplementationOnce(() => {
      throw new Error('state unavailable');
    });
    const refreshState = createRefreshState();
    const watcher = new ExtensionFileWatcher(
      configWithExtensions([]),
      extensionsDir,
      refreshState,
    );
    mockReadFileSync.mockReturnValue('{"generation":2}');

    try {
      watcher.startWatching();

      // First successful read establishes baseline (undefined→2), no change.
      expect(refreshState.markExtensionsChanged).not.toHaveBeenCalled();

      // A subsequent real generation change IS detected.
      mockReadFileSync.mockReturnValue('{"generation":3}');
      vi.advanceTimersByTime(30_000);

      expect(refreshState.markExtensionsChanged).toHaveBeenCalledWith(
        'extension store generation changed',
      );
    } finally {
      watcher.stopWatching();
      vi.useRealTimers();
    }
  });

  it('does not fire a change notification when the store writes its first snapshot on a fresh install', () => {
    // Fresh install: state.json does not exist yet, so baseline is undefined.
    mockReadFileSync.mockImplementationOnce(() => {
      const err = new Error('ENOENT') as NodeJS.ErrnoException;
      err.code = 'ENOENT';
      throw err;
    });
    const refreshState = createRefreshState();
    const watcher = new ExtensionFileWatcher(
      configWithExtensions([]),
      extensionsDir,
      refreshState,
    );
    // The extension store initializes and writes generation:0.
    mockReadFileSync.mockReturnValue('{"generation":0}');

    try {
      watcher.startWatching();

      // undefined→0 is baseline establishment, not a change (#7029).
      expect(refreshState.markExtensionsChanged).not.toHaveBeenCalled();
    } finally {
      watcher.stopWatching();
    }
  });

  it('records state-file event generations to avoid duplicate poll refreshes', () => {
    vi.useFakeTimers();
    const refreshState = createRefreshState();
    const watcher = new ExtensionFileWatcher(
      configWithExtensions([]),
      extensionsDir,
      refreshState,
    );
    try {
      watcher.startWatching();
      mockReadFileSync.mockReturnValue('{"generation":2}');
      fireAllEvent(
        0,
        'change',
        path.join(path.dirname(extensionsDir), 'extension-store', 'state.json'),
      );
      vi.advanceTimersByTime(30_000);

      expect(refreshState.markExtensionsChanged).toHaveBeenCalledTimes(1);
    } finally {
      watcher.stopWatching();
      vi.useRealTimers();
    }
  });

  it('preserves the observed generation across internal restarts', () => {
    const refreshState = createRefreshState();
    const watcher = new ExtensionFileWatcher(
      configWithExtensions([]),
      extensionsDir,
      refreshState,
    );
    try {
      watcher.startWatching();
      mockReadFileSync.mockReturnValue('{"generation":2}');

      watcher.restartWatching();

      expect(refreshState.markExtensionsChanged).toHaveBeenCalledWith(
        'extension store generation changed',
      );
    } finally {
      watcher.stopWatching();
    }
  });

  it('marks stale refresh needed for inventory and hook files', () => {
    const refreshState = createRefreshState();
    const watcher = new ExtensionFileWatcher(
      configWithExtensions([
        {
          path: `${extensionsDir}/alpha`,
          config: {},
          installMetadata: undefined,
          contextFiles: [],
        },
      ]),
      extensionsDir,
      refreshState,
    );
    watcher.startWatching();

    fireAllEvent(0, 'change', `${extensionsDir}/alpha/qwen-extension.json`);
    fireAllEvent(0, 'change', `${extensionsDir}/alpha/hooks/hooks.json`);
    fireAllEvent(0, 'change', `${extensionsDir}/extension-enablement.json`);

    expect(refreshState.markExtensionsChanged).toHaveBeenCalledTimes(3);
    expect(refreshState.markExtensionContentChanged).not.toHaveBeenCalled();
  });

  it('does not mark preferences or marketplace metadata as stale', () => {
    const refreshState = createRefreshState();
    const watcher = new ExtensionFileWatcher(
      configWithExtensions([]),
      extensionsDir,
      refreshState,
    );
    watcher.startWatching();

    fireAllEvent(0, 'change', `${extensionsDir}/extension-preferences.json`);
    fireAllEvent(0, 'change', `${extensionsDir}/marketplaces.json`);

    expect(refreshState.markExtensionsChanged).not.toHaveBeenCalled();
    expect(refreshState.markExtensionContentChanged).not.toHaveBeenCalled();
  });

  it('auto-refreshes command, skill, agent, and workflow content changes', () => {
    const refreshState = createRefreshState();
    const watcher = new ExtensionFileWatcher(
      configWithExtensions([]),
      extensionsDir,
      refreshState,
    );
    watcher.startWatching();

    fireAllEvent(0, 'add', `${extensionsDir}/alpha/commands/run.toml`);
    fireAllEvent(0, 'unlink', `${extensionsDir}/alpha/skills/demo/SKILL.md`);
    fireAllEvent(0, 'change', `${extensionsDir}/alpha/agents/reviewer.md`);
    fireAllEvent(0, 'add', `${extensionsDir}/alpha/workflows/audit.js`);

    expect(refreshState.markExtensionContentChanged).toHaveBeenCalledTimes(4);
    expect(refreshState.markExtensionsChanged).not.toHaveBeenCalled();
  });

  it('treats content events as stale when the extension manifest is gone', () => {
    mockExistsSync.mockImplementation(
      (filePath: string) =>
        !filePath.endsWith(path.join('alpha', 'qwen-extension.json')),
    );
    const refreshState = createRefreshState();
    const watcher = new ExtensionFileWatcher(
      configWithExtensions([]),
      extensionsDir,
      refreshState,
    );
    watcher.startWatching();

    fireAllEvent(0, 'unlink', `${extensionsDir}/alpha/commands/run.toml`);

    expect(refreshState.markExtensionsChanged).toHaveBeenCalledOnce();
    expect(refreshState.markExtensionContentChanged).not.toHaveBeenCalled();
  });

  it.each([
    ['omitted', {}, ['QWEN.md', 'AGENTS.md']],
    ['empty array', { contextFileName: [] }, ['QWEN.md', 'AGENTS.md']],
    ['string override', { contextFileName: 'GUIDE.md' }, ['GUIDE.md']],
    ['array override', { contextFileName: ['GUIDE.md'] }, ['GUIDE.md']],
  ])(
    'marks newly added context files as stale (contextFileName: %s)',
    (_label, config, staleFiles) => {
      const extensionPath = path.join(extensionsDir, 'alpha');
      const refreshState = createRefreshState();
      const watcher = new ExtensionFileWatcher(
        configWithExtensions([
          { path: extensionPath, config, contextFiles: [] },
        ]),
        extensionsDir,
        refreshState,
      );
      try {
        watcher.startWatching();

        for (const name of ['QWEN.md', 'AGENTS.md', 'GUIDE.md']) {
          vi.mocked(refreshState.markExtensionsChanged).mockClear();
          fireAllEvent(0, 'add', path.join(extensionPath, name));
          expect(refreshState.markExtensionsChanged).toHaveBeenCalledTimes(
            staleFiles.includes(name) ? 1 : 0,
          );
        }
        expect(refreshState.markExtensionContentChanged).not.toHaveBeenCalled();
      } finally {
        watcher.stopWatching();
      }
    },
  );

  it('marks refresh needed for linked source changes and context files', () => {
    const refreshState = createRefreshState();
    const watcher = new ExtensionFileWatcher(
      configWithExtensions([
        {
          path: '/tmp/linked-extension',
          config: {},
          installMetadata: { type: 'link', source: '/tmp/linked-extension' },
          contextFiles: ['/tmp/linked-extension/GEMINI.md'],
        },
      ]),
      extensionsDir,
      refreshState,
    );
    watcher.startWatching();

    fireAllEvent(0, 'change', '/tmp/linked-extension/qwen-extension.json');
    fireAllEvent(0, 'change', '/tmp/linked-extension/GEMINI.md');
    fireAllEvent(0, 'change', '/tmp/linked-extension/commands/run.toml');

    expect(refreshState.markExtensionsChanged).toHaveBeenCalledTimes(2);
    expect(refreshState.markExtensionContentChanged).toHaveBeenCalledOnce();
  });

  it('marks refresh needed for file-backed hook and LSP config changes', () => {
    const refreshState = createRefreshState();
    const watcher = new ExtensionFileWatcher(
      configWithExtensions([
        {
          path: `${extensionsDir}/alpha`,
          config: {
            hooks: 'config/hooks.json',
            lspServers: '/tmp/alpha-lsp.json',
          },
          installMetadata: undefined,
          contextFiles: [],
        },
      ]),
      extensionsDir,
      refreshState,
    );
    watcher.startWatching();

    fireAllEvent(0, 'change', `${extensionsDir}/alpha/config/hooks.json`);
    fireAllEvent(0, 'change', '/tmp/alpha-lsp.json');

    expect(refreshState.markExtensionsChanged).toHaveBeenCalledTimes(2);
    expect(refreshState.markExtensionContentChanged).not.toHaveBeenCalled();
  });

  it('does not watch inactive linked extension sources or context files', () => {
    const activeSource = path.resolve('/tmp/active-linked-extension');
    const inactiveSource = path.resolve('/tmp/inactive-linked-extension');
    const refreshState = createRefreshState();
    const watcher = new ExtensionFileWatcher(
      {
        getExtensions: () => [
          {
            path: activeSource,
            config: {},
            installMetadata: { type: 'link', source: activeSource },
            contextFiles: [`${activeSource}/QWEN.md`],
          },
          {
            path: inactiveSource,
            config: {},
            installMetadata: { type: 'link', source: inactiveSource },
            contextFiles: [`${inactiveSource}/QWEN.md`],
          },
        ],
        getActiveExtensions: () => [
          {
            path: activeSource,
            config: {},
            installMetadata: { type: 'link', source: activeSource },
            contextFiles: [`${activeSource}/QWEN.md`],
          },
        ],
        getExtensionManager: () => ({
          addMutationListener: vi.fn(() => vi.fn()),
        }),
      } as unknown as Config,
      extensionsDir,
      refreshState,
    );
    watcher.startWatching();

    expect(mockWatchers[0].target).toEqual([
      extensionsDir,
      path.join(path.dirname(extensionsDir), 'extension-store', 'state.json'),
      activeSource,
    ]);

    fireAllEvent(0, 'change', `${inactiveSource}/QWEN.md`);
    fireAllEvent(0, 'change', `${inactiveSource}/commands/run.toml`);

    expect(refreshState.markExtensionsChanged).not.toHaveBeenCalled();
    expect(refreshState.markExtensionContentChanged).not.toHaveBeenCalled();
  });

  it('ignores unrelated files', () => {
    const refreshState = createRefreshState();
    const watcher = new ExtensionFileWatcher(
      configWithExtensions([]),
      extensionsDir,
      refreshState,
    );
    watcher.startWatching();

    fireAllEvent(0, 'change', `${extensionsDir}/alpha/README.md`);
    fireAllEvent(0, 'change', `${extensionsDir}/alpha/node_modules/pkg/x.js`);
    fireAllEvent(0, 'change', `${extensionsDir}/alpha/.DS_Store`);

    expect(refreshState.markExtensionsChanged).not.toHaveBeenCalled();

    const ignored = mockWatchers[0].options['ignored'] as (
      filePath: string,
    ) => boolean;
    expect(ignored('C:/Users/me/.qwen/extensions/alpha/.git/config')).toBe(
      true,
    );
    expect(
      ignored('C:/Users/me/.qwen/extensions/alpha/node_modules/pkg/index.js'),
    ).toBe(true);
  });

  it('bootstraps on the parent when the extensions directory does not exist', () => {
    mockExistsSync.mockReturnValue(false);
    const refreshState = createRefreshState();
    const watcher = new ExtensionFileWatcher(
      configWithExtensions([]),
      extensionsDir,
      refreshState,
    );

    watcher.startWatching();

    expect(mockWatch).toHaveBeenCalledTimes(2);
    expect(mockWatchers[0].target).toEqual([
      path.resolve('/home/user/.qwen/extension-store/state.json'),
    ]);
    expect(mockWatchers[1].target).toBe(path.resolve('/home/user/.qwen'));
    expect(mockWatchers[1].options).toEqual(
      expect.objectContaining({
        ignoreInitial: true,
        followSymlinks: false,
        depth: 0,
      }),
    );
  });

  it('bootstrap ignored predicate keeps the watch root however it is spelled', () => {
    mockExistsSync.mockReturnValue(false);
    const watcher = new ExtensionFileWatcher(
      configWithExtensions([]),
      extensionsDir,
      createRefreshState(),
    );
    watcher.startWatching();

    const root = path.dirname(extensionsDir);
    const ignored = mockWatchers[1].options['ignored'] as (
      filePath: string,
    ) => boolean;
    expect(ignored(root.split(path.sep).join('/'))).toBe(false);
    expect(ignored(`${root}${path.sep}`)).toBe(false);
    expect(ignored(extensionsDir)).toBe(false);
    expect(ignored(path.join(root, 'settings.json'))).toBe(true);
  });

  it('bootstrap watcher restarts when the extensions directory appears', async () => {
    mockExistsSync.mockReturnValue(false);
    const refreshState = createRefreshState();
    const watcher = new ExtensionFileWatcher(
      configWithExtensions([]),
      extensionsDir,
      refreshState,
    );
    watcher.startWatching();
    expect(mockWatchers).toHaveLength(2);

    mockExistsSync.mockReturnValue(true);
    // chokidar's own spelling, which differs from extensionsDir on every host.
    fireAllEvent(
      1,
      'addDir',
      `${path.dirname(extensionsDir)}/extensions${path.sep}`,
    );
    await new Promise<void>((resolve) => queueMicrotask(resolve));

    expect(refreshState.markExtensionsChanged).toHaveBeenCalledWith(
      'extension directory created',
    );
    expect(mockWatchers).toHaveLength(3);
    expect(mockWatchers[2].target).toContain(extensionsDir);
    watcher.stopWatching();
  });

  it('bootstrap watcher ignores a sibling of the extensions directory', async () => {
    mockExistsSync.mockReturnValue(false);
    const refreshState = createRefreshState();
    const watcher = new ExtensionFileWatcher(
      configWithExtensions([]),
      extensionsDir,
      refreshState,
    );
    watcher.startWatching();

    mockExistsSync.mockReturnValue(true);
    fireAllEvent(1, 'addDir', path.join(path.dirname(extensionsDir), 'other'));
    await new Promise<void>((resolve) => queueMicrotask(resolve));

    expect(refreshState.markExtensionsChanged).not.toHaveBeenCalled();
    expect(mockWatchers).toHaveLength(2);
    watcher.stopWatching();
  });

  it('restarts watching after extension manager mutations settle', () => {
    const refreshState = createRefreshState();
    let mutationListener:
      | ((event: {
          id: number;
          phase: 'start' | 'end';
          operation: string;
        }) => void)
      | undefined;
    const manager = {
      addMutationListener: vi.fn(
        (
          listener: (event: {
            id: number;
            phase: 'start' | 'end';
            operation: string;
          }) => void,
        ) => {
          mutationListener = listener;
          return vi.fn();
        },
      ),
    };
    const watcher = new ExtensionFileWatcher(
      {
        getExtensions: () => [],
        getActiveExtensions: () => [],
        getExtensionManager: () => manager,
      } as unknown as Config,
      extensionsDir,
      refreshState,
    );
    watcher.startWatching();

    mutationListener?.({
      id: 1,
      phase: 'start',
      operation: 'installExtension',
    });
    mutationListener?.({
      id: 1,
      phase: 'end',
      operation: 'installExtension',
    });

    expect(mockWatch).toHaveBeenCalledTimes(2);
    expect(mockWatchers[0].instance.close).toHaveBeenCalledOnce();
  });

  it('ignores buffered events from stopped watchers', () => {
    const refreshState = createRefreshState();
    const watcher = new ExtensionFileWatcher(
      configWithExtensions([]),
      extensionsDir,
      refreshState,
    );
    watcher.startWatching();
    const oldWatcherIndex = 0;
    watcher.restartWatching();

    fireAllEvent(oldWatcherIndex, 'addDir', `${extensionsDir}/old-buffered`);

    expect(refreshState.markExtensionsChanged).not.toHaveBeenCalled();
  });

  it('pairs overlapping extension manager mutations by id', () => {
    const refreshState = createRefreshState();
    let mutationListener:
      | ((event: {
          id: number;
          phase: 'start' | 'end';
          operation: string;
        }) => void)
      | undefined;
    const endSuppressions = new Map<number, () => void>();
    vi.mocked(refreshState.beginSuppression).mockImplementation((onSettle) => {
      const endSuppression = vi.fn(() => onSettle?.());
      endSuppressions.set(endSuppressions.size + 1, endSuppression);
      return endSuppression;
    });
    const manager = {
      addMutationListener: vi.fn(
        (
          listener: (event: {
            id: number;
            phase: 'start' | 'end';
            operation: string;
          }) => void,
        ) => {
          mutationListener = listener;
          return vi.fn();
        },
      ),
    };
    const watcher = new ExtensionFileWatcher(
      {
        getExtensions: () => [],
        getActiveExtensions: () => [],
        getExtensionManager: () => manager,
      } as unknown as Config,
      extensionsDir,
      refreshState,
    );
    watcher.startWatching();

    mutationListener?.({ id: 1, phase: 'start', operation: 'enableExtension' });
    mutationListener?.({
      id: 2,
      phase: 'start',
      operation: 'disableExtension',
    });
    mutationListener?.({ id: 1, phase: 'end', operation: 'enableExtension' });
    mutationListener?.({ id: 2, phase: 'end', operation: 'disableExtension' });

    expect(endSuppressions.get(1)).toHaveBeenCalledOnce();
    expect(endSuppressions.get(2)).toHaveBeenCalledOnce();
  });

  it('ends pending mutation suppressions when watching stops', () => {
    const refreshState = createRefreshState();
    const endSuppression = vi.fn();
    vi.mocked(refreshState.beginSuppression).mockReturnValue(endSuppression);
    let mutationListener:
      | ((event: {
          id: number;
          phase: 'start' | 'end';
          operation: string;
        }) => void)
      | undefined;
    const manager = {
      addMutationListener: vi.fn(
        (
          listener: (event: {
            id: number;
            phase: 'start' | 'end';
            operation: string;
          }) => void,
        ) => {
          mutationListener = listener;
          return vi.fn();
        },
      ),
    };
    const watcher = new ExtensionFileWatcher(
      {
        getExtensions: () => [],
        getActiveExtensions: () => [],
        getExtensionManager: () => manager,
      } as unknown as Config,
      extensionsDir,
      refreshState,
    );
    watcher.startWatching();

    mutationListener?.({
      id: 1,
      phase: 'start',
      operation: 'installExtension',
    });
    watcher.stopWatching();

    expect(endSuppression).toHaveBeenCalledOnce();
  });

  it('watches workspace .qwen/extensions.json and marks refresh needed on edits', () => {
    const workspaceDir = path.resolve('/workspace/repo');
    const manifestPath = path.join(workspaceDir, '.qwen', 'extensions.json');
    const refreshState = createRefreshState();
    const watcher = new ExtensionFileWatcher(
      {
        getExtensions: () => [],
        getActiveExtensions: () => [],
        getTargetDir: () => workspaceDir,
        getExtensionManager: () => ({
          addMutationListener: vi.fn(() => vi.fn()),
        }),
      } as unknown as Config,
      extensionsDir,
      refreshState,
    );

    watcher.startWatching();

    expect(mockWatchers[0].target).toContain(manifestPath);
    fireAllEvent(0, 'change', manifestPath);
    expect(refreshState.markExtensionsChanged).toHaveBeenCalledOnce();
  });
});
