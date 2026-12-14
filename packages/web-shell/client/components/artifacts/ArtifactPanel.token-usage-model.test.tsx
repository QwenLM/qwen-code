// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';

const mocks = vi.hoisted(() => ({
  actions: {
    cancelTask: vi.fn(),
    getTasks: vi.fn(),
    getTaskRuntime: vi.fn(),
  },
  workspace: {
    capabilities: {
      features: [] as string[],
      workspaceCwd: '/primary',
      workspaces: [
        { id: 'primary-id', cwd: '/primary', primary: true, trusted: true },
      ],
    },
    client: {
      workspaceByCwd: vi.fn(),
      readSessionArtifactContent: vi.fn(),
    },
  },
  workspaceActions: {
    readFileBytes: vi.fn(),
    readWorkspaceFile: vi.fn(),
    stat: vi.fn(),
    listDirectory: vi.fn(),
    listScheduledTasks: vi.fn(),
    updateScheduledTask: vi.fn(),
    deleteScheduledTask: vi.fn(),
  },
}));

vi.mock(
  '@qwen-code/web-shell/daemon-react-sdk',
  async (importOriginal: () => Promise<Record<string, unknown>>) => ({
    ...(await importOriginal()),
    useActions: () => mocks.actions,
    useWorkspace: () => mocks.workspace,
    useConnection: () => ({
      sessionId: 'active-session',
      clientId: 'active-viewer',
    }),
    useWorkspaceActions: () => mocks.workspaceActions,
  }),
);

vi.mock('../../config/daemon-target', () => ({
  useDaemonTargetOptional: () => undefined,
}));

vi.mock('./TokenUsagePanel', () => ({
  TokenUsagePanel: ({ currentModel }: { currentModel?: string }) => (
    <div data-testid="stub-token-usage" data-model={currentModel ?? ''} />
  ),
}));

const { ArtifactPanel } = await import('./ArtifactPanel');
type ArtifactPanelTab = import('./ArtifactPanel').ArtifactPanelTab;

const mounted: { root: Root; container: HTMLElement }[] = [];

afterEach(() => {
  for (const { root, container } of mounted.splice(0)) {
    act(() => root.unmount());
    container.remove();
  }
});

function renderTokenUsageTab(sessionId?: string, currentSessionId?: string) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  mounted.push({ root, container });
  const tab: ArtifactPanelTab = {
    id: 'usage-tab',
    kind: 'token_usage',
    title: 'Usage & Time',
    ...(sessionId ? { sessionId } : {}),
  };
  act(() => {
    root.render(
      <I18nProvider language="en">
        <ArtifactPanel
          tabs={[tab]}
          activeTabId={tab.id}
          artifacts={[]}
          reviewChanges={[]}
          selectedReviewPath={null}
          currentSessionId={currentSessionId}
          currentModel="active-model"
          onOpenFilePreview={vi.fn()}
          onSelectTab={vi.fn()}
          onCloseTab={vi.fn()}
          onClose={vi.fn()}
        />
      </I18nProvider>,
    );
  });
  return container.querySelector('[data-testid="stub-token-usage"]');
}

describe('ArtifactPanel token usage currentModel scoping', () => {
  it('forwards currentModel only when the tab belongs to the active session', () => {
    expect(
      renderTokenUsageTab('active-session', 'active-session')?.getAttribute(
        'data-model',
      ),
    ).toBe('active-model');
    expect(
      renderTokenUsageTab('other-session', 'active-session')?.getAttribute(
        'data-model',
      ),
    ).toBe('');
    expect(
      renderTokenUsageTab(undefined, 'active-session')?.getAttribute(
        'data-model',
      ),
    ).toBe('');
  });
});
