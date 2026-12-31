// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { act } from 'react';
import {
  flush,
  makePendingPermissionBlock,
  mockConnection,
  mockDetailsChildActive,
  mockWorkspace,
  renderApp,
  testState,
} from './test/app-fixture';

describe('App side-task quote selection cache wiring', () => {
  it('retains the selected quotes across a right-panel tab switch and back', async () => {
    mockConnection.capabilities.features = ['session_side_task'];
    mockWorkspace.client.createSideTaskSession.mockResolvedValue({
      sessionId: 'details-side-task',
      clientId: 'side-client',
      workspaceCwd: '/tmp/project',
      displayName: 'Details side task',
    });
    mockDetailsChildActive();
    const { container, rerender } = renderApp();
    await flush();
    await act(async () => {
      testState.blocks = [
        makePendingPermissionBlock({ toolName: 'ask_user_question' }),
      ];
      rerender();
      await Promise.resolve();
    });
    await act(async () => {
      await testState.latestAskUserQuestionOnAskDetails!();
    });
    await flush();

    const sidePanel = testState.latestArtifactPanelProps!;
    const sideTab = sidePanel.tabs.find((tab) => tab.kind === 'side_task');
    expect(sideTab).toBeDefined();
    expect(sidePanel.initialSideTaskSelectedQuotes).toBeUndefined();
    const selection = [{ messageId: 'answer-1', answer: 'Answer' }];
    act(() => sidePanel.onSideTaskSelectedQuotesChange?.(selection));
    await flush();
    expect(
      testState.latestArtifactPanelProps?.initialSideTaskSelectedQuotes,
    ).toEqual(selection);

    const openOtherTab =
      testState.latestArtifactPanelProps?.onOpenChangeOverview ??
      testState.latestArtifactPanelProps?.onOpenTrajectory;
    expect(openOtherTab).toBeTypeOf('function');
    await act(async () => openOtherTab!());
    await flush();
    expect(testState.latestArtifactPanelProps?.activeTabId).not.toBe(
      sideTab!.id,
    );
    const sideTabButton = container.querySelector<HTMLButtonElement>(
      `button[title="${sideTab!.title}"]`,
    );
    expect(sideTabButton).not.toBeNull();
    await act(async () => sideTabButton!.click());
    await flush();
    expect(testState.latestArtifactPanelProps?.activeTabId).toBe(sideTab!.id);
    expect(
      testState.latestArtifactPanelProps?.initialSideTaskSelectedQuotes,
    ).toEqual(selection);
  });
});
