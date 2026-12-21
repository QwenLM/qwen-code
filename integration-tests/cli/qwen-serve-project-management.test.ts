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
  symlink,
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
} from '@qwen-code/sdk/daemon';
import { fakeToolCall, startFakeOpenAIServer } from '../fake-openai-server.js';

describe('project tools through local serve', () => {
  it('creates projects from both first prompts, applies mode permissions, and restores the retained registration', async () => {
    const root = await mkdtemp(
      join(await realpath(tmpdir()), 'qwen-project-tools-'),
    );
    const workspace = join(root, 'primary');
    const project = join(root, 'project');
    const standaloneProject = join(root, 'standalone-project');
    const existingProject = join(root, 'existing-project');
    const existingAlias = join(root, 'alias');
    const emptyProject = join(root, 'empty-project');
    const gitProject = join(root, 'git-project');
    const configuration = join(root, 'qwen');
    await Promise.all([
      mkdir(workspace),
      mkdir(configuration),
      mkdir(existingProject),
    ]);
    await symlink(existingProject, existingAlias, 'junction');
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
    const classifiedActions: string[] = [];
    const model = await startFakeOpenAIServer(({ body }) => {
      const messages = body['messages'] as {
        role: string;
        content?: string | { text?: string }[];
      }[];
      const last = messages.at(-1);
      const text = Array.isArray(last?.content)
        ? last.content.map(({ text }) => text).join('\n')
        : last?.content;
      if (last?.role === 'tool') {
        toolResults.push(JSON.stringify(last.content));
        return { content: 'Done.' };
      }
      const tools = (body['tools'] ?? []) as { function?: { name?: string } }[];
      if (
        text?.includes('Pending tool call to classify') &&
        tools.some(({ function: tool }) => tool?.name === 'respond_in_schema')
      ) {
        classifiedActions.push(text);
        return {
          toolCalls: [
            fakeToolCall('respond_in_schema', { shouldBlock: false }),
          ],
        };
      }
      if (!text?.includes('PROJECT_TOOL_TEST')) return { content: 'Ready.' };
      declarations.push(
        tools.flatMap(({ function: tool }) => (tool?.name ? [tool.name] : [])),
      );
      if (text.includes('EXISTING')) {
        return {
          toolCalls: [
            fakeToolCall('create_project', {
              kind: 'existing',
              path: existingAlias,
            }),
          ],
        };
      }
      if (text.includes('EMPTY')) {
        return {
          toolCalls: [
            fakeToolCall('create_project', {
              kind: 'empty',
              path: emptyProject,
            }),
          ],
        };
      }
      if (text.includes('CLONE')) {
        return {
          toolCalls: [
            fakeToolCall('create_project', {
              kind: 'git',
              path: gitProject,
              url: 'file:///nonexistent-test-repository',
            }),
          ],
        };
      }
      if (text.includes('RENAME')) {
        return {
          toolCalls: [
            fakeToolCall('rename_project', { id: projectId, name: 'Renamed' }),
          ],
        };
      }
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
            HOME: configuration,
            ...(process.platform === 'win32' && { USERPROFILE: configuration }),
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
      const client = new DaemonClient({ baseUrl, token });
      await vi.waitFor(() => client.capabilities(), { timeout: 30_000 });
      return client;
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
      let decline = true;
      let streamError: unknown;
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
                optionId: decline ? 'cancel' : 'proceed_once',
              },
            });
          }
        }
      })();
      void stream.catch((error: unknown) => {
        streamError = error;
      });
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
        await client.setSessionApprovalMode(sessionId, 'auto-edit');
        for (const action of ['EXISTING', 'EMPTY', 'CLONE', 'RENAME']) {
          const previousApprovals = approvalCount;
          await session.prompt({
            prompt: [{ type: 'text', text: `PROJECT_TOOL_TEST ${action}` }],
          });
          expect(approvalCount, action).toBe(previousApprovals + 1);
          expect(refreshCount, action).toBe(1);
        }
        expect(
          (await client.capabilities()).workspaces?.find(
            ({ id }) => id === projectId,
          )?.displayName,
        ).toBe('Project');
        await client.setSessionApprovalMode(sessionId, 'auto');
        await session.prompt({
          prompt: [{ type: 'text', text: 'PROJECT_TOOL_TEST EXISTING' }],
        });
        expect(approvalCount).toBe(4);
        expect(refreshCount).toBe(2);
        expect(classifiedActions).toHaveLength(1);
        expect(classifiedActions[0]).toContain('Tool: create_project');
        expect(classifiedActions[0]).toContain(JSON.stringify(existingProject));
        expect(classifiedActions[0]).not.toContain(
          JSON.stringify(existingAlias),
        );
        await session.prompt({
          prompt: [{ type: 'text', text: 'PROJECT_TOOL_TEST RENAME' }],
        });
        expect(approvalCount).toBe(4);
        expect(refreshCount).toBe(3);
        expect(classifiedActions).toHaveLength(2);
        expect(classifiedActions[1]).toContain('Tool: rename_project');
        expect(classifiedActions[1]).toContain(`"id": "${projectId}"`);
        expect(classifiedActions[1]).toContain('"name": "Renamed"');
        expect(
          (await client.capabilities()).workspaces?.find(
            ({ id }) => id === projectId,
          )?.displayName,
        ).toBe('Renamed');
        await session.prompt({
          prompt: [{ type: 'text', text: 'PROJECT_TOOL_TEST REMOVE' }],
        });
        expect(approvalCount).toBe(5);
        expect(refreshCount).toBe(3);
        expect(classifiedActions).toHaveLength(2);
        await client.setSessionApprovalMode(sessionId, 'yolo');
        await session.prompt({
          prompt: [{ type: 'text', text: 'PROJECT_TOOL_TEST REMOVE' }],
        });
        expect(approvalCount).toBe(6);
        expect(refreshCount).toBe(3);
        expect(
          (await client.capabilities()).workspaces?.some(
            ({ id }) => id === projectId,
          ),
        ).toBe(true);
        decline = false;
        await session.prompt({
          prompt: [{ type: 'text', text: 'PROJECT_TOOL_TEST REMOVE' }],
        });
        expect(approvalCount).toBe(7);
        expect(refreshCount).toBe(4);
        expect(
          (await client.capabilities()).workspaces?.some(
            ({ id }) => id === projectId,
          ),
        ).toBe(false);
        expect((await stat(project)).isDirectory()).toBe(true);
        expect(declarations).toHaveLength(12);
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
      } catch (error) {
        throw streamError ?? error;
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
          expect.objectContaining({ cwd: existingProject }),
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
