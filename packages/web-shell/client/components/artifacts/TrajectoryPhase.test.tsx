// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { DaemonEvent } from '@qwen-code/sdk/daemon';
import { getTranslator, I18nProvider, type WebShellLanguage } from '../../i18n';
import { AR } from '../../i18n-ar';
import { RU } from '../../i18n-ru';
import { ZH } from '../../i18n-zh-cn';
import { ZH_TW } from '../../i18n-zh-tw';
import {
  buildTimeline,
  type TimelineModel,
} from '../../trajectory/buildTimeline';
import { createManagedPhaseFrame } from '../../trajectory/managed-phase-meta';
import { TrajectoryLiveContext } from '../../trajectory/trajectory-live-context';
import type {
  TrajectoryPhaseRow,
  TrajectoryTurn,
} from '../../trajectory/types';
import type { TrajectoryPageResult } from '../../trajectory/useTrajectoryWindow';
import { useTimelineViewport } from '../../trajectory/useTimelineViewport';
import { TrajectoryDetail } from './TrajectoryDetail';
import { TrajectoryOverview } from './TrajectoryOverview';
import { TrajectoryPanel } from './TrajectoryPanel';
import { TrajectoryWaterfallCell } from './TrajectoryWaterfallCell';
import { buildTurnPhaseBreakdown } from './turn-phase-detail';

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const BASE = 1_760_000_000_000;
const mounted: Array<{ root: Root; container: HTMLElement }> = [];
const BOX_PROPS = ['offsetHeight', 'offsetWidth'] as const;
const originalBoxes = new Map<string, PropertyDescriptor | undefined>();
const scrollTops = new WeakMap<HTMLElement, number>();
let originalScrollTop: PropertyDescriptor | undefined;
let originalScrollHeight: PropertyDescriptor | undefined;

beforeAll(() => {
  originalScrollTop = Object.getOwnPropertyDescriptor(
    HTMLElement.prototype,
    'scrollTop',
  );
  Object.defineProperty(HTMLElement.prototype, 'scrollTop', {
    configurable: true,
    get(this: HTMLElement) {
      return scrollTops.get(this) ?? 0;
    },
    set(this: HTMLElement, value: number) {
      scrollTops.set(this, value);
    },
  });
  originalScrollHeight = Object.getOwnPropertyDescriptor(
    HTMLElement.prototype,
    'scrollHeight',
  );
  Object.defineProperty(HTMLElement.prototype, 'scrollHeight', {
    configurable: true,
    get: () => 4000,
  });
  for (const prop of BOX_PROPS) {
    originalBoxes.set(
      prop,
      Object.getOwnPropertyDescriptor(HTMLElement.prototype, prop),
    );
    Object.defineProperty(HTMLElement.prototype, prop, {
      configurable: true,
      get: () => (prop === 'offsetHeight' ? 900 : 820),
    });
  }
});

afterAll(() => {
  for (const [prop, descriptor] of [
    ['scrollTop', originalScrollTop],
    ['scrollHeight', originalScrollHeight],
    ...originalBoxes,
  ] as Array<[string, PropertyDescriptor | undefined]>) {
    if (descriptor) {
      Object.defineProperty(HTMLElement.prototype, prop, descriptor);
    } else {
      delete (HTMLElement.prototype as unknown as Record<string, unknown>)[
        prop
      ];
    }
  }
});

afterEach(() => {
  for (const { root, container } of mounted) {
    act(() => root.unmount());
    container.remove();
  }
  mounted.length = 0;
  vi.clearAllMocks();
});

function mount() {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  const entry = { root, container };
  mounted.push(entry);
  return entry;
}

const flush = () => act(async () => {});

function userText(text: string, recordId: string): DaemonEvent {
  return {
    v: 1,
    type: 'session_update',
    data: {
      sessionId: 'sess-1',
      update: {
        sessionUpdate: 'user_message_chunk',
        content: { type: 'text', text },
        _meta: {
          qwenTranscript: {
            sourceRecordIds: [recordId],
            segmentId: `${recordId}:0`,
          },
          'qwen.session.recordId': recordId,
        },
      },
    },
  };
}

