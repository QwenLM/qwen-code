// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import postcss from 'postcss';
import { act, type ReactElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DaemonSessionSummary } from '@qwen-code/sdk/daemon';
import { I18nProvider, loadLanguage } from '../../i18n';
import { SessionTreeToggleButton } from './SessionTreeControls';
import { withScheduledTaskRoots } from './scheduled-task-session-groups';
import {
  buildSessionTree,
  type SessionTreeChildStatusCounts,
  type SessionTreeRenderOptions,
} from './sessionTree';
import type { SessionTreeControllers } from './useSessionTree';

const sidebarCssPath = resolve(
  dirname(fileURLToPath(import.meta.url)),
  'WebShellSidebar.module.css',
);
const sidebarCss = readFileSync(sidebarCssPath, 'utf8');
const parsedSidebarCss = postcss.parse(sidebarCss);

function normalizeSelector(selector: string): string {
  return selector.replace(/\s+/g, ' ').trim();
}

function findRules(
  selector: string,
  atRule?: { name: string; params: string },
) {
  const target = normalizeSelector(selector);
  const matches: postcss.Rule[] = [];
  parsedSidebarCss.walkRules((rule) => {
    if (!rule.selectors.some((sel) => normalizeSelector(sel) === target)) {
      return;
    }
    if (atRule) {
      const parent = rule.parent;
      if (
        !parent ||
        parent.type !== 'atrule' ||
        parent.name !== atRule.name ||
        normalizeSelector(parent.params) !== normalizeSelector(atRule.params)
      ) {
        return;
      }
    } else if (rule.parent?.type !== 'root') {
      return;
    }
    matches.push(rule);
  });
  return matches;
}

function declMap(
  selector: string,
  atRule?: { name: string; params: string },
): Map<string, string> {
  const map = new Map<string, string>();
  for (const rule of findRules(selector, atRule)) {
    rule.walkDecls((decl) => {
      if (decl.parent === rule) map.set(decl.prop, decl.value);
    });
  }
  return map;
}

let container: HTMLDivElement | null = null;
let root: Root | null = null;

function mount(element: ReactElement, language: 'en' | 'zh-CN' = 'en') {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(<I18nProvider language={language}>{element}</I18nProvider>);
  });
}

afterEach(() => {
  if (root) {
    act(() => root!.unmount());
    root = null;
  }
  container?.remove();
  container = null;
});

function makeTree(
  overrides: Partial<SessionTreeRenderOptions>,
): SessionTreeRenderOptions {
  return {
    depth: 0,
    childCount: 62,
    expanded: false,
    isLastChild: false,
    childStatus: null,
    onToggle: vi.fn(),
    ...overrides,
  };
}

