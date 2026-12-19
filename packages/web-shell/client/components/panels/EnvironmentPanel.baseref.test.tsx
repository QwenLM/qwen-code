// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { EnvironmentPanel } from './EnvironmentPanel';

const captured = vi.hoisted(() => ({
  props: undefined as Record<string, unknown> | undefined,
}));

vi.mock('../BranchPickerPopover', async () => {
  const React = await import('react');
  return {
    BranchPickerPopover: (props: Record<string, unknown>) => {
      captured.props = props;
      return React.createElement(
        'div',
        { 'data-testid': 'branch-picker' },
        props.children as ReactNode,
      );
    },
  };
});

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let container: HTMLDivElement | null = null;
let root: Root | null = null;

beforeEach(() => {
  captured.props = undefined;
});

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  container = null;
  root = null;
});

function mount(
  props: Partial<Parameters<typeof EnvironmentPanel>[0]> = {},
): HTMLDivElement {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(
      <I18nProvider language="en">
        <EnvironmentPanel
          workspaceCwd="/work/qwen-code"
          gitWorkspaceCwd="/work/qwen-code"
          branch="feat/context-panels"
          tasks={[]}
          onOpenGitDiff={vi.fn()}
          onOpenAgent={vi.fn()}
          onOpenTask={vi.fn()}
          {...props}
        />
      </I18nProvider>,
    );
  });
  return container;
}

describe('EnvironmentPanel BranchPickerPopover worktree action props', () => {
  it('forwards onCreateWorktreeBranch and onHandoff to BranchPickerPopover', () => {
    const onCreateWorktreeBranch = vi.fn(async () => {});
    const onHandoff = vi.fn(async () => {});
    mount({ onCreateWorktreeBranch, onHandoff });

    expect(captured.props).toBeDefined();
    expect(captured.props!['onCreateWorktreeBranch']).toBe(
      onCreateWorktreeBranch,
    );
    expect(captured.props!['onHandoff']).toBe(onHandoff);
  });

  it('leaves the worktree actions undefined when the panel does not receive them', () => {
    mount();

    expect(captured.props).toBeDefined();
    expect(captured.props!['onCreateWorktreeBranch']).toBeUndefined();
    expect(captured.props!['onHandoff']).toBeUndefined();
  });
});
