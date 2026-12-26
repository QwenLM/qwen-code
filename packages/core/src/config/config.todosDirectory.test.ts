/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Mock } from 'vitest';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { ConfigParameters } from './config.js';
import { Config, deriveAgentConfig } from './config.js';
import { Storage } from './storage.js';
import { TodoWriteTool } from '../tools/todoWrite.js';

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const mocked = {
    ...actual,
    readdirSync: vi.fn().mockReturnValue([]),
    realpathSync: vi.fn((p: fs.PathLike) => p.toString()),
  };
  return {
    ...mocked,
    default: mocked,
  };
});

describe('todos directory config', () => {
  const baseParams: ConfigParameters = {
    cwd: '/tmp',
    targetDir: '/path/to/target',
    debugMode: false,
    model: 'test-model',
    telemetry: { enabled: false },
    chatRecording: false,
    usageStatisticsEnabled: false,
    overrideExtensions: [],
  };

  beforeEach(() => {
    vi.clearAllMocks();
    (fs.readdirSync as Mock).mockReturnValue([]);
    vi.mocked(fs.realpathSync).mockImplementation((p) => p.toString());
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('should use configured todosDirectory for todo directory path', () => {
    const config = new Config({
      ...baseParams,
      todosDirectory: './project-todos',
    });

    expect(config.getTodosDir()).toBe(
      path.join(path.resolve(baseParams.targetDir), 'project-todos'),
    );
    expect(config.isTodosDirectoryConfigured()).toBe(true);
  });

  it('should track when todosDirectory is not configured', () => {
    const config = new Config(baseParams);

    expect(config.isTodosDirectoryConfigured()).toBe(false);
  });

  it('should warn when configured todosDirectory hides a legacy todo file', () => {
    const targetDir = path.resolve(baseParams.targetDir);
    const currentTodosDir = path.join(targetDir, 'project-todos');
    const legacyTodosDir = Storage.getTodosDir();
    (fs.readdirSync as Mock).mockImplementation((pathToCheck) => {
      const resolvedPath = pathToCheck.toString();
      if (resolvedPath === currentTodosDir) {
        return [];
      }
      if (resolvedPath === legacyTodosDir) {
        return ['other-session.json'];
      }
      return [];
    });

    const config = new Config({
      ...baseParams,
      todosDirectory: './project-todos',
    });

    expect(config.getWarnings()).toContainEqual(
      expect.stringContaining(legacyTodosDir),
    );
    expect(config.getWarnings()).toContainEqual(
      expect.stringContaining('todosDirectory is configured'),
    );
  });

  it('should not warn when configured todosDirectory already contains the legacy todo files', () => {
    const targetDir = path.resolve(baseParams.targetDir);
    const currentTodosDir = path.join(targetDir, 'project-todos');
    const legacyTodosDir = Storage.getTodosDir();
    (fs.readdirSync as Mock).mockImplementation((pathToCheck) => {
      const resolvedPath = pathToCheck.toString();
      if (resolvedPath === currentTodosDir) {
        return ['other-session.json'];
      }
      if (resolvedPath === legacyTodosDir) {
        return ['other-session.json'];
      }
      return [];
    });

    const config = new Config({
      ...baseParams,
      todosDirectory: './project-todos',
    });

    expect(config.getWarnings()).not.toContainEqual(
      expect.stringContaining('todosDirectory is configured'),
    );
  });

  it('should surface legacy todo directory read failures as warnings', () => {
    const legacyError = new Error('EACCES') as NodeJS.ErrnoException;
    legacyError.code = 'EACCES';
    (fs.readdirSync as Mock).mockImplementation((pathToCheck) => {
      const resolvedPath = pathToCheck.toString();
      if (
        resolvedPath ===
        path.join(path.resolve(baseParams.targetDir), 'project-todos')
      ) {
        return [];
      }
      throw legacyError;
    });

    const config = new Config({
      ...baseParams,
      todosDirectory: './project-todos',
    });

    expect(config.getWarnings()).toContainEqual(
      expect.stringContaining('Failed to read todo directory'),
    );
  });

  it('should warn once when configured todosDirectory is an unreadable legacy dir', () => {
    const currentTodosDir = path.join(
      path.resolve(baseParams.targetDir),
      'project-todos',
    );
    const legacyTodos = vi
      .spyOn(Storage, 'getTodosDir')
      .mockReturnValue(currentTodosDir);
    const legacyError = new Error('EACCES') as NodeJS.ErrnoException;
    legacyError.code = 'EACCES';
    (fs.readdirSync as Mock).mockImplementation(() => {
      throw legacyError;
    });

    try {
      const config = new Config({
        ...baseParams,
        todosDirectory: './project-todos',
      });

      expect(
        config
          .getWarnings()
          .filter((warning) =>
            warning.includes('Failed to read todo directory'),
          ),
      ).toHaveLength(1);
    } finally {
      legacyTodos.mockRestore();
    }
  });

  it('should reject configured todosDirectory outside targetDir', () => {
    expect(
      () =>
        new Config({
          ...baseParams,
          todosDirectory: '../project-todos',
        }),
    ).toThrow('todosDirectory must resolve within the project root');
  });

  it('should still write todos after relocateWorkingDirectory', async () => {
    const targetDir = await mkdtemp(path.join(os.tmpdir(), 'todos-anchor-'));
    const otherDir = await mkdtemp(
      path.join(os.tmpdir(), 'todos-anchor-other-'),
    );
    try {
      const config = new Config({
        ...baseParams,
        targetDir,
        todosDirectory: './project-todos',
      });
      await config.relocateWorkingDirectory(otherDir, undefined, {
        skipProcessChdir: true,
        skipArtifactMigration: true,
      });

      const result = await new TodoWriteTool(config)
        .build({
          todos: [{ id: '1', content: 'Keep the list', status: 'pending' }],
        })
        .execute(new AbortController().signal);

      expect(result.returnDisplay).toEqual(
        expect.objectContaining({
          type: 'todo_list',
          todos: [{ id: '1', content: 'Keep the list', status: 'pending' }],
        }),
      );
      expect(config.getTargetDir()).toBe(otherDir);
      expect(config.getTodosDir()).toBe(path.join(targetDir, 'project-todos'));
      const written = JSON.parse(
        await readFile(
          path.join(
            targetDir,
            'project-todos',
            `${config.getSessionId()}.json`,
          ),
          'utf-8',
        ),
      ) as { todos: Array<{ id: string; content: string; status: string }> };
      expect(written.todos).toEqual([
        { id: '1', content: 'Keep the list', status: 'pending' },
      ]);
    } finally {
      await rm(targetDir, { recursive: true, force: true });
      await rm(otherDir, { recursive: true, force: true });
    }
  });

  it('should write todos from a derived agent config whose cwd differs from the project root', async () => {
    const targetDir = await mkdtemp(path.join(os.tmpdir(), 'todos-derived-'));
    const agentCwd = await mkdtemp(
      path.join(os.tmpdir(), 'todos-derived-agent-'),
    );
    try {
      const config = new Config({
        ...baseParams,
        targetDir,
        todosDirectory: './project-todos',
      });
      // The agent's workspace is outside the base project root. Its todos
      // still belong to the base's configured directory, so containment
      // must anchor at the base Config (inherited through the prototype
      // chain), not at the derived workspace.
      const { config: agentConfig } = deriveAgentConfig(config, agentCwd);
      expect(agentConfig.getTargetDir()).toBe(agentCwd);
      expect(Object.hasOwn(agentConfig, 'todosAnchorTargetDir')).toBe(false);

      const result = await new TodoWriteTool(agentConfig)
        .build({
          todos: [{ id: '1', content: 'Agent task', status: 'pending' }],
        })
        .execute(new AbortController().signal);

      expect(result.returnDisplay).toEqual(
        expect.objectContaining({
          type: 'todo_list',
          todos: [{ id: '1', content: 'Agent task', status: 'pending' }],
        }),
      );
      expect(agentConfig.getTodosAnchorTargetDir()).toBe(targetDir);
      const written = JSON.parse(
        await readFile(
          path.join(
            targetDir,
            'project-todos',
            `${agentConfig.getSessionId()}.json`,
          ),
          'utf-8',
        ),
      ) as { todos: Array<{ id: string; content: string; status: string }> };
      expect(written.todos).toEqual([
        { id: '1', content: 'Agent task', status: 'pending' },
      ]);
      await expect(
        readFile(
          path.join(
            agentCwd,
            'project-todos',
            `${agentConfig.getSessionId()}.json`,
          ),
          'utf-8',
        ),
      ).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      await rm(targetDir, { recursive: true, force: true });
      await rm(agentCwd, { recursive: true, force: true });
    }
  });

  it('should reject configured todosDirectory symlink outside targetDir', () => {
    const targetDir = path.resolve(baseParams.targetDir);
    const todosDir = path.join(targetDir, 'project-todos');
    const outsideTodosDir = path.resolve(
      path.dirname(targetDir),
      'outside-todos',
    );
    vi.mocked(fs.realpathSync).mockImplementation((pathToResolve) => {
      const resolvedPath = pathToResolve.toString();
      if (resolvedPath === targetDir) {
        return targetDir;
      }
      if (resolvedPath === todosDir) {
        return outsideTodosDir;
      }
      return resolvedPath;
    });

    expect(
      () =>
        new Config({
          ...baseParams,
          todosDirectory: './project-todos',
        }),
    ).toThrow('todosDirectory must resolve within the project root');
  });
});