describe('SessionTreeToggleButton multi-status rollup (S1–S3)', () => {
  const mixedCounts: SessionTreeChildStatusCounts = {
    total: 62,
    running: 5,
    approval: 1,
    input: 1,
    continuation: 0,
    error: 1,
    unread: 8,
    idle: 46,
  };

  it('keeps multi-status segments, urgency ranks, divider, total, and accessible label across collapsed and expanded states', () => {
    for (const expanded of [false, true]) {
      mount(
        <SessionTreeToggleButton
          tree={makeTree({
            expanded,
            childCount: 62,
            childStatus: 'approval',
            childStatusCount: 1,
            childStatusCounts: mixedCounts,
          })}
          className="toggle"
          dotClassName="dot"
        />,
      );

      const button = container!.querySelector<HTMLButtonElement>(
        '[data-web-shell-session-tree-count]',
      )!;
      expect(button.getAttribute('aria-expanded')).toBe(String(expanded));
      expect(button.getAttribute('data-child-status')).toBe('approval');
      expect(button.getAttribute('data-child-status-multi')).toBe('true');

      const segments = Array.from(
        button.querySelectorAll<HTMLElement>('[data-child-status-segment]'),
      ).map((el) => ({
        kind: el.getAttribute('data-child-status-segment'),
        count: el.getAttribute('data-child-status-count'),
        rank: el.getAttribute('data-child-status-rank'),
      }));
      expect(segments).toEqual([
        { kind: 'running', count: '5', rank: '3' },
        { kind: 'approval', count: '2', rank: '1' },
        { kind: 'error', count: '1', rank: '2' },
      ]);
      expect(
        button.querySelector('[data-web-shell-session-tree-divider]'),
      ).not.toBeNull();
      expect(button.querySelector('[data-child-total="62"]')?.textContent).toBe(
        '62',
      );
      expect(button.textContent).toBe('5 2 1 62');
      expect(button.getAttribute('aria-label')).toBe(
        '62 sub-sessions · Running: 5 · Waiting for approval: 1 · User input needed: 1 · Error: 1 · Finished: 8',
      );
      expect(button.getAttribute('title')).toBe(
        button.getAttribute('aria-label'),
      );

      act(() => root!.unmount());
      root = null;
      container?.remove();
      container = null;
    }
  });

  it('orders four concurrent statuses including continuation with ranks 1..4 and keeps continuation natural bidi direction', () => {
    mount(
      <SessionTreeToggleButton
        tree={makeTree({
          childCount: 12,
          childStatus: 'approval',
          childStatusCounts: {
            total: 12,
            running: 3,
            approval: 1,
            input: 0,
            continuation: 2,
            error: 1,
            unread: 0,
            idle: 5,
          },
        })}
        className="toggle"
        dotClassName="dot"
      />,
    );

    const button = container!.querySelector<HTMLButtonElement>(
      '[data-web-shell-session-tree-count]',
    )!;
    const segments = Array.from(
      button.querySelectorAll<HTMLElement>('[data-child-status-segment]'),
    ).map((el) => ({
      kind: el.getAttribute('data-child-status-segment'),
      rank: el.getAttribute('data-child-status-rank'),
      dir: el.getAttribute('dir'),
    }));
    expect(segments).toEqual([
      { kind: 'running', rank: '4', dir: 'ltr' },
      { kind: 'approval', rank: '1', dir: 'ltr' },
      { kind: 'error', rank: '3', dir: 'ltr' },
      { kind: 'continuation', rank: '2', dir: null },
    ]);
  });

  it('handles legacy childStatusCount: 0 without rendering 0 | N and preserves indicator on single-child edge cases', () => {
    mount(
      <>
        <SessionTreeToggleButton
          tree={makeTree({
            childCount: 5,
            childStatus: 'running',
            childStatusCount: 0,
          })}
          className="toggle"
          dotClassName="dot"
        />
        <SessionTreeToggleButton
          tree={makeTree({
            childCount: 1,
            childStatus: 'approval',
            childStatusCounts: {
              total: 2,
              running: 1,
              approval: 1,
              input: 0,
              continuation: 0,
              error: 0,
              unread: 0,
              idle: 0,
            },
          })}
          className="toggle"
          dotClassName="dot"
        />
      </>,
    );

    const buttons = container!.querySelectorAll<HTMLButtonElement>(
      '[data-web-shell-session-tree-count]',
    );
    const legacyZero = buttons[0]!;
    expect(legacyZero.textContent).toBe('5');
    expect(
      legacyZero.querySelector('[data-web-shell-session-tree-divider]'),
    ).toBeNull();
    expect(
      legacyZero.querySelector('[data-child-status-segment="running"]'),
    ).not.toBeNull();

    const singleMulti = buttons[1]!;
    expect(
      singleMulti.querySelector('[data-child-status-segment="approval"]'),
    ).not.toBeNull();
    expect(singleMulti.getAttribute('data-child-status-multi')).toBeNull();
    expect(singleMulti.getAttribute('aria-label')).toBe(
      '1 sub-session · Waiting for approval',
    );
    expect(singleMulti.textContent).toBe('1');
  });

  it('uses input tone when attention is question-only and falls back to unread only when no active status is present', () => {
    mount(
      <>
        <SessionTreeToggleButton
          tree={makeTree({
            childCount: 10,
            childStatus: 'input',
            childStatusCount: 2,
            childStatusCounts: {
              total: 10,
              running: 0,
              approval: 0,
              input: 2,
              continuation: 0,
              error: 0,
              unread: 3,
              idle: 5,
            },
          })}
          className="toggle"
          dotClassName="dot"
        />
        <SessionTreeToggleButton
          tree={makeTree({
            childCount: 10,
            childStatus: 'unread',
            childStatusCount: 3,
            childStatusCounts: {
              total: 10,
              running: 0,
              approval: 0,
              input: 0,
              continuation: 0,
              error: 0,
              unread: 3,
              idle: 7,
            },
          })}
          className="toggle"
          dotClassName="dot"
        />
      </>,
    );

    const buttons = container!.querySelectorAll<HTMLButtonElement>(
      '[data-web-shell-session-tree-count]',
    );
    expect(buttons).toHaveLength(2);

    const inputOnly = buttons[0]!;
    expect(inputOnly.getAttribute('data-child-status')).toBe('input');
    expect(inputOnly.getAttribute('data-child-status-multi')).toBeNull();
    expect(
      inputOnly.querySelector('[data-child-status-segment="input"]')
        ?.textContent,
    ).toBe('2');
    expect(
      inputOnly.querySelector('[data-child-status-segment="unread"]'),
    ).toBeNull();

    const unreadOnly = buttons[1]!;
    expect(unreadOnly.getAttribute('data-child-status')).toBe('unread');
    expect(
      unreadOnly.querySelector('[data-child-status-segment="unread"]')
        ?.textContent,
    ).toBe('3');
    expect(unreadOnly.textContent).toBe('3 10');
  });

  it('renders plain total with no status attributes when all children are idle and omits divider for a single child', () => {
    mount(
      <>
        <SessionTreeToggleButton
          tree={makeTree({
            expanded: true,
            childCount: 62,
            childStatus: null,
            childStatusCount: 0,
            childStatusCounts: {
              total: 62,
              running: 0,
              approval: 0,
              input: 0,
              continuation: 0,
              error: 0,
              unread: 0,
              idle: 62,
            },
          })}
          className="toggle"
          dotClassName="dot"
        />
        <SessionTreeToggleButton
          tree={makeTree({
            expanded: true,
            childCount: 1,
            childStatus: 'running',
            childStatusCount: 1,
            childStatusCounts: {
              total: 1,
              running: 1,
              approval: 0,
              input: 0,
              continuation: 0,
              error: 0,
              unread: 0,
              idle: 0,
            },
          })}
          className="toggle"
          dotClassName="dot"
        />
      </>,
    );

    const buttons = container!.querySelectorAll<HTMLButtonElement>(
      '[data-web-shell-session-tree-count]',
    );
    const idleBtn = buttons[0]!;
    expect(idleBtn.getAttribute('data-child-status')).toBeNull();
    expect(idleBtn.getAttribute('data-child-status-multi')).toBeNull();
    expect(idleBtn.querySelector('[data-child-status-segment]')).toBeNull();
    expect(
      idleBtn.querySelector('[data-web-shell-session-tree-divider]'),
    ).toBeNull();
    expect(idleBtn.textContent).toBe('62');
    expect(idleBtn.getAttribute('aria-label')).toBe('62 sub-sessions');

    const singleBtn = buttons[1]!;
    expect(singleBtn.getAttribute('data-child-status')).toBe('running');
    expect(
      singleBtn.querySelector('[data-web-shell-session-tree-divider]'),
    ).toBeNull();
    expect(singleBtn.textContent).toBe('1');
    expect(singleBtn.getAttribute('aria-label')).toBe(
      '1 sub-session · Running',
    );
  });

  it('localizes accessible multi-status labels in Simplified Chinese', async () => {
    await loadLanguage('zh-CN');
    mount(
      <SessionTreeToggleButton
        tree={makeTree({
          expanded: true,
          childCount: 62,
          childStatus: 'approval',
          childStatusCount: 1,
          childStatusCounts: mixedCounts,
        })}
        className="toggle"
        dotClassName="dot"
      />,
      'zh-CN',
    );

    const button = container!.querySelector<HTMLButtonElement>(
      '[data-web-shell-session-tree-count]',
    )!;
    expect(button.getAttribute('aria-label')).toBe(
      '62 个子会话 · 运行中: 5 · 等待批准: 1 · 需要用户输入: 1 · 出错: 1 · 刚完成: 8',
    );
  });

  it('classifies scheduled-task continuation child IDs accurately without double-counting errors or erasing idle children', () => {
    const goal = {
      status: 'complete',
      objective: 'done',
      updatedAt: '2026-01-01',
    } as const;
    const run: DaemonSessionSummary = {
      sessionId: 'run-1',
      workspaceCwd: '/w',
      sourceType: 'default',
      sourceId: 'scheduled_task_run:t1',
      parentSessionId: 'controller',
    };
    const childErrCont: DaemonSessionSummary = {
      sessionId: 'c-1',
      workspaceCwd: '/w',
      parentSessionId: 'run-1',
      hasTurnError: true,
      needsContinuation: true,
      goal,
    };
    const childIdle: DaemonSessionSummary = {
      sessionId: 'c-2',
      workspaceCwd: '/w',
      parentSessionId: 'run-1',
      goal,
    };

    const baseController = {
      buildRows: (
        sessions: readonly DaemonSessionSummary[],
        opts?: { continuationSessionIds?: ReadonlySet<string> },
      ) =>
        buildSessionTree(sessions, {
          continuationSessionIds: opts?.continuationSessionIds,
        }),
    } as unknown as SessionTreeControllers;

    const wrapped = withScheduledTaskRoots(
      baseController,
      new Map([['run-1', new Set(['c-1'])]]),
    );
    const rows = wrapped.buildRows([run, childErrCont, childIdle]);
    expect(rows[0]!.childStatus).toBe('continuation');
    expect(rows[0]!.completedChildGoals).toBeUndefined();
    expect(rows[0]!.childStatusCounts).toEqual({
      total: 2,
      running: 0,
      approval: 0,
      input: 0,
      continuation: 1,
      error: 0,
      unread: 0,
      idle: 1,
    });

    // Legacy scalar map clears completedChildGoals on promotion too.
    const scalarWrapped = withScheduledTaskRoots(
      baseController,
      new Map([['run-1', 1]]),
    );
    const scalarRows = scalarWrapped.buildRows([
      run,
      { ...childIdle, sessionId: 'g-1' },
      { ...childIdle, sessionId: 'g-2' },
    ]);
    expect(scalarRows[0]!.childStatus).toBe('continuation');
    expect(scalarRows[0]!.completedChildGoals).toBeUndefined();
  });
});

