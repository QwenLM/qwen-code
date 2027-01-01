/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  chmod,
  mkdtemp,
  readFile,
  writeFile,
  rm,
  stat,
  symlink,
  rename,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseJsoncObject } from '@qwen-code/settings/utils/jsonc-editor.js';
import { it, expect } from 'vitest';
import { prSettings } from './github-pr-settings.js';

const modelServiceId = 'test-flash(openai)';
const repository = 'github.com/team/repo';

function registryWith(runtimes: Record<string, unknown>) {
  return {
    getByWorkspaceId: (id: string) => runtimes[id],
  } as unknown as Parameters<typeof prSettings>[0];
}

async function setup() {
  const dir = await mkdtemp(join(tmpdir(), 'pr-settings-'));
  const paths = ['defaults', 'settings.json', 'system'].map((name) =>
    join(dir, name),
  );
  await writeFile(
    join(dir, 'github-pr-operator.json'),
    JSON.stringify({
      secret: 'x'.repeat(32),
      bundleDir: '/cli',
      image: 'sha256:' + 'a'.repeat(64),
      flashCatalog: {
        [modelServiceId]: {
          model: 'test-flash',
          apiKey: 'private',
          upstream: 'https://example.invalid',
        },
      },
    }),
    { mode: 0o600 },
  );
  return { dir, paths };
}

function asRecord(value: unknown) {
  return value as Record<string, unknown>;
}

async function storedTasks(path: string) {
  const root = parseJsoncObject(await readFile(path, 'utf8'));
  return asRecord(
    asRecord(asRecord(root['serve'])['eventInbox'])['githubPrTasks'],
  );
}

