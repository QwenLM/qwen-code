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
import { normalizeDaemonEvent } from '@qwen-code/sdk-protocol/ui/normalizer';
import {
  createDaemonTranscriptState,
  reduceDaemonTranscriptEvents,
} from '@qwen-code/sdk-protocol/ui/transcript';
import { daemonToolBlockToToolCall } from '../../adapters/transcriptToMessages';
import { getTranslator, I18nProvider, loadLanguage } from '../../i18n';
import { TranscriptRenderModeProvider } from '../../transcriptRenderMode';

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
  ['ja', 'スキル検索', 'スキル'],
  ['ru', 'Поиск навыков', 'Навык'],
  ['ar', 'استعلام عن المهارات', 'مهارة'],
  ['zh-TW', '查詢技能', '檢視技能'],
] as const)('localizes Skill labels in %s', async (language, label, name) => {
  await loadLanguage(language);
  const translate = getTranslator(language);
  expect(formatSingleToolSummary(query, translate)).toBe(label);
  expect(
    formatSingleToolSummary({ ...query, status: 'failed' }, translate),
  ).toBe(`${name} · ${translate('tool.status.failed')}`);
});

it.each([true, false])(
  'projects ACP cancellation without a failure icon (safe=%s)',
  (safe) => {
    const events = normalizeDaemonEvent({
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'call',
          status: 'failed',
          _meta: { toolName: 'skill', wasCancelled: true },
          rawOutput: 'private error',
        },
      },
    });
    const [block] = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState(),
      events,
    ).blocks;
    if (block?.kind !== 'tool') throw new Error('Expected a tool block');
    const tool = daemonToolBlockToToolCall(block, safe);
    expect(formatSingleToolSummary(tool, t)).toBe('Skill · Cancelled');
    const row = renderMarkup(
      <I18nProvider language="en">
        <ToolLine tool={tool} forceExpanded />
      </I18nProvider>,
    );
    expect(row).toContain('Skill · Cancelled');
    expect(row).not.toMatch(/iconError|Failed|private/);
  },
);

it('labels explicit queries in summaries, rows and documents', () => {
  expect(
    formatSingleToolSummary(
      { ...query, args: { query: 'review', args: '' } },
      t,
    ),
  ).toBe('Skill query');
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
