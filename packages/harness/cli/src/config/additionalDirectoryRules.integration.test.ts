/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  buildStartupMemoryPrefix,
  CONFIG_DIR,
  createStartupMemoryContext,
  ENV_CONFIG_DIR,
  ENV_INTEGRATION_TEST,
  ENV_LOAD_RULES_FROM_INCLUDE_DIRECTORIES,
  type Config,
} from '@qwen-code/core';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { createCommand } from '../commands/index.js';
import { handleRootCommand } from '../startup/rootCommandHandler.js';
import { createTestPermissionManager } from '../test-utils/permissionManager.js';
import { loadCliConfig } from './config.js';
import { createCliSettingsService } from './createCliSettingsService.js';
import { getSettingsResolveOptions } from './settings.js';

vi.mock('../startup/rootCommandHandler.js', () => ({
  handleRootCommand: vi.fn(),
}));

it.each([
  {
    name: 'text TUI',
    startupMode: 'interactive',
    args: ['-i', 'test'],
  },
  {
    name: 'JSON TUI',
    startupMode: 'interactive',
    args: ['-i', 'test', '--output-format', 'json'],
  },
  {
    name: 'stream-json headless',
    startupMode: 'headless',
    args: [
      '--print',
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
    ],
  },
] as const)('loads only main workspace Rules in $name even when the SDK env is enabled', async ({
  startupMode,
  args,
}) => {
  const root = await mkdtemp(
    join(await realpath(tmpdir()), 'additional-directory-rules-'),
  );
  const cwd = join(root, 'main');
  const interactive = startupMode === 'interactive';
  const originalArgv = process.argv;
  const settingsService = createCliSettingsService({
    environmentPolicy: 'session',
  });
  let config: Config | undefined;
  try {
    vi.stubEnv(ENV_CONFIG_DIR, join(root, 'user-config'));
    vi.stubEnv(ENV_LOAD_RULES_FROM_INCLUDE_DIRECTORIES, '1');
    for (const name of ['main', 'extra']) {
      const workspace = join(root, name);
      const rules = join(workspace, CONFIG_DIR, 'rules');
      await mkdir(rules, { recursive: true });
      await writeFile(join(workspace, 'AGENTS.md'), `${name} AGENTS instructions`);
      await writeFile(join(rules, 'always.md'), `${name} always-on rule`);
      await writeFile(
        join(rules, 'review.md'),
        `---\ntrigger: model_decision\ndescription: ${name} review description\n---\n${name} review body`,
      );
    }
    await writeFile(
      join(cwd, CONFIG_DIR, 'settings.json'),
      JSON.stringify({
        context: { loadMemoryFromIncludeDirectories: true },
        security: { folderTrust: { enabled: true } },
      }),
    );

    process.argv = [
      'node',
      'cli',
      '--add-dir',
      '../extra',
      '--setting-sources',
      'project',
      ...args,
    ];
    const program = await createCommand(settingsService);
    await program.parseAsync(process.argv);
    const argv = vi.mocked(handleRootCommand).mock.lastCall?.[0];
    if (!argv) throw new Error('Expected the root command to receive argv');

    const settings = settingsService.resolve(
      getSettingsResolveOptions(cwd, ['project']),
    );
    if (interactive) {
      vi.stubEnv('VITEST', undefined);
      vi.stubEnv(ENV_INTEGRATION_TEST, undefined);
    }
    const runtime = await loadCliConfig(
      settings,
      'additional-directory-rules',
      argv,
      {
        cwd,
        startupMode,
        trustedFolder: interactive ? true : undefined,
        settingsService,
        permissionManager: createTestPermissionManager(),
      },
    );
    config = runtime;
    if (interactive) await runtime.initializeForInteractiveStartup();
    await runtime.initialize();

    expect(runtime.getWorkspaceContext().getDirectories()).toContain(
      join(root, 'extra'),
    );
    const prefix = JSON.stringify(
      buildStartupMemoryPrefix(createStartupMemoryContext(runtime)),
    );
    expect(prefix).toContain('main always-on rule');
    expect(prefix).toContain('main review description');
    expect(prefix).toContain('extra AGENTS instructions');
    expect(prefix).not.toContain('extra always-on rule');
    expect(prefix).not.toContain('extra review description');
  } finally {
    process.argv = originalArgv;
    vi.mocked(handleRootCommand).mockClear();
    await config?.dispose();
    await config?.getResourceService().dispose();
    await settingsService.dispose();
    await rm(root, { recursive: true, force: true });
  }
});
