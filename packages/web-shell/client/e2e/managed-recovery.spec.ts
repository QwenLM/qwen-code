import { expect, test, type Page, type Route } from './utils/test';
import type {
  JavaAgentEvent,
  JavaAgentSession,
} from '../components/managed/java-managed-agent-client';

function boxesOverlap(
  left: { x: number; y: number; width: number; height: number },
  right: { x: number; y: number; width: number; height: number },
): boolean {
  return !(
    left.x + left.width <= right.x ||
    right.x + right.width <= left.x ||
    left.y + left.height <= right.y ||
    right.y + right.height <= left.y
  );
}

async function expectTranscriptReadable(page: Page): Promise<void> {
  const metrics = await page
    .locator('[class*="chatTranscript"]')
    .evaluate((el) => {
      const rect = el.getBoundingClientRect();
      const hasVisibleText = [...el.querySelectorAll('*')].some((node) => {
        const child = node.getBoundingClientRect();
        return (
          node.children.length === 0 &&
          (node.textContent ?? '').trim().length > 0 &&
          child.width > 0 &&
          child.height > 0 &&
          child.top >= rect.top &&
          child.bottom <= rect.bottom &&
          child.left >= rect.left &&
          child.right <= rect.right
        );
      });
      return { height: el.clientHeight, hasVisibleText };
    });
  expect(metrics.height).toBeGreaterThanOrEqual(40);
  expect(metrics.hasVisibleText).toBe(true);
}

async function installRecovery(
  page: Page,
  running = false,
  options: {
    state?: 'ready' | 'operator_required';
    language?: 'en' | 'zh-CN' | 'ru';
    theme?: 'light' | 'dark';
    reattach?: boolean;
    submitCode?: string;
    reasonCode?: string;
    failedTurn?: { code: string; summaryCode?: string };
    omitFailedEvent?: boolean;
    closing?: boolean;
    sessionCount?: number;
    rejectSessionEnded?: boolean;
    onSummaryGet?: (route: Route) => Promise<boolean> | boolean;
    onRecoveryQuery?: (route: Route) => Promise<boolean> | boolean;
    onConfirm?: (
      route: Route,
      body: Record<string, unknown>,
    ) => Promise<boolean> | boolean;
  } = {},
) {
  const errors: string[] = [];
  const writes: { path: string; body: Record<string, unknown> }[] = [];
  const workspace = {
    workspaceId: 'ws-a',
    displayName: 'Recovery project',
    canCreateSession: true,
    state: 'active',
    defaultCwdRelative: '.',
  };
  const summary: JavaAgentSession = {
    sessionId: 'source',
    title: 'Recover original task',
    agentId: 'agent-b',
    status: 'active',
    createdAt: 1,
    updatedAt: 2,
    lastSequence: 6,
    activeTurn: {
      sessionId: 'source',
      turnId: 't2',
      status: 'failed',
      submittedAt: 2,
    },
    workspace: {
      workspaceId: 'ws-a',
      cwdRelative: 'project',
      contextRevision: 1,
      state: 'ready',
    },
    capabilities: {
      actions: false,
      artifacts: false,
      tasks: false,
      workspaceTurns: true,
    },
    recovery: {
      state: 'awaiting_evidence',
      reasonCode: options.reasonCode ?? 'input_unsettled',
      turnId: 't2',
      nextTurnAllowed: false,
      actions: { recheck: true, cancel: false, continueInNewSession: true },
    },
  };
  if (running) {
    summary.activeTurn!.status = 'running';
    summary.recovery = undefined;
  }
  if (options.state) {
    summary.recovery = {
      state: options.state,
      reasonCode:
        options.reasonCode ??
        (options.state === 'ready' ? 'ready' : 'recovery_evidence_unavailable'),
      turnId: 't2',
      nextTurnAllowed: options.state === 'ready',
      actions: { recheck: false, cancel: false, continueInNewSession: false },
    };
    if (options.state === 'ready') summary.activeTurn!.status = 'completed';
  }
  if (options.reattach) {
    summary.activeTurn!.status = 'completed';
    summary.recovery = {
      state: 'ready',
      reasonCode: 'ready',
      turnId: 't2',
      nextTurnAllowed: true,
      actions: {
        recheck: false,
        cancel: false,
        continueInNewSession: false,
        confirmReattach: true,
      },
    };
  }
  if (options.closing) {
    summary.status = 'closing';
    summary.capabilities = { ...summary.capabilities!, sessionClose: true };
    summary.recovery = {
      ...summary.recovery!,
      state: 'operator_required',
      reasonCode: 'session_not_active',
      nextTurnAllowed: false,
    };
    summary.lifecycleOperation = {
      operationId: 'close-original',
      type: 'close',
      status: 'failed',
      failureCode: 'workspace_close_identity_unverified',
    };
  }
  const operation = {
    operationId: 'cancel-original',
    sessionId: 'source',
    type: 'cancel',
    status: 'running',
    admissionStage: 'java_durable',
    deliveryState: 'leased',
    replayed: false,
  };
  const operationReads: Record<string, unknown>[] = [];
  const events: JavaAgentEvent[] = [
    {
      sequence: 1,
      turnId: 't1',
      type: 'turn.accepted',
      data: { input: [{ type: 'text', text: 'Inspect repository' }] },
    },
    {
      sequence: 2,
      turnId: 't1',
      type: 'item.output_text.delta',
      data: { text: 'Confirmed inspection complete' },
    },
    { sequence: 3, turnId: 't1', type: 'turn.completed', data: {} },
    {
      sequence: 4,
      turnId: 't2',
      type: 'turn.accepted',
      data: { input: [{ type: 'text', text: 'Apply the checked change' }] },
    },
    {
      sequence: 5,
      turnId: 't2',
      type: 'item.output_text.delta',
      data: { text: 'PARTIAL PRIVATE ANSWER' },
    },
    { sequence: 6, turnId: 't2', type: 'turn.failed', data: {} },
  ].map((event) => ({
    ...event,
    sessionId: 'source',
    eventId: `event-${event.sequence}`,
    createdAt: event.sequence,
    terminal: ['turn.completed', 'turn.failed', 'turn.cancelled'].includes(
      event.type,
    ),
  }));
  if (options.failedTurn) {
    summary.activeTurn!.status = 'failed';
    summary.activeTurn!.errorCode = options.failedTurn.summaryCode;
    if (options.omitFailedEvent) events.splice(5, 1);
    else
      events[5]!.data = { code: options.failedTurn.code, message: 'Stopped' };
  } else if (options.state) events.splice(3);
  page.on('pageerror', (error) => errors.push(error.message));
  await page.route('**/api/agent/web-shell/v1/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    const body = route.request().postDataJSON();
    if (path.endsWith('/user-messages/query'))
      return route.fulfill({ json: { paused: false, messages: [] } });
    if (path.endsWith('/workspace-extensions/query'))
      return route.fulfill({ json: { supported: false, extensions: [] } });
    if (path.endsWith('/workspaces/worktrees/options'))
      return route.fulfill({
        json: { supported: true, currentBranch: 'main', branches: ['main'] },
      });
    if (path.endsWith('/session-options/query'))
      return route.fulfill({
        json: {
          approvalMode: 'default',
          availableApprovalModes: ['default'],
          modelSelectionSupported: false,
          reasoningEffortSupported: false,
        },
      });
    if (path.endsWith('/runtime-nodes/query'))
      return route.fulfill({ json: { supported: false, data: [] } });
    if (path.endsWith('/sessions/query')) {
      const data = Array.from({ length: options.sessionCount ?? 1 }, (_, i) =>
        i === 0
          ? summary
          : { ...summary, sessionId: `other-${i}`, title: `Other ${i}` },
      );
      return route.fulfill({ json: { data, hasMore: false } });
    }
    if (path.endsWith('/sessions/get')) {
      if (await options.onSummaryGet?.(route)) return;
      return route.fulfill({ json: summary });
    }
    if (path.endsWith('/workspaces/query'))
      return route.fulfill({
        json: {
          data: [
            workspace,
            {
              ...workspace,
              workspaceId: 'ws-default',
              displayName: 'Other default',
            },
          ],
          hasMore: false,
          defaultWorkspace: {
            ...workspace,
            workspaceId: 'ws-default',
            displayName: 'Other default',
          },
          capabilities: { workspaceBinding: true },
        },
      });
    if (path.endsWith('/workspaces/get'))
      return route.fulfill({
        json:
          body.workspaceId === 'ws-default'
            ? {
                ...workspace,
                workspaceId: 'ws-default',
                displayName: 'Other default',
              }
            : workspace,
      });
    if (path.endsWith('/transcript/query'))
      return route.fulfill({
        json: {
          items: [],
          events,
          coveredSequence: 6,
          lastSequence: 6,
          hasMore: false,
        },
      });
    if (path.endsWith('/events/stream'))
      return route.fulfill({ contentType: 'text/event-stream', body: '' });
    if (path.endsWith('/session-recovery/query')) {
      if (await options.onRecoveryQuery?.(route)) return;
      return route.fulfill({ json: summary.recovery });
    }
    if (path.endsWith('/session-recovery/confirm-reattach')) {
      writes.push({ path, body });
      if (await options.onConfirm?.(route, body)) return;
      if (options.rejectSessionEnded) {
        return route.fulfill({
          status: 409,
          json: {
            error: {
              code: 'session_not_active',
              message: 'Session is not active',
              request_id: 'req-ended-1',
            },
          },
        });
      }
      summary.recovery = {
        ...(options.closing
          ? summary.recovery!
          : { state: 'ready', reasonCode: 'ready', nextTurnAllowed: true }),
        turnId: 't2',
        actions: {
          recheck: false,
          cancel: false,
          continueInNewSession: false,
          confirmReattach: false,
        },
      };
      return route.fulfill({
        status: 200,
        json: {
          operationId: 'reattach-op',
          sessionId: 'source',
          workspaceId: 'ws-a',
          clearedBindingIds: ['binding-1'],
          state: 'reattached',
          replayed: false,
        },
      });
    }
    if (path.endsWith('/turns/cancel')) {
      writes.push({ path, body });
      summary.activeTurn!.status = 'cancelling';
      summary.recovery = {
        state: 'awaiting_evidence',
        reasonCode: 'input_unsettled',
        turnId: 't2',
        nextTurnAllowed: false,
        actions: { recheck: true, cancel: false, continueInNewSession: true },
      };
      return route.fulfill({
        status: 202,
        json: {
          sessionId: 'source',
          turnId: 't2',
          operationId: operation.operationId,
          status: 'accepted',
          replayed: false,
        },
      });
    }
    if (path.endsWith('/operations/query')) {
      operationReads.push(body);
      return route.fulfill({ json: operation });
    }
    if (options.closing && path.endsWith('/sessions/close')) {
      writes.push({ path, body });
      Object.assign(operation, {
        operationId: 'close-retry',
        type: 'close',
        status: 'running',
      });
      summary.lifecycleOperation = {
        operationId: 'close-retry',
        type: 'close',
        status: 'running',
      };
      return route.fulfill({ status: 202, json: operation });
    }
    if (path.endsWith('/session-recovery/recheck')) {
      writes.push({ path, body });
      summary.recovery = {
        state: 'ready',
        reasonCode: 'ready',
        turnId: 't2',
        nextTurnAllowed: true,
        actions: { recheck: false, cancel: false, continueInNewSession: false },
      };
      return route.fulfill({ status: 202, json: summary.recovery });
    }
    if (path.endsWith('/sessions/create') || path.endsWith('/turns/submit')) {
      writes.push({ path, body });
      return route.fulfill({
        status: 503,
        json: {
          error: {
            code: options.submitCode ?? 'test_stop',
            message: 'No real execution in browser fixture',
          },
        },
      });
    }
    if (path.endsWith('/deliverables/query'))
      return route.fulfill({
        json: { data: [], nextCursor: null, hasMore: false },
      });
    errors.push(`Unexpected request: ${path}`);
    return route.fulfill({
      status: 500,
      json: { error: 'Unexpected request' },
    });
  });
  const params = new URLSearchParams({
    language: options.language ?? 'en',
    theme: options.theme ?? 'dark',
  });
  await page.goto(`/e2e/fixtures/managed-usability.html?${params}`);
  await page.getByRole('button', { name: /^Recover original task\b/ }).click();
  await expect(
    page.getByText('Confirmed inspection complete', { exact: true }),
  ).toBeVisible();
  return { errors, writes, summary, operation, operationReads };
}

