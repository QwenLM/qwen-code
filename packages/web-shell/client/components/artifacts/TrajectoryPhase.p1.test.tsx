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
import { SIMPLIFIED_ONLY_GLYPHS } from '../../test/zh-tw-glyphs';
import { createManagedPhaseFrame } from '../../trajectory/managed-phase-meta';
import { TrajectoryLiveContext } from '../../trajectory/trajectory-live-context';
import type {
  TrajectoryRequestRow,
  TrajectoryToolRow,
  TrajectoryTurn,
} from '../../trajectory/types';
import type { TrajectoryPageResult } from '../../trajectory/useTrajectoryWindow';
import { ManagedRightPanel } from '../managed/ManagedRightPanel';
import type { ManagedAgentProvider } from '../managed/managed-agent-provider';
import { TrajectoryDetail } from './TrajectoryDetail';
import { TrajectoryPanel } from './TrajectoryPanel';
import {
  buildToolPhaseBreakdown,
  formatToolOverheadNote,
  resolveSafeTraceUrl,
} from './tool-phase-detail';

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const BASE = 1_760_000_000_000;
const TRACE_ID = '0123456789abcdef0123456789abcdef';
const TOOL_TRACE_ID = 'fedcba9876543210fedcba9876543210';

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

function makeToolRow(
  overrides: Partial<TrajectoryToolRow> = {},
): TrajectoryToolRow {
  return {
    kind: 'tool',
    key: 'tool:call-1',
    turnIndex: 1,
    depth: 0,
    block: {
      id: 'b-tool-1',
      kind: 'tool',
      toolCallId: 'call-1',
      toolName: 'run_shell_command',
      title: 'Run unit tests',
      status: 'completed',
    },
    timing: { durationMs: 1800, startedAt: BASE + 2000 },
    toolStatus: 'success',
    ...overrides,
  };
}

describe('resolveSafeTraceUrl security guard', () => {
  it('allows https and http URLs for valid 32-char lowercase hex traceIds', () => {
    expect(
      resolveSafeTraceUrl(
        TRACE_ID,
        (id) => `https://traces.example.test/trace/${id}?tab=timeline`,
      ),
    ).toBe(`https://traces.example.test/trace/${TRACE_ID}?tab=timeline`);
    expect(
      resolveSafeTraceUrl(
        TRACE_ID,
        (id) => `http://localhost:16686/trace/${id}`,
      ),
    ).toBe(`http://localhost:16686/trace/${TRACE_ID}`);
  });

  it('rejects javascript:, data:, vbscript:, relative URLs, protocol-relative URLs, malformed traceIds, and throwing builders', () => {
    expect(
      resolveSafeTraceUrl(TRACE_ID, (id) => `javascript:alert('${id}')`),
    ).toBeUndefined();
    expect(
      resolveSafeTraceUrl(TRACE_ID, () => 'data:text/html,<script>1</script>'),
    ).toBeUndefined();
    expect(
      resolveSafeTraceUrl(TRACE_ID, () => 'vbscript:msgbox(1)'),
    ).toBeUndefined();
    expect(
      resolveSafeTraceUrl(TRACE_ID, (id) => `/traces/${id}`),
    ).toBeUndefined();
    expect(
      resolveSafeTraceUrl(TRACE_ID, (id) => `//evil.example/traces/${id}`),
    ).toBeUndefined();
    expect(
      resolveSafeTraceUrl('not-a-trace-id', (id) => `https://ok.test/${id}`),
    ).toBeUndefined();
    expect(
      resolveSafeTraceUrl(
        '00000000000000000000000000000000',
        (id) => `https://ok.test/${id}`,
      ),
    ).toBeUndefined();
    expect(
      resolveSafeTraceUrl(TRACE_ID, () => {
        throw new Error('boom');
      }),
    ).toBeUndefined();
  });
});

