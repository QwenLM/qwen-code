// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import type { ACPToolCall } from '../../adapters/types';
import { getTranslator, I18nProvider } from '../../i18n';
import { TranscriptRenderModeProvider } from '../../transcriptRenderMode';
import { SkillRecoveryContext } from './SkillFailure';

vi.mock('../../WebShellContexts', async () => {
  const { createContext } = await import('react');
  return {
    TodoTimelineContext: createContext(new Map()),
    TodoDetailContext: createContext(new Map()),
  };
});

const { ToolLine, ToolGroup, formatSingleToolSummary } = await import(
  './ToolGroup'
);
function renderMarkup(node: ReactNode) {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const container = document.createElement('div');
  const root = createRoot(container);
  try {
    act(() => root.render(node));
    return container.innerHTML;
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
}

const t = getTranslator('en');
const query: ACPToolCall = {
  callId: 'skill-1',
  toolName: 'skill',
  status: 'completed',
  args: { query: 'private' },
};

it.each([
  { query: '   ' },
  { query: 1 },
  { query: 'review', skill: 'review' },
  { query: 'review', args: 'private' },
  {},
])('does not infer a Skill operation from ambiguous input %j', (args) => {
  const call = {
    ...query,
    args,
    title: 'Delegated to command: review',
    rawOutput: 'Already loaded',
  };
  expect(formatSingleToolSummary(call, t)).toBe(
    `Skill ${'skill' in args ? 'review · ' : ''}Already loaded`,
  );
});

it.each([
  ['loaded', 'Loaded'],
  ['reused', 'Reused'],
  ['command', 'Delegated to command'],
] as const)('uses the recorded %s outcome only on success', (kind, label) => {
  const tool: ACPToolCall = {
    ...query,
    args: { skill: 'probe', args: 'private' },
    skillActivation: {
      kind,
      trigger: 'auto',
      ...(kind !== 'command' && { source: 'project', warning: 'mcp' }),
    },
  };
  const expected = `Skill · ${label} · Auto${kind === 'command' ? '' : ' · Project · MCP unavailable'}`;
  expect(formatSingleToolSummary(tool, t)).toContain(expected);
  expect(
    renderMarkup(
      <I18nProvider language="en">
        <ToolLine tool={tool} />
      </I18nProvider>,
    ),
  ).toContain(expected);
  expect(
    formatSingleToolSummary({ ...tool, status: 'failed' }, t),
  ).not.toContain(label);
});

it('labels explicit queries in summaries, rows and documents', () => {
  expect(formatSingleToolSummary(query, t)).toBe('Skill query');
  expect(
    renderMarkup(
      <I18nProvider language="zh-CN">
        <ToolLine tool={query} />
      </I18nProvider>,
    ),
  ).toContain('查询技能');
  expect(
    renderMarkup(
      <I18nProvider language="en">
        <TranscriptRenderModeProvider value="document">
          <ToolGroup tools={[query]} />
        </TranscriptRenderModeProvider>
      </I18nProvider>,
    ),
  ).toContain('Skill query');
});

it('prefers cancellation and failure over query without printing errors', () => {
  const call: ACPToolCall = {
    ...query,
    status: 'failed',
    rawOutput: 'private error',
  };
  expect(formatSingleToolSummary(call, t)).toBe('Skill · Failed');
  const row = renderMarkup(
    <I18nProvider language="en">
      <ToolLine tool={{ ...call, wasCancelled: true }} forceExpanded />
    </I18nProvider>,
  );
  expect(row).toContain('Skill · Cancelled');
  expect(row).not.toMatch(/private|Failed|Skill query/);
});

it.each([
  [{ query: ' ' }, 'non-empty search term'],
  [{ query: 'private', skill: 'probe' }, 'Search cannot include'],
  [{ query: 'private', args: 'private' }, 'Search cannot include'],
  [{ skill: 1 }, 'non-empty skill name'],
  [{ skill: 'probe', args: ['private'] }, 'arguments must be text'],
])(
  'shows only proven input issues for %j without recovery in history',
  (args, label) => {
    const row = renderMarkup(
      <I18nProvider language="en">
        <ToolLine tool={{ ...query, status: 'failed', args }} />
      </I18nProvider>,
    );
    expect(row).toContain(label);
    expect(row).not.toMatch(/private|Edit invocation|Manage skills/);
  },
);

it('does not infer causes from output or reuse unsafe names', () => {
  const failed: ACPToolCall = {
    ...query,
    status: 'failed',
    title: 'disabled',
    rawOutput: 'not found',
    args: { skill: 'sk-private', args: 'private' },
  };
  const render = (tool: ACPToolCall, document = false) =>
    renderMarkup(
      <I18nProvider language="en">
        <SkillRecoveryContext.Provider
          value={{
            isLive: () => true,
            canEdit: () => true,
            edit: vi.fn(),
            manage: vi.fn(),
          }}
        >
          <TranscriptRenderModeProvider
            value={document ? 'document' : 'interactive'}
          >
            <ToolLine tool={tool} />
          </TranscriptRenderModeProvider>
        </SkillRecoveryContext.Provider>
      </I18nProvider>,
    );
  expect(render(failed)).toContain('Manage skills');
  expect(render(failed)).not.toMatch(
    /not found|private|Edit invocation|is disabled/,
  );
  expect(render(failed, true)).not.toContain('Manage skills');
  expect(render({ ...failed, wasCancelled: true })).not.toContain(
    'Manage skills',
  );
  expect(render({ ...failed, parentToolCallId: 'parent' })).not.toContain(
    'Manage skills',
  );
  expect(render(query)).not.toContain('Manage skills');
});