test('recovery read failure clears without replay on a narrow screen @smoke', async ({
  page,
}) => {
  await checkReadFailure(page);
});

test('a failed read preserves an unknown outcome from the recovery reason @smoke', async ({
  page,
}) => {
  await checkReadFailure(page, 'operator_required');
});

async function checkReadFailure(page: Page, state?: 'operator_required') {
  await page.setViewportSize({ width: 360, height: 740 });
  let unavailable = true;
  let reading = false;
  let resume!: () => void;
  const paused = new Promise<void>((resolve) => {
    resume = resolve;
  });
  const scenario = await installRecovery(page, false, {
    state,
    reasonCode: state && 'runtime_broker_execution_unknown',
    async onSummaryGet() {
      if (reading) await paused;
      return false;
    },
    async onRecoveryQuery(route) {
      if (!unavailable) return false;
      reading = true;
      await route.fulfill({
        status: 503,
        json: {
          error: {
            code: 'runtime_external_unavailable',
            message: 'private-diagnostic',
          },
        },
      });
      return true;
    },
  });
  const stream = page.locator('[data-web-shell-message-list]');
  const notice = stream.getByText(/Could not read recovery status/);
  await expect(notice).toBeInViewport();
  await expect(stream).toContainText('Do not submit it again');
  await expect(stream).not.toContainText(
    /private-diagnostic|Worker is offline/,
  );
  expect(await notice.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(
    true,
  );
  await capture(page, state ? 'p11-read-unknown' : 'p11-read-failed');
  const healed = page.waitForResponse(
    (response) =>
      response.url().endsWith('/session-recovery/query') && response.ok(),
  );
  unavailable = false;
  await healed;
  resume();
  await expect(notice).toHaveCount(0);
  await expect(stream).toContainText('Do not submit it again');
  expect(scenario.writes).toEqual([]);
  expect(scenario.errors).toEqual([]);
}

for (const { failedTurn, expected } of [
  {
    failedTurn: { code: 'loop_detected', summaryCode: 'loop_detected' },
    expected: 'kept repeating',
  },
  {
    failedTurn: {
      code: 'goal_subscription_quota',
      summaryCode: 'goal_subscription_quota',
    },
    expected: 'Goal quota',
  },
  {
    failedTurn: { code: 'ssh_runtime_outcome_unknown' },
    expected: 'Do not submit it again',
  },
  {
    failedTurn: {
      code: 'runtime_broker_execution_unknown',
      summaryCode: 'hosted_turn_failed',
    },
    expected: 'Do not submit it again',
  },
] as const) {
  test(`Ctrl+Y cannot replay a turn stopped by ${failedTurn.code} @smoke`, async ({
    page,
  }) => {
    const scenario = await installRecovery(page, false, {
      state: 'ready',
      failedTurn,
    });
    const stream = page.locator('[data-web-shell-message-list]');
    await expect(stream).toContainText('Apply the checked change');
    await expect(stream).toContainText(expected);
    await expect(stream).not.toContainText('The cause is unknown');
    await expect(stream.getByRole('button', { name: /Ctrl\+Y/ })).toHaveCount(
      0,
    );
    await page.keyboard.press('Control+y');
    // Give a wrongly dispatched replay time to reach the intercepted route.
    await page.waitForTimeout(300);
    await expect(
      page.locator('[data-web-shell-composer-editor] .cm-content'),
    ).toBeEditable();
    expect(scenario.writes).toEqual([]);
    expect(scenario.errors).toEqual([]);
  });
}

test('an old unknown turn does not block retry of a new unconfirmed send @smoke', async ({
  page,
}) => {
  const scenario = await installRecovery(page, false, {
    state: 'ready',
    failedTurn: { code: 'ssh_runtime_outcome_unknown' },
    submitCode: 'test_stop',
  });
  const stream = page.locator('[data-web-shell-message-list]');
  await expect(stream).toContainText('Do not submit it again');
  await page
    .locator('[data-web-shell-composer-editor] .cm-content')
    .fill('Retry this send');
  await page.getByRole('button', { name: 'Send message', exact: true }).click();
  await expect(stream).toContainText('Failed to send message');
  const retry = stream.getByRole('button', { name: /Press Ctrl\+Y/ });
  await expect(retry).toBeVisible();
  await retry.click();
  await expect.poll(() => scenario.writes.length).toBe(2);
  expect(scenario.errors).toEqual([]);
});

test('a foreign unknown-outcome pending offers no retry @smoke', async ({
  page,
}) => {
  const scenario = await installRecovery(page, false, {
    state: 'ready',
    submitCode: 'ssh_runtime_outcome_unknown',
    sessionCount: 2,
  });
  await page
    .locator('[data-web-shell-composer-editor] .cm-content')
    .fill('Blocked request');
  await page.getByRole('button', { name: 'Send message', exact: true }).click();
  await page.getByText('Other 1', { exact: true }).click();
  await expect(
    page.getByText('Another conversation has an unconfirmed request'),
  ).toBeVisible();
  await expect(
    page.getByRole('button', { name: 'Retry the same request' }),
  ).toHaveCount(0);
  await expect(
    page.getByRole('button', { name: 'Discard this request' }),
  ).toBeVisible();
  expect(scenario.errors).toEqual([]);
});

for (const { summaryCode, expected } of [
  { summaryCode: 'hosted_turn_failed', expected: 'The turn failed' },
  { summaryCode: 'hosted_harness_error', expected: 'hosted turn stopped' },
] as const) {
  test(`a masked ${summaryCode} without its terminal event offers no replay @smoke`, async ({
    page,
  }) => {
    const scenario = await installRecovery(page, false, {
      state: 'ready',
      failedTurn: {
        code: 'runtime_broker_execution_unknown',
        summaryCode,
      },
      omitFailedEvent: true,
    });
    const stream = page.locator('[data-web-shell-message-list]');
    await expect(stream).toContainText('Apply the checked change');
    await expect(stream).toContainText(expected);
    await expect(stream.getByRole('button', { name: /Ctrl\+Y/ })).toHaveCount(
      0,
    );
    await page.keyboard.press('Control+y');
    await page.waitForTimeout(300);
    expect(scenario.writes).toEqual([]);
    await expect(
      page.locator('[data-web-shell-composer-editor] .cm-content'),
    ).toBeEditable();
  });
}

test('recovery evidence controls sending even after Java failure @smoke', async ({
  page,
}) => {
  const scenario = await installRecovery(page, false, {
    reasonCode: 'personal_worker_offline',
  });
  const worker = page.getByText(/The Worker is offline/);
  await expect(worker).toBeVisible();
  const send = page.getByRole('button', { name: 'Send message', exact: true });
  const warning = page.getByText(/Do not submit it again/);
  await expect(warning).toBeVisible();
  await expect(send).toBeHidden();
  await expect(
    page.locator('[data-web-shell-composer-submit]'),
  ).toHaveAttribute('hidden', '');
  await expect(page.locator('[data-web-shell-composer-continue]')).toHaveCount(
    0,
  );
  await expect(
    page.getByRole('region', { name: 'Session recovery' }),
  ).toHaveCount(0);
  scenario.summary.recovery = {
    state: 'ready',
    reasonCode: 'ready',
    turnId: 't2',
    nextTurnAllowed: true,
    actions: { recheck: false, cancel: false, continueInNewSession: false },
  };
  await page
    .locator('[data-web-shell-composer-editor] .cm-content')
    .fill('Verify effects before continuing');
  await expect(send).toBeEnabled();
  await expect(warning).toHaveCount(0);
  await expect(worker).toHaveCount(0);
  expect(scenario.writes).toEqual([]);
  expect(scenario.errors).toEqual([]);
});

test('reattach banner keeps the composer send button reachable on short viewports @smoke', async ({
  page,
}) => {
  await page.setViewportSize({ width: 375, height: 667 });
  const scenario = await installRecovery(page, false, { reattach: true });
  const trigger = page.locator('[data-web-shell-external-reattach-trigger]');
  await expect(trigger).toBeVisible();
  await page
    .locator('[data-web-shell-composer-editor] .cm-content')
    .fill('Message with the recovery banner visible');
  const submit = page.locator('[data-web-shell-composer-submit]');
  await expect(submit).toBeEnabled();
  await expect(submit).toBeInViewport({ ratio: 1 });
  await submit.click({ trial: true });
  await expect(trigger).toBeInViewport({ ratio: 1 });

  await page.setViewportSize({ width: 568, height: 320 });
  await expect(trigger).toBeVisible();
  await expect(submit).toBeInViewport({ ratio: 1 });
  await submit.click({ trial: true });
  expect(scenario.errors).toEqual([]);
});

test.describe('reattach on a short touch viewport', () => {
  test.use({
    viewport: { width: 568, height: 320 },
    hasTouch: true,
    isMobile: true,
  });

  test('keeps the touch textarea send button reachable after confirmation success @smoke', async ({
    page,
  }) => {
    const scenario = await installRecovery(page, false, { reattach: true });
    const trigger = page.locator('[data-web-shell-external-reattach-trigger]');
    await expect(trigger).toBeVisible();
    await trigger.click();
    await expect(
      page.locator('[data-web-shell-external-reattach-dialog]'),
    ).toBeVisible();
    await page.locator('[data-web-shell-external-reattach-confirm]').click();
    await expect(
      page.locator('[data-web-shell-external-reattach-success]'),
    ).toBeVisible();
    await expect(trigger).toHaveCount(0);

    const textarea = page.locator('textarea[data-web-shell-composer-editor]');
    await expect(textarea).toBeVisible();
    await textarea.fill('Line one\nLine two\nLine three');
    const submit = page.locator('[data-web-shell-composer-submit]');
    await expect(submit).toBeEnabled();
    const submitBox = await submit.boundingBox();
    expect(submitBox).not.toBeNull();
    expect(submitBox!.y).toBeGreaterThanOrEqual(0);
    expect(submitBox!.y + submitBox!.height).toBeLessThanOrEqual(320);
    await expect(submit).toBeInViewport({ ratio: 1 });
    await submit.click({ trial: true });

    scenario.summary.activeTurn!.status = 'running';
    scenario.summary.recovery = undefined;
    await page.evaluate(() => {
      const setVisibility = (state: string) => {
        Object.defineProperty(document, 'visibilityState', {
          configurable: true,
          get: () => state,
        });
        document.dispatchEvent(new Event('visibilitychange'));
      };
      setVisibility('hidden');
      setVisibility('visible');
    });
    await expect(
      page.locator('[data-web-shell-external-reattach-success]'),
    ).toHaveCount(0);
    await expect(submit).toBeEnabled();
    const stopBox = await submit.boundingBox();
    expect(stopBox).not.toBeNull();
    expect(stopBox!.y + stopBox!.height).toBeLessThanOrEqual(320);
    await expect(submit).toBeInViewport({ ratio: 1 });
    await submit.click({ trial: true });
    expect(
      scenario.writes.some((write) =>
        write.path.endsWith('/session-recovery/confirm-reattach'),
      ),
    ).toBe(true);
    expect(scenario.errors).toEqual([]);
  });

  test('keeps the Russian success notice and five-line draft inside the short viewport @smoke', async ({
    page,
  }) => {
    const scenario = await installRecovery(page, false, {
      reattach: true,
      language: 'ru',
      sessionCount: 8,
    });
    await page.locator('[data-web-shell-external-reattach-trigger]').click();
    await page.locator('[data-web-shell-external-reattach-confirm]').click();
    const success = page.locator('[data-web-shell-external-reattach-success]');
    await expect(success).toBeVisible();
    await expect(
      page.locator('[data-web-shell-external-reattach-dialog]'),
    ).toHaveCount(0);
    const textarea = page.locator('textarea[data-web-shell-composer-editor]');
    await textarea.fill('Первая\nВторая\nТретья\nЧетвёртая\nПятая');
    await expectTranscriptReadable(page);
    const submit = page.locator('[data-web-shell-composer-submit]');
    await expect(submit).toBeEnabled();
    const submitBox = await submit.boundingBox();
    expect(submitBox).not.toBeNull();
    expect(submitBox!.y).toBeGreaterThanOrEqual(0);
    expect(submitBox!.y + submitBox!.height).toBeLessThanOrEqual(320);
    await expect(submit).toBeInViewport({ ratio: 1 });

    await page.setViewportSize({ width: 320, height: 480 });
    await expectTranscriptReadable(page);
    await expect(submit).toBeEnabled();
    const narrowBox = await submit.boundingBox();
    expect(narrowBox).not.toBeNull();
    expect(narrowBox!.y + narrowBox!.height).toBeLessThanOrEqual(480);
    await expect(submit).toBeInViewport({ ratio: 1 });

    const closeBox = await success.locator('button').boundingBox();
    expect(closeBox).not.toBeNull();
    await page.touchscreen.tap(
      closeBox!.x + closeBox!.width / 2,
      closeBox!.y + closeBox!.height / 2,
    );
    await expect(success).toHaveCount(0);
    await expect(page.locator('[data-conversation-search]')).toHaveCount(0);
    expect(scenario.errors).toEqual([]);
  });
});

test.describe('reattach on a portrait touch viewport', () => {
  test.use({
    viewport: { width: 375, height: 667 },
    hasTouch: true,
    isMobile: true,
  });

  test('keeps the touch textarea send button reachable with five lines and recovery feedback @smoke', async ({
    page,
  }) => {
    const scenario = await installRecovery(page, false, { reattach: true });
    const trigger = page.locator('[data-web-shell-external-reattach-trigger]');
    await expect(trigger).toBeVisible();
    const textarea = page.locator('textarea[data-web-shell-composer-editor]');
    await textarea.fill('Line one\nLine two\nLine three\nLine four\nLine five');
    const submit = page.locator('[data-web-shell-composer-submit]');
    await expect(submit).toBeEnabled();
    const bannerBox = await submit.boundingBox();
    expect(bannerBox).not.toBeNull();
    expect(bannerBox!.y).toBeGreaterThanOrEqual(0);
    expect(bannerBox!.y + bannerBox!.height).toBeLessThanOrEqual(667);
    await expect(submit).toBeInViewport({ ratio: 1 });
    await submit.click({ trial: true });

    await trigger.click();
    await expect(
      page.locator('[data-web-shell-external-reattach-dialog]'),
    ).toBeVisible();
    await page.locator('[data-web-shell-external-reattach-confirm]').click();
    await expect(
      page.locator('[data-web-shell-external-reattach-success]'),
    ).toBeVisible();
    await expect(trigger).toHaveCount(0);
    const successBox = await submit.boundingBox();
    expect(successBox).not.toBeNull();
    expect(successBox!.y).toBeGreaterThanOrEqual(0);
    expect(successBox!.y + successBox!.height).toBeLessThanOrEqual(667);
    await expect(submit).toBeInViewport({ ratio: 1 });
    await submit.click({ trial: true });
    expect(scenario.errors).toEqual([]);
  });
});

test.describe('reattach Russian narrow touch layout', () => {
  test.use({
    viewport: { width: 320, height: 568 },
    hasTouch: true,
    isMobile: true,
  });

  test('keeps the Russian trigger text wrapped and the portrait send button within narrow viewports @smoke', async ({
    page,
  }) => {
    const scenario = await installRecovery(page, false, {
      reattach: true,
      language: 'ru',
    });
    await page.addStyleTag({
      content: '* { font-family: "DejaVu Sans", sans-serif !important; }',
    });
    const trigger = page.locator('[data-web-shell-external-reattach-trigger]');
    await expect(trigger).toBeVisible();
    const triggerMetrics = await trigger.evaluate((element) => ({
      scrollWidth: element.scrollWidth,
      clientWidth: element.clientWidth,
    }));
    expect(triggerMetrics.scrollWidth).toBeLessThanOrEqual(
      triggerMetrics.clientWidth + 1,
    );
    const triggerBox = await trigger.boundingBox();
    expect(triggerBox).not.toBeNull();
    expect(triggerBox!.x).toBeGreaterThanOrEqual(0);
    expect(triggerBox!.x + triggerBox!.width).toBeLessThanOrEqual(320);

    await expectTranscriptReadable(page);
    const banner = page.locator('[data-web-shell-external-reattach-container]');
    const searchBox = await page
      .locator('[data-managed-conversation-search-trigger]')
      .boundingBox();
    const narrowBannerBox = await banner.boundingBox();
    expect(searchBox).not.toBeNull();
    expect(narrowBannerBox).not.toBeNull();
    expect(boxesOverlap(searchBox!, narrowBannerBox!)).toBe(false);
    expect(boxesOverlap(searchBox!, triggerBox!)).toBe(false);
    const submit = page.locator('[data-web-shell-composer-submit]');
    await page.locator('textarea[data-web-shell-composer-editor]').fill('Hi');
    const narrowSubmitBox = await submit.boundingBox();
    expect(narrowSubmitBox).not.toBeNull();
    expect(narrowSubmitBox!.y + narrowSubmitBox!.height).toBeLessThanOrEqual(
      568,
    );
    await expect(submit).toBeInViewport({ ratio: 1 });

    await page.setViewportSize({ width: 360, height: 640 });
    const textarea = page.locator('textarea[data-web-shell-composer-editor]');
    await textarea.fill('Первая строка\nВторая строка');
    await expect(submit).toBeEnabled();
    const bannerBox = await submit.boundingBox();
    expect(bannerBox).not.toBeNull();
    expect(bannerBox!.y).toBeGreaterThanOrEqual(0);
    expect(bannerBox!.y + bannerBox!.height).toBeLessThanOrEqual(640);

    await trigger.click();
    await expect(
      page.locator('[data-web-shell-external-reattach-dialog]'),
    ).toBeVisible();
    await page.locator('[data-web-shell-external-reattach-confirm]').click();
    await expect(
      page.locator('[data-web-shell-external-reattach-success]'),
    ).toBeVisible();
    const successBox = await submit.boundingBox();
    expect(successBox).not.toBeNull();
    expect(successBox!.y).toBeGreaterThanOrEqual(0);
    expect(successBox!.y + successBox!.height).toBeLessThanOrEqual(640);
    await expect(submit).toBeInViewport({ ratio: 1 });
    await submit.click({ trial: true });
    expect(scenario.errors).toEqual([]);
  });
});

test.describe('reattach on a short portrait touch viewport with history', () => {
  test.use({
    viewport: { width: 360, height: 600 },
    hasTouch: true,
    isMobile: true,
  });

  test('keeps history readable and the search trigger clear of the banner @smoke', async ({
    page,
  }) => {
    const scenario = await installRecovery(page, false, { reattach: true });
    await expectTranscriptReadable(page);
    const banner = page.locator('[data-web-shell-external-reattach-container]');
    const trigger = page.locator('[data-web-shell-external-reattach-trigger]');
    await expect(banner).toBeVisible();
    const searchBox = await page
      .locator('[data-managed-conversation-search-trigger]')
      .boundingBox();
    const bannerBox = await banner.boundingBox();
    const triggerBox = await trigger.boundingBox();
    expect(searchBox).not.toBeNull();
    expect(bannerBox).not.toBeNull();
    expect(triggerBox).not.toBeNull();
    expect(boxesOverlap(searchBox!, bannerBox!)).toBe(false);
    expect(boxesOverlap(searchBox!, triggerBox!)).toBe(false);
    await page.locator('textarea[data-web-shell-composer-editor]').fill('Hi');
    const submit = page.locator('[data-web-shell-composer-submit]');
    const submitBox = await submit.boundingBox();
    expect(submitBox).not.toBeNull();
    expect(submitBox!.y + submitBox!.height).toBeLessThanOrEqual(600);
    await expect(submit).toBeInViewport({ ratio: 1 });
    expect(scenario.errors).toEqual([]);
  });
});

test('unresolved turn conflict blocks sending even when the message queue is available @smoke', async ({
  page,
}) => {
  let pollStartedResolve!: () => void;
  const pollStarted = new Promise<void>((resolve) => {
    pollStartedResolve = resolve;
  });
  let releasePoll!: () => void;
  const pollGate = new Promise<void>((resolve) => {
    releasePoll = resolve;
  });
  let summaryGets = 0;
  let resyncCalls = 0;
  const scenario = await installRecovery(page, false, {
    reattach: true,
    onSummaryGet: async (route) => {
      summaryGets += 1;
      if (summaryGets === 1) return false;
      if (summaryGets === 2) {
        pollStartedResolve();
        await pollGate;
        await route.fulfill({
          status: 200,
          json: {
            ...scenario.summary,
            activeTurn: {
              sessionId: 'source',
              turnId: 't3',
              status: 'running',
              submittedAt: 2,
            },
            recovery: undefined,
          },
        });
        return true;
      }
      if (summaryGets === 3) return false;
      resyncCalls += 1;
      await route.fulfill({
        status: 503,
        json: { error: { code: 'unavailable', message: 'unavailable' } },
      });
      return true;
    },
  });
  await page.evaluate(() => {
    const setVisibility = (state: string) => {
      Object.defineProperty(document, 'visibilityState', {
        configurable: true,
        get: () => state,
      });
      document.dispatchEvent(new Event('visibilitychange'));
    };
    setVisibility('hidden');
    setVisibility('visible');
  });
  await pollStarted;
  await page.locator('[data-web-shell-external-reattach-trigger]').click();
  await expect(
    page.locator('[data-web-shell-external-reattach-dialog]'),
  ).toBeVisible();
  await page.locator('[data-web-shell-external-reattach-confirm]').click();
  await expect(
    page.locator('[data-web-shell-external-reattach-success]'),
  ).toBeVisible();
  releasePoll();
  await expect.poll(() => resyncCalls).toBeGreaterThan(0);

  const editor = page.locator('[data-web-shell-composer-editor] .cm-content');
  const send = page.getByRole('button', {
    name: 'Send message',
    exact: true,
  });
  await expect(send).toBeHidden();
  await expect(page.locator('[data-web-shell-composer-continue]')).toHaveCount(
    0,
  );
  await expect(editor).toHaveAttribute('contenteditable', 'false');
  expect(
    scenario.writes.some((write) => write.path.endsWith('/turns/submit')),
  ).toBe(false);
  expect(scenario.errors).toEqual([]);
});

test('confirms a device restart while the session is closing and repeats the failed close @smoke', async ({
  page,
}) => {
  const scenario = await installRecovery(page, false, {
    reattach: true,
    closing: true,
  });
  const trigger = page.locator('[data-web-shell-external-reattach-trigger]');
  await expect(trigger).toHaveText('Confirm device restart');
  await trigger.click();
  await page.locator('[data-web-shell-external-reattach-confirm]').click();
  await expect(
    page.locator('[data-web-shell-external-reattach-success]'),
  ).toContainText('this Session can finish closing');
  await expect(trigger).toHaveCount(0);
  await expect(
    page.getByRole('button', { name: 'Retry operation' }),
  ).toHaveCount(0);
  expect(scenario.writes.map(({ path }) => path.split('/').pop())).toEqual([
    'confirm-reattach',
    'close',
  ]);
  expect(scenario.errors).toEqual([]);
});

test('marks the session closed after a 409 session_not_active rejection and cannot reopen @smoke', async ({
  page,
}) => {
  const scenario = await installRecovery(page, false, {
    reattach: true,
    rejectSessionEnded: true,
  });
  const trigger = page.locator('[data-web-shell-external-reattach-trigger]');
  await trigger.click();
  const confirm = page.locator('[data-web-shell-external-reattach-confirm]');
  await confirm.click();
  await expect(
    page.getByText(
      'This Session is no longer active and cannot be reattached.',
    ),
  ).toBeVisible();
  await expect(confirm).toBeDisabled();
  await page.keyboard.press('Escape');
  await expect(
    page.locator('[data-web-shell-external-reattach-dialog]'),
  ).toHaveCount(0);
  await expect(trigger).toHaveCount(0);
  await expect
    .poll(
      () =>
        scenario.writes.filter((write) =>
          write.path.endsWith('/session-recovery/confirm-reattach'),
        ).length,
    )
    .toBe(1);
  expect(scenario.errors).toEqual([]);
});

test('refresh tracks the original cancel operation until cancellation is confirmed', async ({
  page,
}) => {
  const scenario = await installRecovery(page, true);
  await page.locator('[data-web-shell-composer-submit]').click();
  await expect.poll(() => scenario.operationReads.length).toBeGreaterThan(0);
  await expect(
    page.getByText('Stop requested; waiting for confirmation.', {
      exact: true,
    }),
  ).toBeVisible();
  expect(scenario.writes).toHaveLength(1);
  const reads = scenario.operationReads.length;
  await page.reload();
  await page.getByRole('button', { name: /^Recover original task\b/ }).click();
  await expect
    .poll(() => scenario.operationReads.length)
    .toBeGreaterThan(reads);
  expect(scenario.writes).toHaveLength(1);
  expect(
    scenario.operationReads.every(
      (request) =>
        request.sessionId === 'source' &&
        request.operationId === 'cancel-original',
    ),
  ).toBe(true);
  await expect(
    page.getByRole('button', { name: 'Send message', exact: true }),
  ).toBeHidden();
  await expect(page.locator('[data-web-shell-composer-continue]')).toHaveCount(
    0,
  );
  scenario.summary.activeTurn!.status = 'cancelled';
  scenario.summary.recovery = {
    state: 'ready',
    reasonCode: 'ready',
    turnId: 't2',
    nextTurnAllowed: true,
    actions: { recheck: false, cancel: false, continueInNewSession: false },
  };
  scenario.operation.status = 'completed';
  await expect(
    page.getByText('Stop requested; waiting for confirmation.', {
      exact: true,
    }),
  ).toHaveCount(0);
  await page
    .locator('[data-web-shell-composer-editor] .cm-content')
    .fill('Continue after confirmed cancellation');
  await expect(
    page.getByRole('button', { name: 'Send message', exact: true }),
  ).toBeEnabled();
  expect(scenario.writes).toHaveLength(1);
  expect(scenario.errors).toEqual([]);
});

async function expectNoExtraErrors(page: Page) {
  await expect(
    page.getByRole('region', { name: /Session recovery|会话恢复/ }),
  ).toHaveCount(0);
  await expect(page.getByRole('alert')).toHaveCount(0);
  // No standalone failure/retry box beside the composer. Discard is allowed
  // inside the message stream, where it resolves the failed request.
  const stream = page.locator('[data-web-shell-message-list]');
  const requestAction =
    /^(Retry the same request|Discard this request|重试同一请求|丢弃本次请求)$/;
  expect(await page.getByRole('button', { name: requestAction }).count()).toBe(
    await stream.getByRole('button', { name: requestAction }).count(),
  );
  await expect(
    page.getByRole('status').filter({
      hasText: /The previous message was not confirmed|上一条消息未确认/,
    }),
  ).toHaveCount(0);
  await expect(
    page.getByRole('button', {
      name: /^(Check again|重新检查|Continue in a new Session)$/,
    }),
  ).toHaveCount(0);
}

async function retryInMessage(
  page: Page,
  scenario: Awaited<ReturnType<typeof installRecovery>>,
  keyboard = false,
) {
  const previous = scenario.writes.length;
  const original = scenario.writes[0].body;
  expect(original.idempotencyKey).toEqual(expect.any(String));
  expect(String(original.idempotencyKey).length).toBeGreaterThan(0);
  const retry = page
    .locator('[data-web-shell-message-list]')
    .getByRole('button', { name: /Ctrl\+Y/ });
  await expect(retry).toHaveCount(1);
  await expect(retry).toBeInViewport();
  if (keyboard) await page.keyboard.press('Control+y');
  else await retry.click();
  await expect.poll(() => scenario.writes.length).toBe(previous + 1);
  expect(scenario.writes[previous].path).toMatch(/\/turns\/submit$/);
  expect(scenario.writes[previous].body).toMatchObject({
    sessionId: original.sessionId,
    input: original.input,
    idempotencyKey: original.idempotencyKey,
  });
  await expect(
    page.locator('[data-web-shell-message-list] pre').filter({
      hasText: /The cause is unknown|原因尚不明确/,
    }),
  ).toBeInViewport();
  await expectNoExtraErrors(page);
  await test.info().attach(`requests-after-retry-${previous}`, {
    body: JSON.stringify(scenario.writes, null, 2),
    contentType: 'application/json',
  });
}

async function capture(page: Page, name: string) {
  const output = process.env['MANAGED_RECOVERY_SCREENSHOTS'];
  if (output)
    await page.screenshot({
      path: `${output}/${name}.png`,
      animations: 'disabled',
    });
}

for (const theme of ['light', 'dark'] as const) {
  for (const state of [
    'request-error',
    'operator_required',
    'ready',
  ] as const) {
    test(`${state} uses the shared message stream zh-CN ${theme}`, async ({
      page,
    }) => {
      const scenario = await installRecovery(page, false, {
        state: state === 'operator_required' ? state : 'ready',
        language: 'zh-CN',
        theme,
      });
      const root = page.locator('[data-web-shell-root]');
      await expect(root).toHaveAttribute('lang', 'zh-CN');
      if (theme === 'dark') await expect(root).toHaveClass(/\bdark\b/);
      else await expect(root).not.toHaveClass(/\bdark\b/);
      const stream = page.locator('[data-web-shell-message-list]');
      const send = page.getByRole('button', { name: '发送消息', exact: true });
      if (state === 'operator_required') {
        const error = stream
          .locator('pre')
          .filter({ hasText: '请运维核对原执行、Workspace 身份和恢复凭证' });
        await expect(error).toBeVisible();
        await expect(error).toHaveCount(1);
        await expect(error.locator('../..')).toHaveClass(/error/);
        await expect(send).toBeHidden();
        await expect(
          page.locator('[data-web-shell-composer-continue]'),
        ).toHaveCount(0);
      } else {
        await page
          .locator('[data-web-shell-composer-editor] .cm-content')
          .fill('继续检查');
        await expect(send).toBeEnabled();
        if (state === 'request-error') {
          await send.click();
          await expect.poll(() => scenario.writes.length).toBe(1);
          expect(scenario.writes[0].path).toMatch(/\/turns\/submit$/);
          const error = stream
            .locator('pre')
            .filter({ hasText: /The cause is unknown|原因尚不明确/ });
          await expect(error).toBeVisible();
          await expect(error).toHaveCount(1);
          await expect(error.locator('../..')).toHaveClass(/error/);
          await expect(
            page.getByText('No real execution in browser fixture', {
              exact: false,
            }),
          ).toHaveCount(0);
          await retryInMessage(page, scenario, theme === 'light');
        } else {
          await expect(stream.locator('pre')).toHaveCount(0);
          expect(scenario.writes).toEqual([]);
        }
      }
      await expectNoExtraErrors(page);
      expect(scenario.errors).toEqual([]);
      await capture(page, `${state}-zh-${theme}`);
    });
  }
}

test('unknown execution does not offer a replay even after reload @smoke', async ({
  page,
}) => {
  await checkBlockedReplay(page, 'ssh_runtime_outcome_unknown');
});

test('failed storage update after unconfirmed admission blocks replay across reload @smoke', async ({
  page,
}) => {
  await checkBlockedReplay(page, 'test_stop');
});

async function checkBlockedReplay(page: Page, submitCode: string) {
  const scenario = await installRecovery(page, false, {
    state: 'ready',
    submitCode,
  });
  const storageWrites = await page.evaluateHandle(() => {
    const save = Storage.prototype.setItem;
    const writes = { count: 0 };
    Storage.prototype.setItem = function (key, value) {
      if (key.startsWith('qwen-managed-pending:') && ++writes.count > 1)
        throw new DOMException('Full', 'QuotaExceededError');
      save.call(this, key, value);
    };
    return writes;
  });
  await page
    .locator('[data-web-shell-composer-editor] .cm-content')
    .fill('Continue inspection');
  await page.getByRole('button', { name: 'Send message', exact: true }).click();
  const stream = page.locator('[data-web-shell-message-list]');
  for (const reload of [false, true]) {
    if (reload) {
      await page.reload();
      await page
        .getByRole('button', { name: /^Recover original task\b/ })
        .click();
    }
    await expect(stream).toContainText('Do not submit it again');
    if (!reload) {
      expect((await storageWrites.jsonValue()).count).toBe(
        submitCode === 'test_stop' ? 2 : 1,
      );
    }
    await expect(stream.getByRole('button', { name: /Ctrl\+Y/ })).toHaveCount(
      0,
    );
    await page.keyboard.press('Control+y');
    // Give a wrongly dispatched replay time to reach the intercepted route.
    await page.waitForTimeout(300);
    await expect(stream.getByText('Discard this request')).toBeVisible();
  }
  expect(scenario.writes).toHaveLength(1);
  expect(scenario.errors).toEqual([]);
}

test('request failure stays in the message stream on a narrow English screen', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const scenario = await installRecovery(page, false, {
    state: 'ready',
    language: 'en',
    theme: 'light',
  });
  await expect(page.locator('[data-web-shell-root]')).toHaveAttribute(
    'lang',
    'en',
  );
  await page
    .locator('[data-web-shell-composer-editor] .cm-content')
    .fill('Continue inspection');
  const send = page.getByRole('button', { name: 'Send message', exact: true });
  await expect(send).toBeEnabled();
  await send.click();
  const error = page
    .locator('[data-web-shell-message-list] pre')
    .filter({ hasText: 'The cause is unknown' });
  await expect(error).toBeVisible();
  await expect(error).toHaveCount(1);
  await expect(
    page.getByText('No real execution in browser fixture'),
  ).toHaveCount(0);
  await expect(error.locator('../..')).toHaveClass(/error/);
  await expectNoExtraErrors(page);
  expect(scenario.writes).toHaveLength(1);
  expect(scenario.errors).toEqual([]);
  await expect(error).toBeInViewport();
  await retryInMessage(page, scenario);
  await capture(page, 'request-error-en-light-narrow');
  await page.reload();
  await page.getByRole('button', { name: /^Recover original task\b/ }).click();
  const uncertain = page.locator('[data-web-shell-message-list] pre').filter({
    hasText: 'The previous message was not confirmed',
  });
  await expect(uncertain).toBeInViewport();
  await expectNoExtraErrors(page);
  await capture(page, 'request-error-en-light-narrow-reloaded');
  await retryInMessage(page, scenario);
  expect(scenario.errors).toEqual([]);
});

