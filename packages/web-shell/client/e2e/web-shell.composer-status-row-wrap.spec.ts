import type {
  DaemonEvent,
  DaemonSessionShellTaskStatus,
  DaemonSessionWorkflowTaskStatus,
} from '@qwen-code/sdk/daemon';
import { test, expect, type Page, type TestInfo } from './utils/test';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
  replayCompleteEvent,
  toolCallEvent,
  turnCompleteEvent,
  userTextEvent,
} from './utils/mockDaemon';

test.use({ viewport: { width: 1280, height: 820 } });

const LONG_PEER_LABEL =
  'Message from another session (qwen-code-9f): S2 round 5 closure report (PR #20192, head 23e9344850bd) merged and verified end to end';

function shellTasks(count: number): DaemonSessionShellTaskStatus[] {
  return Array.from({ length: count }, (_, index) => {
    const command = `npm run check-${index + 1}`;
    return {
      kind: 'shell',
      id: `shell-${index + 1}`,
      label: command,
      description: command,
      status: 'running',
      startTime: Date.now() - 20_000,
      runtimeMs: 20_000,
      command,
      cwd: '/workspace',
    };
  });
}

function workflowTask(): DaemonSessionWorkflowTaskStatus {
  const now = Date.now();
  return {
    kind: 'workflow',
    id: 'workflow-wrap-check',
    toolUseId: 'workflow-call',
    label: 'Review and fix',
    description: 'Review the change',
    status: 'running',
    startTime: now - 42_000,
    runtimeMs: 42_000,
    isBackgrounded: true,
    currentPhase: 'Review',
    phaseVisits: [
      { id: 'review', index: 0, title: 'Review', startedAt: now - 42_000 },
    ],
    dispatches: [],
    agentsDispatched: 1,
    agentsCompleted: 0,
    tokensSpent: 400,
    tokenBudgetTotal: null,
    recentLogs: [],
    pendingApprovalCount: 0,
    pendingApprovals: [],
  };
}

interface EdgeOverhang {
  left: number;
  right: number;
}

async function snapshotGeometry(page: Page) {
  return page.evaluate(() => {
    const box = (element: Element | null) => {
      if (!element) return null;
      const rect = element.getBoundingClientRect();
      return {
        x: rect.x,
        y: rect.y,
        width: rect.width,
        height: rect.height,
        right: rect.right,
      };
    };
    const row = document.querySelector('[data-web-shell-composer-status-row]');
    const stream = document.querySelector('[data-web-shell-streaming-status]');
    const chips = document.querySelector('[data-testid="composer-task-chips"]');
    const composer = document.querySelector(
      '[data-web-shell-composer-surface]',
    );
    const composerRect = composer?.getBoundingClientRect();
    const isVisuallyHidden = (element: Element) => {
      const style = getComputedStyle(element);
      return (
        style.position === 'absolute' &&
        style.clip === 'rect(0px, 0px, 0px, 0px)'
      );
    };
    const worstOverhang = (elements: Element[]): EdgeOverhang | null => {
      const visible = elements.filter((el) => !isVisuallyHidden(el));
      if (!composerRect || visible.length === 0) return null;
      let left = -Infinity;
      let right = -Infinity;
      for (const el of visible) {
        const rect = el.getBoundingClientRect();
        left = Math.max(left, composerRect.left - rect.left);
        right = Math.max(right, rect.right - composerRect.right);
      }
      return { left: +left.toFixed(1), right: +right.toFixed(1) };
    };
    const directSpans = stream
      ? Array.from(stream.querySelectorAll(':scope > span'))
      : [];
    const labelEl = directSpans.length === 3 ? directSpans[1] : null;
    const metaEl =
      directSpans.length >= 2 ? directSpans[directSpans.length - 1] : null;
    const triggerEl = stream?.querySelector('button[aria-expanded]') ?? null;
    return {
      direction:
        row && getComputedStyle(row).direction === 'rtl' ? 'rtl' : 'ltr',
      row: box(row),
      stream: box(stream),
      chips: box(chips),
      label: box(labelEl),
      labelText: labelEl?.textContent ?? null,
      labelTitle: labelEl?.getAttribute('title') ?? null,
      labelDisplay: labelEl ? getComputedStyle(labelEl).display : null,
      labelTruncated: labelEl
        ? labelEl.scrollWidth > labelEl.clientWidth
        : false,
      meta: box(metaEl),
      metaText: metaEl?.textContent ?? null,
      trigger: box(triggerEl),
      childOverhang: worstOverhang(row ? Array.from(row.children) : []),
      controlOverhang: worstOverhang(
        row ? Array.from(row.querySelectorAll('button')) : [],
      ),
    };
  });
}

