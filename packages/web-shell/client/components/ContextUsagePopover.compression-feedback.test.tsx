// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act, createRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DaemonSessionContextUsageStatus } from '@qwen-code/web-shell/daemon-react-sdk';
import { I18nProvider } from '../i18n';
import type { ContextCompressionControls } from '../hooks/useContextUsageControls';
import { ContextUsagePopover } from './ContextUsagePopover';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const roots: Root[] = [];
afterEach(async () => {
  await act(async () => roots.splice(0).forEach((root) => root.unmount()));
  document.body.replaceChildren();
  vi.useRealTimers();
});

function usage(
  totalTokens = 21_500,
  contextWindowSize = 100_000,
): DaemonSessionContextUsageStatus {
  return {
    v: 1,
    sessionId: 's-1',
    workspaceCwd: '/workspace',
    formattedText: '',
    usage: {
      modelName: 'test',
      totalTokens,
      contextWindowSize,
      breakdown: {
        systemPrompt: 10,
        builtinTools: 5,
        mcpTools: 0,
        memoryFiles: 0,
        skills: 0,
        messages: totalTokens - 15,
        freeSpace: contextWindowSize - totalTokens,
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

async function mount(initialControls?: ContextCompressionControls) {
  vi.useFakeTimers();
  const host = document.createElement('div');
  document.body.appendChild(host);
  const triggerRef = createRef<HTMLButtonElement>();
  const root = createRoot(host);
  roots.push(root);
  let controls: ContextCompressionControls = initialControls ?? {
    canCompress: true,
    compressing: false,
    compress: vi.fn().mockResolvedValue(undefined),
  };
  const details = vi.fn();
  const render = (next: ContextCompressionControls) => {
    controls = next;
    root.render(
      <I18nProvider language="en">
        <ContextUsagePopover
          tokenCount={84_200}
          contextWindow={100_000}
          known
          controls={controls}
          onOpenDetails={details}
        >
          <button ref={triggerRef}>Context usage</button>
        </ContextUsagePopover>
      </I18nProvider>,
    );
  };
  act(() => render(controls));
  return {
    get trigger() {
      return triggerRef.current!;
    },
    details,
    card: () =>
      document.querySelector<HTMLElement>('[data-web-shell-context-popover]'),
    update: async (next: ContextCompressionControls) => {
      await act(async () => render(next));
    },
    open: async () => {
      await act(async () => triggerRef.current!.focus());
    },
  };
}

function buttons(card: HTMLElement) {
  return Array.from(card.querySelectorAll<HTMLButtonElement>('button'));
}

describe('ContextUsagePopover compression feedback', () => {
  it('shows a precise disabled reason with accessible association', async () => {
    const h = await mount({
      canCompress: false,
      disabledReason: 'busy',
      compressing: false,
      compress: vi.fn().mockResolvedValue(undefined),
    });
    await h.open();
    const card = h.card()!;
    expect(
      card.querySelector('[data-context-compression-disabled-reason]')
        ?.textContent,
    ).toBe(
      'A turn is running. Wait for it to finish before compressing context.',
    );
    const compress = buttons(card).find(
      (button) => button.textContent === 'Compress context',
    )!;
    expect(compress.disabled).toBe(true);
    const reason = card.querySelector<HTMLElement>(
      '[data-context-compression-disabled-reason]',
    )!;
    expect(compress.getAttribute('aria-describedby')).toBe(reason.id);
    expect(card.querySelector(`[id="${reason.id}"]`)?.textContent).toBe(
      'A turn is running. Wait for it to finish before compressing context.',
    );
    expect(compress.parentElement?.title).toBe(
      'A turn is running. Wait for it to finish before compressing context.',
    );
  });

  it('describes the disabled button from the reason paragraph alone when a result is still shown', async () => {
    const compress = vi.fn().mockResolvedValue(undefined);
    const h = await mount({
      canCompress: true,
      compressing: false,
      compress,
    });
    await h.open();
    const failedResult = {
      kind: 'failed' as const,
      message: 'Provider down',
    };
    await h.update({
      canCompress: true,
      compressing: false,
      compress,
      result: failedResult,
    });
    await h.update({
      canCompress: false,
      disabledReason: 'busy',
      compressing: false,
      compress,
      result: failedResult,
    });
    const card = h.card()!;
    expect(card.querySelector('[role="alert"]')).not.toBeNull();
    const reason = card.querySelector<HTMLElement>(
      '[data-context-compression-disabled-reason]',
    )!;
    expect(reason.textContent).toBe(
      'A turn is running. Wait for it to finish before compressing context.',
    );
    const compressButton = buttons(card).find(
      (button) => button.textContent === 'Compress context',
    )!;
    expect(compressButton.getAttribute('aria-describedby')).toBe(reason.id);
    expect(card.querySelector(`[id="${reason.id}"]`)).toBe(reason);
  });

  it('offers in-place cancel for daemon compression and a compact disabled state otherwise', async () => {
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
    await h.open();
    let card = h.card()!;
    expect(card.querySelector('[role="status"]')?.textContent).toBe(
      'Compressing context…',
    );
    expect(
      card.querySelector('[data-context-compression-feedback]')?.textContent,
    ).toBe('Compressing context… 0s');
    const cancelButton = buttons(card).find(
      (button) => button.textContent === 'Cancel compression',
    )!;
    expect(cancelButton.disabled).toBe(false);
    expect(
      buttons(card).some((button) => button.textContent === 'Compressing…'),
    ).toBe(false);
    await act(async () => cancelButton.click());
    expect(cancel).toHaveBeenCalledOnce();
    expect(compress).not.toHaveBeenCalled();

    await h.update({
      canCompress: false,
      canCancel: true,
      cancelling: true,
      cancel,
      compressing: true,
      startedAt: Date.now(),
      compress,
    });
    card = h.card()!;
    const cancelling = buttons(card).find(
      (button) => button.textContent === 'Cancelling…',
    )!;
    expect(cancelling.disabled).toBe(true);

    await h.update({
      canCompress: false,
      canCancel: false,
      compressing: true,
      compress,
    });
    card = h.card()!;
    const compact = buttons(card).find(
      (button) => button.getAttribute('aria-label') === 'Compressing…',
    )!;
    expect(compact.disabled).toBe(true);
    expect(compact.textContent).toBe('');
  });

  it('shows before/after readings, failure reason retry, and keeps disabled reason after dismissal', async () => {
    const compress = vi.fn().mockResolvedValue(undefined);
    const h = await mount({
      canCompress: true,
      compressing: false,
      compress,
    });
    await h.open();
    await h.update({
      canCompress: true,
      compressing: false,
      compress,
      result: {
        kind: 'completed',
        usage: usage(),
        beforeTokens: 84_200,
        beforeContextWindow: 100_000,
        afterTokens: 21_500,
        contextWindow: 100_000,
      },
    });
    expect(h.card()!.querySelector('[role="status"]')?.textContent).toBe(
      'Compressed: 84.2% → 21.5% (released 62.7k tokens)',
    );

    const failedResult = {
      kind: 'failed' as const,
      message: 'Provider down',
    };
    await h.update({
      canCompress: true,
      compressing: false,
      compress,
      result: failedResult,
    });
    const card = h.card()!;
    expect(card.querySelector('[role="alert"]')?.textContent).toBe(
      'Compression failed: Provider down',
    );
    const retry = buttons(card).find(
      (button) => button.textContent === 'Retry',
    )!;
    await act(async () => retry.click());
    expect(compress).toHaveBeenCalledOnce();

    await act(async () => {
      h.trigger.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Escape',
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    expect(h.card()).toBeNull();
    await h.update({
      canCompress: false,
      disabledReason: 'disconnected',
      compressing: false,
      compress,
      result: failedResult,
    });
    await act(async () => {
      h.trigger.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'ArrowDown',
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    const reopened = h.card()!;
    expect(reopened.querySelector('[role="alert"]')).toBeNull();
    expect(
      reopened.querySelector('[data-context-compression-disabled-reason]')
        ?.textContent,
    ).toBe('Session disconnected. Reconnect to compress context.');
  });
});