test.describe('reattach with stacked session navigation', () => {
  test.use({ hasTouch: true, isMobile: true });

  test('keeps send reachable on a short wide touch screen @smoke', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 720, height: 600 });
    const scenario = await installRecovery(page, false, { reattach: true });
    await page.locator('textarea[data-web-shell-composer-editor]').fill('Hi');
    const submit = page.locator('[data-web-shell-composer-submit]');
    await expect(submit).toBeEnabled();
    await expect(submit).toBeInViewport({ ratio: 1 });
    const box = (await submit.boundingBox())!;
    await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2);
    await expect
      .poll(() => scenario.writes.map(({ path }) => path))
      .toEqual([expect.stringMatching(/\/turns\/submit$/)]);
    expect(scenario.errors).toEqual([]);
  });

  test('keeps search clear of success with multiple sessions and a multiline draft @smoke', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 375, height: 812 });
    const scenario = await installRecovery(page, false, {
      reattach: true,
      language: 'ru',
      sessionCount: 8,
    });
    await page.locator('[data-web-shell-external-reattach-trigger]').click();
    await page.locator('[data-web-shell-external-reattach-confirm]').click();
    const success = page.locator('[data-web-shell-external-reattach-success]');
    await expect(success).toBeVisible();
    await expect(
      page.locator('[data-web-shell-external-reattach-dialog]'),
    ).toHaveCount(0);
    await page
      .locator('textarea[data-web-shell-composer-editor]')
      .fill('1\n2\n3\n4\n5');
    await expectTranscriptReadable(page);
    await expect(
      page.locator('[data-web-shell-composer-submit]'),
    ).toBeInViewport({ ratio: 1 });
    const box = (await success.locator('button').boundingBox())!;
    await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2);
    await expect(success).toHaveCount(0);
    await expect(page.locator('[data-conversation-search]')).toHaveCount(0);
    expect(scenario.errors).toEqual([]);
  });
});

