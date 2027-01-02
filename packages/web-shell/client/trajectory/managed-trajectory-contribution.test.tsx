// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import { I18nProvider } from '../i18n';
import { ManagedRightPanel } from '../components/managed/ManagedRightPanel';
import type {
  ManagedAgentProvider,
  ManagedAgentSessionEvent,
} from '../components/managed/managed-agent-provider';
import type { ManagedToolResultReader } from '../components/managed/managed-tool-result-types';
import type { components } from '../components/managed/generated/managed-agent-api';

type ToolsPage = components['schemas']['ManagedActivityToolsPage'];

// The panel's virtualizer reads layout boxes jsdom reports as zero; without
// stubs it mounts no rows and table assertions would pass vacuously.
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
      get: () => (prop === 'offsetHeight' ? 900 : 600),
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

function stubMatchMedia(docked: boolean) {
  vi.stubGlobal(
    'matchMedia',
    vi.fn().mockImplementation((query: string) => ({
      matches: docked && query.includes('1001'),
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  );
}

function event(
  id: number,
  type: ManagedAgentSessionEvent['type'],
  data?: Record<string, unknown>,
  at = id * 1000,
): ManagedAgentSessionEvent {
  return { id, at, type, sessionId: 's1', turnId: 'turn-1', data };
}

const HISTORY = [
  event(1, 'accepted', {
    itemId: 'u1',
    prompt: [{ type: 'text', text: 'read note.txt' }],
  }),
  event(
    2,
    'tool_requested',
    {
      itemId: 'i1',
      toolCallId: 'call-1',
      toolName: 'read_file',
      title: 'Read note.txt',
    },
    2000,
  ),
  event(
    3,
    'tool_completed',
    {
      itemId: 'i1',
      toolCallId: 'call-1',
      toolName: 'read_file',
    },
    5000,
  ),
];

const ACTIVITY: ToolsPage = {
  schemaVersion: 1,
  sessionId: 's1',
  scope: 'self',
  readRevision: '7',
  coverageStartSequence: '1',
  coveredThroughSequence: '3',
  startedAt: 500,
  availability: 'available',
  coverageReasons: [],
  kind: 'tools',
  items: [
    {
      invocationId: 'inv-call-1',
      assistantMessageId: 'msg-1',
      ordinal: 0,
      toolName: 'read_file',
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
      requestSequence: '2',
      requestedAt: 1900,
      measurements: {
        sourceSequence: '3',
        availability: 'available',
        executionDurationMs: '3000',
        file: null,
      },
    },
  ],
  hasMore: false,
  nextCursor: null,
};

describe('managedTrajectoryContribution in the shared right panel', () => {
  let root: Root;
  let container: HTMLDivElement;
  let reader: ManagedToolResultReader;

  beforeEach(() => {
    stubMatchMedia(true);
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    reader = {
      canDownload: false,
      getResult: vi.fn(),
      getArtifact: vi.fn(),
      listArtifacts: vi
        .fn()
        .mockResolvedValue({ data: [], hasMore: false, nextCursor: null }),
      readRange: vi.fn(),
      downloadArtifact: vi.fn(),
    } as unknown as ManagedToolResultReader;
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  const flush = async () => {
    for (let i = 0; i < 60; i += 1) await Promise.resolve();
  };

  async function render(provider: ManagedAgentProvider, diagnostics = true) {
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <ManagedRightPanel
            reader={reader}
            provider={provider}
            capabilities={{
              canSend: false,
              canCancel: false,
              diagnostics,
            }}
            running={false}
            sessionId="s1"
            clientId="client-1"
            onClose={vi.fn()}
          />
        </I18nProvider>,
      );
      await flush();
    });
  }

  function menuItems(): string[] {
    return [...document.body.querySelectorAll('[role="menuitem"]')].map(
      (node) => node.textContent ?? '',
    );
  }

  async function openAddMenu() {
    const add = [...document.body.querySelectorAll('button')].find(
      (node) => node.getAttribute('aria-label') === 'Add panel',
    )!;
    await act(async () => {
      add.dispatchEvent(
        new MouseEvent('pointerdown', { bubbles: true, button: 0 }),
      );
      await flush();
    });
  }

  it('offers and opens the trajectory tab when the provider serves transcripts', async () => {
    const provider = {
      toolResults: reader,
      storageKey: 'tenant-a',
      getTranscript: vi.fn(async () => ({
        events: HISTORY,
        lastEventId: 3,
        history: 'items' as const,
      })),
      subscribeEvents: vi.fn(async function* () {}),
      diagnostics: { listActivity: vi.fn(async () => ACTIVITY) },
    } as unknown as ManagedAgentProvider;
    await render(provider);
    await openAddMenu();
    expect(menuItems()).toEqual([
      'Outputs',
      'Usage & Time',
      'Context Usage',
      'Trajectory',
    ]);
    const entry = [...document.body.querySelectorAll('[role="menuitem"]')].find(
      (node) => node.textContent === 'Trajectory',
    )!;
    await act(async () => {
      entry.click();
    });
    await flush();
    await flush();
    const panel = document.body.querySelector(
      '[data-testid="trajectory-panel"]',
    );
    expect(panel).not.toBeNull();
    expect(panel!.textContent).toContain('read note.txt');
    expect(panel!.textContent).toContain('3.0s');
  });

  it('stays absent when the provider has no transcript surface', async () => {
    const provider = { toolResults: reader } as ManagedAgentProvider;
    await render(provider);
    await openAddMenu();
    expect(menuItems()).toEqual(['Outputs']);
  });

  it('forwards the session capability declaration to the view', async () => {
    const listActivity = vi.fn(async () => ACTIVITY);
    const provider = {
      toolResults: reader,
      storageKey: 'tenant-a',
      getTranscript: vi.fn(async () => ({
        events: HISTORY,
        lastEventId: 3,
        history: 'items' as const,
      })),
      subscribeEvents: vi.fn(async function* () {}),
      diagnostics: { listActivity },
    } as unknown as ManagedAgentProvider;
    await render(provider, false);
    await openAddMenu();
    const entry = [...document.body.querySelectorAll('[role="menuitem"]')].find(
      (node) => node.textContent === 'Trajectory',
    )!;
    await act(async () => {
      entry.click();
    });
    await flush();
    await flush();
    const panel = document.body.querySelector(
      '[data-testid="trajectory-panel"]',
    );
    expect(panel).not.toBeNull();
    expect(panel!.textContent).toContain('read note.txt');
    // The provider does expose activity; only the session declaration denies
    // diagnostics. A contribution that drops the declaration lets the view
    // fall back to the provider surface and read timing anyway.
    expect(listActivity).not.toHaveBeenCalled();
    expect(panel!.textContent).not.toContain('3.0s');
  });
});