describe('TrajectoryDetail P1 turn/tool phase bars & Trace ID drill-down', () => {
  it('renders Turn P1 breakdown bar (claim/queue/environment/model), dispatchAttempts, and collapsible Trace ID with safe link + copy', async () => {
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });

    const turn: TrajectoryTurn = {
      index: 1,
      rowKeys: ['user:u1'],
      requestCount: 1,
      toolCount: 1,
      requestMs: 2_400,
      partial: false,
      traceId: TRACE_ID,
      phaseTimings: {
        wallMs: 12_000,
        claimWaitMs: 600,
        harnessQueueWaitMs: 1_200,
        environmentProvisionMs: 4_500,
        environmentStartedAt: BASE,
        environmentStatus: 'ready',
        harnessExecutionMs: 5_200,
        dispatchAttempts: 2,
      },
    };

    const { root, container } = mount();
    act(() => {
      root.render(
        <I18nProvider language="en">
          <TrajectoryDetail
            turn={turn}
            title="Turn 1"
            presentation="side"
            onClose={() => {}}
            buildTraceUrl={(id) => `https://trace.example.test/t/${id}`}
          />
        </I18nProvider>,
      );
    });

    expect(
      container.querySelector('[data-testid="trajectory-turn-phase-bar"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-testid="trajectory-phase-segment-claim"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-testid="trajectory-phase-segment-queue"]'),
    ).not.toBeNull();
    expect(
      container.querySelector(
        '[data-testid="trajectory-phase-segment-environment"]',
      ),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-testid="trajectory-phase-segment-model"]'),
    ).not.toBeNull();
    expect(container.textContent).toContain('Dispatch attempts');
    expect(container.textContent).toContain('2');

    const idsSection = container.querySelector('details[data-section="ids"]');
    expect(idsSection).not.toBeNull();
    expect(idsSection?.hasAttribute('open')).toBe(false);
    expect(idsSection?.textContent).toContain(TRACE_ID);

    const traceLink = idsSection?.querySelector<HTMLAnchorElement>(
      '[data-testid="trajectory-trace-link"]',
    );
    expect(traceLink?.getAttribute('href')).toBe(
      `https://trace.example.test/t/${TRACE_ID}`,
    );
    expect(traceLink?.getAttribute('target')).toBe('_blank');
    expect(traceLink?.getAttribute('rel')).toBe('noopener noreferrer');

    const copyBtn = idsSection?.querySelector<HTMLButtonElement>(
      'button[aria-label="Copy Trace ID"]',
    );
    expect(copyBtn).not.toBeNull();
    await act(async () => {
      copyBtn!.click();
    });
    expect(writeText).toHaveBeenCalledWith(TRACE_ID);
  });

  it('renders Tool phase breakdown bar below executor Duration, omits absent phases without 0ms placeholders, and blocks unsafe trace URLs', () => {
    const row = makeToolRow({
      timing: { durationMs: 1_500, startedAt: BASE + 1_000 },
      phaseBreakdown: {
        approvalWaitMs: 2_200,
        brokerDispatchMs: 350,
        // runtimeWaitMs and deliveryMs absent -> must not render.
      },
      traceId: TOOL_TRACE_ID,
    });

    const { root, container } = mount();
    act(() => {
      root.render(
        <I18nProvider language="en">
          <TrajectoryDetail
            row={row}
            title="Run unit tests"
            presentation="side"
            onClose={() => {}}
            buildTraceUrl={(id) => `javascript:alert('${id}')`}
          />
        </I18nProvider>,
      );
    });

    // Duration remains strictly executor-measured (1.5s), not sum of all stages.
    const dts = [...container.querySelectorAll('dl dt')];
    const durationDt = dts.find((el) => el.textContent === 'Duration');
    expect(durationDt?.nextElementSibling?.textContent).toBe('1.5s');

    const bar = container.querySelector(
      '[data-testid="trajectory-tool-phase-bar"]',
    );
    expect(bar).not.toBeNull();
    expect(
      container.querySelector(
        '[data-testid="trajectory-tool-phase-segment-approval"]',
      ),
    ).not.toBeNull();
    expect(
      container.querySelector(
        '[data-testid="trajectory-tool-phase-segment-broker"]',
      ),
    ).not.toBeNull();
    expect(
      container.querySelector(
        '[data-testid="trajectory-tool-phase-segment-execution"]',
      ),
    ).not.toBeNull();
    expect(
      container.querySelector(
        '[data-testid="trajectory-tool-phase-segment-runtime"]',
      ),
    ).toBeNull();
    expect(
      container.querySelector(
        '[data-testid="trajectory-tool-phase-segment-delivery"]',
      ),
    ).toBeNull();
    expect(container.textContent).not.toMatch(/\b0\s*ms\b/);
    expect(container.textContent).not.toContain('Runtime wait');
    expect(container.textContent).not.toContain('Result delivery');

    // Trace ID stays visible & copyable, but javascript: URL must NOT produce an <a>.
    const idsSection = container.querySelector('details[data-section="ids"]');
    expect(idsSection?.textContent).toContain(TOOL_TRACE_ID);
    expect(
      idsSection?.querySelector('[data-testid="trajectory-trace-link"]'),
    ).toBeNull();
  });

  it('renders Tool phase bar when executionDurationMs is absent without fabricating Duration', () => {
    const row = makeToolRow({
      timing: undefined,
      phaseBreakdown: {
        approvalWaitMs: 3_100,
      },
    });
    const { root, container } = mount();
    act(() => {
      root.render(
        <I18nProvider language="en">
          <TrajectoryDetail
            row={row}
            title="Denied command"
            presentation="side"
            onClose={() => {}}
          />
        </I18nProvider>,
      );
    });

    const dts = [...container.querySelectorAll('dl dt')];
    const durationDt = dts.find((el) => el.textContent === 'Duration');
    expect(durationDt?.nextElementSibling?.textContent).toBe('—');
    expect(
      container.querySelector(
        '[data-testid="trajectory-tool-phase-segment-approval"]',
      ),
    ).not.toBeNull();
    expect(
      container.querySelector(
        '[data-testid="trajectory-tool-phase-segment-execution"]',
      ),
    ).toBeNull();
  });

  it('renders Trace ID with safe link on Request details', () => {
    const requestRow: TrajectoryRequestRow = {
      kind: 'request',
      key: 'req:r1',
      turnIndex: 1,
      depth: 0,
      requestIndex: 1,
      status: 'ok',
      model: 'qwen-max',
      timing: { durationMs: 800, startedAt: BASE + 1000 },
      traceId: TRACE_ID,
    };

    const { root, container } = mount();
    act(() => {
      root.render(
        <I18nProvider language="en">
          <TrajectoryDetail
            row={requestRow}
            title="qwen-max"
            presentation="side"
            onClose={() => {}}
            buildTraceUrl={(id) => `https://trace.example.test/${id}`}
          />
        </I18nProvider>,
      );
    });

    const idsSection = container.querySelector('details[data-section="ids"]');
    expect(idsSection?.textContent).toContain(TRACE_ID);
    expect(
      idsSection
        ?.querySelector('[data-testid="trajectory-trace-link"]')
        ?.getAttribute('href'),
    ).toBe(`https://trace.example.test/${TRACE_ID}`);
  });

  it('omits tool breakdown bar when all non-execution stages are absent or 0', () => {
    expect(buildToolPhaseBreakdown(1500, undefined)).toBeUndefined();
    expect(
      buildToolPhaseBreakdown(1500, { brokerDispatchMs: 0 }),
    ).toBeUndefined();
  });
});