test.describe('reattach layout across the compact portrait breakpoint', () => {
  test.use({
    viewport: { width: 360, height: 641 },
    hasTouch: true,
    isMobile: true,
  });

  test('keeps the success close button clear of search at 360x641 @smoke', async ({
    page,
  }) => {
    const scenario = await installRecovery(page, false, {
      reattach: true,
      language: 'ru',
    });
    await page.addStyleTag({
      content: '* { font-family: "DejaVu Sans", sans-serif !important; }',
    });
    await expectTranscriptReadable(page);
    await page
      .locator('textarea[data-web-shell-composer-editor]')
      .fill('Первая строка\nВторая строка');
    await page.locator('[data-web-shell-external-reattach-trigger]').click();
    await expect(
      page.locator('[data-web-shell-external-reattach-dialog]'),
    ).toBeVisible();
    await page.locator('[data-web-shell-external-reattach-confirm]').click();
    const success = page.locator('[data-web-shell-external-reattach-success]');
    await expect(success).toBeVisible();
    await expect(
      page.locator('[data-web-shell-external-reattach-dialog]'),
    ).toHaveCount(0);
    await expectTranscriptReadable(page);
    const closeBox = await success.locator('button').boundingBox();
    expect(closeBox).not.toBeNull();
    await page.touchscreen.tap(
      closeBox!.x + closeBox!.width / 2,
      closeBox!.y + closeBox!.height / 2,
    );
    await expect(success).toHaveCount(0);
    await expect(page.locator('[data-conversation-search]')).toHaveCount(0);
    expect(scenario.errors).toEqual([]);
  });
});