async function settledGeometry(page: Page, maxRetries = 60) {
  let prev = await snapshotGeometry(page);
  for (let i = 0; i < maxRetries; i++) {
    await page.waitForTimeout(50);
    const next = await snapshotGeometry(page);
    if (
      JSON.stringify(next.row) === JSON.stringify(prev.row) &&
      JSON.stringify(next.stream) === JSON.stringify(prev.stream) &&
      JSON.stringify(next.chips) === JSON.stringify(prev.chips) &&
      JSON.stringify(next.label) === JSON.stringify(prev.label)
    ) {
      return next;
    }
    prev = next;
  }
  throw new Error(
    `composer status geometry did not settle: ${JSON.stringify(prev)}`,
  );
}

function expectWithinComposer(overhang: EdgeOverhang | null) {
  expect(overhang).not.toBeNull();
  expect(overhang!.left).toBeLessThanOrEqual(0.5);
  expect(overhang!.right).toBeLessThanOrEqual(0.5);
}

function expectChipsAnchoredInlineEnd(
  g: Awaited<ReturnType<typeof snapshotGeometry>>,
) {
  expect(g.chips).not.toBeNull();
  expect(g.row).not.toBeNull();
  const chipEdge = g.direction === 'rtl' ? g.chips!.x : g.chips!.right;
  const rowEdge = g.direction === 'rtl' ? g.row!.x : g.row!.right;
  expect(Math.abs(chipEdge - rowEdge)).toBeLessThanOrEqual(2);
}

async function openBackgroundTurnSession(
  page: Page,
  testInfo: TestInfo,
  options: {
    backgroundTurn: {
      turnId: string;
      taskId: string;
      kind: 'agent' | 'peer';
      startedAt: number;
      label: string;
    };
    streamChunk: string;
    tasks?: Array<
      DaemonSessionShellTaskStatus | DaemonSessionWorkflowTaskStatus
    >;
  },
) {
  const tasks = options.tasks ?? shellTasks(3);
  const events: DaemonEvent[] = [
    userTextEvent('Check background work.', { id: 1 }),
    toolCallEvent(
      'shell-setup-call',
      'run_shell_command',
      { command: 'npm run check-1', is_background: true },
      { id: 2 },
    ),
    turnCompleteEvent('setup', { id: 3 }),
  ];
  const scenario = createWebShellDaemonScenario({
    supportedCommands: { workflowsEnabled: true, savedWorkflows: [] },
    workflowTasks: tasks,
    events,
  });
  const daemon = await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  await page.goto(`/session/${scenario.sessionId}?theme=dark`);
  await daemon.sse.waitForConnection(scenario.sessionId);
  await daemon.sendEvent(
    replayCompleteEvent({
      sessionId: scenario.sessionId,
      replayedCount: events.length,
    }),
  );

  const chips = page.getByTestId('composer-task-chips');
  await expect(chips.getByRole('button', { name: '3 shells' })).toBeVisible();

  let seq = 4;
  await daemon.sendEvent({
    id: seq++,
    v: 1,
    type: 'session_update',
    promptId: options.backgroundTurn.turnId,
    data: {
      sessionId: scenario.sessionId,
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: options.backgroundTurn.label },
        _meta: {
          source: 'background_notification_turn_started',
          qwenDiscreteMessage: true,
          backgroundTurn: options.backgroundTurn,
        },
      },
    },
  });
  const emitAndSettle = async (text: string) => {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const ev: DaemonEvent = {
        id: seq++,
        v: 1,
        type: 'session_update',
        promptId: options.backgroundTurn.turnId,
        data: {
          sessionId: scenario.sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text },
            _meta: {
              source: 'background_notification_turn_started',
              backgroundTurn: options.backgroundTurn,
            },
          },
        },
      };
      await daemon.sendEvent(ev);
      await expect(
        page.locator('[data-web-shell-streaming-status]'),
      ).toBeVisible();
      const g = await settledGeometry(page);
      if (g.stream) return g;
    }
    throw new Error('streaming status lapsed before geometry settled');
  };

  await emitAndSettle(options.streamChunk);
  return { daemon, scenario, emitAndSettle };
}

