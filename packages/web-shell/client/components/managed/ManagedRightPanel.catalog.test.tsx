// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import type { Message } from '../../adapters/types';
import { ManagedRightPanel } from './ManagedRightPanel';
import { ManagedToolResultCatalog } from './ManagedToolResultCatalog';
import { writePersistedManagedPanelSession } from './use-managed-right-panel-layout';
import {
  flushManagedPanel as flush,
  openRightPanelAddMenu,
  stubMatchMedia,
} from './managed-right-panel.test-helpers';
import type { ManagedAgentProvider } from './managed-agent-provider';
import type {
  ManagedToolResult,
  ManagedToolResultReader,
} from './managed-tool-result-types';
import {
  artifact,
  blockedResult,
  result,
} from './managed-tool-result.test-fixtures';

function toolGroupMessage(
  toolResults: ManagedToolResult[],
  id = 'message-1',
): Message {
  return {
    id,
    role: 'tool_group',
    tools: toolResults.map((toolResult, index) => ({
      callId: `call-${index}`,
      toolName: 'run_shell_command',
      title: 'Run command',
      status: 'completed',
      toolResult,
    })),
  } as Message;
}

describe('ManagedRightPanel session result catalog', () => {
  let root: Root;
  let container: HTMLDivElement;
  let reader: ManagedToolResultReader;
  let provider: ManagedAgentProvider;
  let onClose: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    window.localStorage.clear();
    stubMatchMedia(true);
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    onClose = vi.fn();
    reader = {
      canDownload: true,
      getResult: vi
        .fn()
        .mockResolvedValue({ result, access: { can_read_content: true } }),
      getArtifact: vi
        .fn()
        .mockResolvedValue({ artifact, access: { can_read_content: true } }),
      listArtifacts: vi.fn().mockResolvedValue({
        data: [{ artifact, access: { can_read_content: true } }],
        hasMore: false,
        nextCursor: null,
      }),
      readRange: vi
        .fn()
        .mockImplementation(async (_artifact, offset: number, length: number) =>
          new TextEncoder().encode('hello').slice(offset, offset + length),
        ),
      downloadArtifact: vi.fn().mockResolvedValue(undefined),
    };
    provider = {
      storageKey: 'v2-host',
      toolResults: reader,
    } as ManagedAgentProvider;
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  async function renderPanel({
    sessionId = 'session-1',
    messages,
    currentReader,
    onOpenResult,
    transcriptState,
    persistSessionState = false,
    initialKind = 'tool_result_catalog',
  }: {
    sessionId?: string;
    messages: readonly Message[];
    currentReader?: ManagedToolResultReader | null;
    onOpenResult?: (itemId: string) => void;
    transcriptState?: 'loading' | 'ready' | 'error';
    persistSessionState?: boolean;
    initialKind?: string | null;
  }) {
    const panelReader =
      currentReader === null ? undefined : (currentReader ?? reader);
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <ManagedRightPanel
            key={sessionId}
            reader={panelReader}
            provider={provider}
            running={false}
            sessionId={sessionId}
            clientId="client"
            messages={messages}
            transcriptState={transcriptState}
            initialKind={initialKind ?? undefined}
            onOpenResult={onOpenResult}
            persistSessionState={persistSessionState}
            onClose={onClose}
          />
        </I18nProvider>,
      );
      await flush();
    });
  }

  function activeTabContent(): HTMLElement {
    const content = [
      ...document.body.querySelectorAll<HTMLElement>('[role="tabpanel"] > div'),
    ].find((node) => !node.hasAttribute('hidden'));
    expect(content).toBeTruthy();
    return content!;
  }

  function expectNoContentReads() {
    expect(reader.getResult).not.toHaveBeenCalled();
    expect(reader.listArtifacts).not.toHaveBeenCalled();
    expect(reader.getArtifact).not.toHaveBeenCalled();
    expect(reader.readRange).not.toHaveBeenCalled();
    expect(reader.downloadArtifact).not.toHaveBeenCalled();
  }

  function badgeLabels() {
    return [...activeTabContent().querySelectorAll('[data-slot="badge"]')].map(
      (badge) => badge.textContent?.trim(),
    );
  }

  it('renders metadata only and opens the itemId viewer on click', async () => {
    const catalogResult = {
      ...result,
      reason_code: 'size_limit' as const,
      preview: {
        text: 'approved excerpt',
        truncated: false,
        stream_id: 'stdout' as const,
        source_start: 0,
        source_end: 5,
      },
    };
    await renderPanel({
      messages: [toolGroupMessage([catalogResult])],
    });
    expect(document.body.querySelectorAll('[role="tab"]')).toHaveLength(1);
    expect(activeTabContent().textContent).toContain('Run command');
    expect(activeTabContent().textContent).toContain('item-1');
    expect(activeTabContent().textContent).toContain('turn-1');
    expect(activeTabContent().textContent).toContain('Command succeeded');
    expect(activeTabContent().textContent).toContain('Capture complete');
    expect(activeTabContent().textContent).toContain('Output saved');
    expect(activeTabContent().textContent).toContain('size_limit');
    expect(badgeLabels()).toContain('stdout artifact');
    expect(activeTabContent().textContent).not.toContain('approved excerpt');
    expectNoContentReads();

    const entry = activeTabContent().querySelector<HTMLButtonElement>(
      '[data-managed-result-catalog-item="item-1"]',
    );
    expect(entry).toBeTruthy();
    await act(async () => {
      entry!.click();
      await flush();
    });
    expect(reader.getResult).toHaveBeenCalledTimes(1);
    expect(reader.getResult).toHaveBeenCalledWith(
      'session-1',
      'item-1',
      expect.objectContaining({ clientId: 'client' }),
    );
    expect(reader.listArtifacts).not.toHaveBeenCalled();
    expect(
      [...document.body.querySelectorAll('[role="tab"]')].map((tab) =>
        tab.textContent?.trim(),
      ),
    ).toEqual(['Session results', 'Outputs · item-1']);
    expect(
      activeTabContent().querySelector('[data-managed-tool-result="result-1"]'),
    ).toBeTruthy();
  });

  it('lists the catalog in the panel add menu without reading content', async () => {
    await renderPanel({ messages: [toolGroupMessage([result])] });
    const labels = await openRightPanelAddMenu(document.body);
    expect(labels).toEqual(['Outputs', 'Session results']);
    expectNoContentReads();
  });

  it('keeps denied entries metadata-only and shows forbidden detail without reads', async () => {
    vi.mocked(reader.getResult).mockResolvedValue({
      result: { ...result, preview: undefined },
      access: { can_read_content: false },
    });
    vi.mocked(reader.getArtifact).mockResolvedValue({
      artifact,
      access: { can_read_content: false },
    });
    await renderPanel({ messages: [toolGroupMessage([result])] });
    expect(activeTabContent().textContent).toContain('item-1');
    expect(activeTabContent().textContent).toContain('Command succeeded');
    expectNoContentReads();
    await act(async () => {
      activeTabContent()
        .querySelector<HTMLButtonElement>(
          '[data-managed-result-catalog-item="item-1"]',
        )!
        .click();
      await flush();
    });
    expect(reader.getResult).toHaveBeenCalledTimes(1);
    expect(reader.getResult).toHaveBeenCalledWith(
      'session-1',
      'item-1',
      expect.objectContaining({ clientId: 'client' }),
    );
    expect(reader.readRange).not.toHaveBeenCalled();
    expect(activeTabContent().textContent).toContain(
      'Original output is not available to your account.',
    );
    expect(
      activeTabContent().querySelector('[data-managed-output-bytes]'),
    ).toBeNull();
  });

  it('keeps unavailable entries metadata-only and shows the existing unavailable detail', async () => {
    const unavailableArtifact = {
      ...artifact,
      availability: 'unavailable' as const,
    };
    const unavailableResult = {
      ...result,
      artifacts: [unavailableArtifact],
    };
    vi.mocked(reader.getResult).mockResolvedValue({
      result: unavailableResult,
      access: { can_read_content: true },
    });
    vi.mocked(reader.getArtifact).mockResolvedValue({
      artifact: unavailableArtifact,
      access: { can_read_content: true },
    });
    await renderPanel({
      messages: [toolGroupMessage([unavailableResult])],
    });
    expect(activeTabContent().textContent).toContain('item-1');
    expect(badgeLabels()).toContain('stdout artifact');
    expectNoContentReads();
    await act(async () => {
      activeTabContent()
        .querySelector<HTMLButtonElement>(
          '[data-managed-result-catalog-item="item-1"]',
        )!
        .click();
      await flush();
    });
    expect(reader.getResult).toHaveBeenCalledTimes(1);
    expect(reader.readRange).not.toHaveBeenCalled();
    expect(activeTabContent().textContent).toContain(
      'Saved bytes are currently unavailable.',
    );
    expect(
      activeTabContent().querySelector('[data-managed-output-bytes]'),
    ).toBeNull();
  });

  it('clears stale entries on session switch and message refresh', async () => {
    const session2Result = {
      ...result,
      id: 'result-2',
      session_id: 'session-2',
      item_id: 'item-2',
      turn_id: 'turn-2',
    };
    await renderPanel({
      sessionId: 'session-1',
      messages: [toolGroupMessage([result], 'message-1')],
    });
    expect(activeTabContent().textContent).toContain('item-1');

    await renderPanel({
      sessionId: 'session-2',
      messages: [toolGroupMessage([session2Result], 'message-2')],
    });
    expect(activeTabContent().textContent).toContain('item-2');
    expect(activeTabContent().textContent).not.toContain('item-1');
    expectNoContentReads();

    await renderPanel({ sessionId: 'session-2', messages: [] });
    expect(activeTabContent().textContent).toContain('No results');
    expect(
      document.body.querySelector('[data-managed-result-catalog-item]'),
    ).toBeNull();
    await renderPanel({
      sessionId: 'session-2',
      messages: [toolGroupMessage([result], 'stale-message')],
    });
    expect(activeTabContent().textContent).toContain('No results');
    expectNoContentReads();
  });

  it('withdraws the catalog contribution when tool-results capability is revoked', async () => {
    await renderPanel({ messages: [toolGroupMessage([result])] });
    expect(document.body.querySelectorAll('[role="tab"]')).toHaveLength(1);
    await renderPanel({
      messages: [toolGroupMessage([result])],
      currentReader: null,
    });
    expect(document.body.querySelectorAll('[role="tab"]')).toHaveLength(0);
    expect(document.body.textContent).not.toContain('Session results');
    expect(
      document.body.querySelector('[data-testid="right-panel-empty-actions"]'),
    ).toBeTruthy();
    expectNoContentReads();
  });

  it('focuses and scrolls the opened detail tab after keyboard activation', async () => {
    const scrollIntoView = vi.fn();
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
      configurable: true,
      value: scrollIntoView,
    });
    try {
      await renderPanel({ messages: [toolGroupMessage([result])] });
      const entry = activeTabContent().querySelector<HTMLButtonElement>(
        '[data-managed-result-catalog-item="item-1"]',
      )!;
      entry.focus();
      await act(async () => {
        entry.click();
        await flush();
      });
      const activeTab = [
        ...document.body.querySelectorAll<HTMLButtonElement>('[role="tab"]'),
      ].find((tab) => tab.getAttribute('aria-selected') === 'true')!;
      expect(activeTab.textContent).toContain('Outputs · item-1');
      expect(document.activeElement).toBe(activeTab);
      expect(scrollIntoView.mock.contexts.at(-1)).toBe(activeTab.parentElement);
      expect(scrollIntoView).toHaveBeenCalledWith({
        block: 'nearest',
        inline: 'nearest',
      });
    } finally {
      Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView');
    }
  });

  it('routes catalog activation through host onOpenResult when provided', async () => {
    const onOpenResult = vi.fn();
    await renderPanel({
      messages: [toolGroupMessage([result])],
      onOpenResult,
    });
    await act(async () => {
      activeTabContent()
        .querySelector<HTMLButtonElement>(
          '[data-managed-result-catalog-item="item-1"]',
        )!
        .click();
      await flush();
    });
    expect(onOpenResult).toHaveBeenCalledWith('item-1');
    expect(document.body.querySelectorAll('[role="tab"]')).toHaveLength(1);
    expectNoContentReads();
  });

  it('keeps focus outside the panel when restoring an empty tab strip', async () => {
    writePersistedManagedPanelSession('v2-host:session-1', {
      open: true,
      activeTabId: null,
      tabs: [],
    });
    const opener = document.createElement('button');
    document.body.appendChild(opener);
    try {
      opener.focus();
      await renderPanel({
        messages: [],
        persistSessionState: true,
        initialKind: null,
      });
      expect(document.querySelector('[role="tab"]')?.textContent).toBe(
        'Outputs',
      );
      expect(document.activeElement).toBe(opener);
    } finally {
      opener.remove();
    }
  });

  it('opens an explicitly requested catalog without reading the last active detail', async () => {
    writePersistedManagedPanelSession('v2-host:session-1', {
      open: false,
      activeTabId: 'tool_results:item-1',
      tabs: [
        { id: 'tool_results:item-1', kind: 'tool_results', itemId: 'item-1' },
      ],
    });
    await renderPanel({
      messages: [toolGroupMessage([result])],
      persistSessionState: true,
      initialKind: 'tool_result_catalog',
    });
    expect(activeTabContent().textContent).toContain('Run command');
    expectNoContentReads();
  });

  it('defers restored Outputs tabs until selected and keeps opened details mounted', async () => {
    const messages = [toolGroupMessage([result])];
    await renderPanel({ messages, persistSessionState: true });
    await openRightPanelAddMenu(document.body);
    const outputs = [
      ...document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ].find((item) => item.textContent?.trim() === 'Outputs')!;
    await act(async () => {
      outputs.click();
      await flush();
    });
    expect(reader.listArtifacts).toHaveBeenCalledTimes(1);
    const select = async (title: string) => {
      const tab = [
        ...document.querySelectorAll<HTMLButtonElement>('[role="tab"]'),
      ].find((node) => node.textContent?.trim() === title)!;
      await act(async () => {
        tab.click();
        await flush();
      });
      expect(tab.getAttribute('aria-selected')).toBe('true');
    };
    await select('Session results');
    await act(async () => {
      activeTabContent()
        .querySelector<HTMLButtonElement>(
          '[data-managed-result-catalog-item="item-1"]',
        )!
        .click();
      await flush();
    });
    expect(reader.getResult).toHaveBeenCalledTimes(1);
    await select('Session results');
    await act(async () => root.unmount());
    root = createRoot(container);
    vi.mocked(reader.listArtifacts).mockClear();
    vi.mocked(reader.getResult).mockClear();
    vi.mocked(reader.getArtifact).mockClear();
    vi.mocked(reader.readRange).mockClear();

    await renderPanel({
      messages,
      persistSessionState: true,
      initialKind: null,
    });
    expect(activeTabContent().textContent).toContain('Run command');
    expect(
      [
        ...document.body.querySelectorAll<HTMLButtonElement>('[role="tab"]'),
      ].map((tab) => tab.textContent?.trim()),
    ).toEqual(['Session results', 'Outputs', 'Outputs · item-1']);
    expectNoContentReads();
    expect(
      document.body.querySelector('[data-managed-tool-result]'),
    ).toBeNull();

    await select('Outputs · item-1');
    const detail = activeTabContent().querySelector(
      '[data-managed-tool-result="result-1"]',
    );
    expect(detail).toBeTruthy();
    await select('Session results');
    expect(detail!.isConnected).toBe(true);
    await select('Outputs · item-1');
    expect(activeTabContent().contains(detail)).toBe(true);
    expect(reader.getResult).toHaveBeenCalledTimes(1);
    expect(reader.getArtifact).toHaveBeenCalledTimes(1);
    expect(reader.readRange).toHaveBeenCalledTimes(1);
    expect(reader.listArtifacts).not.toHaveBeenCalled();
    await select('Outputs');
    expect(reader.listArtifacts).toHaveBeenCalledTimes(1);
  });

  it('suppresses the empty catalog copy while the transcript is loading', async () => {
    await renderPanel({ messages: [], transcriptState: 'loading' });
    expect(activeTabContent().textContent).not.toContain('No results');
    await renderPanel({ messages: [], transcriptState: 'ready' });
    expect(activeTabContent().textContent).toContain('No results');
    await renderPanel({ messages: [], transcriptState: 'error' });
    expect(activeTabContent().textContent).toContain('No results');
  });

  it('distinguishes missing stdout markers and untitled tools', async () => {
    await renderPanel({ messages: [toolGroupMessage([blockedResult])] });
    expect(badgeLabels()).toContain('No stdout artifact');
    expect(badgeLabels()).not.toContain('stdout artifact');
    expect(activeTabContent().textContent).toContain('storage_failed');

    const untitled = {
      id: 'message-untitled',
      role: 'tool_group',
      tools: [
        {
          callId: 'call-1',
          toolName: 'run_shell_command',
          status: 'completed',
          toolResult: result,
        },
      ],
    } as Message;
    await renderPanel({ messages: [untitled] });
    expect(activeTabContent().textContent).toContain('Shell');
    expect(activeTabContent().textContent).not.toContain('Run command');
  });

  it('skips catalog projection while inactive', async () => {
    let reads = 0;
    const messages = new Proxy([toolGroupMessage([result])], {
      get(target, property, receiver) {
        reads += 1;
        return Reflect.get(target, property, receiver);
      },
    });
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <ManagedToolResultCatalog
            active={false}
            messages={messages}
            sessionId="session-1"
            onOpenResult={() => {}}
          />
        </I18nProvider>,
      );
      await flush();
    });
    expect(reads).toBe(0);
    expect(container.textContent).toBe('');
  });
});
