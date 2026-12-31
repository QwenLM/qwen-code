/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { WebShellCustomizationProvider } from '../../customization';
import { WebShellPortalRootContext } from '../../portalRoot';
import {
  MODEL_SHEET_QUERY,
  TOUCH_COMPOSER_QUERY,
} from '../../hooks/useIsTouchComposer';
import type {
  ManagedAgentProvider,
  ManagedAgentSessionSummary,
  ManagedSessionModels,
} from './managed-agent-provider';

vi.mock('../MessageList', () => ({ MessageList: () => null }));
vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useOptionalWorkspace: () => null,
}));

import { ManagedSessionsPage } from './ManagedSessionsPage';

function makeSummary(
  extra: Partial<ManagedAgentSessionSummary> = {},
): ManagedAgentSessionSummary {
  return {
    sessionId: 's1',
    title: 'Task',
    createdAt: 10,
    updatedAt: 20,
    admittedAt: 10,
    phase: 'completed',
    runtimeReady: true,
    runtimeState: 'ready',
    workspace: { workspaceId: 'ws-1', cwdRelative: '.' },
    capabilities: {
      canSend: true,
      canCancel: false,
      workspaceTurns: true,
      modelChange: true,
    },
    modelSelection: { modelId: 'model-a', revision: 1 },
    ...extra,
  };
}

async function flush() {
  for (let i = 0; i < 10; i++) await Promise.resolve();
}

