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
import { I18nProvider } from '../../i18n';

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
      expect(
        container.querySelector(
          'button:disabled [role="img"][aria-label="Failed"]',
        ),
      ).not.toBeNull();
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
  ['failed', false, '—'],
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
