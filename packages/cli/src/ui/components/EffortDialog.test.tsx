/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi, beforeEach } from 'vitest';
import { renderWithProviders } from '../../test-utils/render.js';
import { EffortDialog } from './EffortDialog.js';
import { useKeypress } from '../hooks/useKeypress.js';

// Mock only the keypress hook so we can exercise the Escape handler directly.
// RadioButtonSelect is left real so the rendered frame contains the tier list.
vi.mock('../hooks/useKeypress.js', () => ({
  useKeypress: vi.fn(),
}));
const mockedUseKeypress = vi.mocked(useKeypress);

describe('EffortDialog', () => {
  it('displays server budgets in server tier order', () => {
    const { lastFrame } = renderWithProviders(
      <EffortDialog
        onSelect={vi.fn()}
        reasoning={{ thinking: true, efforts: ['medium', 'low'] }}
        thinkingStrength={[
          { level: 'medium', budget_tokens: 16384 },
          { level: 'low', budget_tokens: 4096 },
        ]}
      />,
    );
    const frame = lastFrame() ?? '';
    expect(frame).toContain('16,384 tokens');
    expect(frame).toContain('4,096 tokens');
    expect(frame.indexOf('medium —')).toBeLessThan(frame.indexOf('low —'));
    expect(frame).not.toContain('xhigh —');
  });
  beforeEach(() => {
    mockedUseKeypress.mockClear();
  });

  it('renders the title and all five reasoning-effort tiers', () => {
    const { lastFrame } = renderWithProviders(
      <EffortDialog onSelect={vi.fn()} />,
    );

    const frame = lastFrame() ?? '';
    expect(frame).toContain('Reasoning Effort');
    expect(frame).not.toContain('Default —');
    for (const tier of ['low', 'medium', 'high', 'xhigh', 'max']) {
      expect(frame).toContain(tier);
    }
    expect(frame).toContain('Use Enter to select, Esc to cancel');
  });

  it.each([undefined, 'medium'] as const)(
    'focuses a non-first model default without saving it when the selection is %s',
    (currentEffort) => {
      const onSelect = vi.fn();
      const { lastFrame } = renderWithProviders(
        <EffortDialog
          onSelect={onSelect}
          currentEffort={currentEffort}
          reasoning={{
            thinking: true,
            efforts: ['low', 'high', 'xhigh'],
            defaultEffort: 'high',
          }}
        />,
      );
      expect(lastFrame()).toMatch(/›\s*2\.\s*high — Default/);
      expect(onSelect).not.toHaveBeenCalled();
    },
  );

  it('marks the model default independently of the selected tier', () => {
    const { lastFrame } = renderWithProviders(
      <EffortDialog
        onSelect={vi.fn()}
        currentEffort="high"
        reasoning={{
          thinking: true,
          efforts: ['high', 'xhigh'],
          defaultEffort: 'xhigh',
        }}
      />,
    );
    const frame = lastFrame() ?? '';
    expect(frame).toMatch(/›\s*1\.\s*high — Strong reasoning for hard tasks\./);
    expect(frame).toContain('xhigh — Default — Extended reasoning');
    expect(frame.match(/Default —/g)).toHaveLength(1);
  });

  it('shows the "no effort configured" hint when currentEffort is unset', () => {
    const { lastFrame } = renderWithProviders(
      <EffortDialog onSelect={vi.fn()} />,
    );

    expect(lastFrame() ?? '').toContain(
      'No effort configured — using the model/provider default.',
    );
  });

  it('hides the "no effort configured" hint when currentEffort is set', () => {
    const { lastFrame } = renderWithProviders(
      <EffortDialog onSelect={vi.fn()} currentEffort="high" />,
    );

    expect(lastFrame() ?? '').not.toContain('No effort configured');
  });

  it('lists only the tiers the resolved model exposes', () => {
    const { lastFrame } = renderWithProviders(
      <EffortDialog
        onSelect={vi.fn()}
        reasoning={{ thinking: true, efforts: ['high', 'max'] }}
      />,
    );

    const frame = lastFrame() ?? '';
    expect(frame).toContain('1.');
    expect(frame).toContain('2.');
    expect(frame).not.toContain('3.');
    expect(frame).not.toContain('medium');
    expect(frame).not.toContain('xhigh');
  });

  it('reports a configured tier the resolved model does not expose', () => {
    // A global `model.reasoningEffort` carried over from another model reaches
    // the picker; mapping that miss onto the first listed tier would read as
    // "high is current" and a bare Enter would persist it over the stored value.
    const { lastFrame } = renderWithProviders(
      <EffortDialog
        onSelect={vi.fn()}
        currentEffort="low"
        reasoning={{ thinking: true, efforts: ['high', 'max'] }}
      />,
    );

    const frame = lastFrame() ?? '';
    expect(frame).toContain('low is not available for this model');
    expect(frame).not.toContain('No effort configured');
  });

  it('offers only cancellation when a switch leaves no tiers', () => {
    const onSelect = vi.fn();
    const { lastFrame } = renderWithProviders(
      <EffortDialog
        onSelect={onSelect}
        reasoning={{ thinking: true, efforts: [] }}
      />,
    );
    expect(lastFrame()).toContain('does not expose reasoning effort tiers');
    expect(lastFrame()).not.toContain('Use Enter');
    expect(onSelect).not.toHaveBeenCalled();
  });

  it('registers an active Escape handler that cancels with undefined', () => {
    const onSelect = vi.fn();
    renderWithProviders(<EffortDialog onSelect={onSelect} />);

    expect(mockedUseKeypress).toHaveBeenCalled();
    const [handler, options] = mockedUseKeypress.mock.calls[0];
    expect(options).toEqual({ isActive: true });

    handler({
      name: 'escape',
      ctrl: false,
      meta: false,
      shift: false,
      paste: false,
      sequence: '',
    });

    expect(onSelect).toHaveBeenCalledWith(undefined);
  });

  it('does not cancel on non-Escape keys', () => {
    const onSelect = vi.fn();
    renderWithProviders(<EffortDialog onSelect={onSelect} />);

    const [handler] = mockedUseKeypress.mock.calls[0];
    handler({
      name: 'return',
      ctrl: false,
      meta: false,
      shift: false,
      paste: false,
      sequence: '\r',
    });

    expect(onSelect).not.toHaveBeenCalled();
  });
});
