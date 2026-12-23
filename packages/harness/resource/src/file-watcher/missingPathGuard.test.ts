/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { EventEmitter } from 'node:events';
import type * as fsSync from 'node:fs';
import * as fsPromises from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FileSystemWatcher, type FileChangeEvent } from './fileWatcher.js';
import { SettingsSourceStore } from '../settings/settingsFileSource.js';

const fsHooks = vi.hoisted(() => ({
  watchImpl: undefined as
    | ((
        path: fsSync.PathLike,
        options: unknown,
        listener?: fsSync.WatchListener<string>,
      ) => fsSync.FSWatcher)
    | undefined,
  watchFileCalls: [] as string[],
  readdirCalls: [] as string[],
  statGate: undefined as
    | ((targetPath: string, next: () => Promise<fsSync.Stats>) => Promise<fsSync.Stats>)
    | undefined,
}));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    watch: (
      target: fsSync.PathLike,
      options: unknown,
      listener?: fsSync.WatchListener<string>,
    ) => {
      if (fsHooks.watchImpl) {
        return fsHooks.watchImpl(target, options, listener);
      }
      return actual.watch(
        target,
        options as fsSync.WatchOptions,
        listener as fsSync.WatchListener<string>,
      );
    },
    watchFile: ((target: fsSync.PathLike, ...rest: unknown[]) => {
      fsHooks.watchFileCalls.push(String(target));
      return (actual.watchFile as (...args: unknown[]) => unknown)(
        target,
        ...rest,
      );
    }) as typeof actual.watchFile,
    readdirSync: ((target: fsSync.PathLike, ...rest: unknown[]) => {
      fsHooks.readdirCalls.push(String(target));
      return (actual.readdirSync as (...args: unknown[]) => unknown)(
        target,
        ...rest,
      );
    }) as typeof actual.readdirSync,
  };
});

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    readdir: ((target: fsSync.PathLike, ...rest: unknown[]) => {
      fsHooks.readdirCalls.push(String(target));
      return (actual.readdir as (...args: unknown[]) => unknown)(
        target,
        ...rest,
      );
    }) as typeof actual.readdir,
    stat: (async (target: fsSync.PathLike, ...rest: unknown[]) => {
      const invoke = () =>
        (actual.stat as (...args: unknown[]) => Promise<fsSync.Stats>)(
          target,
          ...rest,
        );
      if (fsHooks.statGate) {
        return fsHooks.statGate(String(target), invoke);
      }
      return invoke();
    }) as typeof actual.stat,
  };
});

