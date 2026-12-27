/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  FileChangeEvent,
  FileWatcherOptions,
  WatchRequest,
} from '../../file-watcher/fileWatcher.js';
import { UserSkillProvider } from '../kinds/skills/providers/userSkillProvider.js';
import { ProjectSkillProvider } from '../kinds/skills/providers/projectSkillProvider.js';
import { UserAgentProvider } from '../kinds/agents/providers/userAgentProvider.js';
import { OutputStyleProvider } from '../kinds/outputStyles/providers/outputStyleProvider.js';
import { ResourceService } from '../core/resourceService.js';
import type { UserResourceOptions } from '../core/userResource.js';
import type { ProjectResourceOptions } from '../core/projectResource.js';

const state = vi.hoisted(() => ({
  watchers: [] as Array<{
    options?: FileWatcherOptions;
    requests: Array<{
      request: WatchRequest;
      listener: (event: FileChangeEvent) => void | Promise<void>;
      active: boolean;
    }>;
    stopped: boolean;
  }>,
}));
vi.mock('../../file-watcher/fileWatcher.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../file-watcher/fileWatcher.js')>();
  return {
    ...actual,
    createFileWatcher: (options?: FileWatcherOptions) => {
      const watcher = {
        options,
        requests: [] as (typeof state.watchers)[number]['requests'],
        stopped: false,
      };
      state.watchers.push(watcher);
      return {
        isNoop: false,
        watch: (
          request: WatchRequest,
          listener: (event: FileChangeEvent) => void | Promise<void>,
        ) => {
          const registration = { request, listener, active: true };
          watcher.requests.push(registration);
          return () => {
            registration.active = false;
          };
        },
        start: async () => {},
        stop: async () => {
          watcher.stopped = true;
        },
      };
    },
  };
});

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  state.watchers = [];
  vi.restoreAllMocks();
});

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'shared-user-skills-'));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const homeDir = join(root, '用户 home');
  const cwd = join(root, '项目 A');
  const otherCwd = join(root, '项目 B');
  await Promise.all(
    [homeDir, cwd, otherCwd].map((dir) => mkdir(dir, { recursive: true })),
  );
  const service = new ResourceService();
  cleanups.push(() => service.dispose());
  const options = { homeDir, cwd, isTrusted: true };
  return { service, options, homeDir, cwd, otherCwd };
}

async function skill(root: string, name: string, description: string) {
  const dir = join(root, '.qwen', 'skills', name);
  await mkdir(dir, { recursive: true });
  const file = join(dir, 'SKILL.md');
  await writeFile(
    file,
    `---\nname: ${name}\ndescription: ${description}\n---\nBody`,
  );
  return file;
}

function registrations(path: string) {
  return state.watchers
    .flatMap((watcher) => watcher.requests)
    .filter((entry) => entry.active && entry.request.path === path);
}

async function emit(root: string, file: string) {
  const entries = registrations(join(root, '.qwen', 'skills'));
  expect(entries).toHaveLength(1);
  await entries[0].listener({ path: file, operation: 'change' });
}

type SessionOptions = ProjectResourceOptions & UserResourceOptions;
type TestSession = ReturnType<typeof session>;

/** Mimics a session: process user resource, Skill view and project handle. */
function session(service: ResourceService, options: SessionOptions) {
  const user = service.getUserResource({
    homeDir: options.homeDir,
    configDirName: options.configDirName,
    globalConfigDirOverride: options.globalConfigDirOverride,
    userAgentSkillsDirOverride: options.userAgentSkillsDirOverride,
    loadFromAgentsDirectory: options.loadFromAgentsDirectory,
  });
  const userSkills = user.skills;
  const handle = service.getProjectResource(options);
  const composeReady = () =>
    Promise.all([user.ready, userSkills.ready, handle.ready]).then(
      () => undefined,
    );
  return {
    user,
    userSkills,
    project: handle.project,
    get ready() {
      return composeReady();
    },
    get watcherReady() {
      // Watching is armed only after the initial load, like the old handle.
      return composeReady().then(() =>
        Promise.all([
          user.watcherReady,
          userSkills.watcherReady,
          handle.watcherReady,
        ]).then(() => undefined),
      );
    },
    release: async () => {
      await handle.release();
    },
  };
}

