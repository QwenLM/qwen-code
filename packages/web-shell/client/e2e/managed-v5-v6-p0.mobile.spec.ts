import { expect, test, type Page } from '@playwright/test';

const KEYBOARD_TOP = 437.5;

async function installTestSoftwareKeyboard(page: Page) {
  await page.addInitScript((keyboardTop) => {
    let open = false;
    const listeners = new Map<string, Set<EventListener>>();
    const emit = (type: string) => {
      for (const listener of listeners.get(type) ?? []) {
        listener(new Event(type));
      }
    };
    Object.defineProperty(window, 'visualViewport', {
      configurable: true,
      value: {
        get height() {
          return open ? keyboardTop : window.innerHeight;
        },
        get width() {
          return window.innerWidth;
        },
        get offsetTop() {
          return 0;
        },
        get offsetLeft() {
          return 0;
        },
        get pageTop() {
          return 0;
        },
        get pageLeft() {
          return 0;
        },
        get scale() {
          return 1;
        },
        addEventListener(type: string, fn: EventListener) {
          const set = listeners.get(type) ?? new Set<EventListener>();
          set.add(fn);
          listeners.set(type, set);
        },
        removeEventListener(type: string, fn: EventListener) {
          listeners.get(type)?.delete(fn);
        },
      },
    });
    (
      window as typeof window & {
        __setTestKeyboard: (nextOpen: boolean) => void;
      }
    ).__setTestKeyboard = (nextOpen: boolean) => {
      open = nextOpen;
      emit('resize');
    };
  }, KEYBOARD_TOP);
}

