// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  DaemonSessionActions,
  DaemonSessionContextUsageStatus,
} from '@qwen-code/web-shell/daemon-react-sdk';
import { I18nProvider } from '../../i18n';
import type { ContextCompressionControls } from '../../hooks/useContextUsageControls';
import { ContextUsagePanel } from './ContextUsagePanel';

type TestControls = ContextCompressionControls & { sessionId?: string };
import type {
  ContextUsageReading,
  ContextUsageSource,
} from './contextUsageView';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const roots: Root[] = [];
afterEach(async () => {
  await act(async () => roots.splice(0).forEach((root) => root.unmount()));
  document.body.replaceChildren();
  vi.useRealTimers();
});

function reading(): ContextUsageReading {
  return {
    sessionId: 's-1',
    usage: {
      modelName: 'context-model',
      totalTokens: 21_500,
      contextWindowSize: 100_000,
      breakdown: {
        systemPrompt: 10,
        builtinTools: 10,
        mcpTools: 5,
        memoryFiles: 5,
        skills: 10,
        messages: 21_460,
      },
      builtinTools: [],
      mcpTools: [],
      memoryFiles: [],
      skills: [],
      showDetails: true,
    },
  };
}

function usageStatus(): DaemonSessionContextUsageStatus {
  return {
    v: 1,
    sessionId: 's-1',
    workspaceCwd: '/workspace',
    formattedText: '',
    usage: {
      modelName: 'context-model',
      totalTokens: 21_500,
      contextWindowSize: 100_000,
      breakdown: {
        systemPrompt: 10,
        builtinTools: 10,
        mcpTools: 5,
        memoryFiles: 5,
        skills: 10,
        messages: 21_460,
        freeSpace: 78_500,
        autocompactBuffer: 10,
      },
      builtinTools: [],
      mcpTools: [],
      memoryFiles: [],
      skills: [],
      showDetails: true,
    },
  };
}

async function mount(initial: TestControls) {
  vi.useFakeTimers();
  const source: ContextUsageSource = {
    read: async () => reading(),
  };
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  roots.push(root);
  const withSession = (controls: TestControls): TestControls => ({
    sessionId: 's-1',
    ...controls,
  });
  const render = (controls: TestControls) => {
    root.render(
      <I18nProvider language="en">
        <ContextUsagePanel
          sessionId="s-1"
          sessionActions={{} as DaemonSessionActions}
          source={source}
          controls={withSession(controls)}
        />
      </I18nProvider>,
    );
  };
  act(() => render(initial));
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
  return {
    host,
    rerender: async (controls: TestControls) => {
      await act(async () => render(controls));
    },
  };
}

function buttonByText(host: HTMLElement, text: string) {
  return Array.from(host.querySelectorAll<HTMLButtonElement>('button')).find(
    (button) => button.textContent === text,
  );
}

describe('ContextUsagePanel compression feedback', () => {
  it('shows the precise disabled reason at the top with accessible association', async () => {
    const h = await mount({
      canCompress: false,
      disabledReason: 'write_blocked',
      compressing: false,
      compress: vi.fn().mockResolvedValue(undefined),
    });
    const compress = buttonByText(h.host, 'Compress context')!;
    expect(compress.disabled).toBe(true);
    const reason = h.host.querySelector<HTMLElement>(
      '[data-context-compression-disabled-reason]',
    )!;
    expect(compress.getAttribute('aria-describedby')).toBe(reason.id);
    expect(h.host.querySelector(`[id="${reason.id}"]`)?.textContent).toBe(
      'A pending change blocks writes. Resolve it before compressing context.',
    );
    expect(reason.textContent).toBe(
      'A pending change blocks writes. Resolve it before compressing context.',
    );
    expect(compress.parentElement?.title).toBe(
      'A pending change blocks writes. Resolve it before compressing context.',
    );
  });

  it('describes the disabled button from the reason paragraph alone beside a result', async () => {
    const compress = vi.fn().mockResolvedValue(undefined);
    const h = await mount({
      canCompress: true,
      compressing: false,
      compress,
    });
    const failedResult = {
      kind: 'failed' as const,
      message: 'Provider down',
    };
    await h.rerender({
      canCompress: true,
      compressing: false,
      compress,
      result: failedResult,
    });
    await h.rerender({
      canCompress: false,
      disabledReason: 'goal_blocked',
      compressing: false,
      compress,
      result: failedResult,
    });
    expect(h.host.querySelector('[role="alert"]')).not.toBeNull();
    const reason = h.host.querySelector<HTMLElement>(
      '[data-context-compression-disabled-reason]',
    )!;
    const compressButton = buttonByText(h.host, 'Compress context')!;
    expect(compressButton.getAttribute('aria-describedby')).toBe(reason.id);
    expect(h.host.querySelector(`[id="${reason.id}"]`)).toBe(reason);
    expect(reason.textContent).toBe(
      'A Goal is active. Pause or finish it before compressing context.',
    );
  });

  it('offers cancel while compressing and keeps non-cancellable backends compact', async () => {
    const cancel = vi.fn().mockResolvedValue(undefined);
    const compress = vi.fn().mockResolvedValue(undefined);
    const h = await mount({
      canCompress: false,
      canCancel: true,
      cancelling: false,
      cancel,
      compressing: true,
      startedAt: Date.now(),
      compress,
    });
    expect(h.host.querySelector('[role="status"]')?.textContent).toBe(
      'Compressing context…',
    );
    expect(
      h.host.querySelector('[data-context-compression-feedback]')?.textContent,
    ).toBe('Compressing context… 0s');
    const cancelButton = buttonByText(h.host, 'Cancel compression')!;
    expect(cancelButton.disabled).toBe(false);
    expect(buttonByText(h.host, 'Compressing…')).toBeUndefined();
    await act(async () => cancelButton.click());
    expect(cancel).toHaveBeenCalledOnce();

    await h.rerender({
      canCompress: false,
      canCancel: true,
      cancelling: true,
      cancel,
      compressing: true,
      startedAt: Date.now(),
      compress,
    });
    expect(buttonByText(h.host, 'Cancelling…')?.disabled).toBe(true);

    await h.rerender({
      canCompress: false,
      canCancel: false,
      compressing: true,
      compress,
    });
    const compact = h.host.querySelector<HTMLButtonElement>(
      'button[aria-label="Compressing…"]',
    )!;
    expect(compact.disabled).toBe(true);
    expect(compact.textContent).toBe('');
  });

  it('renders before/after comparison, failure reason, and retries in place', async () => {
    const compress = vi.fn().mockResolvedValue(undefined);
    const h = await mount({
      canCompress: true,
      compressing: false,
      compress,
    });
    await h.rerender({
      canCompress: true,
      compressing: false,
      compress,
      result: {
        kind: 'completed',
        usage: usageStatus(),
        beforeTokens: 84_200,
        beforeContextWindow: 100_000,
        afterTokens: 21_500,
        contextWindow: 100_000,
      },
    });
    expect(h.host.querySelector('[role="status"]')?.textContent).toBe(
      'Compressed: 84.2% → 21.5% (released 62.7k tokens)',
    );

    await h.rerender({
      canCompress: true,
      compressing: false,
      compress,
      result: { kind: 'failed', message: 'Provider down' },
    });
    expect(h.host.querySelector('[role="alert"]')?.textContent).toBe(
      'Compression failed: Provider down',
    );
    const retry = buttonByText(h.host, 'Retry')!;
    await act(async () => retry.click());
    expect(compress).toHaveBeenCalledOnce();
  });
});
