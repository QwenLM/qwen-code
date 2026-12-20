import { expect, test, type Page } from '@playwright/test';
import type { components } from '../components/managed/generated/managed-agent-api';
import { TRAJECTORY_STATS } from './managed-trajectory.fixtures';

type Schemas = components['schemas'];

const BASE = 1789877511051;
const TURN_TRACE_ID = '0123456789abcdef0123456789abcdef';
const TOOL_TRACE_ID = 'fedcba9876543210fedcba9876543210';

function messageItem(
  itemId: string,
  role: 'user' | 'assistant',
  text: string,
  sequence: number,
  offset: number,
): Schemas['WebShellItem'] {
  const createdAt = BASE + offset;
  return {
    itemId,
    sessionId: 's1',
    turnId: 't1',
    type: 'message',
    role,
    status: 'completed',
    content: [
      {
        partId: `${itemId}-part`,
        type: role === 'user' ? 'input_text' : 'output_text',
        text,
        firstSequence: sequence,
        lastSequence: sequence,
      },
    ],
    attributes: {},
    firstSequence: sequence,
    lastSequence: sequence,
    createdAt,
    updatedAt: createdAt,
  };
}

function lifecycleEvent(
  sequence: number,
  type: string,
  offset: number,
  data: Record<string, unknown> = {},
): Schemas['WebShellEvent'] {
  return {
    schemaVersion: 1,
    projectionVersion: 1,
    sequence,
    eventId: `ev-${sequence}`,
    sessionId: 's1',
    turnId: 't1',
    itemId: type.startsWith('item.tool_call') ? 'tool-1' : null,
    type,
    createdAt: BASE + offset,
    data,
    terminal: type === 'turn.completed',
  };
}

const P1_TRANSCRIPT = {
  items: [
    messageItem('u1', 'user', 'Run build and report latency.', 1, 1000),
    messageItem('m1', 'assistant', 'Running the build now.', 5, 7000),
    messageItem('m2', 'assistant', 'Build finished cleanly.', 8, 13000),
  ],
  events: [
    lifecycleEvent(2, 'environment.provisioning', 1200),
    lifecycleEvent(3, 'environment.ready', 6200),
    lifecycleEvent(4, 'turn.started', 6500),
    lifecycleEvent(6, 'item.tool_call.updated', 7200, {
      status: 'in_progress',
      toolCallId: 'call-1',
      toolName: 'run_shell_command',
      title: 'Run build check',
    }),
    lifecycleEvent(7, 'item.tool_call.updated', 12500, {
      status: 'completed',
      toolCallId: 'call-1',
      toolName: 'run_shell_command',
      title: 'Run build check',
    }),
    lifecycleEvent(9, 'turn.completed', 13500),
  ],
  coveredSequence: 9,
  hasMore: false,
};

const P1_ACTIVITY: Schemas['ManagedActivityToolsPage'] = {
  schemaVersion: 1,
  sessionId: 's1',
  scope: 'self',
  readRevision: '9',
  coverageStartSequence: '1',
  coveredThroughSequence: '9',
  startedAt: BASE + 500,
  availability: 'available',
  coverageReasons: [],
  kind: 'tools',
  items: [
    {
      invocationId: 'inv-call-1',
      assistantMessageId: 'msg-1',
      ordinal: 0,
      toolName: 'run_shell_command',
      functionCallId: 'call-1',
      providerCallId: null,
      executionCallId: 'exec-call-1',
      taskId: null,
      toolKind: 'builtin',
      serverId: null,
      admission: 'allowed',
      execution: 'success',
      delivery: 'complete',
      capture: 'complete',
      file: null,
      skill: null,
      requestSequence: '6',
      requestedAt: BASE + 7200,
      measurements: {
        sourceSequence: '7',
        availability: 'available',
        executionDurationMs: '2400',
        file: null,
      },
      phaseTimings: {
        approvalWaitMs: 1900,
        runtimeWaitMs: 600,
        brokerDispatchMs: 250,
        deliveryMs: 150,
      },
      traceId: TOOL_TRACE_ID,
    },
  ],
  hasMore: false,
  nextCursor: null,
};

const P1_TURN_TIMINGS: Schemas['ManagedDiagnosticTurnTimingsPage'] = {
  schemaVersion: 1,
  sessionId: 's1',
  availability: 'available',
  items: [
    {
      turnId: 't1',
      promptId: 'p1',
      phaseTimings: {
        claimWaitMs: 650,
        harnessQueueWaitMs: 1100,
        harnessExecutionMs: 5600,
        environmentProvisionMs: 4200,
        dispatchAttempts: 2,
      },
      traceId: TURN_TRACE_ID,
    },
  ],
  hasMore: false,
  nextCursor: null,
};