function assistantText(text: string, recordId: string): DaemonEvent {
  return {
    v: 1,
    type: 'session_update',
    data: {
      sessionId: 'sess-1',
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text },
        _meta: {
          qwenTranscript: {
            sourceRecordIds: [recordId],
            segmentId: `${recordId}:0`,
          },
          'qwen.session.recordId': recordId,
        },
      },
    },
  };
}

async function renderPanel(
  events: readonly DaemonEvent[],
  language: WebShellLanguage = 'en',
  requestRecordsAvailable?: boolean,
) {
  const loadPage = vi.fn(
    async (): Promise<TrajectoryPageResult> => ({
      events,
      hasMore: false,
    }),
  );
  const { root, container } = mount();
  await act(async () => {
    root.render(
      <I18nProvider language={language}>
        <TrajectoryLiveContext.Provider value={null}>
          <TrajectoryPanel
            loadPage={loadPage}
            requestRecordsAvailable={requestRecordsAvailable}
          />
        </TrajectoryLiveContext.Provider>
      </I18nProvider>,
    );
  });
  await flush();
  return container;
}

function OverviewHarness({
  model,
  language = 'en',
}: {
  model: TimelineModel | undefined;
  language?: WebShellLanguage;
}) {
  const viewportControl = useTimelineViewport(model);
  return (
    <I18nProvider language={language}>
      <TrajectoryOverview
        model={model}
        viewportControl={viewportControl}
        onSelect={() => {}}
        onRangeChange={() => {}}
        onModeChange={() => {}}
        describe={(span) => span.rowKey}
      />
    </I18nProvider>
  );
}

