// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  DaemonSessionAgentTaskStatus,
  DaemonSessionTaskStatus,
} from '@qwen-code/sdk/daemon';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider, type WebShellLanguage } from '../../i18n';
import { EnvironmentPanel } from './EnvironmentPanel';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let container: HTMLDivElement | null = null;
let root: Root | null = null;

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  container = null;
  root = null;
});

function mountPanel(
  props: Partial<Parameters<typeof EnvironmentPanel>[0]> = {},
  language: WebShellLanguage = 'en',
): HTMLDivElement {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(
      <I18nProvider language={language}>
        <EnvironmentPanel
          workspaceCwd="/work/qwen-code"
          branch="main"
          tasks={[]}
          onOpenTask={vi.fn()}
          onOpenAgent={vi.fn()}
          {...props}
        />
      </I18nProvider>,
    );
  });
  return container;
}

const FIVE_EXPORT_SHELL_TASKS: DaemonSessionTaskStatus[] = [
  {
    kind: 'shell',
    id: 'shell-1',
    label: 'Shell',
    description: 'Run web-shell unit tests',
    status: 'completed',
    startTime: 1000,
    endTime: 18_000,
    runtimeMs: 17_000,
    exitCode: 0,
    command:
      'export PATH="/home/user/opt/node-v22/bin:$PATH" && npx vitest run client/App.test.tsx',
    cwd: '/work/qwen-code',
  },
  {
    kind: 'shell',
    id: 'shell-2',
    label: 'Shell',
    description: '',
    status: 'failed',
    startTime: 6000,
    endTime: 18_000,
    runtimeMs: 12_000,
    exitCode: 1,
    command:
      'export PATH="/home/user/opt/node-v22/bin:$PATH" && set -euo pipefail && npm run typecheck',
    cwd: '/work/qwen-code',
  },
  {
    kind: 'shell',
    id: 'shell-3',
    label: 'Shell',
    description: 'Build workspace packages',
    status: 'completed',
    startTime: 3000,
    endTime: 45_000,
    runtimeMs: 42_000,
    exitCode: 0,
    command: 'export PATH="/home/user/opt/node-v22/bin:$PATH" && npm run build',
    cwd: '/work/qwen-code',
  },
  {
    kind: 'shell',
    id: 'shell-4',
    label: 'Shell',
    description: 'Check lint gate',
    status: 'cancelled',
    startTime: 4000,
    endTime: 8000,
    runtimeMs: 4000,
    command:
      'export PATH="/home/user/opt/node-v22/bin:$PATH" && npx eslint packages/cli',
    cwd: '/work/qwen-code',
  },
  {
    kind: 'shell',
    id: 'shell-5',
    label: 'Shell',
    description: 'Watch PR #20427 CI checks',
    status: 'running',
    startTime: 5000,
    runtimeMs: 185_000,
    command:
      'export PATH="/home/user/opt/node-v22/bin:$PATH" && node ~/.qwen/scripts/gh-pr-watch.mjs 20427',
    cwd: '/work/qwen-code',
  },
];

