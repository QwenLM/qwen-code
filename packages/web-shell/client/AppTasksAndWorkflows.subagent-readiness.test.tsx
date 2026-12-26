// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { describe, expect, it } from 'vitest';
import type { DaemonSessionAgentTaskStatus } from '@qwen-code/sdk/daemon';
import { transcriptBlocksToLocalizedMessages } from './adapters/localizedMessages';
import { getTranslator } from './i18n';
import { flush, renderApp, testState } from './test/app-fixture';

describe('App composer task chip subagent readiness', () => {
  it('gates subagent readiness on the composer chip until the transcript tool is ready', async () => {
    testState.renderRealTaskChips = true;
    const agent: DaemonSessionAgentTaskStatus = {
      kind: 'agent',
      id: 'agent-with-tool',
      toolUseId: 'agent-call',
      label: 'Research',
      description: 'Research',
      status: 'running',
      startTime: 1,
      runtimeMs: 10,
      isBackgrounded: true,
      subagentType: 'general-purpose',
    };
    const tool = {
      id: 'agent-call',
      kind: 'tool' as const,
      toolCallId: 'agent-call',
      toolName: 'agent',
      title: 'Research',
      status: 'in_progress',
      preview: {},
      rawInput: { description: 'Research', run_in_background: true },
      createdAt: 1,
      updatedAt: 1,
      clientReceivedAt: 1,
    };
    testState.backgroundTasks = [agent];
    const setReadiness = (ready: boolean) => {
      const blocks = [{ ...tool, subagentSessionReady: ready }];
      testState.blocks = blocks;
      testState.messages = transcriptBlocksToLocalizedMessages(
        blocks,
        getTranslator('en'),
      );
    };
    setReadiness(false);
    const { container, rerender } = renderApp();
    await flush();

    const chip = container.querySelector<HTMLButtonElement>(
      '[data-testid="composer-task-chips"] button[data-kind="agent"]',
    )!;
    expect(chip.getAttribute('aria-disabled')).toBe('true');
    expect(chip.title).toBe('Creating…');
    await act(async () => chip.click());
    expect(
      container.querySelector('aside[aria-label="Right panel"]'),
    ).toBeNull();

    setReadiness(true);
    rerender();
    await flush();
    expect(chip.hasAttribute('aria-disabled')).toBe(false);
    await act(async () => chip.click());
    await flush();
    expect(
      container
        .querySelector('aside[aria-label="Right panel"] [role="tab"]')
        ?.getAttribute('title'),
    ).toBe('Research');
  });
});
