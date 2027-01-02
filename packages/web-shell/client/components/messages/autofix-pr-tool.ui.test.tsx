// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import type { ACPToolCall } from '../../adapters/types';
import { I18nProvider, loadLanguage } from '../../i18n';
import { ToolGroup } from './ToolGroup';

vi.mock('../../WebShellContexts', async () => {
  const { createContext } = await import('react');
  return {
    TodoTimelineContext: createContext(new Map()),
    TodoDetailContext: createContext(new Map()),
  };
});

const cleanups: Array<() => void> = [];
function mount(node: ReactNode): HTMLDivElement {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const div = document.createElement('div');
  document.body.append(div);
  const root = createRoot(div);
  cleanups.push(() => {
    act(() => root.unmount());
    div.remove();
  });
  act(() => root.render(node));
  return div;
}
afterEach(() => {
  cleanups.splice(0).forEach((cleanup) => cleanup());
  vi.unstubAllGlobals();
});

const PREPARE_OUTPUT = JSON.stringify({
  worktreePath: '/repo/.qwen/tmp/autofix-pr-20820',
  branch: 'qwen-autofix/pr-20820',
  headSha: '46d5d9cc30d4fad2626f968fa5123f8395c7dfac',
  headRefName: 'feat/daemon-resource-headroom',
  baseRefName: 'main',
  pushTarget: 'https://github.com/wenshao/qwen-code.git',
  viewer: 'wenshao',
  prAuthor: 'wenshao',
  sessionId: 'session-1',
  host: 'github.com',
  preparedAt: '2026-12-16T04:07:42.685Z',
  authorCanPush: true,
  resolvedWorkspaceMode: 'worktree',
  autonomous: true,
  resumed: false,
  url: 'https://github.com/QwenLM/qwen-code/pull/20820',
});

const prepareTool: ACPToolCall = {
  callId: 'prepare-20820',
  toolName: 'autofix_pr',
  title:
    'AutofixPr: autofix-pr prepare 20820 --repo QwenLM/qwen-code --host github.com --auto-workspace --watch --autonomous',
  status: 'completed',
  args: {
    command: 'prepare',
    pr: 20820,
    repo: 'QwenLM/qwen-code',
    host: 'github.com',
    auto_workspace: true,
    watch: true,
    autonomous: true,
  },
  rawOutput: PREPARE_OUTPUT,
  content: [
    { type: 'content', content: { type: 'text', text: PREPARE_OUTPUT } },
  ],
  startTime: 1000,
  endTime: 1500,
};

const ROUND_BEGIN_OUTPUT = JSON.stringify({
  action: 'fix',
  pr: 20820,
  repo: 'QwenLM/qwen-code',
  host: 'github.com',
  url: 'https://github.com/QwenLM/qwen-code/pull/20820',
  title: 'feat(serve,web-shell): surface daemon resource headroom',
  isDraft: false,
  headSha: '46d5d9cc30d4fad2626f968fa5123f8395c7dfac',
  roundId: '51071069-b3d0-40c0-bda4-37469d1d6171',
  snapshotPath: '/repo/.qwen/tmp/autofix-pr-20820-snapshot.json',
  eventCount: 13,
  eventTypes: ['ci_pending', 'issue_comment'],
  events: [{ type: 'ci_pending', checks: ['verify'] }],
  ciLogs: {},
  synced: true,
  moved: false,
  watch: { every: 2, task: 'c2716426818c' },
});

const roundBeginTool: ACPToolCall = {
  callId: 'round-20820',
  toolName: 'autofix_pr',
  status: 'completed',
  args: { command: 'round-begin', pr: 20820, task: 'c2716426818c' },
  rawOutput: ROUND_BEGIN_OUTPUT,
  startTime: 2000,
  endTime: 2600,
};

const REFUSAL =
  'autofix-pr round-finish refused: {"refused":"failed","next":"needs_human","message":"Command failed: gh pr view 20820 -R QwenLM/qwen-code --json state\\nGraphQL: API rate limit already exceeded for user ID 1166785."}\nGraphQL: API rate limit already exceeded for user ID 1166785.\n    at genericNodeError (node:internal/errors:999:15)';

function renderWithLanguage(
  language: 'en' | 'zh-CN' | 'zh-TW' | 'ru' | 'ar',
  tools: ACPToolCall[],
  pendingApproval?: Parameters<typeof ToolGroup>[0]['pendingApproval'],
): HTMLDivElement {
  return mount(
    <I18nProvider language={language}>
      <ToolGroup tools={tools} pendingApproval={pendingApproval} />
    </I18nProvider>,
  );
}

it('summarizes a live ACP prepare call compactly and keeps raw args/output collapsed behind expansion', () => {
  const container = renderWithLanguage('en', [prepareTool]);
  const summary = container.querySelector('button')!;
  expect(summary.getAttribute('aria-expanded')).toBe('false');
  expect(summary.textContent).toContain('AutofixPr');
  expect(summary.textContent).toContain('Prepare PR #20820');
  expect(summary.textContent).toContain('prepared · worktree · autonomous');
  expect(summary.textContent).not.toContain('--repo');
  expect(summary.textContent).not.toContain('--auto-workspace');
  expect(summary.textContent).not.toContain('qwen-autofix/pr-20820');
  expect(summary.textContent).not.toContain('resolvedWorkspaceMode');
  expect(container.textContent).not.toContain('resolvedWorkspaceMode');
  expect(container.textContent).not.toContain('qwen-autofix/pr-20820');

  act(() => summary.click());
  expect(summary.getAttribute('aria-expanded')).toBe('true');
  const expanded = container.textContent ?? '';
  expect(expanded).toContain('resolvedWorkspaceMode');
  expect(expanded).toContain('qwen-autofix/pr-20820');
  expect(expanded).toContain('QwenLM/qwen-code');
});

