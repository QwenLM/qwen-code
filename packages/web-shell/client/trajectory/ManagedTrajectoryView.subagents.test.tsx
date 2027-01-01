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
import { I18nProvider } from '../i18n';
import { ManagedTrajectoryView } from './ManagedTrajectoryView';
import type {
  ManagedAgentProvider,
  ManagedAgentSessionEvent,
  ManagedAgentSessionSummary,
  ManagedAgentSessionTranscript,
  ManagedDiagnosticStats,
} from '../components/managed/managed-agent-provider';
import type { components } from '../components/managed/generated/managed-agent-api';

type Schemas = components['schemas'];
type ToolsPage = Schemas['ManagedActivityToolsPage'];
type Invocation = Schemas['ManagedActivityInvocation'];

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const VIEWPORT_HEIGHT = 900;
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
    get() {
      return VIEWPORT_HEIGHT;
    },
  });
  for (const prop of BOX_PROPS) {
    originalBoxes.set(
      prop,
      Object.getOwnPropertyDescriptor(HTMLElement.prototype, prop),
    );
    Object.defineProperty(HTMLElement.prototype, prop, {
      configurable: true,
      get() {
        return VIEWPORT_HEIGHT;
      },
    });
  }
});

afterAll(() => {
  for (const [prop, desc] of originalBoxes) {
    if (desc) Object.defineProperty(HTMLElement.prototype, prop, desc);
    else delete (HTMLElement.prototype as Record<string, unknown>)[prop];
  }
  if (originalScrollTop) {
    Object.defineProperty(
      HTMLElement.prototype,
      'scrollTop',
      originalScrollTop,
    );
  }
  if (originalScrollHeight) {
    Object.defineProperty(
      HTMLElement.prototype,
      'scrollHeight',
      originalScrollHeight,
    );
  }
});

const mounted: Array<{ root: Root; host: HTMLElement }> = [];

afterEach(async () => {
  for (const { root, host } of mounted.splice(0)) {
    await act(async () => {
      root.unmount();
    });
    host.remove();
  }
});

const T = 1_700_000_000_000;

function event(
  id: number,
  type: ManagedAgentSessionEvent['type'],
  data: Record<string, unknown>,
  at: number,
  sessionId: string,
): ManagedAgentSessionEvent {
  return { id, sessionId, type, at, data };
}

function invocation(
  functionCallId: string,
  toolName: string,
  overrides: Partial<Invocation> = {},
): Invocation {
  return {
    invocationId: `inv-${functionCallId}`,
    assistantMessageId: 'msg-1',
    callIndex: 0,
    functionCallId,
    toolName,
    requestedAt: T + 200,
    execution: 'success',
    measurements: { executionDurationMs: '50' },
    ...overrides,
  };
}

function toolsPage(items: Invocation[]): ToolsPage {
  return {
    kind: 'tools',
    items,
    hasMore: false,
    nextCursor: null,
    readRevision: '1',
    committedSequence: '10',
    stale: false,
    coverageGaps: [],
    partial: false,
  };
}

function stats(
  sessionId: string,
  recent: Array<{ executionId: string; at: number; durationMs: number }>,
): ManagedDiagnosticStats {
  const latency = recent.reduce((acc, item) => acc + item.durationMs, 0);
  const bucket = {
    requests: {
      total: recent.length,
      success: recent.length,
      error: 0,
      aborted: 0,
    },
    tokens: { prompt: 120, candidates: 30, cached: 0 },
    usageKnown: { prompt: recent.length, candidates: recent.length, cached: 0 },
    latencyMs: latency,
    timing: {
      ttftCount: 0,
      totalTtftMs: 0,
      generationCount: 0,
      totalGenerationMs: 0,
      totalGenerationTokens: 0,
      totalTimedGenerationMs: 0,
      totalOutputSpeedTokens: 0,
      totalOutputSpeedDurationMs: 0,
    },
  };
  return {
    schemaVersion: 1,
    sessionId,
    availability: 'available',
    readRevision: '1',
    committedSequence: '10',
    stale: false,
    coverageGaps: [],
    statistics: {
      version: 2,
      updatedAt: T + 5000,
      totals: bucket,
      sources: { main: bucket },
      models: [
        {
          key: 'm1',
          name: 'qwen3-coder',
          nameTruncated: false,
          bucket,
        },
      ],
      recent: recent.map((s) => ({
        executionId: s.executionId,
        at: s.at,
        durationMs: s.durationMs,
        ttftMs: 40,
        generationMs: null,
        outputTokens: 15,
        outcome: 'success',
        source: 'main',
        modelKey: 'm1',
        truncated: false,
        promptId: null,
        errorCode: null,
      })),
      samplesTruncated: false,
      overflow: null,
    },
  } as unknown as ManagedDiagnosticStats;
}

