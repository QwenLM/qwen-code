import { expect, test, type Page } from '@playwright/test';

interface MockScenarioOptions {
  mode: 'running' | 'approval' | 'question' | 'failed';
  pendingActions?: Array<Record<string, unknown>>;
}

async function installManagedMock(page: Page, options: MockScenarioOptions) {
  const { mode, pendingActions = [] } = options;
  const cancels: Array<Record<string, unknown>> = [];
  const submits: Array<Record<string, unknown>> = [];
  const isRunning =
    mode === 'running' || mode === 'approval' || mode === 'question';
  const sessionId = 's-p0';
  const workspace = {
    workspaceId: 'ws-p0',
    displayName: 'Demo Workspace',
    canCreateSession: true,
    state: 'active',
    defaultCwdRelative: '.',
  };
  const session = {
    sessionId,
    title: 'Managed V5/V6 P0 Verification Session',
    agentId: 'agent-a',
    status: 'active',
    createdAt: Date.now() - 60_000,
    updatedAt: Date.now() - 1_000,
    lastSequence: mode === 'failed' ? 5 : 4,
    activeTurn: {
      sessionId,
      turnId: 't-active',
      status: isRunning ? 'running' : 'failed',
      submittedAt: Date.now() - 5_000,
    },
    workspace: {
      workspaceId: 'ws-p0',
      cwdRelative: 'packages/demo',
      contextRevision: 1,
      state: 'ready',
    },
    worktree: {
      id: 'wt-p0',
      sessionId,
      workspaceId: 'ws-p0',
      state: 'ready',
      branch: 'feat/demo',
      baseCommit: '3fe1f393ad93b604da297b7234982c80bf46611e',
      cwdRelative: '.qwen-managed-session-worktrees/wt-p0',
      revision: 1,
    },
    capabilities: {
      actions: mode === 'approval' || mode === 'question',
      artifacts: true,
      tasks: true,
      workspaceTurns: true,
      canSend: mode === 'failed' || mode === 'running',
      canCancel: isRunning,
      diagnostics: true,
      terminal: true,
      canRename: true,
    },
    ...(mode === 'failed'
      ? {
          failure: {
            code: 'model_request_timeout',
            message: 'Upstream model timed out (504).',
          },
        }
      : {}),
  };

  const events = [
    {
      sequence: 1,
      eventId: 'ev-1',
      sessionId,
      turnId: 't-1',
      type: 'turn.accepted',
      createdAt: Date.now() - 8000,
      data: { input: [{ type: 'text', text: 'Inspect the build logs.' }] },
    },
    {
      sequence: 2,
      eventId: 'ev-2',
      sessionId,
      turnId: 't-1',
      type: 'item.output_text.delta',
      createdAt: Date.now() - 7000,
      data: { text: 'Initial build logs inspected with zero errors.' },
    },
    {
      sequence: 3,
      eventId: 'ev-3',
      sessionId,
      turnId: 't-1',
      type: 'turn.completed',
      createdAt: Date.now() - 6000,
      terminal: true,
      data: {},
    },
    {
      sequence: 4,
      eventId: 'ev-4',
      sessionId,
      turnId: 't-active',
      type: 'turn.accepted',
      createdAt: Date.now() - 4000,
      data: {
        input: [{ type: 'text', text: 'Run release verification check.' }],
      },
    },
    ...(mode === 'failed'
      ? [
          {
            sequence: 5,
            eventId: 'ev-5',
            sessionId,
            turnId: 't-active',
            type: 'turn.failed',
            createdAt: Date.now() - 2000,
            terminal: true,
            data: { message: 'Upstream model timed out (504).' },
          },
        ]
      : []),
  ];

  await page.route('**/api/agent/web-shell/v1/**', async (route) => {
    const p = new URL(route.request().url()).pathname;
    const body = (route.request().postDataJSON?.() ?? {}) as Record<
      string,
      unknown
    >;
    if (p.endsWith('/sessions/query')) {
      return route.fulfill({ json: { data: [session], hasMore: false } });
    }
    if (p.endsWith('/sessions/get')) {
      return route.fulfill({ json: session });
    }
    if (p.endsWith('/workspaces/query')) {
      return route.fulfill({
        json: {
          data: [workspace],
          hasMore: false,
          defaultWorkspace: workspace,
          capabilities: { workspaceBinding: true },
        },
      });
    }
    if (p.endsWith('/workspaces/get')) {
      return route.fulfill({ json: workspace });
    }
    if (p.endsWith('/transcript/query')) {
      return route.fulfill({
        json: {
          items: [],
          events,
          coveredSequence: session.lastSequence,
          lastSequence: session.lastSequence,
          hasMore: false,
        },
      });
    }
    if (p.endsWith('/events/stream')) {
      return route.fulfill({ contentType: 'text/event-stream', body: '' });
    }
    if (p.endsWith('/actions/query')) {
      return route.fulfill({ json: { data: pendingActions, hasMore: false } });
    }
    if (p.endsWith('/turns/cancel')) {
      cancels.push(body);
      return route.fulfill({
        status: 202,
        json: {
          sessionId,
          turnId: 't-active',
          operationId: 'op-cancel-1',
          status: 'accepted',
          replayed: false,
        },
      });
    }
    if (p.endsWith('/turns/submit')) {
      submits.push(body);
      return route.fulfill({
        status: 202,
        json: {
          sessionId,
          turnId: 't-retry',
          operationId: 'op-submit-retry',
          admissionStage: 'java_durable',
          deliveryState: 'pending',
          status: 'accepted',
          replayed: false,
        },
      });
    }
    if (p.endsWith('/operations/query')) {
      return route.fulfill({
        json: {
          operationId: body['operationId'] ?? 'op-1',
          sessionId,
          type: 'cancel',
          status: 'running',
          admissionStage: 'java_durable',
          deliveryState: 'leased',
          replayed: false,
        },
      });
    }
    if (p.endsWith('/user-messages/query')) {
      return route.fulfill({ json: { paused: false, messages: [] } });
    }
    return route.fulfill({ json: { data: [], hasMore: false } });
  });

  return { cancels, submits };
}