describe('WebShellSidebar multi-status rollup stylesheet contracts', () => {
  it('separates parent status from idle child counts with hover feedback and uses WCAG AA card/popover surfaces', () => {
    expect(
      declMap(
        ".compactTreeRow[data-has-tree-toggle='true'] > .sessionStatusSlot:not(:empty)",
      ).get('margin-inline-end'),
    ).toBe('6px');

    const idleFramed = declMap(
      ".compactTreeRow[data-has-tree-toggle='true']:has( > .sessionStatusSlot:not(:empty) ) .sessionTreeToggle:not([data-child-status])",
    );
    expect(idleFramed.get('border-color')).toBeDefined();
    expect(idleFramed.get('background')).toBeDefined();

    const idleFramedHover = declMap(
      ".compactTreeRow[data-has-tree-toggle='true']:has( > .sessionStatusSlot:not(:empty) ) .sessionTreeToggle:not([data-child-status]):hover",
    );
    expect(idleFramedHover.get('border-color')).toBeDefined();
    expect(idleFramedHover.get('background')).toBeDefined();

    const multiPill = declMap(
      ".sessionTreeToggle[data-child-status-multi='true']",
    );
    expect(multiPill.get('background')).toBe('var(--card, var(--background))');
    expect(
      declMap(".sessionTreeToggle[data-child-status-multi='true']:hover").get(
        'background',
      ),
    ).toBe('var(--popover, var(--card, var(--background)))');

    expect(declMap('.sessionDetailsChildStatusLabel').get('color')).toBe(
      'var(--popover-foreground, var(--foreground))',
    );
    expect(declMap('.sessionDetailsChildStatusCount').get('color')).toBe(
      'var(--popover-foreground, var(--foreground))',
    );
  });

  it('pins container queries, narrow/ultra-narrow display:none bodies, cascade order, and reduced-motion nesting', () => {
    const rowContainer = declMap(".sessionRow[data-has-tree-toggle='true']");
    expect(rowContainer.get('container-type')).toBe('inline-size');
    expect(rowContainer.get('container-name')).toBe('session-row');

    const prTreeContainer = declMap(
      ".sessionRow[data-has-tree-toggle='true']:has(> .compactPrMarkers)",
    );
    expect(prTreeContainer.get('container-name')).toBe(
      'compact-pr-row session-row',
    );
    // Compound container-name must follow the shorthand container rule in source order.
    const prBaseRule = findRules('.sessionRow:has(> .compactPrMarkers)')[0]!;
    const prTreeRule = findRules(
      ".sessionRow[data-has-tree-toggle='true']:has(> .compactPrMarkers)",
    )[0]!;
    expect(prTreeRule.source!.start!.offset).toBeGreaterThan(
      prBaseRule.source!.start!.offset,
    );

    const singleRunningRule = findRules(
      ".sessionTreeToggle[data-child-status='running']",
    )[0]!;
    const multiRule = findRules(
      ".sessionTreeToggle[data-child-status-multi='true']",
    )[0]!;
    expect(multiRule.source!.start!.offset).toBeGreaterThan(
      singleRunningRule.source!.start!.offset,
    );

    for (const rank of ['3', '4']) {
      expect(
        declMap(`.sessionTreeStatusSegment[data-child-status-rank='${rank}']`, {
          name: 'container',
          params: 'session-row (max-width: 255px)',
        }).get('display'),
      ).toBe('none');
      expect(
        declMap(
          `.sidebar.mobileOpen[data-narrow] .sessionTreeStatusSegment[data-child-status-rank='${rank}']`,
        ).get('display'),
      ).toBe('none');
    }
    for (const rank of ['2', '3', '4']) {
      expect(
        declMap(`.sessionTreeStatusSegment[data-child-status-rank='${rank}']`, {
          name: 'container',
          params: 'session-row (max-width: 215px)',
        }).get('display'),
      ).toBe('none');
      expect(
        declMap(
          `.sidebar[data-ultra-narrow] .sessionTreeStatusSegment[data-child-status-rank='${rank}']`,
        ).get('display'),
      ).toBe('none');
    }

    const reducedMotion = {
      name: 'media',
      params: '(prefers-reduced-motion: reduce)',
    };
    expect(
      declMap(
        ".sessionTreeStatusSegment[data-child-status-segment='running'] .sessionTreeCountBadgeDot svg",
        reducedMotion,
      ).get('animation'),
    ).toBe('none');
    expect(
      declMap(
        ".sessionDetailsChildStatusIcon[data-child-status-tone='running'] svg",
        reducedMotion,
      ).get('animation'),
    ).toBe('none');
  });
});