async function installManagedMobileMock(
  page: Page,
  mode: 'completed' | 'running' | 'question',
  title = 'Mobile Keyboard & Landscape Managed Session',
) {
  const sessionId = 's-mob';
  const isRunning = mode === 'running' || mode === 'question';
  const workspace = {
    workspaceId: 'ws-mob',
    displayName: 'Mobile Demo Workspace',
    canCreateSession: true,
    state: 'active',
    defaultCwdRelative: '.',
  };
  const session = {
    sessionId,
    title,
    agentId: 'agent-a',
    status: 'active',
    createdAt: Date.now() - 60_000,
    updatedAt: Date.now() - 1_000,
    lastSequence: 3,
    activeTurn: {
      sessionId,
      turnId: 't-mob',
      status: isRunning ? 'running' : 'completed',
      submittedAt: Date.now() - 5_000,
    },
    workspace: {
      workspaceId: 'ws-mob',
      cwdRelative: 'packages/demo',
      contextRevision: 1,
      state: 'ready',
    },
    capabilities: {
      actions: mode === 'question',
      artifacts: true,
      tasks: true,
      workspaceTurns: true,
      canSend: true,
      canCancel: isRunning,
      diagnostics: true,
      terminal: true,
    },
  };
  const events = [
    {
      sequence: 1,
      eventId: 'ev-1',
      sessionId,
      turnId: 't-mob',
      type: 'turn.accepted',
      createdAt: Date.now() - 5000,
      data: {
        input: [{ type: 'text', text: 'Summarize mobile layout checks.' }],
      },
    },
    {
      sequence: 2,
      eventId: 'ev-2',
      sessionId,
      turnId: 't-mob',
      type: 'item.output_text.delta',
      createdAt: Date.now() - 4000,
      data: {
        text: 'Layout checks completed cleanly with readable transcript height above the composer.',
      },
    },
    ...(mode === 'completed'
      ? [
          {
            sequence: 3,
            eventId: 'ev-3',
            sessionId,
            turnId: 't-mob',
            type: 'turn.completed',
            createdAt: Date.now() - 3000,
            terminal: true,
            data: {},
          },
        ]
      : []),
  ];
  const pendingActions =
    mode === 'question'
      ? [
          {
            actionId: 'act-mob-q1',
            sessionId,
            source: { kind: 'tool_call', id: 'fc-mob-q1' },
            turnId: 't-mob',
            functionCallId: 'fc-mob-q1',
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
        ]
      : [];

  await page.route('**/api/agent/web-shell/v1/**', async (route) => {
    const p = new URL(route.request().url()).pathname;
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
    if (p.endsWith('/user-messages/query')) {
      return route.fulfill({ json: { paused: false, messages: [] } });
    }
    return route.fulfill({ json: { data: [], hasMore: false } });
  });
}

test.describe('Managed standalone V5/V6 P0 regressions (mobile)', () => {
  test('session header keeps export formats and the returning focus in view @smoke', async ({
    page,
  }) => {
    const title = '部署记录'.repeat(64);
    await installManagedMobileMock(page, 'completed', title);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/e2e/fixtures/managed-usability.html?session=s-mob');
    await page.locator('[data-managed-header-actions-trigger]').tap();
    const owner = page.getByRole('button', {
      name: 'Export conversation record',
    });
    await owner.tap();
    for (const name of ['Export HTML', 'Export Markdown']) {
      const item = page.getByRole('menuitem', { name, exact: true });
      await expect(item).toBeInViewport({ ratio: 1 });
      await expect(item).toHaveAccessibleDescription(/.+/);
    }

    await page.setViewportSize({ width: 667, height: 320 });
    await page.getByRole('button', { name: /^back$/i }).tap();
    await expect(page.getByRole('dialog')).toHaveAccessibleName(title);
    await expect(owner).toBeFocused();
    await expect(owner).toBeInViewport({ ratio: 1 });
  });

  test('P0-A: touch device renders exactly one stop button while typing queued text @smoke', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await installManagedMobileMock(page, 'running');
    await page.goto(
      '/e2e/fixtures/managed-usability.html?session=s-mob&language=en&theme=dark&composer=textarea',
    );
    const editor = page.locator('textarea[data-web-shell-composer-editor]');
    await expect(editor).toBeVisible();
    await editor.fill('Follow-up guidance');
    await expect(page.locator('[data-web-shell-composer-stop]')).toHaveCount(1);
    await expect(
      page.getByRole('button', { name: 'Cancel turn', exact: true }),
    ).toHaveCount(0);
  });

  test('P0-B: mobile question card keeps readable transcript and unclipped Submit button', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await installManagedMobileMock(page, 'question');
    await page.goto(
      '/e2e/fixtures/managed-usability.html?session=s-mob&language=en&theme=dark',
    );
    const approval = page.getByTestId('managed-approval');
    await expect(approval).toBeVisible();
    await expect(approval).toContainText(
      'Which targets should verification cover?',
    );
    // Workspace binding is folded into ChatContextHeader rather than a
    // standalone card so the Submit control stays inside the viewport.
    await expect(page.locator('[data-managed-workspace-binding]')).toHaveCount(
      0,
    );
    const submitBtn = approval.getByRole('button', { name: /Submit/i });
    await expect(submitBtn).toBeVisible();
    const transcriptHeight = await page.evaluate(() => {
      const list = document.querySelector('[data-web-shell-message-list]');
      return list?.parentElement?.getBoundingClientRect().height ?? 0;
    });
    expect(transcriptHeight).toBeGreaterThanOrEqual(120);
    const box = await submitBtn.boundingBox();
    expect(box).not.toBeNull();
    expect(box!.y + box!.height).toBeLessThanOrEqual(844);
  });

  test('P0-C: standalone Managed lifts composer above simulated software keyboard', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await installTestSoftwareKeyboard(page);
    await installManagedMobileMock(page, 'completed');
    await page.goto(
      '/e2e/fixtures/managed-usability.html?session=s-mob&language=en&theme=dark&composer=textarea',
    );
    await expect(
      page.locator('textarea[data-web-shell-composer-editor]'),
    ).toBeVisible();

    await page.evaluate(() => {
      (
        window as typeof window & { __setTestKeyboard: (open: boolean) => void }
      ).__setTestKeyboard(true);
    });

    await expect
      .poll(async () =>
        page.evaluate(() => {
          const root = document.querySelector('[data-web-shell-root]');
          const composer = document.querySelector('[data-web-shell-composer]');
          const list = document.querySelector('[data-web-shell-message-list]');
          return {
            compact: root?.hasAttribute('data-compact-sidebar') ?? false,
            occluded:
              root?.hasAttribute('data-visual-viewport-occluded') ?? false,
            composerBottom: composer?.getBoundingClientRect().bottom ?? 9999,
            transcriptHeight:
              list?.parentElement?.getBoundingClientRect().height ?? 0,
          };
        }),
      )
      .toEqual(
        expect.objectContaining({
          compact: true,
          occluded: true,
        }),
      );

    const geometry = await page.evaluate(() => {
      const composer = document.querySelector('[data-web-shell-composer]');
      const list = document.querySelector('[data-web-shell-message-list]');
      return {
        composerBottom: composer?.getBoundingClientRect().bottom ?? 9999,
        transcriptHeight:
          list?.parentElement?.getBoundingClientRect().height ?? 0,
      };
    });
    expect(geometry.composerBottom).toBeLessThanOrEqual(KEYBOARD_TOP);
    expect(geometry.transcriptHeight).toBeGreaterThanOrEqual(64);
  });

  test('P0-C: standalone Managed landscape preserves transcript height without overflowing composer', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 568, height: 320 });
    await installManagedMobileMock(page, 'completed');
    await page.goto(
      '/e2e/fixtures/managed-usability.html?session=s-mob&language=en&theme=dark&composer=textarea',
    );
    await expect(
      page.locator('textarea[data-web-shell-composer-editor]'),
    ).toBeVisible();

    const geometry = await page.evaluate(() => {
      const composer = document.querySelector('[data-web-shell-composer]');
      const list = document.querySelector('[data-web-shell-message-list]');
      return {
        composerBottom: composer?.getBoundingClientRect().bottom ?? 9999,
        transcriptHeight:
          list?.parentElement?.getBoundingClientRect().height ?? 0,
      };
    });
    expect(geometry.transcriptHeight).toBeGreaterThanOrEqual(64);
    expect(geometry.composerBottom).toBeLessThanOrEqual(320);
  });
});