describe('ManagedSessionsPage reasoning effort controls (real ChatEditor)', () => {
  let root: Root;
  let container: HTMLDivElement;
  let portal: HTMLDivElement;

  beforeEach(() => {
    vi.clearAllMocks();
    sessionStorage.clear();
    localStorage.clear();
    if (typeof window.matchMedia !== 'function') {
      Object.defineProperty(window, 'matchMedia', {
        writable: true,
        value: vi.fn(),
      });
    }
    vi.mocked(window.matchMedia).mockImplementation(
      (query: string) =>
        ({
          matches: false,
          media: query,
          onchange: null,
          addListener: vi.fn(),
          removeListener: vi.fn(),
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
          dispatchEvent: vi.fn(),
        }) as unknown as MediaQueryList,
    );
    if (typeof ResizeObserver === 'undefined') {
      globalThis.ResizeObserver = class {
        observe() {}
        unobserve() {}
        disconnect() {}
      } as unknown as typeof ResizeObserver;
    }
    container = document.createElement('div');
    portal = document.createElement('div');
    document.body.append(container, portal);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    portal.remove();
  });

  function setupProvider(initialOptions: ManagedSessionModels) {
    let selection = initialOptions.modelSelection;
    const summary = () => makeSummary({ modelSelection: selection });
    const submit = vi.fn().mockImplementation(async (_sessionId, request) => {
      selection = {
        modelId: request.modelId,
        revision: request.expectedRevision + 1,
        ...(request.reasoningEffort === undefined
          ? {}
          : { reasoningEffort: request.reasoningEffort }),
      };
      return {
        sessionId: 's1',
        modelSelection: selection,
        replayed: false,
      };
    });
    const provider: ManagedAgentProvider = {
      storageKey: 'managed-reasoning-controls-dom-test',
      canCancel: true,
      listSessions: vi.fn().mockImplementation(async () => ({
        sessions: [summary()],
      })),
      getSession: vi.fn().mockImplementation(async () => summary()),
      getTranscript: vi.fn().mockResolvedValue({ events: [], lastEventId: 0 }),
      subscribeEvents: vi.fn().mockImplementation(async function* (
        _id: string,
        opts: { signal: AbortSignal },
      ) {
        await new Promise<void>((resolve) => {
          if (opts.signal.aborted) resolve();
          else
            opts.signal.addEventListener('abort', () => resolve(), {
              once: true,
            });
        });
        yield* [];
      }),
      createSession: vi.fn(),
      submitPrompt: vi.fn(),
      cancel: vi.fn(),
      queryCancelOperation: vi.fn(),
      modelChange: {
        queryOptions: vi.fn().mockImplementation(async () => ({
          ...initialOptions,
          modelSelection: selection,
        })),
        submit,
      },
    };
    return { provider, submit };
  }

  async function renderPage(provider: ManagedAgentProvider) {
    await act(async () => {
      root.render(
        <WebShellPortalRootContext.Provider value={portal}>
          <WebShellCustomizationProvider value={{}}>
            <I18nProvider language="en">
              <ManagedSessionsPage
                sessionId="s1"
                onSelectSession={vi.fn()}
                managedAgentProvider={provider}
              />
            </I18nProvider>
          </WebShellCustomizationProvider>
        </WebShellPortalRootContext.Provider>,
      );
      await flush();
    });
  }

  function findModelTrigger(): HTMLButtonElement {
    const trigger = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-model-button]',
    );
    expect(trigger).not.toBeNull();
    return trigger!;
  }

  function findModelRow(modelId: string): HTMLButtonElement {
    const row = portal.querySelector<HTMLButtonElement>(
      `[data-web-shell-toolbar-popover] [data-model-id="${modelId}"]`,
    );
    expect(row).not.toBeNull();
    return row!;
  }

  it('renders reasoning effort controls, toggles thinking off, preserves "none" when switching models, and turns thinking back on', async () => {
    const { provider, submit } = setupProvider({
      supported: true,
      reasoningEffortSupported: true,
      modelSelection: { modelId: 'model-a', revision: 1 },
      models: [
        {
          modelId: 'model-a',
          label: 'Model A',
          reasoningEfforts: ['low', 'medium', 'high'],
          reasoning: {
            canDisable: true,
            toggleOnly: false,
            defaultEffort: 'medium',
          },
        },
        {
          modelId: 'model-b',
          label: 'Model B',
          reasoning: { canDisable: true, toggleOnly: true },
        },
        {
          modelId: 'model-c',
          label: 'Model C',
          reasoningEfforts: ['low', 'high'],
          reasoning: {
            canDisable: false,
            toggleOnly: false,
            defaultEffort: 'high',
          },
        },
      ],
    });
    await renderPage(provider);

    expect(findModelTrigger().textContent).toBe('Model A · Medium');

    // Open model popover, focus Model A to open its hover card, and turn thinking off ("none").
    await act(async () => {
      findModelTrigger().click();
      await flush();
    });
    await act(async () => {
      findModelRow('model-a').focus();
      await flush();
    });
    const offButton = portal.querySelector<HTMLButtonElement>(
      '[data-web-shell-model-hover-card] button[data-web-shell-effort="none"]',
    );
    expect(offButton).not.toBeNull();
    await act(async () => {
      offButton!.click();
      await flush();
    });
    expect(submit).toHaveBeenNthCalledWith(
      1,
      's1',
      { modelId: 'model-a', expectedRevision: 1, reasoningEffort: 'none' },
      expect.anything(),
    );
    expect(findModelTrigger().textContent).toBe('Model A · Thinking Off');

    // Re-open popover and switch to Model B (toggle-only, canDisable: true) — "none" must be preserved.
    await act(async () => {
      findModelTrigger().click();
      await flush();
    });
    await act(async () => {
      findModelRow('model-b').click();
      await flush();
    });
    expect(submit).toHaveBeenNthCalledWith(
      2,
      's1',
      { modelId: 'model-b', expectedRevision: 2, reasoningEffort: 'none' },
      expect.anything(),
    );
    expect(findModelTrigger().textContent).toBe('Model B · Thinking Off');

    // Re-open popover, focus Model B, and turn thinking back on ("default" clears "none").
    await act(async () => {
      findModelTrigger().click();
      await flush();
    });
    await act(async () => {
      findModelRow('model-b').focus();
      await flush();
    });
    const onButton = portal.querySelector<HTMLButtonElement>(
      '[data-web-shell-model-hover-card] button[data-web-shell-effort="default"]',
    );
    expect(onButton).not.toBeNull();
    await act(async () => {
      onButton!.click();
      await flush();
    });
    expect(submit).toHaveBeenNthCalledWith(
      3,
      's1',
      { modelId: 'model-b', expectedRevision: 3 },
      expect.anything(),
    );
    expect(findModelTrigger().textContent).toBe('Model B · Thinking');

    // Hover Model A while on Model B and pick "high" directly in one click.
    await act(async () => {
      findModelTrigger().click();
      await flush();
    });
    await act(async () => {
      findModelRow('model-a').focus();
      await flush();
    });
    const highOnA = portal.querySelector<HTMLButtonElement>(
      '[data-web-shell-model-hover-card] button[data-web-shell-effort="high"]',
    );
    expect(highOnA).not.toBeNull();
    await act(async () => {
      highOnA!.click();
      await flush();
    });
    expect(submit).toHaveBeenNthCalledWith(
      4,
      's1',
      { modelId: 'model-a', expectedRevision: 4 },
      expect.anything(),
    );
    expect(submit).toHaveBeenNthCalledWith(
      5,
      's1',
      { modelId: 'model-a', expectedRevision: 5, reasoningEffort: 'high' },
      expect.anything(),
    );
    expect(findModelTrigger().textContent).toBe('Model A · High');

    // Turn thinking off on Model A, then switch to mandatory-thinking Model C:
    // "none" is dropped instead of sending an unsupported effort.
    await act(async () => {
      findModelTrigger().click();
      await flush();
    });
    await act(async () => {
      findModelRow('model-a').focus();
      await flush();
    });
    await act(async () => {
      portal
        .querySelector<HTMLButtonElement>(
          '[data-web-shell-model-hover-card] button[data-web-shell-effort="none"]',
        )!
        .click();
      await flush();
    });
    expect(submit).toHaveBeenNthCalledWith(
      6,
      's1',
      { modelId: 'model-a', expectedRevision: 6, reasoningEffort: 'none' },
      expect.anything(),
    );
    await act(async () => {
      findModelTrigger().click();
      await flush();
    });
    await act(async () => {
      findModelRow('model-c').click();
      await flush();
    });
    expect(submit).toHaveBeenNthCalledWith(
      7,
      's1',
      { modelId: 'model-c', expectedRevision: 7 },
      expect.anything(),
    );
    expect(findModelTrigger().textContent).toBe('Model C · High');
  });

  it('hides reasoning controls when reasoningEffortSupported is false', async () => {
    const { provider } = setupProvider({
      supported: true,
      reasoningEffortSupported: false,
      modelSelection: { modelId: 'model-a', revision: 1 },
      models: [
        {
          modelId: 'model-a',
          label: 'Model A',
          reasoningEfforts: ['low', 'high'],
          reasoning: {
            canDisable: true,
            toggleOnly: false,
            defaultEffort: 'high',
          },
        },
      ],
    });
    await renderPage(provider);

    expect(findModelTrigger().textContent).toBe('Model A');
    await act(async () => {
      findModelTrigger().click();
      await flush();
    });
    await act(async () => {
      findModelRow('model-a').focus();
      await flush();
    });
    expect(portal.querySelector('[data-web-shell-model-reasoning]')).toBeNull();
  });

  it('renders reasoning slider controls in the mobile model sheet without hover', async () => {
    vi.mocked(window.matchMedia).mockImplementation(
      (query: string) =>
        ({
          matches:
            query === MODEL_SHEET_QUERY || query === TOUCH_COMPOSER_QUERY,
          media: query,
          onchange: null,
          addListener: vi.fn(),
          removeListener: vi.fn(),
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
          dispatchEvent: vi.fn(),
        }) as unknown as MediaQueryList,
    );
    const { provider, submit } = setupProvider({
      supported: true,
      reasoningEffortSupported: true,
      modelSelection: { modelId: 'model-a', revision: 1 },
      models: [
        {
          modelId: 'model-a',
          label: 'Model A',
          reasoningEfforts: ['low', 'medium', 'high'],
          reasoning: {
            canDisable: true,
            toggleOnly: false,
            defaultEffort: 'medium',
          },
        },
        {
          modelId: 'model-b',
          label: 'Model B',
          reasoning: { canDisable: true, toggleOnly: true },
        },
      ],
    });
    await renderPage(provider);

    await act(async () => {
      findModelTrigger().click();
      await flush();
    });
    const footer = portal.querySelector('[data-web-shell-model-sheet-footer]');
    expect(footer).not.toBeNull();
    expect(
      footer!.querySelector('[data-web-shell-effort-slider]'),
    ).not.toBeNull();

    const offButton = footer!.querySelector<HTMLButtonElement>(
      'button[data-web-shell-effort="none"]',
    );
    expect(offButton).not.toBeNull();
    await act(async () => {
      offButton!.click();
      await flush();
    });
    expect(submit).toHaveBeenNthCalledWith(
      1,
      's1',
      { modelId: 'model-a', expectedRevision: 1, reasoningEffort: 'none' },
      expect.anything(),
    );

    const modelBRow = portal.querySelector<HTMLButtonElement>(
      '[data-web-shell-model-sheet] [data-model-id="model-b"]',
    );
    expect(modelBRow).not.toBeNull();
    await act(async () => {
      modelBRow!.click();
      await flush();
    });
    expect(submit).toHaveBeenNthCalledWith(
      2,
      's1',
      { modelId: 'model-b', expectedRevision: 2, reasoningEffort: 'none' },
      expect.anything(),
    );
  });
});
