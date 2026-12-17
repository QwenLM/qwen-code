// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { welcomeSuggestionsKey } from './welcome-suggestions';
import {
  flush,
  mockConnection,
  mockFollowup,
  mockWorkspace,
  renderApp,
  testState,
} from './test/app-fixture';

describe('App follow-up fill', () => {
  it('fills an empty composer and clears the list without sending', async () => {
    mockFollowup.followupSuggestions = ['Compare costs'];
    testState.prompt = '';
    const { container } = renderApp();
    await flush();
    const fill = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-followup-fill]',
    );
    expect(fill).not.toBeNull();
    await act(async () => {
      fill!.click();
      await flush();
    });
    expect(testState.prompt).toBe('Compare costs');
    expect(mockFollowup.clear).toHaveBeenCalled();
  });

  it('saves a welcome draft before replacing it and refuses in shell mode', async () => {
    mockConnection.sessionId = undefined;
    mockWorkspace.capabilities = {
      workspaceCwd: '/tmp/project',
      features: ['workspace_generation_options'],
      workspaces: [
        { id: 'primary', cwd: '/tmp/project', primary: true, trusted: true },
      ],
    } as typeof mockWorkspace.capabilities;
    sessionStorage.setItem(
      welcomeSuggestionsKey('', 'primary', 'welcome-fill'),
      JSON.stringify({
        updatedAt: Date.now(),
        suggestions: [{ title: 'Explore', prompt: 'Explore the repo' }],
      }),
    );
    testState.prompt = 'keep draft';
    const onToast = vi.fn();
    const { container } = renderApp({
      onToast,
      welcomeSuggestions: {
        contextKey: 'welcome-fill',
        onScopeChange: vi.fn(),
        render: ({ onSelect }) => (
          <button
            type="button"
            data-testid="welcome-accept"
            onClick={() => onSelect(0)}
          />
        ),
      },
    });
    await flush();
    const accept = container.querySelector<HTMLButtonElement>(
      '[data-testid="welcome-accept"]',
    );
    expect(accept).not.toBeNull();
    await act(async () => {
      accept!.click();
      await flush();
    });
    expect(testState.savedDrafts).toEqual(['keep draft']);
    expect(testState.prompt).toBe('Explore the repo');
    testState.prompt = 'shell draft';
    testState.chatEditorShellMode = true;
    await act(async () => {
      accept!.click();
      await flush();
    });
    expect(testState.savedDrafts).toEqual(['keep draft']);
    expect(testState.prompt).toBe('shell draft');
    expect(onToast).toHaveBeenCalledWith(
      'info',
      'Exit shell mode to use a task suggestion.',
    );
  });
});