test.describe('Managed standalone V5/V6 P0 regressions (desktop)', () => {
  test('P0-A: standalone composer stop button and two-press Escape cancel running turns @smoke', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 860 });
    const api = await installManagedMock(page, { mode: 'running' });

    await page.goto(
      '/e2e/fixtures/managed-usability.html?session=s-p0&language=en&theme=dark',
    );
    const submitBtn = page.locator('[data-web-shell-composer-submit]');
    await expect(submitBtn).toBeVisible();
    await expect(submitBtn).toBeEnabled();
    await expect(submitBtn).toHaveAttribute('aria-label', 'esc to cancel');
    await expect(
      page.getByRole('button', { name: 'Cancel turn', exact: true }),
    ).toHaveCount(0);

    // First Escape arms confirmation without cancelling.
    await page.keyboard.press('Escape');
    await expect(submitBtn).toHaveAttribute(
      'aria-label',
      'Press Esc again to stop',
    );
    expect(api.cancels).toHaveLength(0);

    // Second Escape confirms cancellation.
    await page.keyboard.press('Escape');
    await expect.poll(() => api.cancels.length).toBe(1);
  });

  test('P0-A: clicking the standalone composer stop button cancels directly @smoke', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 860 });
    const api = await installManagedMock(page, { mode: 'running' });

    await page.goto(
      '/e2e/fixtures/managed-usability.html?session=s-p0&language=en&theme=dark',
    );
    const submitBtn = page.locator('[data-web-shell-composer-submit]');
    await expect(submitBtn).toHaveAttribute('aria-label', 'esc to cancel');
    await submitBtn.click();
    await expect.poll(() => api.cancels.length).toBe(1);
  });

  test('P0-A: failed Managed turn offers copy error and one-click retry', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 860 });
    const api = await installManagedMock(page, { mode: 'failed' });

    await page.goto(
      '/e2e/fixtures/managed-usability.html?session=s-p0&language=en&theme=dark',
    );
    const retryBtn = page.getByRole('button', {
      name: /Press Ctrl\+Y to retry/i,
    });
    await expect(retryBtn).toBeVisible();
    await expect(
      page.locator('[data-web-shell-message-actions] button').first(),
    ).toBeVisible();
    await retryBtn.click();
    await expect.poll(() => api.submits.length).toBe(1);
  });

  test('P0-B: standalone desktop question card preserves readable transcript and avoids clipping', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 860 });
    await installManagedMock(page, {
      mode: 'question',
      pendingActions: [
        {
          actionId: 'act-q1',
          sessionId: 's-p0',
          source: { kind: 'tool_call', id: 'fc-q1' },
          turnId: 't-active',
          functionCallId: 'fc-q1',
          kind: 'question',
          state: 'requested',
          inputRevision: 1,
          policyRevision: 'hosted-tool-approval/1',
          createdAt: Date.now() - 2000,
          expiresAt: Date.now() + 300_000,
          toolName: 'ask_user_question',
          questions: [
            {
              id: 'q1',
              prompt: 'Which targets should verification cover?',
              required: true,
              multiple: true,
              allowText: false,
              options: [
                {
                  id: 'core-only',
                  label: 'Core only',
                  description: 'Core and CLI artifacts',
                },
                {
                  id: 'full-suite',
                  label: 'Full suite',
                  description: 'Include web-shell UI',
                },
              ],
            },
          ],
          options: [
            { id: 'allow', label: 'Submit' },
            { id: 'deny', label: 'Cancel' },
          ],
        },
      ],
    });

    await page.goto(
      '/e2e/fixtures/managed-usability.html?session=s-p0&language=en&theme=dark',
    );
    const approvalCard = page.getByTestId('managed-approval');
    await expect(approvalCard).toBeVisible();
    await expect(approvalCard).toContainText(
      'Which targets should verification cover?',
    );
    const submitAction = approvalCard.getByRole('button', {
      name: /Submit/i,
    });
    await expect(submitAction).toBeVisible();

    const layout = await page.evaluate(() => {
      const list = document.querySelector('[data-web-shell-message-list]');
      const composer = document.querySelector('[data-web-shell-composer]');
      return {
        transcriptHeight:
          list?.parentElement?.getBoundingClientRect().height ?? 0,
        composerHeight: composer?.getBoundingClientRect().height ?? 0,
      };
    });
    expect(layout.transcriptHeight).toBeGreaterThanOrEqual(150);
    expect(layout.composerHeight).toBe(0);

    const submitBox = await submitAction.boundingBox();
    expect(submitBox).not.toBeNull();
    expect(submitBox!.y + submitBox!.height).toBeLessThanOrEqual(860);
  });
});
