/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  mkdtemp,
  readFile,
  writeFile,
  rm,
  symlink,
  rename,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it, expect } from 'vitest';
import { prSettings } from './github-pr-settings.js';

it.skipIf(process.platform === 'win32')(
  'edits only private user settings, validates routes and rejects stale saves',
  async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pr-settings-'));
    try {
      const paths = ['defaults', 'settings.json', 'system'].map((name) =>
        join(dir, name),
      );
      const modelServiceId = 'test-flash(openai)';
      await writeFile(paths[1]!, '{\n// keep\n"unrelated":true\n}');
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
      const registry = {
        getByWorkspaceId: () => ({
          trusted: true,
          workspaceId: 'ws',
          generationGuard: { closed: false },
        }),
      } as unknown as Parameters<typeof prSettings>[0];
      const view = await prSettings(registry, undefined, paths);
      expect(view.models).toEqual([modelServiceId]);
      expect(JSON.stringify(view)).not.toContain('private');
      const body = {
        revision: view.revision,
        enabled: true,
        modelServiceId,
        maxConcurrentTasks: 2,
        repositories: { 'github.com/team/repo': 'ws' },
      };
      for (const change of [
        { maxConcurrentTasks: 17 },
        { maxConcurrentTasks: 0 },
        { maxConcurrentTasks: 1.5 },
        { actions: { 'verify-pr': { enabled: true } } },
        { repositories: { 'example.org/team/repo': 'ws' } },
        {
          repositories: {
            'github.com/team/repo': 'ws',
            'github.com/team/Repo': 'ws',
          },
        },
        { modelServiceId: 'other' },
        { repositories: { 'github.com/team/repo': 'wrong' } },
        { secret: 'no' },
      ])
        await expect(
          prSettings(registry, { ...body, ...change }, paths),
        ).rejects.toThrow();
      const saved = await prSettings(registry, body, paths);
      await expect(prSettings(registry, body, paths)).rejects.toThrow(
        'Settings changed',
      );
      await prSettings(
        registry,
        { ...body, revision: saved.revision, enabled: false, repositories: {} },
        paths,
      );
      expect(
        (await prSettings(registry, undefined, paths)).repositories,
      ).toEqual({});
      expect(await readFile(paths[1]!, 'utf8')).toContain('// keep');
      expect(await readFile(paths[1]!, 'utf8')).toContain('unrelated');
      await writeFile(
        paths[2]!,
        JSON.stringify({
          serve: { eventInbox: { githubPrTasks: { enabled: false } } },
        }),
      );
      await expect(prSettings(registry, undefined, paths)).rejects.toThrow(
        'Managed',
      );
      await rm(paths[2]!);
      await rename(paths[1]!, paths[1]! + '.real');
      await symlink(paths[1]! + '.real', paths[1]!);
      await expect(prSettings(registry, undefined, paths)).rejects.toThrow();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
);