describe('Trajectory phase UI', () => {
  it('appends TurnHeaderRow phase notes only when env setup or dispatch wait >= 1000ms', async () => {
    const belowThreshold = await renderPanel(
      [
        userText('fast turn', 'u1'),
        createManagedPhaseFrame('sess-1', {
          turnId: 'turn-fast',
          phaseTimings: {
            wallMs: 1200,
            dispatchWaitMs: 999,
            environmentProvisionMs: 999,
            environmentStartedAt: BASE,
            environmentStatus: 'ready',
          },
        })!,
        assistantText('done', 'a1'),
      ],
      'en',
      false,
    );
    expect(
      belowThreshold.querySelector(
        '[data-testid="trajectory-turn-phase-note"]',
      ),
    ).toBeNull();
    const fastSummary = belowThreshold.querySelector<HTMLElement>(
      '[class*="turnSummary"]',
    );
    expect(fastSummary?.textContent).toBe('— · 0 tools · main model total —');

    const slowEnvOnly = await renderPanel(
      [
        userText('cold boot', 'u2'),
        createManagedPhaseFrame('sess-1', {
          turnId: 'turn-cold',
          phaseTimings: {
            wallMs: 18_000,
            dispatchWaitMs: 800,
            environmentProvisionMs: 15_000,
            environmentStartedAt: BASE,
            environmentStatus: 'ready',
          },
        })!,
        assistantText('ready', 'a2'),
      ],
      'zh-CN',
      false,
    );
    const envNote = slowEnvOnly.querySelector(
      '[data-testid="trajectory-turn-phase-note"]',
    );
    expect(envNote?.textContent).toBe(' · 环境 15.0s');
    const envSummary = slowEnvOnly.querySelector<HTMLElement>(
      '[class*="turnSummary"]',
    );
    expect(envSummary?.title).toContain('环境 15.0s');
    expect(envSummary?.title).not.toContain('调度');

    const slowBoth = await renderPanel(
      [
        userText('cold + queued', 'u3'),
        createManagedPhaseFrame('sess-1', {
          turnId: 'turn-both',
          phaseTimings: {
            wallMs: 20_000,
            dispatchWaitMs: 16_200,
            environmentProvisionMs: 15_000,
            environmentStartedAt: BASE,
            environmentStatus: 'ready',
          },
        })!,
        assistantText('ok', 'a3'),
      ],
      'en',
      false,
    );
    expect(
      slowBoth.querySelector('[data-testid="trajectory-turn-phase-note"]')
        ?.textContent,
    ).toBe(' · env 15.0s · wait 16.2s');
  });

  it('shows the phase note at exactly 1000ms and keeps it outside the ellipsized summary', async () => {
    const container = await renderPanel(
      [
        userText('boundary', 'u-boundary'),
        createManagedPhaseFrame('sess-1', {
          turnId: 'turn-boundary',
          phaseTimings: {
            wallMs: 3000,
            dispatchWaitMs: 1000,
            environmentProvisionMs: 1000,
            environmentStartedAt: BASE,
            environmentStatus: 'ready',
          },
        })!,
        assistantText('done', 'a-boundary'),
      ],
      'en',
      false,
    );
    const note = container.querySelector(
      '[data-testid="trajectory-turn-phase-note"]',
    );
    expect(note?.textContent).toBe(' · env 1.0s · wait 1.0s');
    const summary = container.querySelector<HTMLElement>(
      '[class*="turnSummary"]',
    );
    expect(summary?.contains(note!)).toBe(false);
    expect(note?.parentElement).toBe(summary?.parentElement);
  });

  it('nests environment provisioning inside dispatch wait and scales segments to wall time', () => {
    const turn: TrajectoryTurn = {
      index: 1,
      rowKeys: [],
      requestCount: 2,
      toolCount: 1,
      requestMs: 700,
      partial: false,
      phaseTimings: {
        wallMs: 21_000,
        dispatchWaitMs: 15_200,
        environmentProvisionMs: 14_800,
        environmentStartedAt: BASE,
        environmentStatus: 'ready',
      },
    };
    const breakdown = buildTurnPhaseBreakdown(turn, true)!;
    expect(breakdown.totalMs).toBe(21_000);
    expect(breakdown.segments.map((segment) => segment.kind)).toEqual([
      'dispatch',
      'model',
    ]);
    const dispatch = breakdown.segments[0]!;
    expect(dispatch.durationMs).toBe(15_200);
    expect(dispatch.widthPct).toBeCloseTo((15_200 / 21_000) * 100, 6);
    const environment = dispatch.nested?.[0];
    if (!environment) throw new Error('expected nested environment segment');
    expect(environment.kind).toBe('environment');
    expect(environment.durationMs).toBe(14_800);
    expect(environment.widthPct).toBeCloseTo((14_800 / 21_000) * 100, 6);
    expect(environment.widthPct).toBeLessThanOrEqual(dispatch.widthPct);
    const model = breakdown.segments[1]!;
    expect(model.durationMs).toBe(700);
    expect(model.widthPct).toBeCloseTo((700 / 21_000) * 100, 6);
    const topLevelMs = breakdown.segments.reduce(
      (total, segment) => total + segment.durationMs,
      0,
    );
    const topLevelWidth = breakdown.segments.reduce(
      (total, segment) => total + segment.widthPct,
      0,
    );
    expect(topLevelMs).toBeLessThanOrEqual(breakdown.totalMs);
    expect(topLevelWidth).toBeLessThanOrEqual(100);

    const unavailable = buildTurnPhaseBreakdown(turn, false)!;
    expect(unavailable.segments.map((segment) => segment.kind)).toEqual([
      'dispatch',
    ]);
  });

  it('keeps the breakdown within wall time when environment exceeds dispatch and pins equality nesting', () => {
    const skewed: TrajectoryTurn = {
      index: 1,
      rowKeys: [],
      requestCount: 0,
      toolCount: 0,
      requestMs: 0,
      partial: false,
      phaseTimings: {
        wallMs: 12_000,
        dispatchWaitMs: 1000,
        environmentProvisionMs: 15_900,
        environmentStartedAt: BASE,
        environmentStatus: 'ready',
      },
    };
    const skewedBreakdown = buildTurnPhaseBreakdown(skewed, false)!;
    expect(skewedBreakdown.totalMs).toBe(12_000);
    expect(skewedBreakdown.segments.map((segment) => segment.kind)).toEqual([
      'dispatch',
    ]);
    expect(
      skewedBreakdown.segments.reduce(
        (total, segment) => total + segment.durationMs,
        0,
      ),
    ).toBeLessThanOrEqual(12_000);
    const skewedWidth = skewedBreakdown.segments.reduce(
      (total, segment) => total + segment.widthPct,
      0,
    );
    expect(skewedWidth).toBeLessThanOrEqual(100);

    const equal: TrajectoryTurn = {
      ...skewed,
      phaseTimings: {
        wallMs: 30_000,
        dispatchWaitMs: 15_000,
        environmentProvisionMs: 15_000,
        environmentStartedAt: BASE,
        environmentStatus: 'ready',
      },
    };
    const equalBreakdown = buildTurnPhaseBreakdown(equal, false)!;
    expect(equalBreakdown.segments.map((segment) => segment.kind)).toEqual([
      'dispatch',
    ]);
    expect(
      equalBreakdown.segments[0]?.nested?.map((segment) => segment.kind),
    ).toEqual(['environment']);
    const equalTopWidth = equalBreakdown.segments.reduce(
      (total, segment) => total + segment.widthPct,
      0,
    );
    expect(equalTopWidth).toBeLessThanOrEqual(50);
  });

  it('omits environment exceeding dispatch within wall and pins wall-cap invariants', () => {
    const withinWall: TrajectoryTurn = {
      index: 1,
      rowKeys: [],
      requestCount: 0,
      toolCount: 0,
      requestMs: 0,
      partial: false,
      phaseTimings: {
        wallMs: 20_000,
        dispatchWaitMs: 5000,
        environmentProvisionMs: 9000,
        environmentStartedAt: BASE,
        environmentStatus: 'ready',
      },
    };
    const withinBreakdown = buildTurnPhaseBreakdown(withinWall, false)!;
    expect(withinBreakdown.totalMs).toBe(20_000);
    expect(withinBreakdown.segments.map((segment) => segment.kind)).toEqual([
      'dispatch',
    ]);
    expect(withinBreakdown.segments[0]?.nested).toBeUndefined();
    expect(withinBreakdown.segments[0]?.widthPct).toBeCloseTo(25, 6);

    const modelOver: TrajectoryTurn = {
      ...withinWall,
      requestCount: 1,
      toolCount: 1,
      requestMs: 700,
      phaseTimings: {
        wallMs: 12_000,
        dispatchWaitMs: 11_500,
        environmentProvisionMs: 2000,
        environmentStartedAt: BASE,
        environmentStatus: 'ready',
      },
    };
    const modelBreakdown = buildTurnPhaseBreakdown(modelOver, true)!;
    expect(modelBreakdown.totalMs).toBe(12_000);
    expect(modelBreakdown.segments.map((segment) => segment.kind)).toEqual([
      'dispatch',
    ]);
    const modelDispatch = modelBreakdown.segments[0]!;
    expect(modelDispatch.widthPct).toBeCloseTo((11_500 / 12_000) * 100, 6);
    expect(modelDispatch.nested?.[0]?.durationMs).toBe(2000);
    expect(modelDispatch.nested?.[0]?.widthPct).toBeCloseTo(
      (2000 / 12_000) * 100,
      6,
    );
    expect(
      modelDispatch.nested?.[0]?.durationMs ?? Infinity,
    ).toBeLessThanOrEqual(modelDispatch.durationMs);
    expect(
      modelBreakdown.segments.reduce(
        (total, segment) => total + segment.durationMs,
        0,
      ),
    ).toBeLessThanOrEqual(modelBreakdown.totalMs);
    expect(
      modelBreakdown.segments.reduce(
        (total, segment) => total + segment.widthPct,
        0,
      ),
    ).toBeLessThanOrEqual(100);

    const oversizedDispatch: TrajectoryTurn = {
      ...withinWall,
      phaseTimings: {
        wallMs: 5000,
        dispatchWaitMs: 9000,
        environmentProvisionMs: 1000,
        environmentStartedAt: BASE,
        environmentStatus: 'ready',
      },
    };
    const oversizedBreakdown = buildTurnPhaseBreakdown(
      oversizedDispatch,
      false,
    )!;
    expect(oversizedBreakdown.totalMs).toBe(5000);
    expect(oversizedBreakdown.segments.map((segment) => segment.kind)).toEqual([
      'environment',
    ]);
    expect(oversizedBreakdown.segments[0]?.widthPct).toBeCloseTo(20, 6);

    const onlyModelOver: TrajectoryTurn = {
      ...withinWall,
      requestCount: 1,
      requestMs: 5000,
      phaseTimings: { wallMs: 1000 },
    };
    expect(buildTurnPhaseBreakdown(onlyModelOver, true)).toBeUndefined();
    const nothingFits: TrajectoryTurn = {
      ...withinWall,
      phaseTimings: { wallMs: 5000, dispatchWaitMs: 9000 },
    };
    expect(buildTurnPhaseBreakdown(nothingFits, false)).toBeUndefined();
  });

  it('renders turn phase breakdown and phase row details end-to-end in TrajectoryPanel', async () => {
    const container = await renderPanel(
      [
        userText('warm up workspace', 'u1'),
        createManagedPhaseFrame('sess-1', {
          turnId: 'turn-e2e',
          phaseTimings: {
            wallMs: 20_000,
            dispatchWaitMs: 15_500,
            environmentProvisionMs: 15_000,
            environmentStartedAt: BASE,
            environmentStatus: 'ready',
          },
        })!,
        assistantText('done', 'a1'),
      ],
      'en',
      false,
    );

    const phaseRow = container.querySelector<HTMLElement>(
      '[data-testid="trajectory-row-phase"]',
    );
    expect(phaseRow).not.toBeNull();
    expect(phaseRow?.textContent).toContain('Environment setup');
    expect(phaseRow?.textContent).toContain('15.0s');

    const overviewSpan = container.querySelector<HTMLElement>(
      '[data-testid="trajectory-span"][data-phase="true"]',
    );
    expect(overviewSpan).not.toBeNull();
    expect(
      container.querySelector('[data-testid="trajectory-overview"]')
        ?.textContent,
    ).toContain('Environment setup');

    // Click turn header -> inspect turn phase timings and breakdown bar.
    const turnHeader = container.querySelector<HTMLElement>(
      '[data-testid="trajectory-turn"]',
    )!;
    await act(async () => {
      turnHeader.click();
    });
    await flush();

    const detail = container.querySelector('[data-testid="trajectory-detail"]');
    expect(detail?.textContent).toContain('Wall time');
    expect(detail?.textContent).toContain('20.0s');
    expect(detail?.textContent).toContain('Dispatch wait');
    expect(detail?.textContent).toContain('15.5s');
    expect(detail?.textContent).toContain('Environment setup');
    expect(detail?.textContent).toContain('15.0s');
    expect(
      detail?.querySelector('[data-testid="trajectory-turn-phase-bar"]'),
    ).not.toBeNull();
    expect(
      detail?.querySelector(
        '[data-testid="trajectory-phase-segment-dispatch"]',
      ),
    ).not.toBeNull();
    expect(
      detail?.querySelector(
        '[data-testid="trajectory-phase-segment-environment"]',
      ),
    ).not.toBeNull();
    const dispatchSegment = detail?.querySelector<HTMLElement>(
      '[data-testid="trajectory-phase-segment-dispatch"]',
    );
    const environmentSegment = detail?.querySelector<HTMLElement>(
      '[data-testid="trajectory-phase-segment-environment"]',
    );
    expect(parseFloat(dispatchSegment?.style.width ?? '0')).toBeCloseTo(
      (15_500 / 20_000) * 100,
      3,
    );
    expect(environmentSegment?.getAttribute('data-nested')).toBe('true');
    expect(parseFloat(environmentSegment?.style.width ?? '0')).toBeCloseTo(
      (15_000 / 15_500) * 100,
      3,
    );
    const phaseBar = detail?.querySelector<HTMLElement>(
      '[data-testid="trajectory-turn-phase-bar"]',
    );
    expect(phaseBar?.closest('[class*="factWide"]')).not.toBeNull();
    expect(phaseBar?.getAttribute('aria-label')).toContain(
      'Dispatch wait 15.5s',
    );
    expect(phaseBar?.getAttribute('aria-label')).toContain(
      'Environment setup 15.0s',
    );
    expect(
      Array.from(
        detail?.querySelectorAll('[class*="phaseLegendItem"]') ?? [],
      ).map((item) => item.textContent),
    ).toEqual(['Dispatch wait 15.5s', 'Environment setup 15.0s']);
    expect(
      detail?.querySelector('[data-testid="trajectory-phase-segment-model"]'),
    ).toBeNull();

    // Click phase row -> inspect start, end, duration, and status.
    await act(async () => {
      phaseRow!.click();
    });
    await flush();
    const phaseDetail = container.querySelector(
      '[data-testid="trajectory-detail"]',
    );
    expect(phaseDetail?.textContent).toContain('Ready');
    expect(phaseDetail?.textContent).toContain('15.0s');
    expect(phaseDetail?.textContent).toContain('Recorded start');
    expect(phaseDetail?.textContent).toContain('Calculated end');
    expect(phaseDetail?.textContent).toContain('turn-e2e');
  });

  it('keeps TrajectoryDetail turn view unchanged when phaseTimings is absent and omits missing phases without zero-filling', async () => {
    const plainTurn: TrajectoryTurn = {
      index: 1,
      rowKeys: [],
      requestCount: 1,
      toolCount: 2,
      requestMs: 1400,
      partial: false,
    };
    const plain = mount();
    await act(async () => {
      plain.root.render(
        <I18nProvider language="en">
          <TrajectoryDetail
            turn={plainTurn}
            title="Turn 1"
            presentation="side"
            onClose={() => {}}
          />
        </I18nProvider>,
      );
    });
    expect(plain.container.textContent).toContain('Steps');
    expect(plain.container.textContent).toContain('Model time');
    expect(plain.container.textContent).not.toContain('Wall time');
    expect(plain.container.textContent).not.toContain('Dispatch wait');
    expect(plain.container.textContent).not.toContain('Environment setup');
    expect(
      plain.container.querySelector(
        '[data-testid="trajectory-turn-phase-bar"]',
      ),
    ).toBeNull();

    const partialTurn: TrajectoryTurn = {
      index: 2,
      rowKeys: [],
      requestCount: 0,
      toolCount: 0,
      requestMs: 0,
      partial: false,
      phaseTimings: {
        wallMs: 3200,
      },
    };
    const partial = mount();
    await act(async () => {
      partial.root.render(
        <I18nProvider language="en">
          <TrajectoryDetail
            turn={partialTurn}
            title="Turn 2"
            presentation="side"
            onClose={() => {}}
          />
        </I18nProvider>,
      );
    });
    expect(partial.container.textContent).toContain('Wall time');
    expect(partial.container.textContent).toContain('3.2s');
    expect(partial.container.textContent).not.toContain('Dispatch wait');
    expect(partial.container.textContent).not.toContain('Environment setup');
    expect(
      partial.container.querySelector(
        '[data-testid="trajectory-turn-phase-bar"]',
      ),
    ).toBeNull();

    const failedEnvTurn: TrajectoryTurn = {
      index: 3,
      rowKeys: [],
      requestCount: 0,
      toolCount: 0,
      requestMs: 0,
      partial: false,
      phaseTimings: {
        wallMs: 9000,
        environmentProvisionMs: 8500,
        environmentStartedAt: BASE,
        environmentStatus: 'failed',
      },
    };
    const failedEnv = mount();
    await act(async () => {
      failedEnv.root.render(
        <I18nProvider language="en">
          <TrajectoryDetail
            turn={failedEnvTurn}
            title="Turn 3"
            presentation="side"
            onClose={() => {}}
          />
        </I18nProvider>,
      );
    });
    expect(failedEnv.container.textContent).toContain('8.5s · failed');
    const failedSegment = failedEnv.container.querySelector(
      '[data-testid="trajectory-phase-segment-environment"]',
    );
    expect(failedSegment?.getAttribute('data-error')).toBe('true');
    expect(
      failedEnv.container.querySelector(
        '[data-testid="trajectory-phase-segment-dispatch"]',
      ),
    ).toBeNull();
  });

  it('shows failed pill and timestamps when inspecting a failed phase row', async () => {
    const failedRow: TrajectoryPhaseRow = {
      kind: 'phase',
      key: 'phase:env:turn-err',
      turnIndex: 1,
      depth: 0,
      phase: 'environment',
      status: 'failed',
      timing: { startedAt: BASE, durationMs: 4200 },
      turnId: 'turn-err',
    };
    const { root, container } = mount();
    await act(async () => {
      root.render(
        <I18nProvider language="zh-CN">
          <TrajectoryDetail
            row={failedRow}
            title="环境准备 · 失败"
            presentation="side"
            onClose={() => {}}
          />
        </I18nProvider>,
      );
    });
    expect(container.querySelector('[data-status="failed"]')).not.toBeNull();
    expect(container.textContent).toContain('失败');
    expect(container.textContent).toContain('4.2s');
    expect(container.textContent).toContain('记录起点');
    expect(container.textContent).toContain('推算结束');
  });

  it('marks phase spans in TrajectoryOverview and TrajectoryWaterfallCell while preserving 2-lane layout', async () => {
    const phaseRow: TrajectoryPhaseRow = {
      kind: 'phase',
      key: 'phase:env:turn-1',
      turnIndex: 1,
      depth: 0,
      phase: 'environment',
      status: 'ready',
      timing: { startedAt: BASE, durationMs: 15_000 },
      turnId: 'turn-1',
    };
    const model = buildTimeline({
      turns: [
        {
          index: 1,
          rowKeys: [phaseRow.key],
          requestCount: 0,
          toolCount: 0,
          requestMs: 0,
          partial: false,
        },
      ],
      rows: [phaseRow],
      rowIndexByKey: new Map([[phaseRow.key, 0]]),
    })!;

    const { root, container } = mount();
    await act(async () => {
      root.render(
        <>
          <OverviewHarness model={model} />
          <TrajectoryWaterfallCell span={model.spans[0]} total={model.total} />
        </>,
      );
    });

    const overview = container.querySelector(
      '[data-testid="trajectory-overview"]',
    );
    expect(overview?.getAttribute('data-lanes')).toBe('2');
    expect(
      container
        .querySelector('[data-testid="trajectory-span"]')
        ?.getAttribute('data-phase'),
    ).toBe('true');
    expect(
      container
        .querySelector('[data-testid="trajectory-waterfall-span"]')
        ?.getAttribute('data-phase'),
    ).toBe('true');
  });

  it('provides non-empty localized phase strings across all supported languages', async () => {
    const keys = [
      'trajectory.detail.wallTime',
      'trajectory.detail.dispatchWait',
      'trajectory.detail.environmentSetup',
      'trajectory.detail.phaseBreakdown',
      'trajectory.badge.env',
      'trajectory.phase.environment',
      'trajectory.phase.failed',
      'trajectory.phase.status.ready',
      'trajectory.phase.status.failed',
      'trajectory.turnPhase.env',
      'trajectory.turnPhase.dispatch',
      'trajectory.legend.environment',
      'trajectory.inspector.turnId',
    ] as const;

    const tEn = getTranslator('en');
    const catalogs = [
      ['zh-CN', ZH],
      ['zh-TW', ZH_TW],
      ['ru', RU],
      ['ar', AR],
    ] as const;

    for (const key of keys) {
      const enVal = tEn(key, { duration: '15.0s' });
      expect(enVal, `en:${key}`).not.toBe(key);
      expect(enVal.trim().length, `en:${key}`).toBeGreaterThan(0);
      for (const [language, catalog] of catalogs) {
        const entry = catalog[key];
        expect(entry, `${language}:${key}`).toBeDefined();
        const localized =
          typeof entry === 'function' ? entry({ duration: '15.0s' }) : entry;
        expect(localized, `${language}:${key}`).not.toBe(key);
        expect(localized, `${language}:${key}`).not.toBe(enVal);
        expect(localized.trim().length, `${language}:${key}`).toBeGreaterThan(
          0,
        );
      }
    }
  });
});
