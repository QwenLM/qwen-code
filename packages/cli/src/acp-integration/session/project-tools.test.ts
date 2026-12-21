/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  Config,
  DeclarativeTool,
  ToolResult,
} from '@qwen-code/qwen-code-core';
import { ApprovalMode } from '@qwen-code/qwen-code-core/config/approval-mode.js';
import { isAutoEditApproved } from '@qwen-code/qwen-code-core/core/permissionFlow.js';
import { ToolConfirmationOutcome } from '@qwen-code/qwen-code-core/tools/tools.js';
import { runInToolCallContext } from '@qwen-code/qwen-code-core/utils/promptIdContext.js';
import { describe, expect, it, vi } from 'vitest';
import { withProjectTools } from './project-tools.js';

function fixture() {
  const tools = new Map<string, DeclarativeTool<object, ToolResult>>();
  const setTools = vi.fn();
  const config = {
    getToolRegistry: () => ({
      getAllToolNames: () => [...tools.keys()],
      registerTool: (tool: DeclarativeTool<object, ToolResult>) => {
        tools.set(tool.name, tool);
      },
      unregisterTool: (name: string) => tools.delete(name),
    }),
    getPermissionManager: () => undefined,
    getLlmClient: () => ({ setTools }),
  } as unknown as Config;
  const host = {
    isEligible: vi.fn(() => true),
    getApprovalMode: vi.fn(() => ApprovalMode.DEFAULT as ApprovalMode),
    execute: vi.fn().mockResolvedValue({ changed: true }),
  };
  const signal = new AbortController().signal;
  return { config, tools, host, signal, setTools };
}

