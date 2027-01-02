/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { I18nProvider } from '../../i18n';
import { TranscriptRenderModeProvider } from '../../transcriptRenderMode';
import { SystemMessage } from './SystemMessage';

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const mounted: Array<{ root: Root; container: HTMLElement }> = [];

afterEach(() => {
  for (const { root, container } of mounted.splice(0)) {
    act(() => root.unmount());
    container.remove();
  }
});

function render(node: ReactNode, language: 'en' | 'zh-CN' = 'en'): HTMLElement {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => {
    root.render(<I18nProvider language={language}>{node}</I18nProvider>);
  });
  mounted.push({ root, container });
  return container;
}

describe('SystemMessage — timeline dividers', () => {
  it('keeps channel provenance and disambiguates changes between identical model names', () => {
    const change = (name: string) =>
      render(
        <SystemMessage
          variant="info"
          source="model_change"
          content=""
          data={{
            modelId: 'b',
            modelLabel: `[B] ${name}`,
            previousModelId: 'a',
            previousModelLabel: '[A] Alpha',
          }}
        />,
      );
    const different = change('Beta');
    expect(different.textContent).toBe('Model · Alpha → Beta');
    expect(different.querySelector('[title]')?.getAttribute('title')).toBe(
      'Model · [A] Alpha → [B] Beta',
    );
    const toggle = different.querySelector('button')!;
    expect(toggle.getAttribute('aria-label')).toBeNull();
    expect(toggle.textContent).toBe('Model · Alpha → Beta');
    expect(toggle.getAttribute('aria-description')).toBe(
      'Model · [A] Alpha → [B] Beta',
    );
    act(() => toggle.click());
    expect(different.textContent).toBe('Model · [A] Alpha → [B] Beta');
    expect(toggle.getAttribute('aria-description')).toBeNull();
    act(() => toggle.click());
    expect(different.textContent).toBe('Model · Alpha → Beta');
    expect(toggle.getAttribute('aria-description')).toBe(
      'Model · [A] Alpha → [B] Beta',
    );
    expect(change('Alpha').textContent).toBe('Model · [A] Alpha → [B] Alpha');

    const sameRoute = render(
      <SystemMessage
        variant="info"
        source="model_change"
        content=""
        data={{
          modelId: 'a',
          modelLabel: '[A] Alpha',
          previousModelId: 'a',
          previousModelLabel: '[A] Alpha',
        }}
      />,
    );
    expect(sameRoute.textContent).toBe('Model · Alpha');
    expect(sameRoute.querySelector('[title]')?.getAttribute('title')).toBe(
      'Model · [A] Alpha',
    );

    const readonlyDoc = render(
      <TranscriptRenderModeProvider value="document">
        <SystemMessage
          variant="info"
          source="model_change"
          content=""
          data={{
            modelId: 'b',
            modelLabel: '[B] Beta',
            previousModelId: 'a',
            previousModelLabel: '[A] Alpha',
          }}
        />
      </TranscriptRenderModeProvider>,
    );
    expect(readonlyDoc.textContent).toBe('Model · [A] Alpha → [B] Beta');
    expect(readonlyDoc.querySelector('svg')).toBeNull();
    expect(readonlyDoc.querySelector('button')).toBeNull();
    expect(readonlyDoc.querySelector('[data-has-icon]')).toBeNull();
  });

  it('renders a compaction event with compact tokens and exact tooltip', () => {
    const container = render(
      <SystemMessage
        variant="info"
        source="context_compression"
        content="Context compressed (128000 -> 32000)."
        data={{
          phase: 'done',
          originalTokenCount: 128_000,
          newTokenCount: 32_000,
          originalTokenCountIsEstimated: false,
          newTokenCountIsEstimated: false,
        }}
      />,
      'en',
    );
    const divider = container.querySelector(
      '[data-timeline-divider="compaction"]',
    );
    expect(divider).not.toBeNull();
    expect(divider?.getAttribute('role')).toBe('status');
    expect(divider?.getAttribute('data-pending')).toBeNull();
    expect(divider?.textContent).toBe('Context compacted · 128k → 32k tokens');
    expect(container.querySelector('[title]')?.getAttribute('title')).toBe(
      'Context compacted · 128,000 → 32,000 tokens',
    );
  });

  it('marks an in-progress compaction divider as pending', () => {
    const container = render(
      <SystemMessage
        variant="info"
        source="context_compression"
        content="Compressing context..."
        data={{ phase: 'progress' }}
      />,
      'en',
    );
    const divider = container.querySelector(
      '[data-timeline-divider="compaction"]',
    );
    expect(divider?.getAttribute('data-pending')).toBe('true');
    expect(divider?.textContent).toBe('Compressing…');
  });

  it('renders model switch dividers in English and Chinese with before/after and pending states', () => {
    const en = render(
      <SystemMessage
        variant="info"
        source="model_change"
        content="Model switched: model-b"
        data={{
          previousModelId: 'model-a',
          previousModelLabel: 'Model A',
          modelId: 'model-b',
          modelLabel: 'Model B',
        }}
      />,
      'en',
    );
    expect(
      en.querySelector('[data-timeline-divider="model"]')?.textContent,
    ).toBe('Model · Model A → Model B');

    const zh = render(
      <SystemMessage
        variant="info"
        source="model_change"
        content="Model switched: model-b"
        data={{
          previousModelId: 'model-a',
          previousModelLabel: 'Model A',
          modelId: 'model-b',
          modelLabel: 'Model B',
        }}
      />,
      'zh-CN',
    );
    expect(
      zh.querySelector('[data-timeline-divider="model"]')?.textContent,
    ).toBe('模型 · Model A → Model B');

    const pending = render(
      <SystemMessage
        variant="info"
        source="model_change"
        content="Model switched: model-b"
        data={{
          previousModelId: 'model-a',
          previousModelLabel: 'Model A',
          modelId: 'model-b',
          modelLabel: 'Model B',
          pending: true,
        }}
      />,
      'en',
    );
    const pendingEl = pending.querySelector('[data-timeline-divider="model"]');
    expect(pendingEl?.getAttribute('data-pending')).toBe('true');
    expect(pendingEl?.textContent).toBe('Switching model · Model A → Model B…');
  });

  it('renders Thinking Effort dividers in English and Chinese with before/after and pending states', () => {
    const en = render(
      <SystemMessage
        variant="info"
        source="reasoning_effort_change"
        content="Thinking Effort: medium → high"
        data={{ previous: 'medium', next: 'high' }}
      />,
      'en',
    );
    expect(
      en.querySelector('[data-timeline-divider="thinking-effort"]')
        ?.textContent,
    ).toBe('Thinking Effort · Medium → High');

    const zh = render(
      <SystemMessage
        variant="info"
        source="reasoning_effort_change"
        content="Thinking Effort: medium → high"
        data={{ previous: 'medium', next: 'high' }}
      />,
      'zh-CN',
    );
    expect(
      zh.querySelector('[data-timeline-divider="thinking-effort"]')
        ?.textContent,
    ).toBe('思考强度 · 中 → 高');

    const pending = render(
      <SystemMessage
        variant="info"
        source="reasoning_effort_change"
        content="Thinking Effort: medium → high"
        data={{ previous: 'medium', next: 'high', pending: true }}
      />,
      'en',
    );
    const pendingEl = pending.querySelector(
      '[data-timeline-divider="thinking-effort"]',
    );
    expect(pendingEl?.getAttribute('data-pending')).toBe('true');
    expect(pendingEl?.textContent).toBe(
      'Updating Thinking Effort · Medium → High…',
    );
  });
});
