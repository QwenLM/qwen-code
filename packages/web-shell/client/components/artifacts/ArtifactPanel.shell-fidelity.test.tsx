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

const mocks = vi.hoisted(() => ({
  actions: {
    cancelTask: vi.fn(),
    getTasks: vi.fn(),
    getTaskRuntime: vi.fn(),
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

vi.mock('./TurnCallsPanel', () => ({
  TurnCallsPanel: () => <div data-testid="mock-turn-calls" />,
}));

import { ArtifactPanel, type ArtifactPanelTab } from './ArtifactPanel';

describe('ArtifactPanel shell DOM fidelity', () => {
  let root: Root;
  let container: HTMLDivElement;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  const flush = async () => {
    for (let i = 0; i < 20; i++) await Promise.resolve();
  };

  it('preserves trajectory chevron strokeWidth=2 and idle side-task aria-busy="false" in the empty state', async () => {
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <ArtifactPanel
            tabs={[]}
            activeTabId={null}
            artifacts={[]}
            onSelectTab={vi.fn()}
            onCloseTab={vi.fn()}
            onClose={vi.fn()}
            items={['sideTask', 'trajectory']}
            sideTaskAvailable
            sideTasks={[]}
            sideTasksLoading={false}
            onCreateSideTask={vi.fn()}
            onOpenTrajectory={vi.fn()}
          />
        </I18nProvider>,
      );
      await flush();
    });

    const trajectoryButton = document.body.querySelector(
      '[data-testid="right-panel-open-trajectory"]',
    )!;
    expect(trajectoryButton).toBeTruthy();
    const svgs = [...trajectoryButton.querySelectorAll('svg')];
    expect(svgs[svgs.length - 1]?.getAttribute('stroke-width')).toBe('2');

    const sideTaskButton = [
      ...document.body.querySelectorAll<HTMLButtonElement>(
        '[data-testid="right-panel-empty-actions"] button',
      ),
    ].find((button) => button.getAttribute('aria-busy') !== null);
    expect(sideTaskButton).toBeTruthy();
    expect(sideTaskButton?.getAttribute('aria-busy')).toBe('false');
  });

  it('keeps the turn_calls localized title override across tab text, title attribute, and close aria-label', async () => {
    const turnCallsTab: ArtifactPanelTab = {
      id: 'turn-1',
      kind: 'turn_calls',
      title: 'raw-unlocalized-turn-id',
      turnId: 'turn-1',
    };
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <ArtifactPanel
            tabs={[turnCallsTab]}
            activeTabId="turn-1"
            artifacts={[]}
            onSelectTab={vi.fn()}
            onCloseTab={vi.fn()}
            onClose={vi.fn()}
          />
        </I18nProvider>,
      );
      await flush();
    });

    const tab = document.body.querySelector<HTMLButtonElement>('[role="tab"]')!;
    expect(tab).toBeTruthy();
    expect(tab.textContent).not.toContain('raw-unlocalized-turn-id');
    expect(tab.getAttribute('title')).toBe(tab.textContent);
    const closeButton = document.body.querySelector<HTMLButtonElement>(
      `button[aria-label="Close ${tab.textContent}"]`,
    );
    expect(closeButton).toBeTruthy();
  });
});