function userSkill(handle: TestSession, name: string) {
  return handle.userSkills
    .getAllDiscoveredSkills()
    .find((skill) => skill.name === name);
}

function projectSkill(handle: TestSession, name: string) {
  return handle.project.skills
    .getAllDiscoveredSkills()
    .find((skill) => skill.name === name);
}

describe('shared user Skills and Commands', () => {
  it('loads user sources once across concurrent and later cwds while keeping scopes separate', async () => {
    const { service, options, homeDir, cwd, otherCwd } = await fixture();
    await Promise.all([
      skill(homeDir, 'same', 'User'),
      skill(cwd, 'same', 'A'),
      skill(otherCwd, 'same', 'B'),
    ]);
    const commands = join(homeDir, '.qwen', 'commands');
    await mkdir(commands, { recursive: true });
    await writeFile(
      join(commands, 'hello.md'),
      '---\ndescription: User command\n---\nHello',
    );
    const users = vi.spyOn(UserSkillProvider.prototype, 'load');
    const projects = vi.spyOn(ProjectSkillProvider.prototype, 'load');
    const first = session(service, options);
    const second = session(service, { ...options, cwd: otherCwd });
    expect(first.project).not.toBe(second.project);
    expect(first.user).toBe(second.user);
    await Promise.all([first.watcherReady, second.watcherReady]);
    expect(users).toHaveBeenCalledTimes(1);
    expect(projects).toHaveBeenCalledTimes(2);
    expect(userSkill(first, 'hello')?.description).toBe('User command');
    expect(userSkill(first, 'same')?.description).toBe('User');
    expect(projectSkill(first, 'same')?.description).toBe('A');
    expect(userSkill(second, 'same')?.description).toBe('User');
    expect(projectSkill(second, 'same')?.description).toBe('B');
    expect(registrations(join(homeDir, '.qwen', 'skills'))).toHaveLength(1);
    expect(registrations(commands)).toHaveLength(1);
    const later = session(service, { ...options, cwd: join(cwd, 'later') });
    await later.ready;
    expect(users).toHaveBeenCalledTimes(1);
    await Promise.all([first.release(), second.release(), later.release()]);
  });

  it('shares user parsing across trust and source filters with one user root per service', async () => {
    const { service, options, homeDir, cwd, otherCwd } = await fixture();
    await skill(homeDir, 'shared', 'User');
    await skill(cwd, 'local', 'Project');
    const users = vi.spyOn(UserSkillProvider.prototype, 'load');
    const first = session(service, options);
    const untrusted = session(service, {
      ...options,
      cwd: otherCwd,
      isTrusted: false,
    });
    const userOnly = session(service, {
      ...options,
      skillSettings: { allowedSources: ['user'] },
    });
    const projectOnly = session(service, {
      ...options,
      skillSettings: { allowedSources: ['project'] },
    });
    await Promise.all(
      [first, untrusted, userOnly, projectOnly].map((handle) => handle.ready),
    );
    expect(users).toHaveBeenCalledTimes(1);
    expect(userSkill(untrusted, 'shared')?.source).toBe('user');
    expect(projectSkill(untrusted, 'local')).toBeUndefined();
    expect(projectSkill(userOnly, 'local')).toBeUndefined();
    expect(userSkill(projectOnly, 'shared')).toBeDefined();
    expect(projectSkill(projectOnly, 'shared')).toBeUndefined();
    const otherOptions = {
      ...options,
      globalConfigDirOverride: join(homeDir, 'other config'),
    };
    expect(() => service.getUserResource(otherOptions)).toThrow(
      /already fixed/,
    );
    const otherService = new ResourceService();
    cleanups.push(() => otherService.dispose());
    const isolated = session(otherService, otherOptions);
    await isolated.ready;
    expect(users).toHaveBeenCalledTimes(2);
    expect(userSkill(isolated, 'shared')).toBeUndefined();
    await Promise.all(
      [first, untrusted, userOnly, projectOnly, isolated].map((handle) =>
        handle.release(),
      ),
    );
  });

  it('recovers a failed Skill watcher while keeping the shared view', async () => {
    const { service, options, homeDir, otherCwd } = await fixture();
    const file = await skill(homeDir, 'shared', 'Before');
    const first = session(service, options);
    const second = session(service, { ...options, cwd: otherCwd });
    await Promise.all([first.watcherReady, second.watcherReady]);
    const firstChanged = vi.fn();
    const secondChanged = vi.fn();
    first.userSkills.onDidChange(firstChanged);
    second.userSkills.onDidChange(secondChanged);
    const oldWatcher = state.watchers.find((entry) =>
      entry.requests.some(
        ({ request }) => request.path === join(homeDir, '.qwen', 'skills'),
      ),
    )!;
    oldWatcher.options?.onError?.(new Error('watch failed'));
    await skill(homeDir, 'shared', 'After');
    const next = session(service, options);
    const nextOther = session(service, { ...options, cwd: otherCwd });
    await Promise.all([next.watcherReady, nextOther.watcherReady]);
    // The process-owned user resource, Skill view, and project contexts stay
    // stable; existing subscribers receive the recovered snapshot too.
    expect(next.project).toBe(first.project);
    expect(nextOther.project).toBe(second.project);
    expect(next.user).toBe(first.user);
    expect(next.userSkills).toBe(first.userSkills);
    expect(userSkill(next, 'shared')?.description).toBe('After');
    expect(userSkill(first, 'shared')?.description).toBe('After');
    await vi.waitFor(() => {
      expect(firstChanged).toHaveBeenCalled();
      expect(secondChanged).toHaveBeenCalled();
    });
    oldWatcher.options?.onError?.(new Error('late error'));
    const later = session(service, options);
    expect(later.project).toBe(next.project);
    await skill(homeDir, 'shared', 'Latest');
    await emit(homeDir, file);
    expect(userSkill(first, 'shared')?.description).toBe('Latest');
    expect(userSkill(second, 'shared')?.description).toBe('Latest');
    await Promise.all(
      [first, second, next, nextOther, later].map((handle) => handle.release()),
    );
  });

  it('rescans a user change that arrives during an older explicit read', async () => {
    const { service, options, homeDir } = await fixture();
    const file = await skill(homeDir, 'shared', 'Before');
    const first = session(service, options);
    await first.watcherReady;
    const original = UserSkillProvider.prototype.load;
    let finishRead!: () => void;
    let scanComplete!: () => void;
    const gate = new Promise<void>((resolve) => {
      finishRead = resolve;
    });
    const scanned = new Promise<void>((resolve) => {
      scanComplete = resolve;
    });
    const users = vi
      .spyOn(UserSkillProvider.prototype, 'load')
      .mockImplementationOnce(async function (this: UserSkillProvider) {
        const snapshot = await original.call(this);
        scanComplete();
        await gate;
        return snapshot;
      });
    const reloading = first.user.reloadSkills({ notify: false });
    await scanned;
    await skill(homeDir, 'shared', 'After');
    const changing = emit(homeDir, file);
    // Let the source debounce expire while the older scan is still in flight.
    await new Promise((resolve) => setTimeout(resolve, 350));
    finishRead();
    await Promise.all([reloading, changing]);
    expect(users).toHaveBeenCalledTimes(2);
    expect(userSkill(first, 'shared')?.description).toBe('After');
    await first.release();
  });

  it('waits for queued user reads when shutting down the process-owned source', async () => {
    const { service, options, homeDir } = await fixture();
    await skill(homeDir, 'shared', 'Before');
    const first = session(service, options);
    await first.watcherReady;
    const original = UserSkillProvider.prototype.load;
    let finishRead!: () => void;
    let scanComplete!: () => void;
    const gate = new Promise<void>((resolve) => {
      finishRead = resolve;
    });
    const scanned = new Promise<void>((resolve) => {
      scanComplete = resolve;
    });
    vi.spyOn(UserSkillProvider.prototype, 'load').mockImplementationOnce(
      async function (this: UserSkillProvider) {
        const snapshot = await original.call(this);
        scanComplete();
        await gate;
        return snapshot;
      },
    );
    const reloading = first.user.reloadSkills({ notify: false });
    await scanned;
    const watcher = state.watchers.find((entry) =>
      entry.requests.some(
        ({ request }) => request.path === join(homeDir, '.qwen', 'skills'),
      ),
    )!;
    const closing = service.dispose();
    await new Promise((resolve) => setImmediate(resolve));
    expect(watcher.stopped).toBe(true);
    finishRead();
    await Promise.all([reloading, closing]);
    await first.release();
    expect(watcher.stopped).toBe(true);
  });
});