test.describe('reattach portrait layout at the compact breakpoint boundary', () => {
  test.use({
    viewport: { width: 320, height: 650 },
    hasTouch: true,
    isMobile: true,
  });

  test('keeps history readable and search clear on both sides of the breakpoint @smoke', async ({
    page,
  }) => {
    const scenario = await installRecovery(page, false, {
      reattach: true,
      language: 'ru',
    });
    await page.addStyleTag({
      content: '* { font-family: "DejaVu Sans", sans-serif !important; }',
    });
    const banner = page.locator('[data-web-shell-external-reattach-container]');
    const trigger = page.locator('[data-web-shell-external-reattach-trigger]');
    const search = page.locator('[data-managed-conversation-search-trigger]');
    const assertLayout = async (height: number) => {
      await expectTranscriptReadable(page);
      const searchBox = await search.boundingBox();
      const bannerBox = await banner.boundingBox();
      const triggerBox = await trigger.boundingBox();
      expect(searchBox).not.toBeNull();
      expect(bannerBox).not.toBeNull();
      expect(triggerBox).not.toBeNull();
      expect(boxesOverlap(searchBox!, bannerBox!)).toBe(false);
      expect(boxesOverlap(searchBox!, triggerBox!)).toBe(false);
      const submitBox = await page
        .locator('[data-web-shell-composer-submit]')
        .boundingBox();
      expect(submitBox).not.toBeNull();
      expect(submitBox!.y + submitBox!.height).toBeLessThanOrEqual(height);
    };
    await page.locator('textarea[data-web-shell-composer-editor]').fill('Hi');
    await assertLayout(650);
    await page.setViewportSize({ width: 320, height: 761 });
    await assertLayout(761);
    expect(scenario.errors).toEqual([]);
  });
});

