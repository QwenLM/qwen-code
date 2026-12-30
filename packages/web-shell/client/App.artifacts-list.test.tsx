// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  flush,
  mockConnection,
  mockSessionActions,
  notifyTranscriptUpdate,
  renderApp,
} from './test/app-fixture';
import { act } from 'react';
import { describe, expect, it, vi } from 'vitest';
import type { DaemonSessionArtifact } from '@qwen-code/sdk/daemon';

function makeArtifact(
  overrides: Partial<DaemonSessionArtifact> & { id: string },
): DaemonSessionArtifact {
  return {
    kind: 'document',
    storage: 'workspace',
    source: 'tool',
    status: 'available',
    title: overrides.id,
    workspacePath: `${overrides.id}.md`,
    clientRetained: false,
    createdAt: '2026-09-07T00:00:00.000Z',
    updatedAt: '2026-09-07T00:00:00.000Z',
    ...overrides,
  };
}

function setSearchInput(input: HTMLInputElement, query: string) {
  act(() => {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )!.set!.call(input, query);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

function setSearch(root: ParentNode, query: string) {
  setSearchInput(
    root.querySelector<HTMLInputElement>('input[type="search"]')!,
    query,
  );
}

async function pressEscape(
  target: EventTarget,
  init: { isComposing?: boolean; keyCode?: number } = {},
) {
  const event = new KeyboardEvent('keydown', {
    key: 'Escape',
    bubbles: true,
    cancelable: true,
    isComposing: init.isComposing ?? false,
  });
  if (init.keyCode !== undefined) {
    Object.defineProperty(event, 'keyCode', { value: init.keyCode });
  }
  await act(async () => {
    target.dispatchEvent(event);
    await Promise.resolve();
  });
  await flush();
  return event;
}

describe('App session artifact list wiring', () => {
  it('groups by latest prompt id only when transcript is settled and reacts to live turn updates', async () => {
    mockConnection.capabilities = {
      ...mockConnection.capabilities,
      features: ['session_artifacts'],
    };
    notifyTranscriptUpdate([
      {
        id: 'u1',
        kind: 'user',
        text: 'turn 1',
        promptId: 'prompt-1',
        timestamp: 1,
      },
      {
        id: 'u2',
        kind: 'user',
        text: 'turn 2',
        promptId: 'prompt-2',
        timestamp: 2,
      },
    ]);
    mockSessionActions.loadArtifacts.mockResolvedValue({
      artifacts: [
        makeArtifact({
          id: 'old',
          workspacePath: 'old.md',
          turnId: 'prompt-1',
          updatedAt: '2026-09-07T01:00:00.000Z',
        }),
        makeArtifact({
          id: 'current',
          workspacePath: 'current.md',
          turnId: 'prompt-2',
          updatedAt: '2026-09-07T02:00:00.000Z',
        }),
      ],
    });

    const { container, rerender } = renderApp();
    await flush();

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-web-shell-artifacts-entry]')!
        .click();
    });
    await flush();

    expect(
      container.querySelector('ul[aria-label="This turn"]')?.textContent,
    ).toContain('current.md');
    expect(
      container.querySelector('ul[aria-label="Earlier"]')?.textContent,
    ).toContain('old.md');

    // Suppress grouping while catching up or loading transcript.
    mockConnection.catchingUp = true;
    rerender();
    await flush();
    expect(
      container.querySelector('[data-testid="artifacts-list"] h3'),
    ).toBeNull();

    mockConnection.catchingUp = false;
    mockConnection.loadingTranscript = true;
    rerender();
    await flush();
    expect(
      container.querySelector('[data-testid="artifacts-list"] h3'),
    ).toBeNull();

    mockConnection.loadingTranscript = false;
    rerender();
    await flush();
    expect(
      container.querySelector('ul[aria-label="This turn"]')?.textContent,
    ).toContain('current.md');

    // An echoed local command or local-command prompt id must not collapse grouping.
    await act(async () => {
      notifyTranscriptUpdate([
        {
          id: 'u1',
          kind: 'user',
          text: 'turn 1',
          promptId: 'prompt-1',
          timestamp: 1,
        },
        {
          id: 'u2',
          kind: 'user',
          text: 'turn 2',
          promptId: 'prompt-2',
          timestamp: 2,
        },
        {
          id: 'local-cmd',
          kind: 'user',
          text: '/extensions install foo',
          meta: { localCommandId: 'local-command:1' },
          timestamp: 3,
        },
        {
          id: 'local-cmd-prompt',
          kind: 'user',
          text: '/status',
          promptId: 'local-command:2',
          timestamp: 4,
        },
        {
          id: 'local-cmd-meta-real-prompt',
          kind: 'user',
          text: '/status',
          promptId: 'prompt-9',
          meta: { localCommandId: 'local-command:3' },
          timestamp: 5,
        },
      ]);
    });
    await flush();
    expect(
      container.querySelector('ul[aria-label="This turn"]')?.textContent,
    ).toContain('current.md');
    expect(
      container.querySelector('ul[aria-label="Earlier"]')?.textContent,
    ).toContain('old.md');

    // A new turn arriving via transcript store updates grouping without a parent rerender.
    await act(async () => {
      notifyTranscriptUpdate([
        {
          id: 'u1',
          kind: 'user',
          text: 'turn 1',
          promptId: 'prompt-1',
          timestamp: 1,
        },
        {
          id: 'u2',
          kind: 'user',
          text: 'turn 2',
          promptId: 'prompt-2',
          timestamp: 2,
        },
        {
          id: 'u3',
          kind: 'user',
          text: 'turn 3',
          promptId: 'prompt-3',
          timestamp: 3,
        },
      ]);
    });
    await flush();
    expect(
      container.querySelector('[data-testid="artifacts-list"] h3'),
    ).toBeNull();
  });

  it('preserves search and role filters when previewing an artifact and returning to the list tab, and resets on session switch', async () => {
    mockConnection.capabilities = {
      ...mockConnection.capabilities,
      features: ['session_artifacts'],
    };
    const artifactsForSession1 = [
      makeArtifact({
        id: 'deliverable-1',
        title: 'Summary',
        workspacePath: 'summary.md',
        role: 'deliverable',
      }),
      makeArtifact({
        id: 'reference-1',
        title: 'Quarterly Spec',
        workspacePath: 'docs/spec.md',
        role: 'reference',
      }),
    ];
    mockSessionActions.loadArtifacts.mockResolvedValue({
      artifacts: artifactsForSession1,
    });

    const { container, rerender } = renderApp();
    await flush();

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-web-shell-artifacts-entry]')!
        .click();
    });
    await flush();

    const filterButtons = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button[aria-pressed]'),
    );
    const referencesButton = filterButtons.find(
      (btn) => btn.textContent === 'References',
    );
    expect(referencesButton).toBeTruthy();
    act(() => referencesButton!.click());
    setSearch(container, 'spec');
    expect(
      container.querySelectorAll('[data-testid="artifacts-list"] li'),
    ).toHaveLength(1);

    // Preview the matching artifact (switches active tab away from artifacts list).
    const row = container.querySelector<HTMLButtonElement>(
      '[data-testid="artifacts-list"] button',
    );
    expect(row?.textContent).toContain('spec.md');
    await act(async () => {
      row!.click();
    });
    await flush();
    expect(
      container.querySelector('[data-testid="artifacts-list"]'),
    ).toBeNull();
    expect(
      container.querySelector('[role="tab"][title="spec.md"]'),
    ).not.toBeNull();

    // Return to the Artifacts list tab: search and role filter survive.
    const artifactsTab = container.querySelector<HTMLButtonElement>(
      '[role="tab"][title="Artifacts"]',
    );
    expect(artifactsTab).not.toBeNull();
    await act(async () => {
      artifactsTab!.click();
    });
    await flush();
    expect(
      container.querySelector<HTMLInputElement>('input[type="search"]')?.value,
    ).toBe('spec');
    expect(
      Array.from(
        container.querySelectorAll<HTMLButtonElement>(
          'button[aria-pressed="true"]',
        ),
      ).some((btn) => btn.textContent === 'References'),
    ).toBe(true);
    expect(
      container.querySelectorAll('[data-testid="artifacts-list"] li'),
    ).toHaveLength(1);

    // Switch session and reopen Artifacts: filter state resets for the new session.
    mockConnection.sessionId = 'session-2';
    mockSessionActions.loadArtifacts.mockResolvedValue({
      artifacts: [
        makeArtifact({
          id: 'other-1',
          title: 'Other',
          workspacePath: 'other.md',
        }),
      ],
    });
    rerender();
    await flush();
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-web-shell-artifacts-entry]')!
        .click();
    });
    await flush();
    expect(
      container.querySelector<HTMLInputElement>('input[type="search"]')?.value,
    ).toBe('');
    expect(
      Array.from(
        container.querySelectorAll<HTMLButtonElement>(
          'button[aria-pressed="true"]',
        ),
      ).some((btn) => btn.textContent === 'All'),
    ).toBe(true);
    expect(
      container.querySelectorAll('[data-testid="artifacts-list"] li'),
    ).toHaveLength(1);

    // Switching back to the first session must not resurrect its old filters.
    mockConnection.sessionId = 'session-1';
    mockSessionActions.loadArtifacts.mockResolvedValue({
      artifacts: artifactsForSession1,
    });
    rerender();
    await flush();
    if (!container.querySelector('input[type="search"]')) {
      await act(async () => {
        container
          .querySelector<HTMLButtonElement>('[data-web-shell-artifacts-entry]')!
          .click();
      });
      await flush();
    }
    expect(
      container.querySelector<HTMLInputElement>('input[type="search"]')?.value,
    ).toBe('');
    expect(
      Array.from(
        container.querySelectorAll<HTMLButtonElement>(
          'button[aria-pressed="true"]',
        ),
      ).some((btn) => btn.textContent === 'All'),
    ).toBe(true);
  });

  it('keeps the floating drawer open and clears the query on Escape in the search field', async () => {
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      value: vi.fn().mockImplementation((query: string) => ({
        matches: false,
        media: query,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      })),
    });
    mockConnection.capabilities = {
      ...mockConnection.capabilities,
      features: ['session_artifacts'],
    };
    mockSessionActions.loadArtifacts.mockResolvedValue({
      artifacts: [
        makeArtifact({ id: 'drawer-a1', workspacePath: 'drawer-a1.md' }),
      ],
    });
    const { container } = renderApp();
    await flush();
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-web-shell-artifacts-entry]')!
        .click();
    });
    await flush();
    const input = document.querySelector<HTMLInputElement>(
      'input[type="search"][data-workspace-file-filter]',
    );
    expect(input).not.toBeNull();
    setSearchInput(input!, 'drawer-a1');
    expect(input!.value).toBe('drawer-a1');
    expect(
      document.querySelector('aside[aria-label="Right panel"]'),
    ).not.toBeNull();
    await pressEscape(input!);
    expect(
      document.querySelector('aside[aria-label="Right panel"]'),
    ).not.toBeNull();
    const stillInput = document.querySelector<HTMLInputElement>(
      'input[type="search"][data-workspace-file-filter]',
    );
    expect(stillInput).toBe(input);
    expect(stillInput?.value).toBe('');

    // IME-owned Escapes (isComposing and WebKit keyCode 229) keep the query.
    setSearchInput(input!, 'ime-a1');
    await pressEscape(input!, { isComposing: true });
    expect(input!.value).toBe('ime-a1');
    expect(
      document.querySelector('aside[aria-label="Right panel"]'),
    ).not.toBeNull();
    await pressEscape(input!, { keyCode: 229 });
    expect(input!.value).toBe('ime-a1');
    expect(
      document.querySelector('aside[aria-label="Right panel"]'),
    ).not.toBeNull();
    await pressEscape(input!);
    expect(input!.value).toBe('');
    expect(
      document.querySelector('aside[aria-label="Right panel"]'),
    ).not.toBeNull();

    // A whitespace-only query filters nothing, so Escape dismisses the drawer.
    setSearchInput(input!, '   ');
    expect(input!.value).toBe('   ');
    await pressEscape(input!);
    expect(
      document.querySelector('aside[aria-label="Right panel"]'),
    ).toBeNull();

    // Reopen, clear the persisted whitespace, and confirm empty Escape dismisses.
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-web-shell-artifacts-entry]')!
        .click();
    });
    await flush();
    const reopened = document.querySelector<HTMLInputElement>(
      'input[type="search"][data-workspace-file-filter]',
    );
    expect(reopened).not.toBeNull();
    setSearchInput(reopened!, '');
    await pressEscape(reopened!);
    expect(
      document.querySelector('aside[aria-label="Right panel"]'),
    ).toBeNull();
  });
});