async function markdown(
  root: string,
  domain: string,
  name: string,
  description: string,
) {
  const dir = join(root, '.qwen', domain);
  await mkdir(dir, { recursive: true });
  const file = join(dir, `${name}.md`);
  await writeFile(
    file,
    `---\nname: ${name}\ndescription: ${description}\n---\n${description}`,
  );
  return file;
}

describe('process-owned user resources', () => {
  it('loads all user domains at startup once before any workspace, and reuses them across cwds', async () => {
    const { service, options, homeDir, otherCwd } = await fixture();
    await Promise.all([
      skill(homeDir, 'shared', 'User skill'),
      markdown(homeDir, 'agents', 'shared', 'User agent'),
      markdown(homeDir, 'output-styles', 'shared', 'User style'),
    ]);
    const skills = vi.spyOn(UserSkillProvider.prototype, 'load');
    const agents = vi.spyOn(UserAgentProvider.prototype, 'load');
    const styles = vi.spyOn(OutputStyleProvider.prototype, 'load');
    const projects = vi.spyOn(ProjectSkillProvider.prototype, 'load');
    await Promise.all([
      service.initializeUserResources({ homeDir }),
      service.initializeUserResources({ homeDir }),
    ]);
    expect(skills).toHaveBeenCalledTimes(1);
    expect(agents).toHaveBeenCalledTimes(1);
    expect(styles).toHaveBeenCalledTimes(1);
    expect(projects).not.toHaveBeenCalled();
    const first = session(service, options);
    const second = session(service, {
      ...options,
      cwd: otherCwd,
      isTrusted: false,
    });
    try {
      await Promise.all([first.watcherReady, second.watcherReady]);
      expect(skills).toHaveBeenCalledTimes(1);
      expect(agents).toHaveBeenCalledTimes(1);
      expect(
        styles.mock.contexts.filter(
          (provider) =>
            provider instanceof OutputStyleProvider &&
            provider.source === 'userSettings',
        ),
      ).toHaveLength(1);
      for (const handle of [first, second]) {
        expect(
          handle.user.agents
            .getAllDiscoveredAgents()
            .find((agent) => agent.name === 'shared')?.description,
        ).toBe('User agent');
        expect(
          handle.user.outputStyles
            .getAllDiscoveredOutputStyles()
            .find((style) => style.name === 'shared')?.prompt,
        ).toBe('User style');
      }
    } finally {
      await Promise.all([first.release(), second.release()]);
    }
  });

  it.each([true])(
    'fixes one user root and rejects mismatching paths (eager=%s)',
    async (eager) => {
      const { service, options, homeDir, otherCwd } = await fixture();
      if (eager) {
        await service.initializeUserResources(options);
      } else {
        await service.getUserResource(options).ready;
      }
      // Explicit paths and equivalent relative segments refer to the same root.
      await service.initializeUserResources({
        ...options,
        globalConfigDirOverride: join(homeDir, '.qwen', 'nested', '..'),
        userAgentSkillsDirOverride: join(homeDir, '.agents', 'skills'),
      });
      for (const overrides of [
        { globalConfigDirOverride: join(otherCwd, 'config') },
        { userAgentSkillsDirOverride: join(otherCwd, 'skills') },
      ]) {
        await expect(
          service.initializeUserResources({ ...options, ...overrides }),
        ).rejects.toThrow(/already fixed/);
        expect(() =>
          service.getUserResource({ ...options, ...overrides }),
        ).toThrow(/already fixed/);
      }
      await service.dispose();
      await expect(service.initializeUserResources(options)).rejects.toThrow(
        /disposed/,
      );
    },
  );

  it('recovers the startup Skill source using the captured user options', async () => {
    const { service, options, homeDir, otherCwd } = await fixture();
    await markdown(homeDir, 'agents', 'shared', 'User');
    const startupOptions = { ...options, loadFromAgentsDirectory: true };
    await service.initializeUserResources(startupOptions);
    // The caller's settings object may change after startup.
    startupOptions.homeDir = otherCwd;
    startupOptions.loadFromAgentsDirectory = false;
    const first = session(service, options);
    await first.watcherReady;
    const watcher = state.watchers.find((watcher) =>
      watcher.requests.some(
        ({ request }) => request.path === join(homeDir, '.qwen', 'skills'),
      ),
    )!;
    watcher.options?.onError?.(new Error('backend failed'));
    const next = session(service, {
      ...options,
      cwd: otherCwd,
      loadFromAgentsDirectory: false,
    });
    try {
      await next.watcherReady;
      await service.initializeUserResources({
        ...options,
        loadFromAgentsDirectory: false,
      });
      expect(
        next.user.agents
          .getAllDiscoveredAgents()
          .find((agent) => agent.name === 'shared')?.description,
      ).toBe('User');
      // Rewarming retains the process's original compatibility directory even
      // though this workspace and the repeated initializer disable it.
      expect(registrations(join(homeDir, '.agents', 'skills'))).toHaveLength(1);
    } finally {
      await Promise.all([first.release(), next.release()]);
    }
  });

  it('retries startup loading after a transient provider failure', async () => {
    const { service, options } = await fixture();
    vi.spyOn(UserAgentProvider.prototype, 'load').mockRejectedValueOnce(
      new Error('transient read'),
    );
    await expect(service.initializeUserResources(options)).rejects.toThrow(
      'transient read',
    );
    await expect(
      service.initializeUserResources(options),
    ).resolves.toBeUndefined();
  });

  it('keeps shared user Agents and OutputStyles stable until explicit reload', async () => {
    const { service, options, homeDir, cwd, otherCwd } = await fixture();
    await markdown(homeDir, 'agents', 'shared', 'Before');
    await markdown(homeDir, 'output-styles', 'shared', 'Before');
    await markdown(cwd, 'agents', 'shared', 'Project');
    const agents = vi.spyOn(UserAgentProvider.prototype, 'load');
    const styles = vi.spyOn(OutputStyleProvider.prototype, 'load');
    const first = session(service, options);
    const second = session(service, { ...options, cwd: otherCwd });
    try {
      await Promise.all([first.ready, second.ready]);
      expect(first.user).toBe(second.user);
      expect(agents).toHaveBeenCalledTimes(1);
      expect(styles.mock.contexts.filter((provider) =>
        provider instanceof OutputStyleProvider && provider.source === 'userSettings',
      )).toHaveLength(1);
      expect(registrations(join(homeDir, '.qwen', 'agents'))).toHaveLength(0);
      expect(registrations(join(homeDir, '.qwen', 'output-styles'))).toHaveLength(0);

      await markdown(homeDir, 'agents', 'shared', 'After');
      await markdown(homeDir, 'output-styles', 'shared', 'After');
      expect(first.user.agents.getAllDiscoveredAgents()[0].description).toBe('Before');
      expect(second.user.outputStyles.getAllDiscoveredOutputStyles()[0].prompt).toBe('Before');
      await Promise.all([first.user.reloadAgents(), first.user.reloadOutputStyles()]);
      expect(second.user.agents.getAllDiscoveredAgents()[0].description).toBe('After');
      expect(second.user.outputStyles.getAllDiscoveredOutputStyles()[0].prompt).toBe('After');
      expect(first.project.agents.getAllDiscoveredAgents()[0].description).toBe('Project');
    } finally {
      await Promise.all([first.release(), second.release()]);
    }
  });

});