test('keeps long peer background turn and shell chips on one line across desktop widths and collapses cleanly in narrow containers @smoke', async ({
  page,
}, testInfo) => {
  const { emitAndSettle } = await openBackgroundTurnSession(page, testInfo, {
    backgroundTurn: {
      turnId: 'bg-peer-turn-1',
      taskId: 'peer-msg-1',
      kind: 'peer',
      startedAt: Date.now() - 20 * 60_000,
      label: LONG_PEER_LABEL,
    },
    streamChunk: 'x'.repeat(2400),
  });

  for (const size of [
    { width: 1440, height: 900 },
    { width: 1280, height: 800 },
    { width: 1024, height: 800 },
  ]) {
    await page.setViewportSize(size);
    const g = await emitAndSettle(' more');
    expect(g.row).not.toBeNull();
    expect(g.stream).not.toBeNull();
    expect(g.chips).not.toBeNull();
    expect(g.label).not.toBeNull();
    expect(g.meta).not.toBeNull();
    expect(g.trigger).not.toBeNull();

    // Single horizontal row: status and 3 shells share one line (~26px tall).
    expect(g.row!.height).toBeLessThanOrEqual(36);
    expect(Math.abs(g.stream!.y - g.chips!.y)).toBeLessThanOrEqual(4);
    expect(g.chips!.x).toBeGreaterThan(g.stream!.right);
    expectChipsAnchoredInlineEnd(g);
    expectWithinComposer(g.childOverhang);
    expectWithinComposer(g.controlOverhang);

    // Compact peer label sits on a single truncated line with full attribution
    // preserved in title, while metadata stays on one line and the minigame
    // trigger keeps its declared 22px width.
    expect(g.labelText).toMatch(
      /^From another session \(qwen-code-9f\): S2 round 5/,
    );
    expect(g.labelTitle).toBe(LONG_PEER_LABEL);
    expect(g.label!.height).toBeLessThanOrEqual(26);
    expect(g.labelTruncated).toBe(true);
    expect(g.meta!.height).toBeLessThanOrEqual(24);
    // Background-turn token estimates may lag the geometry settlement; when
    // present they must use the compact unit, never the long form.
    if (/\d+ tok/.test(g.metaText ?? '')) {
      expect(g.metaText).toMatch(/\b\d+ tok\b/);
    }
    expect(g.metaText).not.toContain('tokens');
    expect(g.trigger!.width).toBeGreaterThanOrEqual(21);
  }

  // Narrow container on a wide desktop viewport (> 700px): simulates an open
  // right panel or narrow split pane. `@container (max-width: 480px)` must
  // hide the background label even though `window.innerWidth` is 1280px.
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.addStyleTag({
    content: '[data-web-shell-root] { --chat-shell-width: 480px !important; }',
  });
  const narrowContainer = await emitAndSettle(' narrow-panel');
  expect(narrowContainer.row!.width).toBeLessThanOrEqual(480);
  expect(narrowContainer.labelDisplay).toBe('none');
  expect(narrowContainer.row!.height).toBeLessThanOrEqual(36);
  expect(
    Math.abs(narrowContainer.stream!.y - narrowContainer.chips!.y),
  ).toBeLessThanOrEqual(4);
  expectWithinComposer(narrowContainer.childOverhang);
  expectWithinComposer(narrowContainer.controlOverhang);
});