const sessionSummary = (id: string): ManagedAgentSessionSummary =>
  ({
    id,
    title: 'Subagent task',
    capabilities: { diagnostics: true },
  }) as unknown as ManagedAgentSessionSummary;

const idleEventStream = (): AsyncIterable<ManagedAgentSessionEvent> => ({
  [Symbol.asyncIterator]: () => ({
    next: () => new Promise<IteratorResult<ManagedAgentSessionEvent>>(() => {}),
  }),
});

async function flush() {
  for (let i = 0; i < 6; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

describe('ManagedTrajectoryView subagent hierarchy and child tool details', () => {
  it('renders 3-lane timeline, depth-1 rows, parent subagent summary, and routes child tool details to childSessionId without double-fetching on mount', async () => {
    const parentTranscript: ManagedAgentSessionTranscript = {
      events: [
        event(
          1,
          'accepted',
          { itemId: 'u1', prompt: [{ type: 'text', text: 'Inspect repo' }] },
          T + 1000,
          'sess-parent',
        ),
        event(
          2,
          'tool_requested',
          {
            itemId: 'item-parent-agent',
            toolCallId: 'call_agent',
            toolName: 'agent',
            title: 'Explore config',
          },
          T + 1500,
          'sess-parent',
        ),
        event(
          3,
          'tool_completed',
          {
            itemId: 'item-parent-agent',
            toolCallId: 'call_agent',
            toolName: 'agent',
            status: 'completed',
          },
          T + 3500,
          'sess-parent',
        ),
      ],
      olderCursor: null,
      lastEventId: 3,
    };

    const childTranscript: ManagedAgentSessionTranscript = {
      events: [
        event(
          1,
          'accepted',
          { itemId: 'cu1', prompt: [{ type: 'text', text: 'Read config' }] },
          T + 1600,
          'sess-child',
        ),
        event(
          2,
          'tool_requested',
          {
            itemId: 'item-child-read',
            toolCallId: 'call_read_1',
            toolName: 'read_file',
            title: 'Read src/config.ts',
          },
          T + 2000,
          'sess-child',
        ),
        event(
          3,
          'tool_completed',
          {
            itemId: 'item-child-read',
            toolCallId: 'call_read_1',
            toolName: 'read_file',
            status: 'completed',
          },
          T + 2100,
          'sess-child',
        ),
        event(
          4,
          'assistant_delta',
          { itemId: 'child-msg', text: 'RETRY_LIMIT is 3.' },
          T + 2800,
          'sess-child',
        ),
      ],
      olderCursor: null,
      lastEventId: 4,
    };

    const listAgentTrace = vi.fn(async () => ({
      items: [
        {
          taskId: 'task-sub-1',
          parentSessionId: 'sess-parent',
          childSessionId: 'sess-child',
          description: 'Explore config',
          state: 'settled',
          runtimeState: 'completed',
          createdAt: T + 1510,
          startedAt: T + 1520,
          settledAt: T + 3490,
          predecessorTaskId: null,
        },
      ],
      hasMore: false,
      nextCursor: null,
      partial: false,
    }));

    const getTranscript = vi.fn(async (sid: string) =>
      sid === 'sess-parent' ? parentTranscript : childTranscript,
    );

    const getToolDetails = vi.fn(async (sid: string, itemId: string) => {
      if (sid === 'sess-child' && itemId === 'item-child-read') {
        return {
          input: { file_path: 'src/config.ts' },
          inputStatus: 'available',
          output: 'export const RETRY_LIMIT = 3;',
          error: null,
          truncated: false,
          resultStatus: 'available',
          mediaOmitted: false,
          shellResult: null,
        };
      }
      return {
        input: { prompt: 'Read config' },
        inputStatus: 'available',
        output: 'Subagent finished.',
        error: null,
        truncated: false,
        resultStatus: 'available',
        mediaOmitted: false,
        shellResult: null,
      };
    });

    const provider = {
      storageKey: 'managed-subagent-ui',
      getTranscript,
      subscribeEvents: idleEventStream,
      diagnostics: {
        listActivity: vi.fn(async (sid: string) =>
          sid === 'sess-parent'
            ? toolsPage([
                invocation('call_agent', 'agent', {
                  taskId: 'task-sub-1',
                  requestedAt: T + 1500,
                  measurements: { executionDurationMs: '2000' },
                }),
              ])
            : toolsPage([
                invocation('call_read_1', 'read_file', {
                  requestedAt: T + 2000,
                  measurements: { executionDurationMs: '95' },
                }),
              ]),
        ),
        getStatistics: vi.fn(async (sid: string) =>
          sid === 'sess-parent'
            ? stats('sess-parent', [
                { executionId: 'p1', at: T + 1450, durationMs: 300 },
              ])
            : stats('sess-child', [
                { executionId: 'c1', at: T + 1950, durationMs: 210 },
              ]),
        ),
        listAgentTrace,
      },
      toolDetails: { get: getToolDetails },
    } as unknown as ManagedAgentProvider;

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    mounted.push({ root, host });

    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <ManagedTrajectoryView
            provider={provider}
            sessionId="sess-parent"
            clientId="client-1"
            session={sessionSummary('sess-parent')}
            active={true}
          />
        </I18nProvider>,
      );
    });
    await flush();

    // Bootstrap sets subagents: false, so listAgentTrace and child getTranscript run once (not twice).
    expect(listAgentTrace).toHaveBeenCalledTimes(1);
    expect(
      getTranscript.mock.calls.filter(([sid]) => sid === 'sess-child'),
    ).toHaveLength(1);

    // Overview renders the 3-lane timeline including "Subagent requests".
    expect(host.querySelector('[data-lanes="3"]')).not.toBeNull();
    expect(host.textContent).toContain('Subagent requests');

    // Depth-1 rows are rendered in the table.
    const depth1Rows = host.querySelectorAll('[data-depth="1"]');
    expect(depth1Rows.length).toBeGreaterThanOrEqual(3);

    // Click the depth-1 child tool row to open TrajectoryDetail and trigger on-demand tool-details load.
    const childToolRow = Array.from(
      host.querySelectorAll<HTMLElement>('[data-testid="trajectory-row-tool"]'),
    ).find((el) => el.getAttribute('data-depth') === '1');
    expect(childToolRow).toBeDefined();

    await act(async () => {
      childToolRow!.click();
    });
    await flush();

    expect(getToolDetails).toHaveBeenCalledWith(
      'sess-child',
      'item-child-read',
      expect.objectContaining({ clientId: 'client-1' }),
    );
    expect(host.textContent).toContain('export const RETRY_LIMIT = 3;');

    // Clicking the parent tool row routes to sess-parent with parent itemId.
    const parentToolRow = Array.from(
      host.querySelectorAll<HTMLElement>('[data-testid="trajectory-row-tool"]'),
    ).find((el) => el.getAttribute('data-depth') === '0');
    expect(parentToolRow).toBeDefined();

    await act(async () => {
      parentToolRow!.click();
    });
    await flush();

    expect(getToolDetails).toHaveBeenCalledWith(
      'sess-parent',
      'item-parent-agent',
      expect.objectContaining({ clientId: 'client-1' }),
    );
    expect(host.textContent).toContain('Subagent finished.');
  });

  it('resets child tool targets when switching sessions so stale targets do not bleed across sessions', async () => {
    const getToolDetails = vi.fn(async (sid: string, itemId: string) => ({
      input: { sid, itemId },
      inputStatus: 'available',
      output: `${sid}:${itemId}`,
      error: null,
      truncated: false,
      resultStatus: 'available',
      mediaOmitted: false,
      shellResult: null,
    }));

    const provider = {
      storageKey: 'managed-subagent-switch',
      getTranscript: vi.fn(async (sid: string) => {
        if (sid === 'sess-a') {
          return {
            events: [
              event(
                1,
                'accepted',
                { itemId: 'ua', prompt: [{ type: 'text', text: 'A' }] },
                T + 100,
                'sess-a',
              ),
              event(
                2,
                'tool_requested',
                { itemId: 'pa', toolCallId: 'call_a', toolName: 'agent' },
                T + 200,
                'sess-a',
              ),
              event(
                3,
                'tool_completed',
                {
                  itemId: 'pa',
                  toolCallId: 'call_a',
                  toolName: 'agent',
                  status: 'completed',
                },
                T + 300,
                'sess-a',
              ),
            ],
            olderCursor: null,
            lastEventId: 3,
          };
        }
        if (sid === 'child-a') {
          return {
            events: [
              event(
                1,
                'tool_requested',
                {
                  itemId: 'item-shared',
                  toolCallId: 'call_read',
                  toolName: 'read_file',
                },
                T + 220,
                'child-a',
              ),
              event(
                2,
                'tool_completed',
                {
                  itemId: 'item-shared',
                  toolCallId: 'call_read',
                  toolName: 'read_file',
                  status: 'completed',
                },
                T + 250,
                'child-a',
              ),
            ],
            olderCursor: null,
            lastEventId: 2,
          };
        }
        return {
          events: [
            event(
              1,
              'accepted',
              { itemId: 'ub', prompt: [{ type: 'text', text: 'B' }] },
              T + 100,
              'sess-b',
            ),
            event(
              2,
              'tool_requested',
              {
                itemId: 'item-b-only',
                toolCallId: 'call_b_read',
                toolName: 'read_file',
                title: 'Read B',
              },
              T + 200,
              'sess-b',
            ),
            event(
              3,
              'tool_completed',
              {
                itemId: 'item-b-only',
                toolCallId: 'call_b_read',
                toolName: 'read_file',
                status: 'completed',
              },
              T + 260,
              'sess-b',
            ),
          ],
          olderCursor: null,
          lastEventId: 3,
        };
      }),
      subscribeEvents: idleEventStream,
      diagnostics: {
        listActivity: vi.fn(async (sid: string) =>
          sid === 'sess-a'
            ? toolsPage([invocation('call_a', 'agent', { taskId: 'task-a' })])
            : sid === 'child-a'
              ? toolsPage([invocation('call_read', 'read_file')])
              : toolsPage([invocation('call_b_read', 'read_file')]),
        ),
        getStatistics: vi.fn(async (sid: string) => stats(sid, [])),
        listAgentTrace: vi.fn(async (sid: string) => ({
          items:
            sid === 'sess-a'
              ? [
                  {
                    taskId: 'task-a',
                    parentSessionId: 'sess-a',
                    childSessionId: 'child-a',
                    description: 'Worker A',
                    state: 'settled',
                    runtimeState: 'completed',
                    createdAt: T + 210,
                    startedAt: T + 215,
                    settledAt: T + 290,
                    predecessorTaskId: null,
                  },
                ]
              : [],
          hasMore: false,
          nextCursor: null,
          partial: false,
        })),
      },
      toolDetails: { get: getToolDetails },
    } as unknown as ManagedAgentProvider;

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    mounted.push({ root, host });

    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <ManagedTrajectoryView
            provider={provider}
            sessionId="sess-a"
            clientId="client-1"
            session={sessionSummary('sess-a')}
            active={true}
          />
        </I18nProvider>,
      );
    });
    await flush();

    // Switch to sess-b which has no subagents.
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <ManagedTrajectoryView
            provider={provider}
            sessionId="sess-b"
            clientId="client-1"
            session={sessionSummary('sess-b')}
            active={true}
          />
        </I18nProvider>,
      );
    });
    await flush();

    expect(host.querySelectorAll('[data-depth="1"]')).toHaveLength(0);
    const bToolRow = host.querySelector<HTMLElement>(
      '[data-testid="trajectory-row-tool"]',
    );
    expect(bToolRow).not.toBeNull();
    await act(async () => {
      bToolRow!.click();
    });
    await flush();

    expect(getToolDetails).toHaveBeenCalledWith(
      'sess-b',
      'item-b-only',
      expect.objectContaining({ clientId: 'client-1' }),
    );
    expect(host.textContent).toContain('sess-b:item-b-only');
  });
});
