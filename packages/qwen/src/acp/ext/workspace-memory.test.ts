/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SERVE_CONTROL_EXT_METHODS } from '@qwen-code/acp-protocol/child/methods.js';
import { truncateIndexContent, type Config } from '@qwen-code/core';
import {
  createWorkspaceMemoryHandlers,
  MAX_MEMORY_CONTENT_BYTES,
  type WorkspaceMemoryHost,
  type WorkspaceMemoryModelRequest,
} from './workspace-memory.js';

function createFakeConfig(options: {
  sessionId?: string;
  cwd: string;
  projectMemoryDir: string;
  autoMemoryEnabled?: boolean;
  projectScopeEnabled?: boolean;
  userScopeEnabled?: boolean;
  dispose?: () => Promise<void>;
}): Config {
  const autoMemoryEnabled = options.autoMemoryEnabled ?? true;
  const projectScopeEnabled = options.projectScopeEnabled ?? true;
  const userScopeEnabled = options.userScopeEnabled ?? true;
  return {
    getSessionId: () => options.sessionId ?? 'session-1',
    getWorkingDir: () => options.cwd,
    getTargetDir: () => options.cwd,
    isAutoMemoryEnabled: () =>
      autoMemoryEnabled && (projectScopeEnabled || userScopeEnabled),
    isAutoMemoryProjectScopeEnabled: () =>
      autoMemoryEnabled && projectScopeEnabled,
    isAutoMemoryUserScopeEnabled: () => autoMemoryEnabled && userScopeEnabled,
    dispose: options.dispose ?? vi.fn(async () => {}),
    storage: {
      getProjectMemoryTempDir: () => options.projectMemoryDir,
    },
  } as unknown as Config;
}

const CONFIG_HOME_DIR_OVERRIDE_KEY = Symbol.for('cli.configHomeDirOverride');