async function routeP1ManagedTrajectoryApi(
  page: Page,
  options?: { turnTimingsStatus?: 200 | 404 | 500 },
) {
  const unexpected: string[] = [];
  const turnTimingsStatus = options?.turnTimingsStatus ?? 200;

  await page.route('**/api/agent/web-shell/v1/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith('/transcript/query')) {
      return route.fulfill({ json: P1_TRANSCRIPT });
    }
    if (path.endsWith('/session-activity/query')) {
      return route.fulfill({ json: P1_ACTIVITY });
    }
    if (path.endsWith('/session-stats/query')) {
      return route.fulfill({ json: TRAJECTORY_STATS });
    }
    if (path.endsWith('/session-model-attempts/query')) {
      return route.fulfill({
        json: {
          schemaVersion: 1,
          sessionId: 's1',
          scope: 'self',
          readRevision: '5',
          coveredThroughSequence: '5',
          availability: 'not_recorded',
          coverageReasons: ['not_recorded'],
          items: [],
          hasMore: false,
          nextCursor: null,
        },
      });
    }
    if (path.endsWith('/tool-details/get')) {
      return route.fulfill({
        json: {
          input: { command: 'npm run build' },
          inputStatus: 'available',
          output: 'Build finished cleanly.',
          error: null,
          truncated: false,
          resultStatus: 'available',
          mediaOmitted: false,
        },
      });
    }
    if (path.endsWith('/session-turn-timings/query')) {
      if (turnTimingsStatus === 200) {
        return route.fulfill({ json: P1_TURN_TIMINGS });
      }
      return route.fulfill({
        status: turnTimingsStatus,
        json: {
          error: { code: 'unavailable', message: 'Turn timings failed' },
        },
      });
    }
    if (path.endsWith('/events/stream')) {
      return route.fulfill({
        contentType: 'text/event-stream',
        body: ': heartbeat\n\n',
      });
    }
    unexpected.push(path);
    return route.fulfill({ status: 500, json: { error: 'Unexpected' } });
  });

  return unexpected;
}

for (const width of [1280, 390]) {
  test(`Managed trajectory P1 turn/tool phase bars, overhead note, and safe Trace ID drill-down at ${width}px @smoke`, async ({
    page,
  }) => {
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    const unexpected = await routeP1ManagedTrajectoryApi(page);

    await page.setViewportSize({ width, height: 844 });
    const traceBase = encodeURIComponent('https://traces.example.test/trace/');
    await page.goto(
      `/e2e/fixtures/managed-trajectory.html?session=s1&traceBase=${traceBase}`,
    );

    const panel = page.getByTestId('trajectory-panel');
    await expect(panel).toBeVisible();
    await expect(panel).toContainText('Run build check');

    // Tool list stays single-row (no sub-component rows) with compact trailing wait note.
    const toolRows = panel.getByTestId('trajectory-row-tool');
    await expect(toolRows).toHaveCount(1);
    await expect(
      toolRows.first().getByTestId('trajectory-tool-overhead-note'),
    ).toContainText('wait 2.9s');

    // Open Turn details and verify P1 segmented bar (claim/queue/environment/model) + Trace ID.
    await panel.getByTestId('trajectory-turn').first().click();
    const detail = page.getByTestId('trajectory-detail');
    await expect(detail).toBeVisible();
    await expect(detail.getByTestId('trajectory-turn-phase-bar')).toBeVisible();
    await expect(
      detail.getByTestId('trajectory-phase-segment-claim'),
    ).toBeVisible();
    await expect(
      detail.getByTestId('trajectory-phase-segment-queue'),
    ).toBeVisible();
    await expect(
      detail.getByTestId('trajectory-phase-segment-environment'),
    ).toBeVisible();
    await expect(
      detail.getByTestId('trajectory-phase-segment-model'),
    ).toBeVisible();
    await expect(detail).toContainText('Dispatch attempts');
    await expect(detail).toContainText('4.2s');

    // Collapsed Identifiers section reveals Turn Trace ID + safe external link.
    const turnIds = detail.locator('details[data-section="ids"]');
    await expect(turnIds).toBeVisible();
    await turnIds.locator('summary').click();
    await expect(turnIds).toContainText(TURN_TRACE_ID);
    const turnTraceLink = turnIds.getByTestId('trajectory-trace-link');
    await expect(turnTraceLink).toHaveAttribute(
      'href',
      `https://traces.example.test/trace/${TURN_TRACE_ID}`,
    );
    await expect(turnTraceLink).toHaveAttribute('target', '_blank');
    await expect(turnTraceLink).toHaveAttribute('rel', 'noopener noreferrer');

    // No horizontal overflow at desktop or mobile widths while Turn details are open.
    const turnOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth,
    );
    expect(turnOverflow).toBe(true);

    // On mobile drill-in presentation, return to the list before selecting the tool row.
    if (width < 960) {
      await detail.getByRole('button', { name: 'Back to records' }).click();
    }

    // Select the tool row and verify executor Duration + 5-segment breakdown bar + Tool Trace ID.
    await toolRows.first().click();
    await expect(detail).toBeVisible();
    await expect(detail.getByTestId('trajectory-tool-phase-bar')).toBeVisible();
    await expect(
      detail.getByTestId('trajectory-tool-phase-segment-approval'),
    ).toBeVisible();
    await expect(
      detail.getByTestId('trajectory-tool-phase-segment-runtime'),
    ).toBeVisible();
    await expect(
      detail.getByTestId('trajectory-tool-phase-segment-broker'),
    ).toBeVisible();
    await expect(
      detail.getByTestId('trajectory-tool-phase-segment-execution'),
    ).toBeVisible();
    await expect(
      detail.getByTestId('trajectory-tool-phase-segment-delivery'),
    ).toBeVisible();
    await expect(detail).toContainText('2.4s');

    const toolIds = detail.locator('details[data-section="ids"]');
    await toolIds.locator('summary').click();
    await expect(toolIds).toContainText(TOOL_TRACE_ID);
    await expect(toolIds.getByTestId('trajectory-trace-link')).toHaveAttribute(
      'href',
      `https://traces.example.test/trace/${TOOL_TRACE_ID}`,
    );

    const toolOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth,
    );
    expect(toolOverflow).toBe(true);

    expect(unexpected).toEqual([]);
    expect(errors).toEqual([]);
  });
}

