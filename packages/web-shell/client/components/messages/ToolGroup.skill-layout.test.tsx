// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import { act, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import type { ACPToolCall } from '../../adapters/types';
import { WebShellCustomizationProvider } from '../../customization';
import { I18nProvider } from '../../i18n';
import { ToolDetailsContext } from './tools/ToolDetailsContext';

vi.mock('../../WebShellContexts', async () => {
  const { createContext } = await import('react');
  return {
    TodoTimelineContext: createContext(new Map()),
    TodoDetailContext: createContext(new Map()),
  };
});

const { ToolGroup, ToolLine } = await import('./ToolGroup');

function renderSkill(node: ReactNode, check: (container: HTMLElement) => void) {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const container = document.createElement('div');
  const root = createRoot(container);
  try {
    act(() => root.render(<I18nProvider language="en">{node}</I18nProvider>));
    check(container);
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
}

const skill = (overrides: Partial<ACPToolCall> = {}): ACPToolCall => ({
  callId: 'skill-call',
  toolName: 'skill',
  status: 'completed',
  args: { skill: 'review' },
  ...overrides,
});

it('shows the failure indicator for a failed single Skill summary only', () => {
  for (const status of ['pending', 'in_progress'] as const) {
    renderSkill(<ToolGroup tools={[skill({ status })]} />, (container) => {
      expect(
        container.querySelector('[role="img"][aria-label="Failed"]'),
      ).toBeNull();
      expect(container.querySelector('button')?.className).toContain(
        'skillLine',
      );
    });
  }
  renderSkill(
    <ToolGroup
      tools={[skill({ status: 'failed', args: { skill: 'lint' } })]}
    />,
    (container) => {
      const toggle = container.querySelector<HTMLButtonElement>(
        'button[aria-expanded="false"]',
      );
      expect(toggle).not.toBeNull();
      expect(toggle?.disabled).toBe(false);
      expect(
        toggle?.querySelector('[role="img"][aria-label="Failed"]'),
      ).not.toBeNull();
      act(() => toggle?.click());
      expect(container.textContent).toContain('ResultFailed');
    },
  );
  renderSkill(
    <ToolGroup
      tools={[
        skill({
          status: 'failed',
          wasCancelled: true,
          args: { skill: 'lint' },
        }),
      ]}
    />,
    (container) => {
      expect(
        container.querySelector('[role="img"][aria-label="Failed"]'),
      ).toBeNull();
    },
  );
});

it('applies skillLine to collapsed rows without rendering line output', () => {
  renderSkill(
    <ToolGroup
      tools={[
        skill({ callId: 'a', rawOutput: 'Review changes' }),
        skill({ callId: 'b', rawOutput: 'Second summary' }),
      ]}
    />,
    (container) => {
      const toggle = container.querySelector('button[aria-expanded]');
      expect(toggle).not.toBeNull();
      act(() => (toggle as HTMLElement).click());
      const rows = Array.from(
        container.querySelectorAll('[data-transcript-tool-call-id]'),
      );
      expect(rows).toHaveLength(2);
      for (const row of rows) {
        expect(row.className).toContain('skillLine');
        expect(row.querySelector('[role="button"]')).not.toBeNull();
      }
      expect(container.querySelectorAll('pre')).toHaveLength(0);
      expect(container.querySelector('[class*="lineOutput"]')).toBeNull();
    },
  );
});

it('moves the Skill summary into the open details without repeating values', () => {
  const tool = skill({ rawOutput: 'Review changes' });
  for (const node of [
    <ToolGroup key="group" tools={[tool]} />,
    <ToolLine key="line" tool={tool} />,
  ]) {
    renderSkill(node, (container) => {
      const header = container.querySelector<HTMLElement>(
        '[aria-expanded="false"]',
      )!;
      expect(header.textContent).toContain('review · Review changes');
      act(() => header.click());
      expect(header.textContent).not.toContain('Review changes');
      expect(container.textContent?.match(/Review changes/g)).toHaveLength(1);
      expect(container.querySelectorAll('section')).toHaveLength(2);
      act(() => header.click());
      expect(header.textContent).toContain('review · Review changes');
    });
  }
});

it('keeps pending and cancelled short Skills expandable', () => {
  for (const overrides of [
    { status: 'pending' as const },
    { status: 'failed' as const, wasCancelled: true },
  ]) {
    renderSkill(<ToolGroup tools={[skill(overrides)]} />, (container) => {
      const toggle = container.querySelector<HTMLButtonElement>(
        'button[aria-expanded="false"]',
      );
      expect(toggle).not.toBeNull();
      expect(toggle?.disabled).toBe(false);
    });
  }
});

it('keeps a short Skill with a details loader expandable', () => {
  renderSkill(
    <ToolDetailsContext.Provider value={async () => ({})}>
      <ToolGroup
        tools={[skill({ args: { skill: 'review' }, rawOutput: undefined })]}
      />
    </ToolDetailsContext.Provider>,
    (container) => {
      const toggle = container.querySelector<HTMLButtonElement>(
        'button[aria-expanded="false"]',
      );
      expect(toggle).not.toBeNull();
      expect(toggle?.disabled).toBe(false);
    },
  );
});

it('keeps grouped thoughts and host headers expandable', () => {
  renderSkill(
    <ToolGroup
      tools={[skill({ args: { skill: 'review' } })]}
      thoughts={[{ id: 'thought', content: 'Thought text' }]}
    />,
    (container) => {
      const toggle = container.querySelector<HTMLButtonElement>(
        'button[aria-expanded="false"]',
      );
      expect(toggle?.disabled).toBe(false);
      act(() => toggle?.click());
      const thoughtToggle = container.querySelector<HTMLButtonElement>(
        '[data-testid="compact-thinking-summary"]',
      );
      act(() => thoughtToggle?.click());
      expect(container.textContent).toContain('Thought text');
    },
  );
  renderSkill(
    <WebShellCustomizationProvider
      value={{ renderToolHeaderExtra: () => <span>Host header</span> }}
    >
      <ToolGroup tools={[skill({ args: { skill: 'review' } })]} />
    </WebShellCustomizationProvider>,
    (container) => {
      const toggle = container.querySelector<HTMLButtonElement>(
        'button[aria-expanded="false"]',
      );
      expect(toggle).not.toBeNull();
      expect(toggle?.disabled).toBe(false);
      expect(container.textContent).toContain('Host header');
    },
  );
});

it('pins Skill layout and coarse-pointer CSS rules in gating tests', () => {
  const css = readFileSync(
    './client/components/messages/tools/ToolChrome.module.css',
    'utf8',
  );
  expect(css).toMatch(/\.skillLine \.payloadSection \{[\s\S]*?display: grid;/);
  expect(css).toMatch(/white-space: normal;[\s\S]*?overflow-wrap: anywhere;/);
  expect(css).toMatch(
    /@media \(any-pointer: coarse\) \{[\s\S]*?\.skillLine\.chatSummary\[aria-expanded\],[\s\S]*?\.skillLine \.lineExpandable \{[\s\S]*?min-height: 44px;/,
  );
});

it('keeps an explicitly opened Skill row open when it completes inline', () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const container = document.createElement('div');
  const root = createRoot(container);
  const running = skill({
    status: 'in_progress',
    args: { skill: 'review' },
    rawOutput: undefined,
  });
  const completed = skill({
    status: 'completed',
    args: { skill: 'review' },
    rawOutput: undefined,
  });
  try {
    const renderLine = (tool: ACPToolCall) =>
      act(() =>
        root.render(
          <I18nProvider language="en">
            <ToolLine tool={tool} summaryOnly />
          </I18nProvider>,
        ),
      );
    renderLine(running);
    const toggle = container.querySelector<HTMLElement>(
      '[aria-expanded="false"]',
    );
    expect(toggle).not.toBeNull();
    act(() => toggle?.click());
    expect(container.querySelector('[aria-expanded="true"]')).not.toBeNull();
    renderLine(completed);
    expect(container.querySelector('[aria-expanded="true"]')).not.toBeNull();
    expect(container.textContent).toContain('Arguments');
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});

it('keeps empty completed Skill records expandable with a Result fallback', () => {
  renderSkill(
    <ToolGroup tools={[skill({ args: undefined, rawOutput: undefined })]} />,
    (container) => {
      const toggle = container.querySelector<HTMLButtonElement>(
        'button[aria-expanded="false"]',
      );
      expect(toggle).not.toBeNull();
      expect(toggle?.disabled).toBe(false);
      act(() => toggle?.click());
      expect(container.textContent).toContain('Result');
      expect(container.textContent).toContain('—');
    },
  );
});

it('keeps a managed Skill result expandable in a single-tool group', () => {
  const managed = {
    id: 'managed-1',
    session_id: 'session-1',
    turn_id: 'turn-1',
    item_id: 'item-1',
    projection_revision: 1,
    execution_status: 'success',
    capture_status: 'partial',
    delivery_status: 'blocked',
    capture_scope: 'tool_native',
    upstream_truncated: false,
    artifacts: [],
  } as NonNullable<ACPToolCall['toolResult']>;
  renderSkill(
    <ToolGroup
      tools={[skill({ toolResult: managed })]}
      onToolResultOpen={() => {}}
    />,
    (container) => {
      const toggle = container.querySelector<HTMLButtonElement>(
        'button[aria-expanded="false"]',
      );
      expect(toggle?.disabled).toBe(false);
      act(() => toggle?.click());
      const summary = container.querySelector(
        '[data-managed-tool-result="managed-1"]',
      );
      expect(summary).not.toBeNull();
      expect(summary?.textContent).toContain('View output');
    },
  );
});

it('keeps a managed Skill result expandable as a row in a group', () => {
  const managed = {
    id: 'managed-2',
    session_id: 'session-1',
    turn_id: 'turn-1',
    item_id: 'item-2',
    projection_revision: 1,
    execution_status: 'success',
    capture_status: 'complete',
    delivery_status: 'committed',
    capture_scope: 'tool_native',
    upstream_truncated: false,
    artifacts: [],
  } as NonNullable<ACPToolCall['toolResult']>;
  renderSkill(
    <ToolLine
      tool={skill({ toolResult: managed })}
      summaryOnly
      onToolResultOpen={() => {}}
    />,
    (container) => {
      const toggle = container.querySelector<HTMLButtonElement>(
        '[aria-expanded="false"]',
      );
      expect(toggle).not.toBeNull();
      expect(toggle?.getAttribute('aria-disabled')).toBeNull();
      act(() => toggle?.click());
      const summary = container.querySelector(
        '[data-managed-tool-result="managed-2"]',
      );
      expect(summary).not.toBeNull();
      expect(summary?.textContent).toContain('View output');
    },
  );
});

it('keeps short results inline but allows longer values to expand', () => {
  renderSkill(
    <ToolLine
      tool={skill({
        args: { query: 'private' },
        rawOutput: 'Queried 1 skill(s)',
      })}
    />,
    (container) => {
      expect(container.textContent).toContain('Queried 1 skill(s)');
      expect(container.querySelector('[aria-expanded]')).toBeNull();
    },
  );
  renderSkill(
    <ToolLine tool={skill({ args: { skill: 'review'.repeat(10) } })} />,
    (container) => {
      expect(container.querySelector('[aria-expanded="false"]')).not.toBeNull();
    },
  );
});

it('renders argument-only and empty Skill cards with only visible sections', () => {
  renderSkill(<ToolLine tool={skill()} forceExpanded />, (container) => {
    expect(
      Array.from(
        container.querySelectorAll('section'),
        (section) => section.textContent,
      ),
    ).toEqual(['Argumentsreview']);
    expect(container.querySelector('[class*="expandedCardHeader"]')).toBeNull();
  });
  renderSkill(
    <ToolLine
      tool={skill({ args: undefined, rawOutput: undefined })}
      forceExpanded
    />,
    (container) => {
      const sections = Array.from(container.querySelectorAll('section'));
      expect(sections).toHaveLength(1);
      expect(sections[0]?.textContent).toContain('Result');
      expect(sections[0]?.textContent).toContain('—');
    },
  );
});

it.each([
  ['pending', false, 'Waiting for output…'],
  ['failed', false, 'Failed'],
  ['in_progress', true, 'Cancelled'],
])(
  'keeps a single feedback section for empty %s/cancelled Skill',
  (status, cancelled, feedback) => {
    renderSkill(
      <ToolLine
        tool={skill({
          status,
          wasCancelled: cancelled,
          args: undefined,
          rawOutput: 'private output',
        })}
        forceExpanded
      />,
      (container) => {
        const sections = Array.from(container.querySelectorAll('section'));
        expect(sections).toHaveLength(1);
        expect(sections[0]?.textContent).toBe(`Result${feedback}`);
      },
    );
  },
);