describe('EnvironmentPanel task prioritization, labels, badges, metrics, and folding', () => {
  it('pins running and failed shell tasks above collapsed completed history with clear labels and metrics', () => {
    const onOpenTask = vi.fn();
    const view = mountPanel({ tasks: FIVE_EXPORT_SHELL_TASKS, onOpenTask });

    const countBadge = view.querySelector(
      '[data-testid="environment-tasks-count"]',
    );
    expect(countBadge?.querySelector('[aria-hidden="true"]')?.textContent).toBe(
      '1/5',
    );
    expect(countBadge?.querySelector('.sr-only')?.textContent).toBe(
      '1 running of 5 total',
    );

    const visibleButtons = Array.from(
      view.querySelectorAll<HTMLButtonElement>('ul button'),
    );
    expect(visibleButtons).toHaveLength(2);
    // Running task pinned first with description; failed task second with its first line verbatim.
    expect(visibleButtons[0]?.textContent).toContain(
      'Watch PR #20427 CI checks',
    );
    expect(visibleButtons[0]?.textContent).toContain('3m 5s');
    expect(visibleButtons[0]?.getAttribute('data-running')).toBe('true');
    // With no description the row keeps the first shell line verbatim: no
    // hand-written lexing means no broken fragment can surface as a title.
    expect(visibleButtons[1]?.textContent).toContain(
      'export PATH="/home/user/opt/node-v22/bin:$PATH" && set -euo pipefail && npm run typecheck',
    );
    expect(visibleButtons[1]?.textContent).toContain('12s · exit 1');

    // Completed/cancelled tasks are collapsed behind a keyboard-accessible native button.
    const toggle = view.querySelector<HTMLButtonElement>(
      '[data-testid="environment-tasks-settled-toggle"]',
    );
    expect(toggle?.tagName).toBe('BUTTON');
    expect(toggle?.type).toBe('button');
    expect(toggle?.tabIndex).toBe(0);
    expect(toggle?.textContent).toContain('Completed (3)');
    expect(toggle?.getAttribute('aria-expanded')).toBe('false');
    expect(toggle?.getAttribute('aria-controls')).toBeNull();

    // Expanding reveals the 3 settled items in newest-first order with their metrics.
    act(() => toggle?.click());
    expect(toggle?.getAttribute('aria-expanded')).toBe('true');
    const controlsId = toggle?.getAttribute('aria-controls');
    expect(controlsId).toBeTruthy();
    const settledList = document.getElementById(controlsId!);
    expect(settledList).not.toBeNull();
    const settledButtons = Array.from(
      settledList!.querySelectorAll<HTMLButtonElement>('button'),
    );
    expect(settledButtons).toHaveLength(3);
    expect(settledButtons[0]?.textContent).toContain('Check lint gate');
    expect(settledButtons[1]?.textContent).toContain(
      'Build workspace packages',
    );
    expect(settledButtons[1]?.textContent).toContain('42s · exit 0');
    expect(settledButtons[2]?.textContent).toContain(
      'Run web-shell unit tests',
    );

    act(() => settledButtons[1]?.click());
    expect(onOpenTask).toHaveBeenCalledWith(FIVE_EXPORT_SHELL_TASKS[2]);
  });

  it('shows total-only count badge and collapses 4+ settled-only tasks by default', () => {
    const fourCompleted = FIVE_EXPORT_SHELL_TASKS.slice(0, 4).map((task) => ({
      ...task,
      status: 'completed' as const,
    }));
    const view = mountPanel({ tasks: fourCompleted });

    const countBadge = view.querySelector(
      '[data-testid="environment-tasks-count"]',
    );
    expect(countBadge?.querySelector('[aria-hidden="true"]')?.textContent).toBe(
      '4',
    );
    expect(countBadge?.querySelector('.sr-only')?.textContent).toBe('4 total');
    expect(view.querySelectorAll('ul button')).toHaveLength(0);

    const toggle = view.querySelector<HTMLButtonElement>(
      '[data-testid="environment-tasks-settled-toggle"]',
    );
    expect(toggle?.textContent).toContain('Completed (4)');
    expect(toggle?.getAttribute('aria-expanded')).toBe('false');

    act(() => toggle?.click());
    expect(view.querySelectorAll('ul button')).toHaveLength(4);
  });

  it('pins running subagents, shows recent activity / tool count metrics, and collapses settled subagents', () => {
    const agents: DaemonSessionAgentTaskStatus[] = [
      {
        kind: 'agent',
        id: 'agent-done',
        label: 'Earlier explore',
        description: 'Inspect routes',
        status: 'completed',
        startTime: 1000,
        endTime: 9000,
        runtimeMs: 8000,
        isBackgrounded: true,
        stats: { totalTokens: 400, toolUses: 6, durationMs: 8000 },
      },
      {
        kind: 'agent',
        id: 'agent-live',
        label: 'PR audit',
        description: 'Audit PR diff',
        status: 'running',
        startTime: 2000,
        runtimeMs: 65_000,
        isBackgrounded: true,
        recentActivities: [
          { name: 'Read', description: 'Read session.ts', at: 2100 },
          { name: 'Bash', description: 'Run vitest suite', at: 2200 },
        ],
      },
    ];
    const view = mountPanel({ tasks: [], agentTasks: agents });

    const countBadge = view.querySelector(
      '[data-testid="environment-agents-count"]',
    );
    expect(countBadge?.querySelector('[aria-hidden="true"]')?.textContent).toBe(
      '1/2',
    );
    expect(countBadge?.querySelector('.sr-only')?.textContent).toBe(
      '1 running of 2 total',
    );

    const visibleButtons = Array.from(
      view.querySelectorAll<HTMLButtonElement>('ul button'),
    );
    expect(visibleButtons).toHaveLength(1);
    expect(visibleButtons[0]?.textContent).toContain('PR audit');
    expect(visibleButtons[0]?.textContent).toContain(
      '1m 5s · Run vitest suite',
    );

    const toggle = view.querySelector<HTMLButtonElement>(
      '[data-testid="environment-agents-settled-toggle"]',
    );
    expect(toggle?.textContent).toContain('Completed (1)');
    act(() => toggle?.click());
    const allButtons = Array.from(
      view.querySelectorAll<HTMLButtonElement>('ul button'),
    );
    expect(allButtons).toHaveLength(2);
    expect(allButtons[1]?.textContent).toContain('Earlier explore');
    expect(allButtons[1]?.textContent).toContain('8s · 6 tools');
  });

  it('keeps unnamed subagent numbering in original array order after sorting and folding', () => {
    const agents: DaemonSessionAgentTaskStatus[] = [
      {
        kind: 'agent',
        id: 'agent-unnamed-completed',
        label: 'Agent',
        description: '',
        status: 'completed',
        startTime: 1000,
        endTime: 2000,
        runtimeMs: 1000,
        isBackgrounded: true,
      },
      {
        kind: 'agent',
        id: 'agent-unnamed-running',
        label: 'Agent',
        description: '',
        status: 'running',
        startTime: 2000,
        runtimeMs: 1000,
        isBackgrounded: true,
      },
    ];
    const view = mountPanel({ tasks: [], agentTasks: agents });

    const visibleButtons = Array.from(
      view.querySelectorAll<HTMLButtonElement>('ul button'),
    );
    expect(visibleButtons).toHaveLength(1);
    expect(visibleButtons[0]?.textContent).toContain('Agent (2)');

    const toggle = view.querySelector<HTMLButtonElement>(
      '[data-testid="environment-agents-settled-toggle"]',
    );
    expect(toggle?.getAttribute('aria-controls')).toBeNull();
    act(() => toggle?.click());
    const rows = Array.from(
      view.querySelectorAll<HTMLButtonElement>('ul button'),
    );
    expect(rows).toHaveLength(2);
    expect(rows[0]?.textContent).toContain('Agent (2)');
    expect(rows[1]?.textContent).toContain('Agent (1)');
  });

  it('renders localized zh-CN badges, metrics, and disclosure labels', () => {
    const view = mountPanel({ tasks: FIVE_EXPORT_SHELL_TASKS }, 'zh-CN');

    const countBadge = view.querySelector(
      '[data-testid="environment-tasks-count"]',
    );
    expect(countBadge?.querySelector('[aria-hidden="true"]')?.textContent).toBe(
      '1/5',
    );
    expect(countBadge?.querySelector('.sr-only')?.textContent).toBe(
      '1 个运行中，共 5 项',
    );

    expect(view.textContent).toContain('12s · 退出码 1');

    const toggle = view.querySelector<HTMLButtonElement>(
      '[data-testid="environment-tasks-settled-toggle"]',
    );
    expect(toggle?.textContent).toContain('已完成 3 项');
  });
});