for (const status of [500, 404] as const) {
  test(`Managed trajectory gracefully degrades to P0 phases when turn-timings returns HTTP ${status} @smoke`, async ({
    page,
  }) => {
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    const unexpected = await routeP1ManagedTrajectoryApi(page, {
      turnTimingsStatus: status,
    });

    await page.setViewportSize({ width: 1280, height: 844 });
    await page.goto('/e2e/fixtures/managed-trajectory.html?session=s1');

    const panel = page.getByTestId('trajectory-panel');
    await expect(panel).toBeVisible();
    await expect(panel).toContainText('Run build check');
    await expect(panel).toContainText('2.4s');
    await expect(panel).not.toContainText('Could not read the transcript');
    await expect(panel).not.toContainText('Part of this transcript could not');

    await panel.getByTestId('trajectory-turn').first().click();
    const detail = page.getByTestId('trajectory-detail');
    await expect(detail).toBeVisible();
    // P0 environment diff (6200 - 1200 = 5.0s) still renders cleanly.
    await expect(detail.getByTestId('trajectory-turn-phase-bar')).toBeVisible();
    await expect(detail).toContainText('5.0s');
    await expect(detail.locator('details[data-section="ids"]')).toHaveCount(0);

    expect(unexpected).toEqual([]);
    expect(errors).toEqual([]);
  });
}

test('Managed trajectory blocks unsafe javascript: URLs from buildTraceUrl @smoke', async ({
  page,
}) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const unexpected = await routeP1ManagedTrajectoryApi(page);

  await page.setViewportSize({ width: 1280, height: 844 });
  const unsafeBase = encodeURIComponent('javascript:alert(');
  await page.goto(
    `/e2e/fixtures/managed-trajectory.html?session=s1&traceBase=${unsafeBase}`,
  );

  const panel = page.getByTestId('trajectory-panel');
  await expect(panel).toBeVisible();
  await panel.getByTestId('trajectory-turn').first().click();

  const detail = page.getByTestId('trajectory-detail');
  const turnIds = detail.locator('details[data-section="ids"]');
  await turnIds.locator('summary').click();
  await expect(turnIds).toContainText(TURN_TRACE_ID);
  await expect(turnIds.getByTestId('trajectory-trace-link')).toHaveCount(0);

  expect(unexpected).toEqual([]);
  expect(errors).toEqual([]);
});