it.skipIf(process.platform === 'win32')(
  'edits only private user settings, validates routes and rejects stale saves',
  async () => {
    const { dir, paths } = await setup();
    try {
      await writeFile(paths[1]!, '{\n// keep\n"unrelated":true\n}');
      const runtimes: Record<string, unknown> = {
        ws: {
          trusted: true,
          workspaceId: 'ws',
          generationGuard: { closed: false },
        },
      };
      const registry = registryWith(runtimes);
      const view = await prSettings(registry, undefined, paths);
      expect(view).toMatchObject({
        enabled: false,
        modelServiceId: '',
        maxConcurrentTasks: 1,
        repositories: {},
      });
      expect(view.models).toEqual([modelServiceId]);
      expect(JSON.stringify(view)).not.toContain('private');
      const body = {
        revision: view.revision,
        enabled: true,
        modelServiceId,
        maxConcurrentTasks: 2,
        repositories: { [repository]: 'ws' },
      };
      for (const change of [
        { maxConcurrentTasks: 17 },
        { maxConcurrentTasks: 0 },
        { maxConcurrentTasks: 1.5 },
        { actions: { 'verify-pr': { enabled: true } } },
        { models: 'x' },
        { repositories: { 'example.org/team/repo': 'ws' } },
        {
          repositories: {
            [repository]: 'ws',
            'github.com/team/Repo': 'ws',
          },
        },
        { modelServiceId: 'other' },
        { repositories: { [repository]: 'wrong' } },
        { enabled: true, repositories: {}, modelServiceId: '' },
        { enabled: true, modelServiceId: '' },
        { secret: 'no' },
      ])
        await expect(
          prSettings(registry, { ...body, ...change }, paths),
        ).rejects.toThrow();
      const saved = await prSettings(registry, body, paths);
      expect(saved).toMatchObject({ ...body, revision: expect.any(String) });
      await expect(prSettings(registry, body, paths)).rejects.toThrow(
        'Settings changed',
      );
      const readBack = await prSettings(registry, undefined, paths);
      expect(readBack).toMatchObject({
        revision: saved.revision,
        enabled: true,
        modelServiceId,
        maxConcurrentTasks: 2,
        repositories: { [repository]: 'ws' },
      });
      await prSettings(
        registry,
        { ...readBack, enabled: false, repositories: {} },
        paths,
      );
      const disabled = await prSettings(registry, undefined, paths);
      expect(disabled.enabled).toBe(false);
      expect(disabled.repositories).toEqual({});
      const text = await readFile(paths[1]!, 'utf8');
      expect(text).toContain('// keep');
      expect(text).toContain('unrelated');
      await chmod(paths[1]!, 0o664);
      await expect(
        prSettings(registry, undefined, paths),
      ).resolves.toMatchObject({ enabled: false });
      await chmod(paths[1]!, 0o666);
      await expect(prSettings(registry, undefined, paths)).rejects.toThrow(
        'Unsafe settings file',
      );
      await chmod(paths[1]!, 0o644);
      const getuid = process.getuid;
      process.getuid = () => (getuid?.() ?? 0) + 1;
      try {
        await expect(prSettings(registry, undefined, paths)).rejects.toThrow(
          'Unsafe settings file',
        );
      } finally {
        process.getuid = getuid;
      }
      await writeFile(
        paths[2]!,
        JSON.stringify({
          serve: { eventInbox: { githubPrTasks: { enabled: false } } },
        }),
        { mode: 0o644 },
      );
      await expect(prSettings(registry, undefined, paths)).rejects.toThrow(
        'Managed',
      );
      await writeFile(
        paths[2]!,
        JSON.stringify({
          serve: { eventInbox: { githubPrTasks: null } },
        }),
        { mode: 0o644 },
      );
      await expect(prSettings(registry, undefined, paths)).rejects.toThrow(
        'Managed',
      );
      await writeFile(
        paths[0]!,
        JSON.stringify({
          serve: { eventInbox: { githubPrTasks: { enabled: false } } },
        }),
        { mode: 0o644 },
      );
      await rm(paths[2]!);
      await expect(prSettings(registry, undefined, paths)).rejects.toThrow(
        'Managed',
      );
      await rm(paths[0]!);
      await rename(paths[1]!, paths[1]! + '.real');
      await symlink(paths[1]! + '.real', paths[1]!);
      await expect(prSettings(registry, undefined, paths)).rejects.toThrow();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
);

it.skipIf(process.platform === 'win32')(
  'checks workspace liveness only when enabling or changing mappings',
  async () => {
    const { dir, paths } = await setup();
    try {
      await writeFile(paths[1]!, '{}');
      const runtimes: Record<string, unknown> = {
        ws: {
          trusted: true,
          workspaceId: 'ws',
          generationGuard: { closed: false },
        },
      };
      const registry = registryWith(runtimes);
      const view = await prSettings(registry, undefined, paths);
      const body = {
        revision: view.revision,
        enabled: true,
        modelServiceId,
        maxConcurrentTasks: 2,
        repositories: { [repository]: 'ws' },
      };
      for (const { id, runtime } of [
        { id: 'missing', runtime: undefined },
        {
          id: 'untrusted',
          runtime: {
            trusted: false,
            workspaceId: 'untrusted',
            generationGuard: { closed: false },
          },
        },
        {
          id: 'closed',
          runtime: {
            trusted: true,
            workspaceId: 'closed',
            generationGuard: { closed: true },
          },
        },
        {
          id: 'unguarded',
          runtime: { trusted: true, workspaceId: 'unguarded' },
        },
        {
          id: 'scratch',
          runtime: {
            trusted: true,
            workspaceId: 'scratch',
            generationGuard: { closed: false },
            provenance: 'managed-scratch',
          },
        },
        {
          id: 'ssh',
          runtime: {
            trusted: true,
            workspaceId: 'ssh',
            generationGuard: { closed: false },
            routeFileSystemFactory: {
              sshWorkspace: { host: 'remote', directory: '/' },
            },
          },
        },
        {
          id: 'other',
          runtime: {
            trusted: true,
            workspaceId: 'ws',
            generationGuard: { closed: false },
          },
        },
      ]) {
        if (runtime) runtimes[id] = runtime;
        await expect(
          prSettings(
            registry,
            { ...body, repositories: { [repository]: id } },
            paths,
          ),
        ).rejects.toThrow('Workspace unavailable');
      }
      runtimes['ws'] = {
        trusted: true,
        workspaceId: 'ws',
        generationGuard: { closed: false },
        provenance: 'existing',
      };
      const saved = await prSettings(registry, body, paths);
      expect(saved.enabled).toBe(true);
      const enabledView = await prSettings(registry, undefined, paths);
      delete runtimes['ws'];
      const edited = await prSettings(
        registry,
        { ...enabledView, maxConcurrentTasks: 3 },
        paths,
      );
      expect(edited.maxConcurrentTasks).toBe(3);
      const nextView = await prSettings(registry, undefined, paths);
      expect(nextView.enabled).toBe(true);
      await expect(
        prSettings(
          registry,
          { ...nextView, repositories: { [repository]: 'gone' } },
          paths,
        ),
      ).rejects.toThrow('Workspace unavailable');
      const disabled = await prSettings(
        registry,
        {
          ...nextView,
          enabled: false,
          repositories: { [repository]: 'gone' },
        },
        paths,
      );
      expect(disabled.enabled).toBe(false);
      expect(disabled.repositories).toEqual({ [repository]: 'gone' });
      const disabledView = await prSettings(registry, undefined, paths);
      expect(disabledView.repositories).toEqual({ [repository]: 'gone' });
      await expect(
        prSettings(registry, { ...disabledView, enabled: true }, paths),
      ).rejects.toThrow('Workspace unavailable');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
);

it.skipIf(process.platform === 'win32')(
  'sanitizes stored states for reads and preserves stored review fields',
  async () => {
    const { dir, paths } = await setup();
    try {
      const runtimes: Record<string, unknown> = {
        ws: {
          trusted: true,
          workspaceId: 'ws',
          generationGuard: { closed: false },
        },
      };
      const registry = registryWith(runtimes);
      await writeFile(
        paths[1]!,
        JSON.stringify({
          serve: {
            eventInbox: {
              githubPrTasks: {
                enabled: false,
                maxConcurrentTasks: 0,
                actions: {
                  review: {
                    enabled: false,
                    modelServiceId: 'old-model(openai)',
                    custom: 'keep',
                  },
                },
                repositories: {
                  [repository]: 'ws',
                  'gitlab.com/team/repo': 'ws',
                  [repository.toUpperCase()]: 'ignored',
                },
              },
            },
          },
        }),
      );
      const view = await prSettings(registry, undefined, paths);
      expect(view).toMatchObject({
        enabled: false,
        modelServiceId: '',
        maxConcurrentTasks: 1,
        repositories: { [repository]: 'ws' },
      });
      const saved = await prSettings(
        registry,
        { ...view, maxConcurrentTasks: 3 },
        paths,
      );
      expect(saved).toMatchObject({
        enabled: false,
        modelServiceId: '',
        maxConcurrentTasks: 3,
        repositories: { [repository]: 'ws' },
      });
      const stored = await storedTasks(paths[1]!);
      expect(asRecord(asRecord(stored['actions'])['review'])).toMatchObject({
        enabled: false,
        modelServiceId: 'old-model(openai)',
        custom: 'keep',
      });
      await writeFile(
        paths[1]!,
        JSON.stringify({
          serve: {
            eventInbox: {
              githubPrTasks: {
                enabled: true,
                maxConcurrentTasks: 2,
                actions: {
                  review: {
                    enabled: true,
                    modelServiceId: 'old-model(openai)',
                    custom: 'keep',
                  },
                },
                repositories: { [repository]: 'ws' },
              },
            },
          },
        }),
      );
      const dropped = await prSettings(registry, undefined, paths);
      expect(dropped).toMatchObject({
        enabled: false,
        modelServiceId: '',
        maxConcurrentTasks: 2,
        repositories: { [repository]: 'ws' },
      });
      const kept = await prSettings(
        registry,
        { ...dropped, maxConcurrentTasks: 3 },
        paths,
      );
      expect(kept.enabled).toBe(false);
      expect(
        asRecord(asRecord((await storedTasks(paths[1]!))['actions'])['review']),
      ).toMatchObject({
        enabled: false,
        modelServiceId: 'old-model(openai)',
        custom: 'keep',
      });
      const current = await prSettings(registry, undefined, paths);
      const enabled = await prSettings(
        registry,
        { ...current, enabled: true, modelServiceId },
        paths,
      );
      expect(enabled).toMatchObject({ enabled: true, modelServiceId });
      const tasks = await storedTasks(paths[1]!);
      expect(tasks['maxConcurrentTasks']).toBe(3);
      expect(asRecord(asRecord(tasks['actions'])['review'])).toMatchObject({
        enabled: true,
        modelServiceId,
        custom: 'keep',
      });
      expect(await prSettings(registry, undefined, paths)).toMatchObject({
        enabled: true,
        modelServiceId,
        maxConcurrentTasks: 3,
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
);

it.skipIf(process.platform === 'win32')(
  'reports enabled only when master, review, model, and mappings are usable',
  async () => {
    const { dir, paths } = await setup();
    try {
      const registry = registryWith({});
      for (const tasks of [
        {
          enabled: true,
          actions: { review: { enabled: false, modelServiceId } },
          repositories: { [repository]: 'ws' },
        },
        {
          enabled: false,
          actions: { review: { enabled: true, modelServiceId } },
          repositories: { [repository]: 'ws' },
        },
        {
          enabled: true,
          actions: { review: { enabled: true, modelServiceId } },
          repositories: {},
        },
        {
          enabled: true,
          actions: { review: { enabled: true, modelServiceId } },
          repositories: { [repository]: 'ws' },
        },
      ]) {
        await writeFile(
          paths[1]!,
          JSON.stringify({
            serve: { eventInbox: { githubPrTasks: tasks } },
          }),
        );
        const view = await prSettings(registry, undefined, paths);
        expect(view.enabled).toBe(
          tasks.enabled &&
            tasks.actions.review.enabled &&
            Object.keys(tasks.repositories).length > 0,
        );
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
);

it.skipIf(process.platform === 'win32')(
  'reports stored verify-pr state but refuses to save it',
  async () => {
    const { dir, paths } = await setup();
    try {
      await writeFile(
        paths[1]!,
        JSON.stringify({
          serve: {
            eventInbox: {
              githubPrTasks: {
                enabled: false,
                actions: { 'verify-pr': { enabled: true } },
              },
            },
          },
        }),
      );
      const registry = registryWith({});
      const view = await prSettings(registry, undefined, paths);
      expect(view).toMatchObject({ enabled: false, repositories: {} });
      await expect(
        prSettings(registry, { ...view, maxConcurrentTasks: 2 }, paths),
      ).rejects.toThrow('Verification unavailable');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
);

it.skipIf(process.platform === 'win32')(
  'creates a missing user settings file with private permissions',
  async () => {
    const { dir, paths } = await setup();
    try {
      const registry = registryWith({});
      const view = await prSettings(registry, undefined, paths);
      const previous = process.umask(0o002);
      try {
        const saved = await prSettings(
          registry,
          {
            ...view,
            maxConcurrentTasks: 2,
            repositories: { [repository]: 'ws' },
          },
          paths,
        );
        expect(saved.maxConcurrentTasks).toBe(2);
        expect((await stat(paths[1]!)).mode & 0o777).toBe(0o600);
      } finally {
        process.umask(previous);
      }
      expect(
        (await prSettings(registry, undefined, paths)).repositories,
      ).toEqual({ [repository]: 'ws' });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
);

it('accepts stored settings bits Windows synthesizes as world-writable', async () => {
  const { dir, paths } = await setup();
  try {
    await writeFile(
      paths[1]!,
      JSON.stringify({
        serve: { eventInbox: { githubPrTasks: { enabled: false } } },
      }),
      { mode: 0o600 },
    );
    if (process.platform !== 'win32') await chmod(paths[1]!, 0o666);
    const registry = registryWith({});
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    const getuid = Object.getOwnPropertyDescriptor(process, 'getuid');
    try {
      Object.defineProperty(process, 'platform', {
        ...platform,
        value: 'win32',
      });
      if (getuid)
        Object.defineProperty(process, 'getuid', {
          ...getuid,
          value: undefined,
        });
      await expect(
        prSettings(registry, undefined, paths),
      ).resolves.toMatchObject({ enabled: false });
    } finally {
      Object.defineProperty(process, 'platform', platform);
      if (getuid) Object.defineProperty(process, 'getuid', getuid);
    }
    if (process.platform !== 'win32')
      await expect(prSettings(registry, undefined, paths)).rejects.toThrow(
        'Unsafe settings file',
      );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it.skipIf(process.platform === 'win32')(
  'preserves the stored review model when the operator catalog is unavailable',
  async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pr-settings-model-'));
    try {
      const paths = ['defaults', 'settings.json', 'system'].map((name) =>
        join(dir, name),
      );
      await writeFile(
        paths[1]!,
        JSON.stringify({
          serve: {
            eventInbox: {
              githubPrTasks: {
                enabled: false,
                actions: {
                  review: { enabled: false, modelServiceId: 'stored(openai)' },
                },
              },
            },
          },
        }),
      );
      const registry = {
        getByWorkspaceId: () => ({
          trusted: true,
          workspaceId: 'ws',
          provenance: 'existing',
          generationGuard: { closed: false },
        }),
      } as unknown as Parameters<typeof prSettings>[0];
      const view = await prSettings(registry, undefined, paths);
      expect(view.models).toEqual([]);
      expect(view.modelServiceId).toBe('');
      const saved = await prSettings(
        registry,
        {
          revision: view.revision,
          enabled: false,
          modelServiceId: '',
          maxConcurrentTasks: 2,
          repositories: {},
        },
        paths,
      );
      expect(saved.modelServiceId).toBe('');
      expect(JSON.parse(await readFile(paths[1]!, 'utf8'))).toMatchObject({
        serve: {
          eventInbox: {
            githubPrTasks: {
              actions: {
                review: { modelServiceId: 'stored(openai)' },
              },
            },
          },
        },
      });
      await writeFile(
        join(dir, 'github-pr-operator.json'),
        JSON.stringify({
          secret: 'x'.repeat(32),
          bundleDir: '/cli',
          image: 'sha256:' + 'a'.repeat(64),
          flashCatalog: {
            'stored(openai)': {
              model: 'stored',
              apiKey: 'private',
              upstream: 'https://example.invalid',
            },
          },
        }),
        { mode: 0o600 },
      );
      const withCatalog = await prSettings(registry, undefined, paths);
      expect(withCatalog.models).toEqual(['stored(openai)']);
      expect(withCatalog.modelServiceId).toBe('stored(openai)');
      const cleared = await prSettings(
        registry,
        {
          revision: withCatalog.revision,
          enabled: false,
          modelServiceId: '',
          maxConcurrentTasks: 2,
          repositories: {},
        },
        paths,
      );
      expect(cleared.modelServiceId).toBe('');
      expect(
        JSON.parse(await readFile(paths[1]!, 'utf8')).serve.eventInbox
          .githubPrTasks.actions.review.modelServiceId,
      ).toBeUndefined();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
);
