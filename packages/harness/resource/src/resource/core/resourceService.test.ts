/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { ResourceService } from './resourceService.js';
import { ProjectResource } from './projectResource.js';
import type {
  FileChangeEvent,
  FileWatcherOptions,
} from '../../file-watcher/fileWatcher.js';
import type { ProjectResourceOptions } from './projectResource.js';

const state = vi.hoisted(() => ({
  listeners: new Map<string, (event: FileChangeEvent) => void>(),
  cacheOptions: undefined as FileWatcherOptions | undefined,
  hasCacheWatcher: false,
  starts: 0,
  failWatching: false,
  failSkillWatching: false,
  noopCache: false,
  failCacheStop: false,
  failCacheUnwatch: false,
  syncSkillError: false,
  cacheError: undefined as FileWatcherOptions['onError'],
  skillErrors: [] as Array<FileWatcherOptions['onError']>,
}));
vi.mock('../../file-watcher/fileWatcher.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../file-watcher/fileWatcher.js')>();
  return {
    ...actual,
    createFileWatcher: (options?: FileWatcherOptions) => {
      const isCache = !state.hasCacheWatcher && state.skillErrors.length > 0;
      if (isCache) {
        state.hasCacheWatcher = true;
        state.cacheOptions = options;
        state.cacheError = options?.onError;
      } else {
        state.skillErrors.push(options?.onError);
        if (state.syncSkillError)
          options?.onError?.(new Error('construct failed'));
      }
      return {
        isNoop: isCache && state.noopCache,
        watch: (
          { path }: { path: string },
          listener: (event: FileChangeEvent) => void,
        ) => {
          state.listeners.set(path, listener);
          return () => {
            state.listeners.delete(path);
            if (isCache && state.failCacheUnwatch)
              throw new Error('detach failed');
          };
        },
        start: async () => {
          state.starts++;
          if (state.failWatching || (state.failSkillWatching && !isCache))
            throw new Error('watch unavailable');
        },
        stop: async () => {
          if (isCache && state.failCacheStop) throw new Error('stop failed');
        },
      };
    },
  };
});

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  state.listeners.clear();
  state.cacheOptions = undefined;
  state.hasCacheWatcher = false;
  state.starts = 0;
  state.failWatching = false;
  state.failSkillWatching = false;
  state.noopCache = false;
  state.failCacheStop = false;
  state.failCacheUnwatch = false;
  state.syncSkillError = false;
  state.cacheError = undefined;
  state.skillErrors = [];
});

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'resource-manager-'));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const cwd = join(root, '中文 workspace');
  const homeDir = join(root, 'home');
  await mkdir(cwd, { recursive: true });
  await mkdir(homeDir, { recursive: true });
  const options: ProjectResourceOptions = {
    cwd,
    homeDir,
    configDirName: '.qwen',
    isTrusted: true,
  };
  const service = new ResourceService();
  cleanups.push(() => service.dispose());
  return { service, options };
}

function findProjectSkill(
  handle: ReturnType<ResourceService['getProjectResource']>,
  name: string,
) {
  return handle.project.skills
    .getAllDiscoveredSkills()
    .find((skill) => skill.name === name);
}