describe('TrajectoryPanel compact tool overhead annotation (no sub-rows)', () => {
  it('shows inline overhead note only when non-execution overhead >= 1000ms without adding extra rows', async () => {
    const events: DaemonEvent[] = [
      {
        v: 1,
        type: 'session_update',
        data: {
          sessionId: 'sess-1',
          update: {
            sessionUpdate: 'user_message_chunk',
            content: { type: 'text', text: 'check tools' },
            _meta: { 'qwen.session.recordId': 'u1' },
          },
        },
      },
      createManagedPhaseFrame('sess-1', {
        turnId: 't1',
        phaseTimings: {
          claimWaitMs: 300,
          harnessQueueWaitMs: 400,
        },
        traceId: TRACE_ID,
      })!,
      {
        v: 1,
        type: 'session_update',
        data: {
          sessionId: 'sess-1',
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'call-fast',
            toolName: 'read_file',
            title: 'Fast read',
            status: 'completed',
          },
        },
      },
      {
        v: 1,
        type: 'session_update',
        data: {
          sessionId: 'sess-1',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: '' },
            _meta: {
              timing: {
                kind: 'tool',
                callId: 'call-fast',
                toolName: 'read_file',
                durationMs: 400,
                startedAt: BASE + 1000,
                phaseBreakdown: {
                  brokerDispatchMs: 200,
                  deliveryMs: 100,
                },
              },
            },
          },
        },
      },
      {
        v: 1,
        type: 'session_update',
        data: {
          sessionId: 'sess-1',
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'call-slow',
            toolName: 'run_shell_command',
            title: 'Slow approved cmd',
            status: 'completed',
          },
        },
      },
      {
        v: 1,
        type: 'session_update',
        data: {
          sessionId: 'sess-1',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: '' },
            _meta: {
              timing: {
                kind: 'tool',
                callId: 'call-slow',
                toolName: 'run_shell_command',
                durationMs: 1200,
                startedAt: BASE + 2000,
                phaseBreakdown: {
                  approvalWaitMs: 1800,
                  runtimeWaitMs: 500,
                  brokerDispatchMs: 200,
                  deliveryMs: 100,
                },
                traceId: TOOL_TRACE_ID,
              },
            },
          },
        },
      },
    ];

    const loadPage = vi.fn(
      async (): Promise<TrajectoryPageResult> => ({
        events,
        hasMore: false,
      }),
    );

    const { root, container } = mount();
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <TrajectoryLiveContext.Provider value={null}>
            <TrajectoryPanel loadPage={loadPage} />
          </TrajectoryLiveContext.Provider>
        </I18nProvider>,
      );
    });

    // Exactly 2 tool rows — never split into sub-component RPC rows.
    const toolRows = container.querySelectorAll(
      '[data-testid="trajectory-row-tool"]',
    );
    expect(toolRows).toHaveLength(2);

    const fastRow = [...toolRows].find((el) =>
      el.textContent?.includes('Fast read'),
    );
    const slowRow = [...toolRows].find((el) =>
      el.textContent?.includes('Slow approved cmd'),
    );
    expect(
      fastRow?.querySelector('[data-testid="trajectory-tool-overhead-note"]'),
    ).toBeNull();
    const slowNote = slowRow?.querySelector(
      '[data-testid="trajectory-tool-overhead-note"]',
    );
    expect(slowNote?.textContent).toContain('wait 2.6s');
  });

  it('forwards buildTraceUrl from ManagedRightPanel through managedTrajectoryContribution to TrajectoryDetail', async () => {
    const provider = {
      storageKey: 'managed:test-trace-prop',
      canCancel: true,
      getTranscript: vi.fn(async () => ({
        events: [
          {
            id: 1,
            at: BASE,
            type: 'accepted',
            sessionId: 's-trace',
            turnId: 't-trace',
            data: {
              itemId: 'u1',
              prompt: [{ type: 'text', text: 'trace check' }],
            },
          },
          {
            id: 2,
            at: BASE + 500,
            type: 'assistant_delta',
            sessionId: 's-trace',
            turnId: 't-trace',
            data: { itemId: 'a1', text: 'trace ok' },
          },
        ],
        lastEventId: 2,
        history: 'items' as const,
      })),
      subscribeEvents: vi.fn(async function* () {}),
      diagnostics: {
        listTurnTimings: vi.fn(async () => ({
          schemaVersion: 1 as const,
          sessionId: 's-trace',
          availability: 'available' as const,
          items: [
            {
              turnId: 't-trace',
              promptId: 'p-trace',
              phaseTimings: { claimWaitMs: 300 },
              traceId: TRACE_ID,
            },
          ],
          hasMore: false,
          nextCursor: null,
        })),
      },
    } as unknown as ManagedAgentProvider;

    const flush = async () => {
      for (let i = 0; i < 60; i += 1) await Promise.resolve();
    };

    const { root } = mount();
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <ManagedRightPanel
            provider={provider}
            capabilities={{
              canSend: true,
              canCancel: true,
              tasks: false,
              actions: false,
              artifacts: false,
              diagnostics: true,
              workspaceTurns: false,
            }}
            running={false}
            sessionId="s-trace"
            clientId="client-trace"
            initialKind="trajectory"
            openRequestId={1}
            onClose={() => {}}
            buildTraceUrl={(id) => `https://traces.example.test/r/${id}`}
          />
        </I18nProvider>,
      );
      await flush();
    });
    await act(async () => {
      await flush();
      await new Promise((resolve) => setTimeout(resolve, 30));
      await flush();
    });

    const turnRow = document.body.querySelector<HTMLElement>(
      '[data-testid="trajectory-turn"]',
    );
    expect(turnRow).not.toBeNull();
    await act(async () => {
      turnRow!.click();
    });

    const traceLink = document.body.querySelector<HTMLAnchorElement>(
      '[data-testid="trajectory-trace-link"]',
    );
    expect(traceLink?.getAttribute('href')).toBe(
      `https://traces.example.test/r/${TRACE_ID}`,
    );
    expect(traceLink?.getAttribute('target')).toBe('_blank');
    expect(traceLink?.getAttribute('rel')).toBe('noopener noreferrer');
  });

  it('respects the 1000ms threshold in formatToolOverheadNote', () => {
    const t = getTranslator('en');
    expect(
      formatToolOverheadNote({ approvalWaitMs: 500, brokerDispatchMs: 499 }, t),
    ).toBeUndefined();
    expect(
      formatToolOverheadNote({ approvalWaitMs: 500, brokerDispatchMs: 500 }, t),
    ).toBe('wait 1.0s');
  });
});

