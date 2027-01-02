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

for (const outcome of [
  'success',
  'paste-image',
  'conflict',
  'manual-conflict',
  'switch',
]) {
  test(`first retained worktree send: ${outcome}`, async ({
    page,
    baseURL,
  }) => {
    const scenario = createWebShellDaemonScenario();
    const { sessionId, workspaceCwd } = scenario;
    const worktree = {
      slug: 'topic',
      branch: '',
      path: `${workspaceCwd}/.qwen/worktrees/topic`,
    };
    scenario.capabilities.features.push(
      'session_worktree_restore_v1',
      'session_attachments',
    );
    scenario.sessions[0].worktree = {
      ...worktree,
      canRestore: true,
      worktreeRemoved: { archiveKey: 'topic.tar.gz' },
    };
    const daemon = await installMockDaemon(page, scenario, { baseURL });
    const historyPath = `/workspaces/${encodeURIComponent(workspaceCwd)}/session/${sessionId}/transcript`;
    let historyReads = 0;
    await page.route(
      (url) => url.pathname === historyPath,
      async (route) => {
        historyReads++;
        await route.fulfill({
          json: {
            v: 1,
            sessionId,
            hasMore: false,
            events: [
              {
                v: 1,
                type: 'session_update',
                data: {
                  sessionUpdate: 'user_message_chunk',
                  content: { type: 'text', text: 'Earlier retained prompt' },
                },
              },
            ],
          },
        });
      },
    );
    const image = outcome === 'paste-image';
    const succeeds = outcome === 'success' || image;
    const name = image ? 'image.png' : 'draft.txt';
    const mimeType = image ? 'image/png' : 'text/plain';
    const bytes = image
      ? Buffer.from(
          'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=',
          'base64',
        )
      : Buffer.from('note');
    const uploads: Buffer[] = [];
    await page.route(
      (url) => url.pathname.endsWith(`/session/${sessionId}/attachments`),
      async (route) => {
        const request = route.request();
        if (request.method() !== 'POST') return route.fallback();
        expect(request.headers()['x-qwen-client-id']).toBe('restored-client');
        expect(new URL(request.url()).searchParams.get('name')).toBe(name);
        uploads.push(request.postDataBuffer()!);
        await route.fulfill({
          status: 201,
          json: {
            type: image ? 'image' : 'resource',
            attachmentId: name,
            mimeType,
            size: bytes.length,
          },
        });
      },
    );
    let loads = 0;
    let restores = 0;
    let release!: () => void;
    const wait = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route(`**/session/${sessionId}/load`, async (route) => {
      loads++;
      await route.fulfill({
        status: 409,
        json: {
          code: 'worktree_restore_unavailable',
          sessionId,
          error: 'Retained checkout',
        },
      });
    });
    await page.route(
      `**/session/${sessionId}/worktree-restore`,
      async (route) => {
        restores++;
        expect(route.request().postDataJSON().cwd).toBe(workspaceCwd);
        await wait;
        if (outcome === 'conflict' || outcome === 'manual-conflict') {
          await route.fulfill({
            status: 409,
            json: {
              code: 'worktree_restore_active',
              error: 'Conflict',
              sessionId,
            },
          });
          return;
        }
        scenario.sessions[0].worktree = worktree;
        await route.fulfill({
          json: {
            sessionId,
            workspaceCwd,
            worktree,
            currentCwd: worktree.path,
            worktreeState: 'persisted-v1',
            attached: false,
            clientId: 'restored-client',
            state: scenario.state,
            compactedReplay: [],
            liveJournal: [],
            lastEventId: 0,
          },
        });
      },
    );
    let stage = 'extracting';
    await page.route(
      `**/session/${sessionId}/worktree-restore/progress?*`,
      async (route) => {
        const params = new URL(route.request().url()).searchParams;
        expect(params.get('cwd')).toBe(workspaceCwd);
        expect(params.get('operationId')).toBeTruthy();
        if (outcome !== 'success') return route.fulfill({ status: 404 });
        await route.fulfill({
          json: stage === 'extracting' ? { stage, percent: 42 } : { stage },
        });
      },
    );
    await page.goto(`/session/${sessionId}?language=en`, {
      waitUntil: 'domcontentloaded',
    });
    const banner = page.getByTestId('retained-worktree');
    await expect(page.getByText('Earlier retained prompt')).toBeVisible();
    await expect(banner).toHaveCount(0);
    expect(historyReads).toBe(1);
    expect(restores).toBe(0);
    const editor = page.locator('[data-web-shell-composer-editor] .cm-content');
    await editor.click();
    await page.keyboard.insertText('retained message');
    if (outcome !== 'switch') {
      await editor.evaluate(
        (node, file) => {
          const clipboardData = new DataTransfer();
          clipboardData.items.add(
            new File([new Uint8Array(file.bytes)], file.name, {
              type: file.mimeType,
            }),
          );
          node.dispatchEvent(
            new ClipboardEvent('paste', {
              bubbles: true,
              cancelable: true,
              clipboardData,
            }),
          );
        },
        { name, mimeType, bytes: [...bytes] },
      );
      await expect(
        image
          ? page.locator('[data-web-shell-composer-images] img')
          : page.getByText('draft.txt', { exact: false }).first(),
      ).toBeVisible();
    }
    const send = page.getByRole('button', {
      name: 'Send message',
      exact: true,
    });
    await expect(send).toBeEnabled();
    expect(restores).toBe(0);
    await editor.press('Enter');
    await editor.press('Enter');
    await expect.poll(() => restores, { timeout: 5000 }).toBe(1);
    const live = page.getByTestId('retained-worktree-status');
    if (outcome === 'success') {
      await expect(banner).toContainText(/Extracting snapshot…\s*42%/);
      await expect(live).toHaveText('Extracting snapshot…');
      await expect(banner.locator('bdi')).toHaveAttribute(
        'aria-hidden',
        'true',
      );
      stage = 'verifying';
      await expect(banner).toHaveText('Verifying restored files…');
      await expect(live).toHaveText('Verifying restored files…');
    } else {
      await expect(banner).toContainText('Restoring');
      await expect(live).toHaveText('Restoring…');
    }
    await expect(banner.getByRole('button')).toHaveCount(0);
    expect(uploads).toHaveLength(0);
    expect(daemon.promptRequests()).toHaveLength(0);
    await expect(editor).toContainText('retained message');
    if (outcome === 'switch') {
      await page.getByText('Previous Session', { exact: true }).first().click();
      await expect(page).toHaveURL(/previous-session/);
    }
    release();
    if (succeeds) {
      await expect.poll(() => daemon.promptRequests().length).toBe(1);
      expect(daemon.promptRequests()[0]).toMatchObject({
        path: `/session/${sessionId}/prompt`,
        headers: { 'x-qwen-client-id': 'restored-client' },
      });
      expect(JSON.stringify(daemon.promptRequests()[0].body)).toContain(
        'retained message',
      );
      expect(daemon.promptRequests()[0].body).toMatchObject({
        prompt: expect.arrayContaining([
          expect.objectContaining({ attachmentId: name, mimeType }),
        ]),
      });
      await expect(editor).not.toContainText('retained message');
      expect(daemon.promptRequests()).toHaveLength(1);
    } else {
      if (outcome === 'conflict' || outcome === 'manual-conflict') {
        const retry = banner.getByRole('button', { name: 'Restore snapshot' });
        await expect(retry).toBeEnabled();
        if (outcome === 'manual-conflict') {
          await retry.click();
          await expect.poll(() => restores).toBe(2);
          await expect(retry).toBeEnabled();
        }
        await expect(page.getByTestId('retained-worktree-status')).toHaveText(
          'To retry, use the “Restore snapshot” button above the message box.',
        );
        await expect(send).toBeDisabled();
        await editor.press('Enter');
        await editor.press('End');
        await page.keyboard.insertText(' edited');
        await expect(editor).toContainText('retained message edited');
        await expect(
          page.getByText('draft.txt', { exact: false }).first(),
        ).toBeVisible();
      } else {
        await expect
          .poll(() =>
            daemon.requests.some(
              (r) => r.path === `/session/${sessionId}/detach`,
            ),
          )
          .toBe(true);
      }
      expect(daemon.promptRequests()).toHaveLength(0);
    }
    expect(uploads).toEqual(succeeds ? [bytes] : []);
    expect(restores).toBe(outcome === 'manual-conflict' ? 2 : 1);
    expect(loads).toBe(1);
  });
}