it('renders compact row summaries in a multi-tool group and expands rows into raw details', () => {
  const container = renderWithLanguage('en', [prepareTool, roundBeginTool]);
  const groupButton = container.querySelector('button')!;
  act(() => groupButton.click());

  const roundRow = container.querySelector(
    '[data-transcript-tool-call-id="round-20820"]',
  );
  expect(roundRow).not.toBeNull();
  expect(roundRow?.textContent).toContain('Round check PR #20820');
  expect(roundRow?.textContent).toContain('needs fix · 13 events');
  expect(roundRow?.textContent).not.toContain('snapshotPath');
  expect(roundRow?.textContent).not.toContain('roundId');
  expect(roundRow?.textContent).not.toContain('ci_pending');

  const prepareRow = container.querySelector(
    '[data-transcript-tool-call-id="prepare-20820"]',
  );
  expect(prepareRow?.textContent).toContain('Prepare PR #20820');
  expect(prepareRow?.textContent).toContain('prepared · worktree · autonomous');
  expect(prepareRow?.textContent).not.toContain('resolvedWorkspaceMode');

  const rowButton = roundRow?.querySelector('[role="button"]');
  expect(rowButton).not.toBeNull();
  act(() => (rowButton as HTMLElement).click());
  expect(roundRow?.textContent).toContain('snapshotPath');
  expect(roundRow?.textContent).toContain('ci_pending');
  expect(roundRow?.textContent).toContain('round-begin');
});

it('keeps a failed call error visible in the compact summary and raw details on expansion', () => {
  const failed: ACPToolCall = {
    callId: 'finish-failed',
    toolName: 'autofix_pr',
    status: 'failed',
    args: { command: 'round-finish', pr: 20820, skip_push: true },
    rawOutput: REFUSAL,
    content: [{ type: 'content', content: { type: 'text', text: REFUSAL } }],
  };
  const container = renderWithLanguage('en', [failed]);
  const summary = container.querySelector('button')!;
  expect(summary.textContent).toContain('Finish round PR #20820');
  expect(summary.textContent).toContain('refused (failed)');
  expect(summary.textContent).toContain(
    'Command failed: gh pr view 20820 -R QwenLM/qwen-code --json state',
  );
  expect(summary.textContent).not.toContain('genericNodeError');

  act(() => summary.click());
  expect(container.textContent).toContain('autofix-pr round-finish refused:');
  expect(container.textContent).toContain('genericNodeError');
});

it('shows a cancelled call as cancelled even when its output looks completed', () => {
  const cancelled: ACPToolCall = {
    ...roundBeginTool,
    callId: 'round-cancelled',
    wasCancelled: true,
  };
  const container = renderWithLanguage('en', [cancelled]);
  const summary = container.querySelector('button')!;
  expect(summary.textContent).toContain('Round check PR #20820');
  expect(summary.textContent).toContain('cancelled');
  expect(summary.textContent).not.toContain('needs fix');
  expect(summary.textContent).not.toContain('13 events');
});

it('does not obscure a pending approval row or claim a completed result while pending', () => {
  const pending: ACPToolCall = {
    ...prepareTool,
    callId: 'prepare-pending',
    status: 'pending',
  };
  const container = renderWithLanguage('en', [pending], {
    id: 'permission-1',
    toolCallId: 'prepare-pending',
    content: [],
    options: [],
  });
  const row = container.querySelector(
    '[data-transcript-tool-call-id="prepare-pending"]',
  );
  expect(row).not.toBeNull();
  expect(row?.textContent).toContain('Prepare PR #20820');
  expect(row?.textContent).not.toContain('prepared · worktree');
  expect(row?.textContent).toContain('AutofixPr');
});

it('uses the dedicated five-language copy in the rendered tool row', async () => {
  await loadLanguage('zh-CN');
  const container = renderWithLanguage('zh-CN', [roundBeginTool]);
  const summary = container.querySelector('button')!;
  expect(summary.textContent).toContain('轮次检查 PR #20820');
  expect(summary.textContent).toContain('需要修复 · 13 个事件');
  expect(summary.textContent).toContain('PR 自动修复');
});

it('falls back to the generic description and raw summary for unknown input', () => {
  const unknown: ACPToolCall = {
    callId: 'mystery',
    toolName: 'autofix_pr',
    status: 'completed',
    args: { command: 'mystery', pr: 7 },
    rawOutput: 'raw first line\nsecond line',
  };
  const container = renderWithLanguage('en', [unknown]);
  const summary = container.querySelector('button')!;
  expect(summary.textContent).toContain('AutofixPr');
  expect(summary.textContent).toContain('mystery');
  expect(summary.textContent).not.toContain('PR #7');
  expect(summary.textContent).not.toContain('raw first line');

  const malformed: ACPToolCall = {
    callId: 'malformed',
    toolName: 'autofix_pr',
    status: 'completed',
    args: { command: 'prepare', pr: 7 },
    rawOutput: 'raw first line\nsecond line',
  };
  const multi = renderWithLanguage('en', [malformed, roundBeginTool]);
  act(() => multi.querySelector('button')!.click());
  const row = multi.querySelector('[data-transcript-tool-call-id="malformed"]');
  expect(row?.textContent).toContain('Prepare PR #7');
  expect(row?.textContent).toContain('raw first line');
});
