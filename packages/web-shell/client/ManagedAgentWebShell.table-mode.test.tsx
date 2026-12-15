// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WebShellCustomization } from './customization';
import type { ManagedAgentProvider } from './components/managed/managed-agent-provider';

const SAMPLE_MARKDOWN_TABLE = [
  '| Service | Region | Latency |',
  '| --- | --- | --- |',
  '| Gateway | Tokyo | 12 |',
  '| Worker | Berlin | 28 |',
].join('\n');

const observed = vi.hoisted(() => ({
  customizations: [] as WebShellCustomization[],
}));

vi.mock('./components/managed/ManagedSessionsPage', async () => {
  const { useWebShellCustomization } = await import('./customization');
  const { Markdown } = await import('./components/messages/Markdown');
  return {
    ManagedSessionsPage: () => {
      const customization = useWebShellCustomization();
      observed.customizations.push(customization);
      return (
        <div data-managed-table-probe>
          <Markdown content={SAMPLE_MARKDOWN_TABLE} isStreaming={false} />
        </div>
      );
    },
  };
});

import { ManagedAgentWebShell } from './ManagedAgentWebShell';

function createStubProvider(): ManagedAgentProvider {
  return {
    storageKey: 'table-mode-test',
    listSessions: vi.fn(async () => ({ items: [], hasMore: false })),
  } as unknown as ManagedAgentProvider;
}

describe('ManagedAgentWebShell markdownTableMode', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    observed.customizations = [];
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  it('defaults markdownTableMode to advanced and renders EnhancedMarkdownTable', async () => {
    const provider = createStubProvider();
    await act(async () => {
      root.render(<ManagedAgentWebShell managedAgentProvider={provider} />);
    });

    expect(observed.customizations.at(-1)?.markdownTableMode).toBe('advanced');
    // EnhancedMarkdownTable renders interactive controls (search, freeze, sort, filter).
    expect(container.querySelector('[data-table-search-input]')).not.toBeNull();
    expect(
      container.querySelector('[data-table-freeze-toggle]'),
    ).not.toBeNull();
    expect(
      container.querySelector('button[aria-label="Sort by Service"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('button[aria-label="Filter Service"]'),
    ).not.toBeNull();
  });

  it('honors explicit markdownTableMode="basic" override and renders PlainMarkdownTable', async () => {
    const provider = createStubProvider();
    await act(async () => {
      root.render(
        <ManagedAgentWebShell
          managedAgentProvider={provider}
          markdownTableMode="basic"
        />,
      );
    });

    expect(observed.customizations.at(-1)?.markdownTableMode).toBe('basic');
    expect(container.querySelector('table')).not.toBeNull();
    expect(container.querySelector('[data-table-search-input]')).toBeNull();
    expect(container.querySelector('[data-table-freeze-toggle]')).toBeNull();
    expect(
      container.querySelector('button[aria-label="Sort by Service"]'),
    ).toBeNull();
  });

  it('memoizes the WebShellCustomizationProvider value across unrelated re-renders', async () => {
    const provider = createStubProvider();
    await act(async () => {
      root.render(
        <ManagedAgentWebShell
          managedAgentProvider={provider}
          sessionId="session-1"
        />,
      );
    });
    const first = observed.customizations.at(-1);

    await act(async () => {
      root.render(
        <ManagedAgentWebShell
          managedAgentProvider={provider}
          sessionId="session-2"
        />,
      );
    });
    const second = observed.customizations.at(-1);
    expect(second).toBe(first);

    await act(async () => {
      root.render(
        <ManagedAgentWebShell
          managedAgentProvider={provider}
          sessionId="session-2"
          markdownTableMode="basic"
        />,
      );
    });
    const third = observed.customizations.at(-1);
    expect(third).not.toBe(second);
    expect(third?.markdownTableMode).toBe('basic');
  });
});