describe('MissingPathGuard workspace I/O isolation', () => {
  let workspaceRoot: string;
  const activeWatchers: FileSystemWatcher[] = [];
  const unhandledRejections: unknown[] = [];
  const onUnhandledRejection = (reason: unknown) => {
    unhandledRejections.push(reason);
  };

  beforeEach(async () => {
    workspaceRoot = await fsPromises.realpath(
      await fsPromises.mkdtemp(join(tmpdir(), 'missing-guard-isolation-')),
    );
    fsHooks.watchImpl = undefined;
    fsHooks.statGate = undefined;
    fsHooks.watchFileCalls.length = 0;
    fsHooks.readdirCalls.length = 0;
    unhandledRejections.length = 0;
    process.on('unhandledRejection', onUnhandledRejection);
  });

  afterEach(async () => {
    process.off('unhandledRejection', onUnhandledRejection);
    fsHooks.watchImpl = undefined;
    fsHooks.statGate = undefined;
    while (activeWatchers.length > 0) {
      await activeWatchers.pop()?.stop();
    }
    vi.restoreAllMocks();
    await fsPromises.rm(workspaceRoot, { recursive: true, force: true });
    expect(unhandledRejections).toEqual([]);
  });

  it('never scans or watchFile-polls sibling workspace files when .qoder is missing under polling mode', async () => {
    // Populate flat workspace root with 120 business source files and no .qoder directory.
    await Promise.all(
      Array.from({ length: 120 }, (_, i) =>
        fsPromises.writeFile(
          join(workspaceRoot, `Service${String(i).padStart(3, '0')}.java`),
          `class Service${i} {}\n`,
        ),
      ),
    );
    fsHooks.watchFileCalls.length = 0;
    fsHooks.readdirCalls.length = 0;

    const watcher = new FileSystemWatcher({
      usePolling: true,
      pollingIntervalMs: 30,
      debounceMs: 10,
      awaitWriteFinish: false,
    });
    activeWatchers.push(watcher);

    const events: FileChangeEvent[] = [];
    const targets = [
      join(workspaceRoot, '.qoder', 'skills'),
      join(workspaceRoot, '.qoder', 'commands'),
      join(workspaceRoot, '.qoder', 'agents'),
      join(workspaceRoot, '.qoder', 'output-styles'),
      join(workspaceRoot, '.qoder', 'settings.json'),
      join(workspaceRoot, '.qoder', 'settings.local.json'),
    ];
    for (const target of targets) {
      watcher.watch(
        { path: target, logicalRoot: workspaceRoot, depth: 2 },
        (event) => {
          events.push(event);
        },
      );
    }

    await watcher.start();
    await new Promise((resolve) => setTimeout(resolve, 140));

    // None of the 120 sibling .java files or the workspace root may be watchFile-polled or readdir-enumerated.
    expect(
      fsHooks.watchFileCalls.filter((p) => p.endsWith('.java')),
    ).toEqual([]);
    expect(fsHooks.readdirCalls).not.toContain(workspaceRoot);

    // Creating .qoder/settings.json promotes cleanly and emits 'add'.
    const settingsPath = join(workspaceRoot, '.qoder', 'settings.json');
    await fsPromises.mkdir(join(workspaceRoot, '.qoder'));
    await fsPromises.writeFile(settingsPath, '{"theme":"dark"}');

    await vi.waitFor(
      () =>
        expect(events).toContainEqual({
          path: settingsPath,
          operation: 'add',
        }),
      { timeout: 3000 },
    );

    // Sibling .java files are still completely untouched after promotion.
    expect(
      fsHooks.watchFileCalls.filter((p) => p.endsWith('.java')),
    ).toEqual([]);
  });

  it('catches async UNC fs.watch UNKNOWN errors without unhandledRejection and enforces single-flight probing', async () => {
    const nativeHandles: Array<EventEmitter & { close: ReturnType<typeof vi.fn> }> = [];
    fsHooks.watchImpl = () => {
      const handle = Object.assign(new EventEmitter(), {
        close: vi.fn(),
      });
      nativeHandles.push(handle);
      queueMicrotask(() => {
        handle.emit(
          'error',
          Object.assign(new Error('UNKNOWN: unknown error, watch'), {
            code: 'UNKNOWN',
          }),
        );
      });
      return handle as unknown as fsSync.FSWatcher;
    };

    const missingConfigDir = join(workspaceRoot, '.qoder');
    let activeProbes = 0;
    let maxConcurrentProbes = 0;
    let probeCount = 0;
    let releaseBlockedProbe: (() => void) | undefined;

    fsHooks.statGate = async (targetPath, next) => {
      if (targetPath === missingConfigDir) {
        probeCount++;
        activeProbes++;
        maxConcurrentProbes = Math.max(maxConcurrentProbes, activeProbes);
        try {
          if (probeCount === 2) {
            await new Promise<void>((resolve) => {
              releaseBlockedProbe = resolve;
            });
          }
          return await next();
        } finally {
          activeProbes--;
        }
      }
      return next();
    };

    const watcher = new FileSystemWatcher({
      usePolling: false,
      pollingIntervalMs: 25,
      debounceMs: 10,
      awaitWriteFinish: false,
    });
    activeWatchers.push(watcher);

    const settingsPath = join(missingConfigDir, 'settings.json');
    const localSettingsPath = join(missingConfigDir, 'settings.local.json');
    const events: FileChangeEvent[] = [];
    watcher.watch({ path: settingsPath, logicalRoot: workspaceRoot }, (e) => {
      events.push(e);
    });
    watcher.watch(
      { path: localSettingsPath, logicalRoot: workspaceRoot },
      (e) => {
        events.push(e);
      },
    );

    await watcher.start();
    // Wait until the downgraded single-path probe hits the slow gate on probe #2.
    await vi.waitFor(() => expect(releaseBlockedProbe).toBeTypeOf('function'), {
      timeout: 3000,
    });

    // Even after multiple polling intervals pass while probe #2 is slow, no second probe overlaps it.
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(activeProbes).toBe(1);
    expect(maxConcurrentProbes).toBe(1);
    expect(unhandledRejections).toEqual([]);

    releaseBlockedProbe!();

    // Now create .qoder and settings.json; downgraded probe promotes and delivers creation.
    await fsPromises.mkdir(missingConfigDir);
    await fsPromises.writeFile(settingsPath, '{"ok":true}');
    await vi.waitFor(
      () =>
        expect(events).toContainEqual({
          path: settingsPath,
          operation: 'add',
        }),
      { timeout: 3000 },
    );
    expect(maxConcurrentProbes).toBe(1);
  });

  it('integrates SettingsSourceStore with real FileSystemWatcher across missing-dir creation, deletion, and recreation', async () => {
    const configDir = join(workspaceRoot, '.qoder');
    const settingsPath = join(configDir, 'settings.json');
    const store = new SettingsSourceStore();
    const source = store.getUser(settingsPath);
    const changes: FileChangeEvent[] = [];

    try {
      expect(source.read()).toBeUndefined();
      const stop = await store.watchFile(settingsPath, (event) => {
        changes.push(event);
      });
      await fsPromises.mkdir(configDir);
      await fsPromises.writeFile(settingsPath, '{"v":1}');
      await vi.waitFor(
        () => {
          expect(changes.length).toBeGreaterThanOrEqual(1);
          expect(source.read()).toBe('{"v":1}');
        },
        { timeout: 4000 },
      );

      await fsPromises.rm(settingsPath);
      await vi.waitFor(() => expect(source.read()).toBeUndefined(), {
        timeout: 5000,
      });

      await fsPromises.writeFile(settingsPath, '{"v":2}');
      await vi.waitFor(() => expect(source.read()).toBe('{"v":2}'), {
        timeout: 4000,
      });
      stop();
    } finally {
      await store.dispose();
    }
  });

  it('detects repointing an ancestor symlink while a child target was missing', async () => {
    const externalEmpty = join(workspaceRoot, 'ext-empty');
    const externalReady = join(workspaceRoot, 'ext-ready');
    await fsPromises.mkdir(externalEmpty, { recursive: true });
    await fsPromises.mkdir(join(externalReady, 'skills'), { recursive: true });
    const symlinkDir = join(workspaceRoot, '.qoder');
    await fsPromises.symlink(
      externalEmpty,
      symlinkDir,
      process.platform === 'win32' ? 'junction' : 'dir',
    );

    const skillsTarget = join(symlinkDir, 'skills');
    const events: FileChangeEvent[] = [];
    const watcher = new FileSystemWatcher({
      debounceMs: 10,
      awaitWriteFinish: false,
    });
    activeWatchers.push(watcher);
    watcher.watch(
      { path: skillsTarget, logicalRoot: workspaceRoot, depth: 2 },
      (event) => {
        events.push(event);
      },
    );
    await watcher.start();

    // Repoint .qoder from ext-empty (no skills/) to ext-ready (has skills/).
    await fsPromises.rm(symlinkDir, { recursive: true, force: true });
    await fsPromises.symlink(
      externalReady,
      symlinkDir,
      process.platform === 'win32' ? 'junction' : 'dir',
    );

    await vi.waitFor(
      () =>
        expect(events).toContainEqual({
          path: skillsTarget,
          operation: 'add',
        }),
      { timeout: 3000 },
    );
  });
});
