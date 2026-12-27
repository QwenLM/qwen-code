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
import { artifact, result } from './managed-tool-result.test-fixtures';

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
    provider = { toolResults: reader } as ManagedAgentProvider;
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });

  async function renderPanel({
    sessionId = 'session-1',
    messages,
    currentReader,
  }: {
    sessionId?: string;
    messages: readonly Message[];
    currentReader?: ManagedToolResultReader | null;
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
            initialKind="tool_result_catalog"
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
    expect(activeTabContent().textContent).toContain('stdout artifact');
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
    expect(activeTabContent().textContent).toContain('stdout artifact');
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
});
