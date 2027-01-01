/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, test } from './utils/test';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
} from './utils/mockDaemon';

for (const workspaceId of ['ws-local', 'pw_0123456789abcdef']) {
  for (const width of [1280, 390]) {
    test(`Managed /compress routes locally and clears only a confirmed draft (${workspaceId}, ${width}px) @smoke`, async ({
      page,
    }) => {
      const errors: string[] = [];
      page.on('pageerror', (error) => errors.push(error.message));
      await installMockDaemon(page, createWebShellDaemonScenario());
      await page.route('**/?managed=1*', async (route) => {
        const response = await route.fetch();
        await route.fulfill({
          response,
          body: (await response.text()).replace(
            '<head>',
            '<head><meta name="qwen-managed-app" content="true">',
          ),
        });
      });
      await page.route('**/managed/boot', (route) =>
        route.fulfill({
          json: {
            mode: 'managed',
            productScope: 'local:compress',
            agentId: 'qwen-code',
            enableWorkspaceBinding: true,
            managedOnly: true,
            localOpsAvailable: false,
          },
        }),
      );
      const workspace = {
        workspaceId,
        displayName: 'Project',
        state: 'active',
        canCreateSession: true,
        defaultCwdRelative: '.',
      };
      const session = {
        sessionId: 'local',
        agentId: 'qwen-code',
        title: 'Compression task',
        status: 'active',
        workspace: {
          workspaceId,
          cwdRelative: '.',
          contextRevision: 1,
          filesSupported: true,
          state: 'ready',
        },
        createdAt: 1,
        updatedAt: 1,
        lastSequence: 0,
        compactionRevision: 0,
        capabilities: {
          workspaceTurns: true,
          contextCompression: true,
          inputAttachments: true,
        },
      };
      let submits = 0;
      let polls = 0;
      const operationDone = Promise.withResolvers<void>();
      const turns: unknown[] = [];
      const queues: unknown[] = [];
      const operation = (completed = false) => ({
        operationId: 'compress-op',
        sessionId: 'local',
        type: 'context_compression',
        status: completed ? 'completed' : 'running',
        expectedCompactionRevision: 0,
        replayed: false,
        ...(completed ? { compactionRevision: 0, outcome: 'noop' } : {}),
      });
      await page.route('**/api/agent/web-shell/v1/**', async (route) => {
        const request = route.request();
        const { pathname } = new URL(request.url());
        const path = pathname.split('/v1/')[1];
        const reply = (json: unknown) => route.fulfill({ json });
        if (path.startsWith('personal-workers/')) {
          return route.fulfill({
            status: 404,
            json: { error: { code: 'not_found', message: 'not found' } },
          });
        }
        switch (path) {
          case 'status/summary':
            return reply({ controlPlane: { status: 'healthy' } });
          case 'deliverables/query':
            return reply({ data: [], hasMore: false });
          case 'workspaces/files/query':
            return reply({
              scopeRevision: 'r1',
              directory: '.',
              entries: [],
              truncated: false,
            });
          case 'workspaces/git/read':
            return route.fulfill({
              status: 409,
              json: { error: { code: 'workspace_git_not_repository' } },
            });
          case 'workspaces/query':
            return reply({
              data: [workspace],
              defaultWorkspace: workspace,
              capabilities: { workspaceBinding: true },
            });
          case 'workspaces/get':
            return reply(workspace);
          case 'sessions/query':
            return reply({ data: [session], hasMore: false });
          case 'sessions/get':
            return reply(session);
          case 'transcript/query':
            return reply({
              items: [],
              events: [],
              coveredSequence: 0,
              hasMore: false,
            });
          case 'events/stream':
            return route.fulfill({
              contentType: 'text/event-stream',
              body: '',
            });
          case 'session-skills/query':
            return reply({ sessionId: 'local', skills: [] });
          case 'sessions/compress':
            submits += 1;
            return route.fulfill({ status: 202, json: operation() });
          case 'operations/query':
            polls += 1;
            await operationDone.promise;
            return reply(operation(true));
          case 'turns/submit':
            turns.push(request.postDataJSON());
            return reply({
              sessionId: 'local',
              turnId: 'turn-1',
              operationId: 'op-1',
            });
          case 'user-messages/command':
            queues.push(request.postDataJSON());
            return reply({ accepted: true });
          case 'user-messages/query':
            return reply({ paused: false, messages: [] });
          default:
            errors.push(`${request.method()} ${pathname}`);
            return route.fulfill({
              status: 500,
              json: {
                error: {
                  code: 'unexpected_request',
                  message: `Unexpected request: ${path}`,
                },
              },
            });
        }
      });
      await page.setViewportSize({ width, height: 844 });
      await page.goto('/?managed=1&lang=en&managedSession=local');
      const editor = page.locator(
        '[data-web-shell-composer-editor] .cm-content',
      );
      await expect(editor).toHaveAttribute('contenteditable', 'true');
      await editor.fill('/compress logs');
      await page.locator('[data-web-shell-composer-submit]').click();
      await expect(
        page.getByText(/do not support custom instructions/),
      ).toBeVisible();
      await expect(editor).toContainText('/compress logs');
      expect(submits).toBe(0);
      await editor.fill('/compress');
      await page.locator('[data-web-shell-composer-submit]').click();
      await expect.poll(() => submits).toBe(1);
      await expect.poll(() => polls).toBe(1);
      await expect(editor).toContainText('/compress');
      operationDone.resolve();
      await expect(editor.locator('.cm-placeholder')).toBeVisible();
      expect(turns).toEqual([]);
      expect(queues).toEqual([]);
      expect(errors).toEqual([]);
    });
  }
}
