/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, it, expect, vi, afterEach } from 'vitest';
import type { FSWatcher } from 'chokidar';
import {
  acquireSharedSkillWatcher,
  getSharedSkillWatcherCountForTesting,
} from './shared-skill-watcher.js';
import { SkillManager } from './skill-manager.js';
import { Config } from '../config/config.js';
import { Storage } from '../config/storage.js';
import { AuthType } from '../core/contentGenerator.js';

function createFakeWatcher() {
  return Object.assign(new EventEmitter(), {
    close: vi.fn().mockResolvedValue(undefined),
  }) as unknown as FSWatcher &
    EventEmitter & { close: ReturnType<typeof vi.fn> };
}

describe('acquireSharedSkillWatcher', () => {
  it('shares a single native watcher across subscribers on the same canonical path and closes only on last release', () => {
    const base = path.join(os.tmpdir(), `shared-skill-watcher-${Date.now()}`);
    const watcher = createFakeWatcher();
    const factory = vi.fn(() => watcher);
    const onChangeA = vi.fn();
    const onChangeB = vi.fn();

    const leaseA = acquireSharedSkillWatcher(base, onChangeA, factory);
    const leaseB = acquireSharedSkillWatcher(
      `${base}${path.sep}.`,
      onChangeB,
      factory,
    );

    expect(leaseA).toBeDefined();
    expect(leaseB).toBeDefined();
    expect(factory).toHaveBeenCalledTimes(1);
    expect(watcher.listenerCount('all')).toBe(1);
    expect(watcher.listenerCount('error')).toBe(1);

    watcher.emit('all', 'change', path.join(base, 'a', 'SKILL.md'));
    expect(onChangeA).toHaveBeenCalledTimes(1);
    expect(onChangeB).toHaveBeenCalledTimes(1);

    // Releasing first lease detaches A without closing native watcher.
    leaseA!.release();
    leaseA!.release(); // idempotent
    expect(watcher.close).not.toHaveBeenCalled();

    watcher.emit('all', 'change', path.join(base, 'b', 'SKILL.md'));
    expect(onChangeA).toHaveBeenCalledTimes(1);
    expect(onChangeB).toHaveBeenCalledTimes(2);

    // Releasing last lease closes the underlying watcher and removes entry.
    leaseB!.release();
    expect(watcher.close).toHaveBeenCalledTimes(1);
    expect(getSharedSkillWatcherCountForTesting()).toBe(0);
  });

  it('reference-counts independently when two leases pass the same callback reference', () => {
    const base = path.join(
      os.tmpdir(),
      `shared-skill-watcher-samefn-${Date.now()}`,
    );
    const watcher = createFakeWatcher();
    const factory = vi.fn(() => watcher);
    const sharedCallback = vi.fn();

    const lease1 = acquireSharedSkillWatcher(base, sharedCallback, factory)!;
    const lease2 = acquireSharedSkillWatcher(base, sharedCallback, factory)!;

    lease1.release();
    expect(watcher.close).not.toHaveBeenCalled();

    watcher.emit('all', 'change', 'x');
    expect(sharedCallback).toHaveBeenCalledTimes(1);

    lease2.release();
    expect(watcher.close).toHaveBeenCalledTimes(1);
    expect(getSharedSkillWatcherCountForTesting()).toBe(0);
  });

  it('isolates listener exceptions during fan-out and allows re-acquisition after last release', () => {
    const base = path.join(
      os.tmpdir(),
      `shared-skill-watcher-iso-${Date.now()}`,
    );
    const watcher1 = createFakeWatcher();
    const watcher2 = createFakeWatcher();
    const factory = vi
      .fn()
      .mockReturnValueOnce(watcher1)
      .mockReturnValueOnce(watcher2);
    const throwing = vi.fn(() => {
      throw new Error('listener boom');
    });
    const healthy = vi.fn();

    const leaseA = acquireSharedSkillWatcher(base, throwing, factory)!;
    const leaseB = acquireSharedSkillWatcher(base, healthy, factory)!;

    expect(() => watcher1.emit('all', 'change', 'x')).not.toThrow();
    expect(throwing).toHaveBeenCalledTimes(1);
    expect(healthy).toHaveBeenCalledTimes(1);

    leaseA.release();
    leaseB.release();
    expect(watcher1.close).toHaveBeenCalledTimes(1);

    // Re-acquiring after full release opens a fresh watcher.
    const onChangeC = vi.fn();
    const leaseC = acquireSharedSkillWatcher(base, onChangeC, factory)!;
    expect(factory).toHaveBeenCalledTimes(2);
    watcher2.emit('all', 'add', 'y');
    expect(onChangeC).toHaveBeenCalledTimes(1);
    leaseC.release();
    expect(watcher2.close).toHaveBeenCalledTimes(1);
    expect(getSharedSkillWatcherCountForTesting()).toBe(0);
  });

  it('returns undefined and does not poison cache when createWatcher throws', () => {
    const base = path.join(
      os.tmpdir(),
      `shared-skill-watcher-err-${Date.now()}`,
    );
    const failingFactory = vi.fn(() => {
      throw new Error('ENOSPC');
    });
    expect(
      acquireSharedSkillWatcher(base, vi.fn(), failingFactory),
    ).toBeUndefined();
    expect(getSharedSkillWatcherCountForTesting()).toBe(0);

    const recovered = createFakeWatcher();
    const okLease = acquireSharedSkillWatcher(base, vi.fn(), () => recovered);
    expect(okLease).toBeDefined();
    okLease!.release();
    expect(recovered.close).toHaveBeenCalledTimes(1);
  });

  it('canonicalizes symlink aliases so they share a single native watcher', () => {
    const dir = fs.mkdtempSync(
      path.join(os.tmpdir(), 'shared-skill-watcher-symlink-'),
    );
    const realDir = path.join(dir, 'real');
    const linkDir = path.join(dir, 'alias');
    fs.mkdirSync(realDir, { recursive: true });
    fs.symlinkSync(realDir, linkDir);
    try {
      const watcher = createFakeWatcher();
      const factory = vi.fn(() => watcher);
      const onReal = vi.fn();
      const onAlias = vi.fn();

      const lease1 = acquireSharedSkillWatcher(realDir, onReal, factory)!;
      const lease2 = acquireSharedSkillWatcher(linkDir, onAlias, factory)!;
      expect(factory).toHaveBeenCalledTimes(1);
      expect(getSharedSkillWatcherCountForTesting()).toBe(1);

      watcher.emit('all', 'change', path.join(realDir, 'a', 'SKILL.md'));
      expect(onReal).toHaveBeenCalledTimes(1);
      expect(onAlias).toHaveBeenCalledTimes(1);

      lease1.release();
      expect(watcher.close).not.toHaveBeenCalled();
      lease2.release();
      expect(watcher.close).toHaveBeenCalledTimes(1);
      expect(getSharedSkillWatcherCountForTesting()).toBe(0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('SkillManager shared watcher integration', () => {
  const tempDirs: string[] = [];
  const activeConfigs: Config[] = [];
  const prevRuntimeBaseDir = Storage.getRuntimeBaseDir();

  afterEach(async () => {
    for (const cfg of activeConfigs.splice(0)) {
      await cfg.shutdown({ shutdownTelemetry: false }).catch(() => {});
    }
    Storage.setRuntimeBaseDir(prevRuntimeBaseDir);
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps shared watcher count constant across multiple SkillManagers in the same workspace and avoids leaks when stopped mid-start', async () => {
    const root = fs.mkdtempSync(
      path.join(os.tmpdir(), 'skill-manager-shared-watch-'),
    );
    tempDirs.push(root);
    const runtimeDir = path.join(root, '.qwen-home');
    Storage.setRuntimeBaseDir(runtimeDir);
    fs.mkdirSync(path.join(root, '.qwen', 'skills', 'demo-skill'), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(root, '.qwen', 'skills', 'demo-skill', 'SKILL.md'),
      '---\nname: demo-skill\ndescription: Demo skill\n---\nBody\n',
    );

    const makeConfig = async (id: string) => {
      const cfg = new Config({
        sessionId: id,
        targetDir: root,
        cwd: root,
        debugMode: false,
        model: 'qwen3-coder-plus',
        authType: AuthType.USE_OPENAI,
        chatRecording: false,
        skipStartupContext: true,
        generationConfig: { apiKey: 'dummy', baseUrl: 'http://127.0.0.1:1/v1' },
      });
      await cfg.initialize({
        skipLlmInitialization: true,
        skipFileWatching: true,
        skipMcpDiscovery: true,
        disableBundledGeneratedUi: true,
      });
      activeConfigs.push(cfg);
      return cfg;
    };

    const cfg1 = await makeConfig('shared-s1');
    const baselineWatchers = getSharedSkillWatcherCountForTesting();
    expect(baselineWatchers).toBeGreaterThanOrEqual(2);
    const cfg2 = await makeConfig('shared-s2');
    const cfg3 = await makeConfig('shared-s3');

    // All three sessions share the exact same directory watchers (no growth per session).
    expect(getSharedSkillWatcherCountForTesting()).toBe(baselineWatchers);

    // Stopping sessions 1 and 2 keeps all shared watchers alive for session 3.
    cfg1.getSkillManager()?.stopWatching();
    cfg2.getSkillManager()?.stopWatching();
    expect(getSharedSkillWatcherCountForTesting()).toBe(baselineWatchers);

    // Stopping session 3 releases the last subscriber and tears down both watchers.
    cfg3.getSkillManager()?.stopWatching();
    expect(getSharedSkillWatcherCountForTesting()).toBe(0);

    // Stopping mid-startWatching must not leave a leaked watcher behind.
    const racingManager = new SkillManager(cfg1);
    const startPromise = racingManager.startWatching();
    racingManager.stopWatching();
    await startPromise;
    expect(getSharedSkillWatcherCountForTesting()).toBe(0);
  });

  it('reconciles skill additions, edits, and deletions made during the deferred watcher window and before watcher ready', async () => {
    const root = fs.mkdtempSync(
      path.join(os.tmpdir(), 'skill-manager-deferred-reconcile-'),
    );
    tempDirs.push(root);
    const runtimeDir = path.join(root, '.qwen-home');
    Storage.setRuntimeBaseDir(runtimeDir);
    const skillsRoot = path.join(root, '.qwen', 'skills');
    const writeSkill = (name: string, description: string) => {
      const dir = path.join(skillsRoot, name);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(
        path.join(dir, 'SKILL.md'),
        `---\nname: ${name}\ndescription: ${description}\n---\nBody of ${name}\n`,
      );
    };
    writeSkill('keep-skill', 'Unchanged skill');
    writeSkill('edit-skill', 'Initial description');
    writeSkill('delete-skill', 'To be deleted');

    const cfg = new Config({
      sessionId: 'deferred-reconcile-s1',
      targetDir: root,
      cwd: root,
      debugMode: false,
      model: 'qwen3-coder-plus',
      authType: AuthType.USE_OPENAI,
      chatRecording: false,
      skipStartupContext: true,
      generationConfig: { apiKey: 'dummy', baseUrl: 'http://127.0.0.1:1/v1' },
    });
    await cfg.initialize({
      skipLlmInitialization: true,
      skipFileWatching: true,
      skipMcpDiscovery: true,
      deferSkillWatching: true,
      disableBundledGeneratedUi: true,
    });
    activeConfigs.push(cfg);

    const manager = cfg.getSkillManager()!;
    expect(getSharedSkillWatcherCountForTesting()).toBe(0);
    const before = await manager.listSkills({ level: 'project' });
    expect(before.map((s) => [s.name, s.description]).sort()).toEqual([
      ['delete-skill', 'To be deleted'],
      ['edit-skill', 'Initial description'],
      ['keep-skill', 'Unchanged skill'],
    ]);

    // Mutate skills while watchers are still deferred (no fs events emitted).
    writeSkill('added-skill', 'Added during deferred window');
    writeSkill('edit-skill', 'Updated during deferred window');
    fs.rmSync(path.join(skillsRoot, 'delete-skill'), {
      recursive: true,
      force: true,
    });

    await manager.armWatchersIfCached();
    const after = await manager.listSkills({ level: 'project' });
    expect(after.map((s) => [s.name, s.description]).sort()).toEqual([
      ['added-skill', 'Added during deferred window'],
      ['edit-skill', 'Updated during deferred window'],
      ['keep-skill', 'Unchanged skill'],
    ]);
    manager.stopWatching();
    expect(getSharedSkillWatcherCountForTesting()).toBe(0);

    // Also verify a change made while Chokidar is arming (before ready fires) is reconciled.
    const pendingWatchers: Array<ReturnType<typeof createFakeWatcher>> = [];
    const delayedManager = new SkillManager(cfg, (wp, onChange) =>
      acquireSharedSkillWatcher(wp, onChange, () => {
        const w = createFakeWatcher();
        pendingWatchers.push(w);
        return w;
      }),
    );
    await delayedManager.refreshCache();
    const armPromise = delayedManager.armWatchersIfCached();
    await vi.waitFor(() => expect(pendingWatchers.length).toBeGreaterThan(0));
    writeSkill('mid-ready-skill', 'Added before watcher ready');
    for (const w of pendingWatchers) {
      w.emit('ready');
    }
    await armPromise;
    const afterReady = await delayedManager.listSkills({ level: 'project' });
    expect(afterReady.map((s) => s.name)).toContain('mid-ready-skill');
    delayedManager.stopWatching();
    expect(getSharedSkillWatcherCountForTesting()).toBe(0);
  });

  it('preserves path-activated conditional skills across armWatchersIfCached reconciliation', async () => {
    const root = fs.mkdtempSync(
      path.join(os.tmpdir(), 'skill-manager-preserve-act-'),
    );
    tempDirs.push(root);
    Storage.setRuntimeBaseDir(path.join(root, '.qwen-home'));
    const condDir = path.join(root, '.qwen', 'skills', 'py-skill');
    fs.mkdirSync(condDir, { recursive: true });
    fs.writeFileSync(
      path.join(condDir, 'SKILL.md'),
      '---\nname: py-skill\ndescription: Python helper\npaths:\n  - "**/*.py"\n---\nBody\n',
    );
    const pyFile = path.join(root, 'app.py');
    fs.writeFileSync(pyFile, 'print("hi")\n');

    const cfg = new Config({
      sessionId: 'deferred-preserve-act',
      targetDir: root,
      cwd: root,
      debugMode: false,
      model: 'qwen3-coder-plus',
      authType: AuthType.USE_OPENAI,
      chatRecording: false,
      skipStartupContext: true,
      generationConfig: { apiKey: 'dummy', baseUrl: 'http://127.0.0.1:1/v1' },
    });
    await cfg.initialize({
      skipLlmInitialization: true,
      skipFileWatching: true,
      skipMcpDiscovery: true,
      deferSkillWatching: true,
      disableBundledGeneratedUi: true,
    });
    activeConfigs.push(cfg);

    const manager = cfg.getSkillManager()!;
    const skill = (await manager.listSkills({ level: 'project' })).find(
      (s) => s.name === 'py-skill',
    )!;
    expect(manager.isSkillActive(skill)).toBe(false);

    // Activate conditional skill during Turn 1 before watchers are armed.
    expect(await manager.matchAndActivateByPath(pyFile)).toEqual(['py-skill']);
    expect(manager.isSkillActive(skill)).toBe(true);

    // Deferred watcher arming must not wipe Turn-1 path activations.
    await manager.armWatchersIfCached();
    expect(manager.isSkillActive(skill)).toBe(true);
    manager.stopWatching();
  });
});
