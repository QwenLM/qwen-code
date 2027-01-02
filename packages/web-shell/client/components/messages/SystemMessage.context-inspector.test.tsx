// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DaemonSessionContextUsageStatus } from '@qwen-code/web-shell/daemon-react-sdk';
import { I18nProvider } from '../../i18n';
import {
  createContextUsageMessageData,
  serializeContextUsageMessage,
} from './ContextUsageMessage';
import { SystemMessage } from './SystemMessage';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const mounted: Array<{ root: Root; container: HTMLElement }> = [];
afterEach(() => {
  for (const { root, container } of mounted.splice(0)) {
    act(() => root.unmount());
    container.remove();
  }
});

const status: DaemonSessionContextUsageStatus = {
  v: 1,
  sessionId: 'sess-a',
  workspaceCwd: '/ws',
  formattedText: '',
  usage: {
    modelName: 'model',
    totalTokens: 60,
    contextWindowSize: 100,
    showDetails: true,
    breakdown: {
      systemPrompt: 10,
      builtinTools: 10,
      mcpTools: 0,
      memoryFiles: 10,
      skills: 10,
      messages: 20,
    },
    builtinTools: [],
    mcpTools: [],
    memoryFiles: [],
    skills: [],
  },
};

function renderMessage(
  contextInspector?: Parameters<typeof SystemMessage>[0]['contextInspector'],
) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => {
    root.render(
      <I18nProvider language="en">
        <SystemMessage
          variant="info"
          content={serializeContextUsageMessage(status)}
          data={createContextUsageMessageData(status)}
          contextInspector={contextInspector}
        />
      </I18nProvider>,
    );
  });
  mounted.push({ root, container });
  return container;
}

describe('SystemMessage context inspector session guard', () => {
  it('wires inspect and openMessages only when contextInspector matches the card session', () => {
    const inspect = vi.fn();
    const openMessages = vi.fn();
    const matching = renderMessage({
      sessionId: 'sess-a',
      inspect,
      openMessages,
    });
    const sysBtn = matching.querySelector<HTMLButtonElement>(
      'button[aria-label="System prompt Inspect"]',
    );
    const msgBtn = matching.querySelector<HTMLButtonElement>(
      'button[aria-label="Messages Inspect"]',
    );
    expect(sysBtn).not.toBeNull();
    expect(msgBtn).not.toBeNull();
    act(() => sysBtn!.click());
    expect(inspect).toHaveBeenCalledExactlyOnceWith({
      category: 'systemPrompt',
      itemKey: 'base',
      label: 'System prompt',
    });
    act(() => msgBtn!.click());
    expect(openMessages).toHaveBeenCalledOnce();

    const foreignInspect = vi.fn();
    const foreignOpenMessages = vi.fn();
    const foreign = renderMessage({
      sessionId: 'sess-b',
      inspect: foreignInspect,
      openMessages: foreignOpenMessages,
    });
    expect(
      foreign.querySelector('button[aria-label="System prompt Inspect"]'),
    ).toBeNull();
    expect(
      foreign.querySelector('button[aria-label="Messages Inspect"]'),
    ).toBeNull();
    expect(foreignInspect).not.toHaveBeenCalled();
    expect(foreignOpenMessages).not.toHaveBeenCalled();

    const phase1Only = renderMessage({
      sessionId: 'sess-a',
      inspect: vi.fn(),
    });
    expect(
      phase1Only.querySelector('button[aria-label="System prompt Inspect"]'),
    ).not.toBeNull();
    expect(
      phase1Only.querySelector('button[aria-label="Messages Inspect"]'),
    ).toBeNull();
  });
});
