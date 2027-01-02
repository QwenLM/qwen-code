/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom
import { act } from 'react';
import { expect, it, vi } from 'vitest';
import {
  deferred,
  flush,
  mockSessionActions,
  renderApp,
  testState,
} from './test/app-fixture';

const cwd = '/tmp/project';
const storageKey = 'qwen-code-web-shell-right-panel-state';

it('clears a stale load error before rehydrating a tab activated by close', async () => {
  const retry = deferred<{ data: string; mimeType: string }>();
  mockSessionActions.readAttachment
    .mockRejectedValueOnce(new Error('first boom'))
    .mockReturnValueOnce(retry.promise);
  localStorage.setItem(
    storageKey,
    JSON.stringify({
      v: 1,
      [`${cwd}\0session-1`]: {
        open: true,
        activeTabId: 'turn_calls',
        tabs: [
          {
            id: 'turn_calls',
            kind: 'turn_calls',
            title: 'Calls',
            turnId: 'turn-1',
            recordId: 'record-1',
          },
          {
            id: 'image:tab',
            kind: 'image',
            title: 'photo.png',
            source: { kind: 'attachment', attachmentId: 'photo.png' },
          },
        ],
      },
    }),
  );

  const { container } = renderApp(
    undefined,
    undefined,
    false,
    false,
    undefined,
    true,
  );
  await flush();
  expect(testState.latestArtifactPanelProps).not.toBeNull();
  const select = testState.latestArtifactPanelProps!.onSelectTab;
  act(() => select('image:tab'));
  await flush();
  await vi.waitFor(() => {
    const failed = testState.latestArtifactPanelProps!.tabs.find(
      (tab) => tab.id === 'image:tab',
    );
    expect(
      failed?.kind === 'image' ? failed.loadError : undefined,
    ).toBeTruthy();
  });

  act(() => select('turn_calls'));
  await flush();
  act(() =>
    testState.latestArtifactPanelProps!.onCloseTab('turn_calls', false),
  );
  await flush();
  const pending = testState.latestArtifactPanelProps!.tabs.find(
    (tab) => tab.id === 'image:tab',
  );
  expect(
    pending?.kind === 'image' ? pending.loadError : undefined,
  ).toBeUndefined();
  expect(container.textContent).not.toContain('Failed to load attachment');
  expect(container.querySelector('[role="status"]')?.textContent).toContain(
    'Loading...',
  );
  expect(mockSessionActions.readAttachment).toHaveBeenCalledTimes(2);
  await act(async () => {
    retry.resolve({ data: 'AQID', mimeType: 'image/png' });
    await Promise.resolve();
  });
  await flush();
  const hydrated = testState.latestArtifactPanelProps!.tabs.find(
    (tab) => tab.id === 'image:tab',
  );
  expect(hydrated?.kind === 'image' ? hydrated.src : undefined).toBe(
    'data:image/png;base64,AQID',
  );
});