test('binding change explains reconnect without replaying confirmation @smoke', async ({
  page,
}) => {
  let rejected = false;
  let refreshes = 0;
  const scenario = await installRecovery(page, false, {
    reattach: true,
    theme: 'light',
    async onConfirm(route) {
      rejected = true;
      await route.fulfill({
        status: 409,
        json: {
          error: {
            code: 'runtime_binding_changed',
            message: 'private-diagnostic',
            request_id: 'private-id',
          },
        },
      });
      return true;
    },
    onSummaryGet: async () => {
      if (rejected) refreshes++;
      return false;
    },
    onRecoveryQuery: async () => {
      if (rejected) refreshes++;
      return false;
    },
  });
  await page.locator('[data-web-shell-external-reattach-trigger]').click();
  const confirm = page.locator('[data-web-shell-external-reattach-confirm]');
  await confirm.click();
  const alert = page.locator('[data-web-shell-external-reattach-error]');
  await expect(alert).toContainText('The runtime binding changed');
  await expect(alert).toContainText('reconnect when available');
  await expect(alert).not.toContainText(/private-|runtime_binding_changed/);
  await expect(confirm).toBeDisabled();
  await expect.poll(() => refreshes).toBeGreaterThan(0);
  await capture(page, 'p11-binding-changed');
  await page.keyboard.press('Escape');
  await expect(alert).toHaveCount(0);
  expect(scenario.writes).toHaveLength(1);
  expect(scenario.errors).toEqual([]);
});