describe('workspace memory handlers (availability, remember, forget)', () => {
  let root: string;
  let workspaceA: string;
  let workspaceB: string;
  let projectMemA: string;
  let projectMemB: string;
  let prevConfigHomeOverride: string | undefined;

  beforeEach(async () => {
    root = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-ws-mem-')),
    );
    workspaceA = path.join(root, 'workspace-a');
    workspaceB = path.join(root, 'workspace-b');
    projectMemA = path.join(root, 'qwen-home', 'projects', 'ws-a', 'memory');
    projectMemB = path.join(root, 'qwen-home', 'projects', 'ws-b', 'memory');
    await Promise.all([
      fs.mkdir(workspaceA, { recursive: true }),
      fs.mkdir(workspaceB, { recursive: true }),
      fs.mkdir(path.join(root, 'qwen-home'), { recursive: true }),
    ]);
    const globalObj = globalThis as Record<symbol, string | undefined>;
    prevConfigHomeOverride = globalObj[CONFIG_HOME_DIR_OVERRIDE_KEY];
    globalObj[CONFIG_HOME_DIR_OVERRIDE_KEY] = path.join(root, 'qwen-home');
  });

  afterEach(async () => {
    const globalObj = globalThis as Record<symbol, string | undefined>;
    if (prevConfigHomeOverride === undefined) {
      delete globalObj[CONFIG_HOME_DIR_OVERRIDE_KEY];
    } else {
      globalObj[CONFIG_HOME_DIR_OVERRIDE_KEY] = prevConfigHomeOverride;
    }
    await fs.rm(root, { recursive: true, force: true });
  });

  function setup(options: {
    sessions?: Array<{ id: string; config: Config }>;
    primaryDirectory?: string;
    isWorkspaceTrusted?: (dir: string) => boolean;
    createDetachedConfig?: (cwd: string) => Promise<Config>;
    runModel?: (req: WorkspaceMemoryModelRequest) => Promise<string>;
    timeoutMs?: number;
    signal?: AbortSignal;
  }) {
    const map = new Map(
      (options.sessions ?? []).map(({ id, config }) => [id, config]),
    );
    const host: WorkspaceMemoryHost = {
      getActiveSessionIds: () => [...map.keys()],
      getSessionConfig: (id) => map.get(id),
      getPrimaryDirectory: () => options.primaryDirectory ?? workspaceA,
      isWorkspaceTrusted: options.isWorkspaceTrusted ?? (() => true),
      ...(options.createDetachedConfig
        ? { createDetachedConfig: options.createDetachedConfig }
        : {}),
      ...(options.runModel ? { runModel: options.runModel } : {}),
      ...(options.timeoutMs !== undefined
        ? { timeoutMs: options.timeoutMs }
        : {}),
      ...(options.signal ? { signal: options.signal } : {}),
    };
    const entries = createWorkspaceMemoryHandlers(host);
    const table = Object.fromEntries(entries) as Record<
      string,
      (params: Record<string, unknown>) => Promise<unknown>
    >;
    return {
      availability: (params: Record<string, unknown>) =>
        table[SERVE_CONTROL_EXT_METHODS.workspaceMemoryRememberAvailability]!(
          params,
        ),
      remember: (params: Record<string, unknown>) =>
        table[SERVE_CONTROL_EXT_METHODS.workspaceMemoryRemember]!(params),
      forget: (params: Record<string, unknown>) =>
        table[SERVE_CONTROL_EXT_METHODS.workspaceMemoryForget]!(params),
    };
  }

  describe('availability', () => {
    it('returns true when a matching live session has auto-memory enabled', async () => {
      const api = setup({
        sessions: [
          {
            id: 's1',
            config: createFakeConfig({
              cwd: workspaceA,
              projectMemoryDir: projectMemA,
            }),
          },
        ],
      });
      await expect(api.availability({ cwd: workspaceA })).resolves.toEqual({
        available: true,
      });
    });

    it('returns false when there is no active session', async () => {
      const api = setup({ sessions: [] });
      await expect(api.availability({ cwd: workspaceA })).resolves.toEqual({
        available: false,
      });
    });

    it('returns false when auto-memory is disabled', async () => {
      const api = setup({
        sessions: [
          {
            id: 's1',
            config: createFakeConfig({
              cwd: workspaceA,
              projectMemoryDir: projectMemA,
              autoMemoryEnabled: false,
            }),
          },
        ],
      });
      await expect(api.availability({ cwd: workspaceA })).resolves.toEqual({
        available: false,
      });
    });

    it('returns false when cwd does not match any active session (no cross-workspace fallback)', async () => {
      const api = setup({
        sessions: [
          {
            id: 's1',
            config: createFakeConfig({
              cwd: workspaceB,
              projectMemoryDir: projectMemB,
            }),
          },
        ],
      });
      await expect(api.availability({ cwd: workspaceA })).resolves.toEqual({
        available: false,
      });
    });
  });

  describe('remember', () => {
    it('creates and updates memories, keeps filename on update, and places request before existing memories', async () => {
      const prompts: string[] = [];
      const answers = [
        '```json\n' +
          JSON.stringify({
            action: 'create',
            scope: 'project',
            name: 'package-manager',
            description: 'Uses pnpm for JS',
            type: 'project',
            content: 'Always use pnpm.',
          }) +
          '\n```',
        JSON.stringify({
          action: 'update',
          target: 'project/package-manager.md',
          scope: 'project',
          name: 'package-manager',
          description: 'Switched to bun for JS',
          type: 'project',
          content: 'Always use bun.',
        }),
      ];
      const api = setup({
        sessions: [
          {
            id: 's1',
            config: createFakeConfig({
              cwd: workspaceA,
              projectMemoryDir: projectMemA,
            }),
          },
        ],
        runModel: async (req) => {
          prompts.push(req.prompt);
          return answers.shift()!;
        },
      });

      const created = await api.remember({
        cwd: workspaceA,
        content: 'We use pnpm',
        contextMode: 'clean',
        scope: 'project',
      });
      const expectedFile = path.join(projectMemA, 'package-manager.md');
      expect(created).toEqual({
        summary: 'Memory created: Uses pnpm for JS',
        filesTouched: [expectedFile],
        touchedScopes: ['project'],
      });
      expect(await fs.readFile(expectedFile, 'utf8')).toContain(
        'Always use pnpm.',
      );
      expect(
        await fs.readFile(path.join(projectMemA, 'MEMORY.md'), 'utf8'),
      ).toContain('- [package-manager](package-manager.md) — Uses pnpm for JS');

      const updated = await api.remember({
        cwd: workspaceA,
        content: 'Now we use bun',
        contextMode: 'workspace',
        scope: 'project',
      });
      expect(updated).toEqual({
        summary: 'Memory updated: Switched to bun for JS',
        filesTouched: [expectedFile],
        touchedScopes: ['project'],
      });
      expect(await fs.readFile(expectedFile, 'utf8')).toContain(
        'Always use bun.',
      );
      const indexAfter = await fs.readFile(
        path.join(projectMemA, 'MEMORY.md'),
        'utf8',
      );
      expect(indexAfter).toContain('Switched to bun for JS');
      expect(indexAfter).not.toContain('Uses pnpm for JS');

      // Second prompt must list the user's request before existing memories.
      const secondPrompt = prompts[1]!;
      expect(secondPrompt.indexOf('Now we use bun')).toBeGreaterThan(-1);
      expect(secondPrompt.indexOf('Always use pnpm.')).toBeGreaterThan(
        secondPrompt.indexOf('Now we use bun'),
      );
      expect(secondPrompt.slice(0, 80)).not.toContain('Always use pnpm.');
    });

    it('rejects invalid params with -32602', async () => {
      const api = setup({
        sessions: [
          {
            id: 's1',
            config: createFakeConfig({
              cwd: workspaceA,
              projectMemoryDir: projectMemA,
            }),
          },
        ],
      });
      for (const bad of [
        { cwd: workspaceA, content: '   ', contextMode: 'workspace' },
        {
          cwd: workspaceA,
          content: 'a'.repeat(MAX_MEMORY_CONTENT_BYTES + 1),
          contextMode: 'workspace',
        },
        { cwd: workspaceA, content: 'fact', contextMode: 'bogus' },
        {
          cwd: workspaceA,
          content: 'fact',
          contextMode: 'workspace',
          scope: 'team',
        },
      ]) {
        await expect(api.remember(bad)).rejects.toMatchObject({ code: -32602 });
      }
    });

    it('returns -32009 managed_memory_unavailable when session missing, memory off, scope disabled, or cwd mismatched', async () => {
      const noSession = setup({ sessions: [] });
      await expect(
        noSession.remember({
          cwd: workspaceA,
          content: 'fact',
          contextMode: 'workspace',
        }),
      ).rejects.toMatchObject({
        code: -32009,
        data: { errorKind: 'managed_memory_unavailable' },
      });

      const disabled = setup({
        sessions: [
          {
            id: 's1',
            config: createFakeConfig({
              cwd: workspaceA,
              projectMemoryDir: projectMemA,
              autoMemoryEnabled: false,
            }),
          },
        ],
      });
      await expect(
        disabled.remember({
          cwd: workspaceA,
          content: 'fact',
          contextMode: 'workspace',
        }),
      ).rejects.toMatchObject({
        code: -32009,
        data: { errorKind: 'managed_memory_unavailable' },
      });

      const userDisabled = setup({
        sessions: [
          {
            id: 's1',
            config: createFakeConfig({
              cwd: workspaceA,
              projectMemoryDir: projectMemA,
              userScopeEnabled: false,
            }),
          },
        ],
      });
      await expect(
        userDisabled.remember({
          cwd: workspaceA,
          content: 'fact',
          contextMode: 'workspace',
          scope: 'user',
        }),
      ).rejects.toMatchObject({
        code: -32009,
        data: { errorKind: 'managed_memory_unavailable' },
      });

      const wrongCwd = setup({
        sessions: [
          {
            id: 's1',
            config: createFakeConfig({
              cwd: workspaceB,
              projectMemoryDir: projectMemB,
            }),
          },
        ],
      });
      await expect(
        wrongCwd.remember({
          cwd: workspaceA,
          content: 'fact',
          contextMode: 'workspace',
        }),
      ).rejects.toMatchObject({
        code: -32009,
        data: { errorKind: 'managed_memory_unavailable' },
      });
    });

    it('rejects invalid model outputs with expected errorKinds and writes nothing', async () => {
      const cases: Array<{ name: string; answer: string; errorKind: string }> =
        [
          {
            name: 'prose',
            answer: 'I remembered that for you.',
            errorKind: 'remember_no_update',
          },
          {
            name: 'path traversal',
            answer: JSON.stringify({
              action: 'update',
              target: 'project/../../settings.json',
              scope: 'project',
              name: 'bad',
              description: 'bad',
              type: 'project',
              content: 'evil',
            }),
            errorKind: 'remember_path_escape',
          },
          {
            name: 'unknown update target',
            answer: JSON.stringify({
              action: 'update',
              target: 'project/nonexistent.md',
              scope: 'project',
              name: 'bad',
              description: 'bad',
              type: 'project',
              content: 'evil',
            }),
            errorKind: 'remember_path_escape',
          },
          {
            name: 'scope mismatch',
            answer: JSON.stringify({
              action: 'create',
              scope: 'user',
              name: 'wrong-scope',
              description: 'wrong',
              type: 'user',
              content: 'oops',
            }),
            errorKind: 'remember_scope_mismatch',
          },
          {
            name: 'pinned type mismatches scope',
            answer: JSON.stringify({
              action: 'create',
              scope: 'project',
              name: 'wrong-type',
              description: 'wrong',
              type: 'user',
              content: 'oops',
            }),
            errorKind: 'remember_scope_mismatch',
          },
        ];

      for (const tc of cases) {
        const api = setup({
          sessions: [
            {
              id: 's1',
              config: createFakeConfig({
                cwd: workspaceA,
                projectMemoryDir: projectMemA,
              }),
            },
          ],
          runModel: async () => tc.answer,
        });
        await expect(
          api.remember({
            cwd: workspaceA,
            content: 'fact',
            contextMode: 'workspace',
            scope: 'project',
          }),
        ).rejects.toMatchObject({
          code: -32099,
          data: { errorKind: tc.errorKind },
        });
      }

      const files = await fs.readdir(projectMemA);
      expect(files).toEqual([]);
    });

    it('rejects symlinked memory targets and returns remember_timeout on timeout', async () => {
      await fs.mkdir(projectMemA, { recursive: true });
      const outside = path.join(root, 'outside.md');
      await fs.writeFile(outside, 'secret', 'utf8');
      await fs.symlink(outside, path.join(projectMemA, 'linked.md'));

      const api = setup({
        sessions: [
          {
            id: 's1',
            config: createFakeConfig({
              cwd: workspaceA,
              projectMemoryDir: projectMemA,
            }),
          },
        ],
        runModel: async () =>
          JSON.stringify({
            action: 'update',
            target: 'project/linked.md',
            scope: 'project',
            name: 'linked',
            description: 'overwrite',
            type: 'project',
            content: 'pwned',
          }),
      });
      await expect(
        api.remember({
          cwd: workspaceA,
          content: 'update linked',
          contextMode: 'workspace',
          scope: 'project',
        }),
      ).rejects.toMatchObject({
        code: -32099,
        data: { errorKind: 'remember_path_escape' },
      });
      expect(await fs.readFile(outside, 'utf8')).toBe('secret');

      const timedOutApi = setup({
        sessions: [
          {
            id: 's1',
            config: createFakeConfig({
              cwd: workspaceA,
              projectMemoryDir: projectMemA,
            }),
          },
        ],
        timeoutMs: 25,
        runModel: ({ signal }) =>
          new Promise<string>((_resolve, reject) => {
            signal.addEventListener('abort', () =>
              reject(new Error('aborted')),
            );
          }),
      });
      await expect(
        timedOutApi.remember({
          cwd: workspaceA,
          content: 'slow fact',
          contextMode: 'workspace',
          scope: 'project',
        }),
      ).rejects.toMatchObject({
        code: -32099,
        data: { errorKind: 'remember_timeout' },
      });
    });

    it('serializes concurrent creates and refuses overwriting concurrently modified files', async () => {
      await fs.mkdir(projectMemA, { recursive: true });
      const targetFile = path.join(projectMemA, 'existing.md');
      await fs.writeFile(
        targetFile,
        '---\nname: existing\ndescription: v1\nmetadata:\n  type: project\n---\n\nOriginal fact.\n',
        'utf8',
      );

      // Barrier inside runModel so both requests enter withDirLock together.
      let arrived = 0;
      let releaseBarrier!: () => void;
      const barrier = new Promise<void>((resolve) => {
        releaseBarrier = resolve;
      });
      const concurrentApi = setup({
        sessions: [
          {
            id: 's1',
            config: createFakeConfig({
              cwd: workspaceA,
              projectMemoryDir: projectMemA,
            }),
          },
        ],
        runModel: async (req) => {
          const isFirst = req.prompt.includes('FIRST');
          arrived++;
          if (arrived === 2) releaseBarrier();
          await barrier;
          return JSON.stringify({
            action: 'create',
            scope: 'project',
            name: 'shared-slug',
            description: isFirst ? 'First desc' : 'Second desc',
            type: 'project',
            content: isFirst ? 'First content' : 'Second content',
          });
        },
      });
      const [r1, r2] = (await Promise.all([
        concurrentApi.remember({
          cwd: workspaceA,
          content: 'FIRST',
          contextMode: 'workspace',
          scope: 'project',
        }),
        concurrentApi.remember({
          cwd: workspaceA,
          content: 'SECOND',
          contextMode: 'workspace',
          scope: 'project',
        }),
      ])) as Array<{ filesTouched: string[] }>;
      expect(r1.filesTouched[0]).not.toBe(r2.filesTouched[0]);
      const index = await fs.readFile(
        path.join(projectMemA, 'MEMORY.md'),
        'utf8',
      );
      expect(index).toContain('First desc');
      expect(index).toContain('Second desc');

      // External edit while model is running must fail closed without overwriting.
      const conflictApi = setup({
        sessions: [
          {
            id: 's1',
            config: createFakeConfig({
              cwd: workspaceA,
              projectMemoryDir: projectMemA,
            }),
          },
        ],
        runModel: async () => {
          await fs.writeFile(
            targetFile,
            '---\nname: existing\ndescription: external\nmetadata:\n  type: project\n---\n\nExternal edit.\n',
            'utf8',
          );
          return JSON.stringify({
            action: 'update',
            target: 'project/existing.md',
            scope: 'project',
            name: 'existing',
            description: 'stale update',
            type: 'project',
            content: 'Stale write.',
          });
        },
      });
      await expect(
        conflictApi.remember({
          cwd: workspaceA,
          content: 'update existing',
          contextMode: 'workspace',
          scope: 'project',
        }),
      ).rejects.toMatchObject({
        code: -32099,
        data: { errorKind: 'remember_failed' },
      });
      expect(await fs.readFile(targetFile, 'utf8')).toContain('External edit.');
    });
  });

  describe('forget', () => {
    it('deletes only model-selected candidate ids and updates MEMORY.md', async () => {
      await fs.mkdir(projectMemA, { recursive: true });
      const keepFile = path.join(projectMemA, 'keep.md');
      const dropFile = path.join(projectMemA, 'drop.md');
      await fs.writeFile(
        keepFile,
        '---\nname: keep\ndescription: Keep this\nmetadata:\n  type: project\n---\n\nKeep me.\n',
      );
      await fs.writeFile(
        dropFile,
        '---\nname: drop\ndescription: Drop this\nmetadata:\n  type: feedback\n---\n\nDrop me.\n',
      );
      await fs.writeFile(
        path.join(projectMemA, 'MEMORY.md'),
        '- [keep](keep.md) — Keep this (mentions (drop.md) in description)\n- [drop](drop.md) — Drop this\n',
      );

      let capturedPrompt = '';
      const api = setup({
        sessions: [
          {
            id: 's1',
            config: createFakeConfig({
              cwd: workspaceA,
              projectMemoryDir: projectMemA,
            }),
          },
        ],
        runModel: async (req) => {
          capturedPrompt = req.prompt;
          return JSON.stringify({ ids: ['project/drop.md'] });
        },
      });

      const res = await api.forget({
        cwd: workspaceA,
        query: 'Forget drop',
        scope: 'project',
      });
      expect(res).toEqual({
        summary: 'Forgot 1 memory.',
        removedEntries: [
          { topic: 'feedback', summary: 'Drop this', filePath: dropFile },
        ],
        touchedTopics: ['feedback'],
        touchedScopes: ['project'],
      });
      await expect(fs.access(dropFile)).rejects.toMatchObject({
        code: 'ENOENT',
      });
      await fs.access(keepFile);
      const index = await fs.readFile(
        path.join(projectMemA, 'MEMORY.md'),
        'utf8',
      );
      expect(index).toContain('keep.md');
      expect(index).not.toContain('](drop.md)');
      expect(capturedPrompt.indexOf('Forget drop')).toBeGreaterThan(-1);
      expect(capturedPrompt.indexOf('Forget drop')).toBeLessThan(
        capturedPrompt.indexOf('Keep me.'),
      );
    });

    it('deletes nothing when model returns empty ids or when there are no memories', async () => {
      const runModel = vi.fn(async () => JSON.stringify({ ids: [] }));
      const api = setup({
        sessions: [
          {
            id: 's1',
            config: createFakeConfig({
              cwd: workspaceA,
              projectMemoryDir: projectMemA,
            }),
          },
        ],
        runModel,
      });

      // Empty dir short-circuits without calling model or creating the directory.
      expect(
        await api.forget({
          cwd: workspaceA,
          query: 'anything',
          scope: 'project',
        }),
      ).toEqual({
        summary: 'No matching memories found.',
        removedEntries: [],
        touchedTopics: [],
        touchedScopes: [],
      });
      expect(runModel).not.toHaveBeenCalled();
      await expect(fs.access(projectMemA)).rejects.toMatchObject({
        code: 'ENOENT',
      });

      await fs.mkdir(projectMemA, { recursive: true });
      const keepFile = path.join(projectMemA, 'stay.md');
      await fs.writeFile(
        keepFile,
        '---\nname: stay\ndescription: Stay\nmetadata:\n  type: project\n---\n\nStay.\n',
      );
      expect(
        await api.forget({ cwd: workspaceA, query: 'other', scope: 'project' }),
      ).toEqual({
        summary: 'No matching memories found.',
        removedEntries: [],
        touchedTopics: [],
        touchedScopes: [],
      });
      expect(runModel).toHaveBeenCalledTimes(1);
      await fs.access(keepFile);
    });

    it('rejects unknown candidate ids without deleting any file', async () => {
      await fs.mkdir(projectMemA, { recursive: true });
      const keepFile = path.join(projectMemA, 'stay.md');
      await fs.writeFile(
        keepFile,
        '---\nname: stay\ndescription: Stay\nmetadata:\n  type: project\n---\n\nStay.\n',
      );

      const api = setup({
        sessions: [
          {
            id: 's1',
            config: createFakeConfig({
              cwd: workspaceA,
              projectMemoryDir: projectMemA,
            }),
          },
        ],
        runModel: async () =>
          JSON.stringify({
            ids: ['project/stay.md', 'project/../../etc/passwd'],
          }),
      });

      await expect(
        api.forget({ cwd: workspaceA, query: 'stay', scope: 'project' }),
      ).rejects.toMatchObject({
        code: -32099,
        data: { errorKind: 'forget_failed' },
      });
      await fs.access(keepFile);
    });

    it('skips deleting files modified concurrently while model ran', async () => {
      await fs.mkdir(projectMemA, { recursive: true });
      const file = path.join(projectMemA, 'race.md');
      await fs.writeFile(
        file,
        '---\nname: race\ndescription: v1\nmetadata:\n  type: project\n---\n\nOld.\n',
      );

      const api = setup({
        sessions: [
          {
            id: 's1',
            config: createFakeConfig({
              cwd: workspaceA,
              projectMemoryDir: projectMemA,
            }),
          },
        ],
        runModel: async () => {
          await fs.writeFile(
            file,
            '---\nname: race\ndescription: v2\nmetadata:\n  type: project\n---\n\nUpdated concurrently.\n',
          );
          return JSON.stringify({ ids: ['project/race.md'] });
        },
      });

      const res = await api.forget({
        cwd: workspaceA,
        query: 'race',
        scope: 'project',
      });
      expect(res).toMatchObject({
        removedEntries: [],
        touchedTopics: [],
        touchedScopes: [],
      });
      expect((res as { summary: string }).summary).toContain('Skipped 1');
      expect(await fs.readFile(file, 'utf8')).toContain(
        'Updated concurrently.',
      );
    });

    it('validates params, unavailability, and timeout', async () => {
      const api = setup({
        sessions: [
          {
            id: 's1',
            config: createFakeConfig({
              cwd: workspaceA,
              projectMemoryDir: projectMemA,
            }),
          },
        ],
        timeoutMs: 25,
        runModel: ({ signal }) =>
          new Promise<string>((_resolve, reject) => {
            signal.addEventListener('abort', () =>
              reject(new Error('aborted')),
            );
          }),
      });
      for (const bad of [
        { cwd: workspaceA, query: '   ' },
        { cwd: workspaceA, query: 'q'.repeat(MAX_MEMORY_CONTENT_BYTES + 1) },
        { cwd: workspaceA, query: 'ok', scope: 'invalid' },
      ]) {
        await expect(api.forget(bad)).rejects.toMatchObject({ code: -32602 });
      }

      await fs.mkdir(projectMemA, { recursive: true });
      await fs.writeFile(
        path.join(projectMemA, 'a.md'),
        '---\nname: a\ndescription: a\nmetadata:\n  type: project\n---\n\nA.\n',
      );
      await expect(
        api.forget({ cwd: workspaceA, query: 'a', scope: 'project' }),
      ).rejects.toMatchObject({
        code: -32099,
        data: { errorKind: 'forget_timeout' },
      });

      const noSession = setup({ sessions: [] });
      await expect(
        noSession.forget({ cwd: workspaceA, query: 'a' }),
      ).rejects.toMatchObject({
        code: -32009,
        data: { errorKind: 'managed_memory_unavailable' },
      });
    });

    it('preserves over-cap MEMORY.md entries and blank-line grouping across remember and forget', async () => {
      await fs.mkdir(projectMemA, { recursive: true });
      const padding = 'x'.repeat(140);
      const seededLines: string[] = [
        '# Group A',
        '- [entry-001](entry-001.md) — first entry',
        '',
        '# Group B',
      ];
      for (let i = 2; i <= 250; i++) {
        seededLines.push(`- [entry-${i}](entry-${i}.md) — ${padding} #${i}`);
      }
      await fs.writeFile(
        path.join(projectMemA, 'MEMORY.md'),
        `${seededLines.join('\n')}\n`,
        'utf8',
      );
      await fs.writeFile(
        path.join(projectMemA, 'entry-001.md'),
        '---\nname: entry-001\ndescription: first entry\nmetadata:\n  type: project\n---\n\nFirst entry.\n',
        'utf8',
      );

      let mode: 'remember' | 'forget' = 'remember';
      const api = setup({
        sessions: [
          {
            id: 's1',
            config: createFakeConfig({
              cwd: workspaceA,
              projectMemoryDir: projectMemA,
            }),
          },
        ],
        runModel: async () =>
          mode === 'remember'
            ? JSON.stringify({
                action: 'create',
                scope: 'project',
                type: 'project',
                name: 'new-fact',
                description: 'Added beyond 200 lines and 25KB',
                content: 'Added beyond 200 lines and 25KB.',
              })
            : JSON.stringify({ ids: ['project/entry-001.md'] }),
      });

      await api.remember({
        cwd: workspaceA,
        content: 'Added beyond 200 lines and 25KB.',
        scope: 'project',
      });
      const afterRemember = await fs.readFile(
        path.join(projectMemA, 'MEMORY.md'),
        'utf8',
      );
      expect(afterRemember).not.toContain('> WARNING:');
      expect(afterRemember).toContain(
        '# Group A\n- [entry-001](entry-001.md) — first entry\n\n# Group B\n',
      );
      expect(afterRemember).toContain('- [entry-250](entry-250.md)');
      expect(afterRemember).toContain('- [new-fact](new-fact.md)');
      expect(truncateIndexContent(afterRemember)).toContain(
        '- [new-fact](new-fact.md)',
      );

      mode = 'forget';
      await api.forget({
        cwd: workspaceA,
        query: 'first entry',
        scope: 'project',
      });
      const afterForget = await fs.readFile(
        path.join(projectMemA, 'MEMORY.md'),
        'utf8',
      );
      expect(afterForget).not.toContain('> WARNING:');
      expect(afterForget).not.toContain('(entry-001.md)');
      expect(afterForget).toContain('# Group A\n\n# Group B\n');
      expect(afterForget).toContain('- [entry-250](entry-250.md)');
      expect(afterForget).toContain('- [new-fact](new-fact.md)');
    });
  });
});