describe('project tools', () => {
  it('registers built-ins for the eligible prompt and then removes them', async () => {
    const { config, tools, host, setTools } = fixture();
    await withProjectTools(config, host, async () => {
      expect([...tools.keys()]).toEqual([
        'list_projects',
        'create_project',
        'rename_project',
        'remove_project',
      ]);
      expect(setTools).toHaveBeenCalledTimes(1);
    });
    expect(tools.size).toBe(0);
    expect(setTools).toHaveBeenCalledTimes(2);
  });

  it('allows listing in Plan mode and rejects all project mutations', async () => {
    const { config, tools, host, signal } = fixture();
    host.getApprovalMode.mockReturnValue(ApprovalMode.PLAN);
    host.execute.mockResolvedValue({ projects: [] });
    await withProjectTools(config, host, async () => {
      await expect(
        tools.get('list_projects')!.build({}).execute(signal),
      ).resolves.toMatchObject({ llmContent: '{"projects":[]}' });
      for (const invocation of [
        tools
          .get('create_project')!
          .build({ kind: 'empty', path: '/tmp/example' }),
        tools
          .get('rename_project')!
          .build({ id: 'project-1', name: 'Example' }),
        tools.get('remove_project')!.build({ id: 'project-1' }),
      ]) {
        await expect(invocation.getConfirmationDetails(signal)).rejects.toThrow(
          'Project changes are unavailable in Plan mode.',
        );
        await expect(invocation.execute(signal)).resolves.toHaveProperty(
          'error',
        );
      }
    });
    expect(host.execute).toHaveBeenCalledExactlyOnceWith(
      { action: 'list' },
      signal,
      undefined,
    );
  });

  it('validates the Git source and dispatches exact approved tool arguments', async () => {
    const { config, tools, host, signal } = fixture();
    await withProjectTools(config, host, async () => {
      const create = tools.get('create_project')!;
      expect(() => create.build({ kind: 'git', path: '/tmp/example' })).toThrow(
        'requires url',
      );
      expect(() =>
        create.build({
          kind: 'empty',
          path: '/tmp/example',
          url: 'https://example.org/repo',
        }),
      ).toThrow('Only a Git clone accepts url');
      const args = {
        kind: 'git',
        path: join(tmpdir(), 'example'),
        name: 'Example',
        url: 'https://example.org/repo',
      };
      const invocation = create.build(args);
      expect(invocation.requiresUserInteraction?.()).toBe(false);
      const canonical = join(realpathSync.native(tmpdir()), 'example');
      expect(await invocation.getConfirmationDetails(signal)).toMatchObject({
        type: 'info',
        prompt: expect.stringContaining(JSON.stringify(canonical)),
      });
      await invocation.execute(signal);
      expect(host.execute).toHaveBeenCalledExactlyOnceWith(
        {
          ...args,
          path: canonical,
          expectedDirectory: {
            dev: expect.stringMatching(/^\d+$/),
            ino: expect.stringMatching(/^\d+$/),
          },
          action: 'create',
        },
        signal,
        undefined,
      );
    });
  });

  it('requires one explicit approval and the matching call context for removal in YOLO', async () => {
    const { config, tools, host, signal } = fixture();
    host.getApprovalMode.mockReturnValue(ApprovalMode.YOLO);
    await withProjectTools(config, host, async () => {
      await runInToolCallContext('prompt-1', 'call-1', async () => {
        const invocation = tools
          .get('remove_project')!
          .build({ id: 'project-1' });
        expect(invocation.requiresUserInteraction?.()).toBe(true);
        await expect(invocation.execute(signal)).resolves.toHaveProperty(
          'error',
        );
        const approval = await invocation.getConfirmationDetails(signal);
        expect(approval).toMatchObject({ hideAlwaysAllow: true });
        await approval.onConfirm(ToolConfirmationOutcome.ProceedAlways);
        await expect(invocation.execute(signal)).resolves.toHaveProperty(
          'error',
        );
        await approval.onConfirm(ToolConfirmationOutcome.ProceedOnce);
        await expect(invocation.execute(signal)).resolves.toMatchObject({
          llmContent: '{"changed":true}',
        });
        expect(host.execute).toHaveBeenCalledExactlyOnceWith(
          { action: 'remove', id: 'project-1' },
          signal,
          'call-1',
        );
        await expect(invocation.execute(signal)).resolves.toHaveProperty(
          'error',
        );
      });
    });
  });

  it('does not qualify project changes for implicit Auto Edit approval', async () => {
    const { config, tools, host, signal } = fixture();
    host.getApprovalMode.mockReturnValue(ApprovalMode.AUTO_EDIT);
    await withProjectTools(config, host, async () => {
      const create = tools.get('create_project')!;
      const invocations = [
        create.build({ kind: 'existing', path: tmpdir() }),
        create.build({ kind: 'empty', path: join(tmpdir(), 'missing') }),
        create.build({
          kind: 'git',
          path: join(tmpdir(), 'missing'),
          url: 'https://example.org/repo',
        }),
        tools.get('rename_project')!.build({ id: 'id', name: 'New name' }),
      ];
      for (const invocation of invocations) {
        expect(await invocation.getDefaultPermission(signal)).toBe('ask');
        expect(invocation.requiresUserInteraction?.()).toBe(false);
        expect(
          isAutoEditApproved(
            ApprovalMode.AUTO_EDIT,
            await invocation.getConfirmationDetails(signal),
          ),
        ).toBe(false);
      }
    });
  });

  it('projects project targets for Auto without sending Git URL secrets', async () => {
    const { config, tools, host } = fixture();
    await withProjectTools(config, host, async () => {
      const create = tools.get('create_project')!;
      const path = join(tmpdir(), 'repo');
      for (const [url, source] of [
        [
          'https://user:password@example.org:8443/path-secret?auth=token#fragment',
          'https://example.org:8443',
        ],
        ['git@example.org:path-secret', 'ssh://example.org'],
        ['file:///private/repository', 'local file'],
      ]) {
        expect(
          create.toAutoClassifierInput({ kind: 'git', path, url }),
        ).toEqual({
          kind: 'git',
          path,
          source,
        });
      }
      expect(create.toAutoClassifierInput({ kind: 'existing', path })).toEqual({
        kind: 'existing',
        path,
      });
      expect(
        tools.get('rename_project')!.toAutoClassifierInput({
          id: 'id',
          name: 'New name',
        }),
      ).toEqual({ id: 'id', name: 'New name' });
    });
  });

  it('rejects embedded Git credentials before a confirmation can be built', async () => {
    const { config, tools, host } = fixture();
    await withProjectTools(config, host, async () => {
      const create = tools.get('create_project')!;
      const args = { kind: 'git', path: '/tmp/example' };
      for (const url of [
        'https://user:secret@example.org/repo',
        'https://token@example.org/repo',
        'ssh://git:secret@example.org/repo',
      ]) {
        expect(() => create.build({ ...args, url })).toThrow(
          /^Git URLs with embedded credentials are unavailable for project registration\.$/,
        );
      }
      expect(() =>
        create.build({ ...args, url: 'ssh://git@example.org/repo' }),
      ).not.toThrow();
      expect(host.execute).not.toHaveBeenCalled();
    });
  });

  it('blocks a project operation when the prompt is no longer eligible', async () => {
    const { config, tools, host, signal } = fixture();
    await withProjectTools(config, host, async () => {
      const invocation = tools
        .get('rename_project')!
        .build({ id: 'project-1', name: 'Example' });
      host.isEligible.mockReturnValue(false);
      await expect(invocation.execute(signal)).resolves.toHaveProperty('error');
      expect(host.execute).not.toHaveBeenCalled();
    });
  });
});
