/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawn } from 'node:child_process';
import {
  mkdir,
  mkdtemp,
  realpath,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { once } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import {
  DaemonClient,
  DaemonSessionClient,
  isDaemonEventType,
  WORKSPACE_REGISTRATION_CHANGED_EVENT,
} from '@qwen-code/sdk';
import { fakeToolCall, startFakeOpenAIServer } from '../fake-openai-server.js';

describe('project tools through local serve', () => {
  it('creates projects from both first prompts, removes with approval in YOLO, and restores the retained registration', async () => {
    const root = await mkdtemp(
      join(await realpath(tmpdir()), 'qwen-project-tools-'),
    );
    const workspace = join(root, 'primary');
    const project = join(root, 'project');
    const standaloneProject = join(root, 'standalone-project');
    const configuration = join(root, 'qwen');
    await Promise.all([mkdir(workspace), mkdir(configuration)]);
    await writeFile(
      join(configuration, 'settings.json'),
      JSON.stringify({
        security: {
          folderTrust: { enabled: false },
          auth: { selectedType: 'openai' },
        },
      }),
    );
    let projectId = '';
    let firstProjectTool = false;
    const toolResults: string[] = [];
    const declarations: string[][] = [];
    const model = await startFakeOpenAIServer(({ body }) => {
      const messages = body['messages'] as { role: string; content: unknown }[];
      const last = messages.at(-1);
      if (last?.role === 'tool') {
        toolResults.push(JSON.stringify(last.content));
        return { content: 'Done.' };
      }
      const text = JSON.stringify(last?.content);
      if (!text?.includes('PROJECT_TOOL_TEST')) return { content: 'Ready.' };
      const tools = (body['tools'] ?? []) as { function?: { name?: string } }[];
      declarations.push(
        tools.flatMap(({ function: tool }) => (tool?.name ? [tool.name] : [])),
      );
      if (text.includes('CREATE')) {
        firstProjectTool = true;
        return {
          toolCalls: [
            fakeToolCall('create_project', {
              kind: 'empty',
              path: text.includes('STANDALONE') ? standaloneProject : project,
              name: text.includes('STANDALONE')
                ? 'Standalone Project'
                : 'Project',
            }),
          ],
        };
      }
      if (text.includes('REMOVE')) {
        return {
          toolCalls: [fakeToolCall('remove_project', { id: projectId })],
        };
      }
      return { toolCalls: [fakeToolCall('list_projects', {})] };
    });
    const token = 'project-integration-test-token';
    const spawnDaemon = () =>
      spawn(
        process.execPath,
        [
          resolve(import.meta.dirname, '../../dist/cli.js'),
          'serve',
          '--port',
          '0',
          '--hostname',
          '127.0.0.1',
          '--token',
          token,
          '--workspace',
          workspace,
          '--no-open',
        ],
        {
          cwd: workspace,
          env: {
            PATH: process.env.PATH,
            QWEN_HOME: configuration,
            QWEN_RUNTIME_DIR: join(root, 'runtime'),
            OPENAI_API_KEY: 'test-only',
            OPENAI_BASE_URL: model.baseUrl,
            OPENAI_MODEL: 'test-model',
            NO_PROXY: 'localhost,127.0.0.1,::1',
          },
        },
      );
    const startDaemon = async (daemon: ReturnType<typeof spawnDaemon>) => {
      let output = '';
      for (const stream of [daemon.stdout, daemon.stderr]) {
        stream?.on('data', (data) => {
          output = (output + String(data)).slice(-24_000);
        });
      }
      const baseUrl = await vi.waitFor(
        () => {
          const url = /qwen serve listening on (https?:\/\/\S+)/.exec(
            output,
          )?.[1];
          if (!url) throw new Error(output);
          return url;
        },
        { timeout: 30_000 },
      );
      return new DaemonClient({ baseUrl, token });
    };
    const stopDaemon = async (daemon: ReturnType<typeof spawnDaemon>) => {
      if (daemon.exitCode !== null || daemon.signalCode !== null) return;
      const closed = once(daemon, 'exit');
      daemon.kill('SIGTERM');
      const deadline = setTimeout(() => daemon.kill('SIGKILL'), 5000);
      try {
        await closed;
      } finally {
        clearTimeout(deadline);
      }
    };
    let daemon = spawnDaemon();
    const eventsController = new AbortController();
    try {
      const client = await startDaemon(daemon);
      const standalone = await DaemonSessionClient.createStandalone(client, {
        approvalMode: 'yolo',
      });
      await standalone.prompt({
        prompt: [{ type: 'text', text: 'PROJECT_TOOL_TEST CREATE STANDALONE' }],
      });
      expect(
        (await client.capabilities()).workspaces?.some(
          ({ cwd }) => cwd === standaloneProject,
        ),
      ).toBe(true);
      await standalone.prompt({
        prompt: [{ type: 'text', text: 'PROJECT_TOOL_TEST LIST' }],
      });
      await standalone.close();
      expect(toolResults.some((result) => result.includes(workspace))).toBe(
        true,
      );

      const session = await DaemonSessionClient.createOrAttach(client, {
        workspaceCwd: workspace,
        approvalMode: 'yolo',
      });
      const events = session.events({ signal: eventsController.signal });
      let approvalCount = 0;
      let refreshCount = 0;
      const sessionId = session.sessionId;
      const stream = (async () => {
        for await (const event of events) {
          if (isDaemonEventType(event, WORKSPACE_REGISTRATION_CHANGED_EVENT)) {
            expect(event.data.sessionId).toBe(sessionId);
            refreshCount++;
          }
          if (isDaemonEventType(event, 'permission_request')) {
            approvalCount++;
            await session.respondToPermission(event.data.requestId, {
              outcome: {
                outcome: 'selected',
                optionId: approvalCount === 1 ? 'cancel' : 'proceed_once',
              },
            });
          }
        }
      })();
      void stream.catch(() => undefined);
      try {
        await session.waitForEventStream();
        await session.prompt({
          prompt: [{ type: 'text', text: 'PROJECT_TOOL_TEST CREATE' }],
        });
        expect(firstProjectTool).toBe(true);
        expect(refreshCount).toBe(1);
        expect(approvalCount).toBe(0);
        const registered = (await client.capabilities()).workspaces?.find(
          ({ cwd }) => cwd === project,
        );
        expect(registered?.displayName).toBe('Project');
        projectId = registered!.id;
        await session.prompt({
          prompt: [{ type: 'text', text: 'PROJECT_TOOL_TEST REMOVE' }],
        });
        expect(approvalCount).toBe(1);
        expect(refreshCount).toBe(1);
        expect(
          (await client.capabilities()).workspaces?.some(
            ({ id }) => id === projectId,
          ),
        ).toBe(true);
        await session.prompt({
          prompt: [{ type: 'text', text: 'PROJECT_TOOL_TEST REMOVE' }],
        });
        expect(approvalCount).toBe(2);
        expect(refreshCount).toBe(2);
        expect(
          (await client.capabilities()).workspaces?.some(
            ({ id }) => id === projectId,
          ),
        ).toBe(false);
        expect((await stat(project)).isDirectory()).toBe(true);
        expect(declarations).toHaveLength(5);
        for (const names of declarations) {
          expect(names).toEqual(
            expect.arrayContaining([
              'list_projects',
              'create_project',
              'rename_project',
              'remove_project',
            ]),
          );
        }
      } finally {
        eventsController.abort();
        await stream.catch(() => undefined);
        await session.close();
      }
      await stopDaemon(daemon);
      daemon = spawnDaemon();
      const restarted = await startDaemon(daemon);
      const projects = (await restarted.capabilities()).workspaces;
      expect(projects).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            cwd: standaloneProject,
            displayName: 'Standalone Project',
          }),
        ]),
      );
      expect(projects?.some(({ cwd }) => cwd === project)).toBe(false);
    } finally {
      eventsController.abort();
      await stopDaemon(daemon);
      await model.close();
      await rm(root, { recursive: true, force: true });
    }
  }, 120_000);
});