describe('ResourceService', () => {
  it('keeps shared user Agent and OutputStyle snapshots until explicit reload', async () => {
    const { service, options } = await fixture();
    const configRoot = join(options.homeDir!, '.qwen');
    await mkdir(join(configRoot, 'agents'), { recursive: true });
    await mkdir(join(configRoot, 'output-styles'), { recursive: true });
    const agentFile = join(configRoot, 'agents', 'sample.md');
    const styleFile = join(configRoot, 'output-styles', 'sample.md');
    await writeFile(agentFile, '---\nname: sample\ndescription: Before\n---\nBefore');
    await writeFile(styleFile, '---\nname: sample\ndescription: Before\n---\nBefore');
    await service.initializeUserResources({ homeDir: options.homeDir });
    const user = service.getUserResource();
    expect(user.agents.getAllDiscoveredAgents()[0].prompt).toBe('Before');
    expect(user.outputStyles.getAllDiscoveredOutputStyles()[0].prompt).toBe('Before');
    await writeFile(agentFile, '---\nname: sample\ndescription: After\n---\nAfter');
    await writeFile(styleFile, '---\nname: sample\ndescription: After\n---\nAfter');
    expect(state.listeners.has(join(configRoot, 'agents'))).toBe(false);
    expect(state.listeners.has(join(configRoot, 'output-styles'))).toBe(false);
    await service.initializeUserResources({ homeDir: options.homeDir });
    expect(user.agents.getAllDiscoveredAgents()[0].prompt).toBe('Before');
    expect(user.outputStyles.getAllDiscoveredOutputStyles()[0].prompt).toBe('Before');
    await user.reloadAgents();
    await user.reloadOutputStyles();
    expect(user.agents.getAllDiscoveredAgents()[0].prompt).toBe('After');
    expect(user.outputStyles.getAllDiscoveredOutputStyles()[0].prompt).toBe('After');
  });

  it('invalidates future sessions on agent changes without replacing an active snapshot', async () => {
    const { service, options } = await fixture();
    const first = service.getProjectResource(options);
    await first.ready;
    const agentsDir = join(options.cwd, '.qwen', 'agents');
    await mkdir(agentsDir, { recursive: true });
    await writeFile(
      join(agentsDir, 'review.md'),
      '---\nname: review\ndescription: Review code\n---\nReview code.\n',
    );
    state.listeners.get(agentsDir)?.({ path: agentsDir, operation: 'change' });
    const second = service.getProjectResource(options);
    expect(second.project).not.toBe(first.project);
    await second.ready;
    expect(first.project.agents.getAllDiscoveredAgents()).toHaveLength(0);
    expect(
      second.project.agents
        .getAllDiscoveredAgents()
        .map((agent) => agent.name),
    ).toContain('review');
    await first.release();
    await second.release();
  });

  it('keeps active resources until their final handle is released during shutdown', async () => {
    const { service, options } = await fixture();
    const first = service.getProjectResource(options);
    const second = service.getProjectResource(options);
    await first.ready;
    const dispose = vi.spyOn(first.project, 'dispose');
    await service.dispose();
    expect(dispose).not.toHaveBeenCalled();
    await first.release();
    expect(dispose).not.toHaveBeenCalled();
    await second.release();
    expect(dispose).toHaveBeenCalledOnce();
  });

  it('stops cache reuse on runtime errors without disposing active sessions', async () => {
    const { service, options } = await fixture();
    const first = service.getProjectResource(options);
    const second = service.getProjectResource(options);
    await first.watcherReady;
    const dispose = vi.spyOn(first.project, 'dispose');
    expect(state.cacheError).toBeTypeOf('function');
    state.cacheError?.(new Error('polling failed'));
    expect(state.listeners.has(join(options.cwd, '.qwen', 'agents'))).toBe(
      false,
    );
    expect(dispose).not.toHaveBeenCalled();
    const next = service.getProjectResource(options);
    const later = service.getProjectResource(options);
    expect(next.project).not.toBe(first.project);
    expect(later.project).not.toBe(next.project);
    await Promise.all([next.ready, later.ready]);
    await first.release();
    expect(dispose).not.toHaveBeenCalled();
    await second.release();
    expect(dispose).toHaveBeenCalledOnce();
    await next.release();
    await later.release();
  });

  it('reloads future sessions after a shared Skill watcher runtime error', async () => {
    const { service, options } = await fixture();
    const first = service.getProjectResource(options);
    const second = service.getProjectResource(options);
    await first.watcherReady;
    const dispose = vi.spyOn(first.project, 'dispose');
    const onError = state.skillErrors[0];
    expect(onError).toBeTypeOf('function');
    const skillDir = join(options.cwd, '.qwen', 'skills', 'new-skill');
    await mkdir(skillDir, { recursive: true });
    await writeFile(
      join(skillDir, 'SKILL.md'),
      '---\nname: new-skill\ndescription: New skill\n---\nNew skill',
    );
    onError?.(new Error('Skill watcher failed after ready'));
    expect(dispose).not.toHaveBeenCalled();
    expect(findProjectSkill(first, 'new-skill')).toBeUndefined();
    const next = service.getProjectResource(options);
    await next.watcherReady;
    expect(next.project).not.toBe(first.project);
    expect(findProjectSkill(next, 'new-skill')).toBeDefined();
    // Late errors from the old watcher must not evict its replacement.
    onError?.(new Error('late error'));
    const later = service.getProjectResource(options);
    expect(later.project).toBe(next.project);
    await first.release();
    expect(dispose).not.toHaveBeenCalled();
    await second.release();
    expect(dispose).toHaveBeenCalledOnce();
    await next.release();
    await later.release();
  });

  it('handles synchronous Skill watcher errors without caching the entry', async () => {
    const { service, options } = await fixture();
    state.syncSkillError = true;
    const first = service.getProjectResource(options);
    await first.ready;
    state.syncSkillError = false;
    const next = service.getProjectResource(options);
    expect(next.project).not.toBe(first.project);
    await next.ready;
    await first.release();
    await next.release();
  });

  it('attempts every idle resource disposal even when watcher stop and one disposal fail', async () => {
    const { service, options } = await fixture();
    const first = service.getProjectResource(options);
    const second = service.getProjectResource({
      ...options,
      cwd: join(options.cwd, 'other'),
    });
    await Promise.all([first.watcherReady, second.watcherReady]);
    await first.release();
    await second.release();
    const originalDispose = first.project.dispose.bind(first.project);
    const firstDispose = vi
      .spyOn(first.project, 'dispose')
      .mockImplementation(async () => {
        await originalDispose();
        throw new Error('dispose failed');
      });
    const secondDispose = vi.spyOn(second.project, 'dispose');
    state.failCacheStop = true;
    await expect(service.dispose()).rejects.toThrow('stop failed');
    expect(firstDispose).toHaveBeenCalledOnce();
    expect(secondDispose).toHaveBeenCalledOnce();
    state.failCacheStop = false;
  });

  it('removes invalidation watches when a resource watcher fails', async () => {
    const { service, options } = await fixture();
    state.failSkillWatching = true;
    const first = service.getProjectResource(options);
    await expect(first.watcherReady).rejects.toThrow('watch unavailable');
    await vi.waitFor(() =>
      expect(state.listeners.has(join(options.cwd, '.qwen', 'agents'))).toBe(
        false,
      ),
    );
    const dispose = vi.spyOn(first.project, 'dispose');
    expect(dispose).not.toHaveBeenCalled();
    await first.release();
    expect(dispose).toHaveBeenCalledOnce();
  });

  it('retains an active acquisition when cache watching is unavailable synchronously', async () => {
    const { service, options } = await fixture();
    state.noopCache = true;
    const dispose = vi.spyOn(ProjectResource.prototype, 'dispose');
    try {
      const first = service.getProjectResource(options);
      await first.ready;
      expect(dispose).not.toHaveBeenCalled();
      await first.release();
      expect(dispose).toHaveBeenCalledOnce();
    } finally {
      dispose.mockRestore();
    }
  });

  it('matches additional-directory cache keys to path resolution', async () => {
    const { service, options } = await fixture();
    const first = service.getProjectResource({
      ...options,
      additionalDirectories: ['extra', 'extra'],
    });
    const same = service.getProjectResource({
      ...options,
      additionalDirectories: [resolve('extra')],
    });
    const different = service.getProjectResource({
      ...options,
      additionalDirectories: [resolve(options.cwd, 'extra')],
    });
    expect(same.project).toBe(first.project);
    expect(different.project).not.toBe(first.project);
    await Promise.all([first.ready, different.ready]);
    await first.release();
    await same.release();
    await different.release();
  });

  it('reclaims idle shared project entries after TTL without unconditional polling while cancelling eviction on re-acquisition', async () => {
    const root = await mkdtemp(join(tmpdir(), 'resource-idle-evict-'));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const cwd = join(root, 'workspace');
    const homeDir = join(root, 'home');
    await mkdir(cwd, { recursive: true });
    await mkdir(homeDir, { recursive: true });
    const options: ProjectResourceOptions = {
      cwd,
      homeDir,
      configDirName: '.qwen',
      isTrusted: true,
    };
    const service = new ResourceService({ idleEntryTtlMs: 500 });
    cleanups.push(() => service.dispose());

    const first = service.getProjectResource(options);
    await first.watcherReady;
    expect(state.cacheOptions?.usePolling).toBeUndefined();
    const disposeFirst = vi.spyOn(first.project, 'dispose');

    vi.useFakeTimers();
    await first.release();
    await vi.advanceTimersByTimeAsync(250);
    expect(disposeFirst).not.toHaveBeenCalled();

    // Re-acquiring within the idle window cancels eviction and reuses the entry.
    const second = service.getProjectResource(options);
    expect(second.project).toBe(first.project);
    await vi.advanceTimersByTimeAsync(600);
    expect(disposeFirst).not.toHaveBeenCalled();

    // Releasing all handles past the idle window detaches watches and disposes.
    await second.release();
    await vi.advanceTimersByTimeAsync(500);
    expect(disposeFirst).toHaveBeenCalledOnce();
    expect(state.listeners.has(join(cwd, '.qwen', 'agents'))).toBe(false);

    vi.useRealTimers();
    const third = service.getProjectResource(options);
    expect(third.project).not.toBe(first.project);
    await third.ready;
    await third.release();
  });

  it('rejects resource requests after shutdown', async () => {
    const { service, options } = await fixture();
    await service.dispose();
    expect(() => service.getProjectResource(options)).toThrow('disposed');
  });
});