describe('P1 phase timing i18n coverage across all Web Shell locales', () => {
  const P1_KEYS = [
    'trajectory.detail.claimWait',
    'trajectory.detail.harnessQueueWait',
    'trajectory.detail.harnessExecution',
    'trajectory.detail.dispatchAttempts',
    'trajectory.detail.approvalWait',
    'trajectory.detail.runtimeWait',
    'trajectory.detail.brokerDispatch',
    'trajectory.detail.toolExecution',
    'trajectory.detail.resultDelivery',
    'trajectory.detail.openTrace',
    'trajectory.toolPhase.overhead',
    'trajectory.inspector.traceId',
  ] as const;

  const CATALOGS: ReadonlyArray<
    [WebShellLanguage, Record<string, unknown> | undefined]
  > = [
    ['en', undefined],
    ['zh-CN', ZH],
    ['zh-TW', ZH_TW],
    ['ru', RU],
    ['ar', AR],
  ];

  it('provides localized entries for all P1 keys across en, zh-CN, zh-TW, ru, ar without simplified glyphs in zh-TW', () => {
    for (const [lang, catalog] of CATALOGS) {
      const t = getTranslator(lang);
      for (const key of P1_KEYS) {
        if (catalog) {
          expect(catalog[key], `${lang} missing ${key}`).toBeDefined();
        }
        const rendered = t(key, { duration: '1.2s' });
        expect(rendered, `${lang} empty ${key}`).toBeTruthy();
        expect(rendered, `${lang} raw key ${key}`).not.toBe(key);
        if (lang === 'zh-TW') {
          expect(
            SIMPLIFIED_ONLY_GLYPHS.test(rendered),
            `zh-TW ${key} contains simplified glyph in "${rendered}"`,
          ).toBe(false);
        }
      }
    }
  });
});