test('keeps short background label snug beside metadata and anchors RTL chips inline-end @smoke', async ({
  page,
}, testInfo) => {
  const { emitAndSettle } = await openBackgroundTurnSession(page, testInfo, {
    backgroundTurn: {
      turnId: 'bg-agent-turn-1',
      taskId: 'agent-1',
      kind: 'agent',
      startedAt: Date.now() - 45_000,
      label: 'Explore',
    },
    streamChunk: 'x'.repeat(200),
  });

  await page.setViewportSize({ width: 1280, height: 800 });
  const ltr = await emitAndSettle(' check');
  expect(ltr.labelText).toBe('Processing Explore results');
  expect(ltr.labelTitle).toBe('Processing Explore results');
  expect(ltr.labelTruncated).toBe(false);
  expect(ltr.row!.height).toBeLessThanOrEqual(36);
  expect(Math.abs(ltr.stream!.y - ltr.chips!.y)).toBeLessThanOrEqual(4);
  // Metadata must stay snug beside a short label (not stretched across the row).
  expect(ltr.meta!.x - ltr.label!.right).toBeLessThanOrEqual(12);
  expectChipsAnchoredInlineEnd(ltr);
  expectWithinComposer(ltr.childOverhang);
  expectWithinComposer(ltr.controlOverhang);

  // Flip to RTL to verify inline-end anchor and single-row alignment on
  // physical left.
  await page.evaluate(() => {
    document.querySelector('[data-web-shell-root]')?.setAttribute('dir', 'rtl');
  });
  const rtl = await emitAndSettle(' rtl');
  expect(rtl.direction).toBe('rtl');
  expect(rtl.row!.height).toBeLessThanOrEqual(36);
  expect(Math.abs(rtl.stream!.y - rtl.chips!.y)).toBeLessThanOrEqual(4);
  expect(rtl.chips!.right).toBeLessThan(rtl.stream!.x);
  expectChipsAnchoredInlineEnd(rtl);
  expectWithinComposer(rtl.childOverhang);
  expectWithinComposer(rtl.controlOverhang);
});

test('keeps streaming status and 3 shells on one row at 390px mobile and wraps cleanly with extra chips or at 220px @smoke', async ({
  page,
}, testInfo) => {
  const { scenario, emitAndSettle } = await openBackgroundTurnSession(
    page,
    testInfo,
    {
      backgroundTurn: {
        turnId: 'bg-mobile-turn-1',
        taskId: 'peer-mobile-1',
        kind: 'peer',
        startedAt: Date.now() - 20 * 60_000,
        label: LONG_PEER_LABEL,
      },
      streamChunk: 'x'.repeat(3052),
    },
  );

  // 390px mobile: hidden label + compact tok/spacing keeps 3 shells on 1 row.
  await page.setViewportSize({ width: 390, height: 844 });
  const mobileSingle = await emitAndSettle(' mobile');
  expect(mobileSingle.labelDisplay).toBe('none');
  expect(mobileSingle.row!.height).toBeLessThanOrEqual(36);
  expect(
    Math.abs(mobileSingle.stream!.y - mobileSingle.chips!.y),
  ).toBeLessThanOrEqual(4);
  expect(mobileSingle.chips!.x).toBeGreaterThan(mobileSingle.stream!.right);
  expectChipsAnchoredInlineEnd(mobileSingle);
  expectWithinComposer(mobileSingle.childOverhang);
  expectWithinComposer(mobileSingle.controlOverhang);

  // Adding a second chip group on 390px wraps chips cleanly to row 2.
  scenario.workflowTasks = [...shellTasks(3), workflowTask()];
  await expect(
    page.getByTestId('composer-task-chips').getByRole('button', {
      name: '1 workflow',
    }),
  ).toBeVisible();
  const mobileMulti = await emitAndSettle(' two-chips');
  expect(mobileMulti.chips!.y).toBeGreaterThanOrEqual(
    mobileMulti.stream!.y + mobileMulti.stream!.height,
  );
  expectWithinComposer(mobileMulti.childOverhang);
  expectWithinComposer(mobileMulti.controlOverhang);

  // Ultra-narrow 220px (180px composer) with background label still mounted in
  // DOM: `.label + .streamingMeta` reset lets metadata wrap without overhang.
  await page.setViewportSize({ width: 220, height: 800 });
  const ultraNarrow = await emitAndSettle(' ultra-narrow');
  expect(ultraNarrow.labelDisplay).toBe('none');
  expectWithinComposer(ultraNarrow.childOverhang);
  expectWithinComposer(ultraNarrow.controlOverhang);
});