test('keeps a refused confirmation entry hidden after the dialog closes when refresh fails @smoke', async ({
  page,
}) => {
  await checkRefusedConfirmation(page, 403, 'forbidden');
});

test('an unknown confirmation invalidates the reattach entry even if refresh fails @smoke', async ({
  page,
}) => {
  await checkRefusedConfirmation(page, 503, 'ssh_runtime_outcome_unknown');
});

async function checkRefusedConfirmation(
  page: Page,
  status: number,
  code: string,
) {
  let rejected = false;
  let refreshes = 0;
  const scenario = await installRecovery(page, false, {
    reattach: true,
    onConfirm: async (route) => {
      rejected = true;
      await route.fulfill({
        status,
        json: { error: { code, message: 'Rejected' } },
      });
      return true;
    },
    onSummaryGet: async (route) => {
      if (!rejected) return false;
      refreshes++;
      await route.fulfill({
        status: 503,
        json: { error: { code: 'unavailable', message: 'unavailable' } },
      });
      return true;
    },
    onRecoveryQuery: async (route) => {
      if (!rejected) return false;
      refreshes++;
      await route.fulfill({
        status: 503,
        json: { error: { code: 'unavailable', message: 'unavailable' } },
      });
      return true;
    },
  });
  const trigger = page.locator('[data-web-shell-external-reattach-trigger]');
  await expect(trigger).toBeVisible();
  await trigger.click();
  const dialog = page.locator('[data-web-shell-external-reattach-dialog]');
  await expect(dialog).toBeVisible();
  await page.locator('[data-web-shell-external-reattach-confirm]').click();
  await expect(
    page.locator('[data-web-shell-external-reattach-error]'),
  ).toBeVisible();
  await expect.poll(() => refreshes).toBeGreaterThan(0);
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(trigger).toHaveCount(0);
  expect(
    scenario.writes.filter((write) =>
      write.path.endsWith('/session-recovery/confirm-reattach'),
    ),
  ).toHaveLength(1);
  expect(scenario.errors).toEqual([]);
}
