/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { render } from 'ink-testing-library';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Header, AuthDisplayType } from './Header.js';
import * as useTerminalSize from '../hooks/useTerminalSize.js';

vi.mock('../hooks/useTerminalSize.js');
const useTerminalSizeMock = vi.mocked(useTerminalSize.useTerminalSize);

const defaultProps = {
  version: '1.0.0',
  authDisplayType: AuthDisplayType.QWEN_OAUTH,
  model: 'qwen-coder-plus',
  workingDirectory: '/home/user/projects/test',
};

describe('<Header />', () => {
  const originalNoColor = process.env['NO_COLOR'];

  beforeEach(() => {
    delete process.env['NO_COLOR'];
    useTerminalSizeMock.mockReturnValue({ columns: 120, rows: 24 });
  });

  afterEach(() => {
    if (originalNoColor === undefined) {
      delete process.env['NO_COLOR'];
    } else {
      process.env['NO_COLOR'] = originalNoColor;
    }
  });

  it('renders two-tone Qwen ASCII logo beside aligned metadata grid on wide terminal', () => {
    const { lastFrame } = render(<Header {...defaultProps} />);
    const frame = lastFrame() ?? '';
    expect(frame).toContain('Qwen Code');
    expect(frame).toContain('██╔═══██╗');
    expect(frame).toContain('model');
    expect(frame).toContain('auth');
    expect(frame).toContain('cwd');
    expect(frame).not.toContain('╭');
    expect(frame).not.toContain('┌');
  });

  it('stacks cleanly on narrow terminal and omits logo on ultra-narrow terminal', () => {
    useTerminalSizeMock.mockReturnValue({ columns: 60, rows: 24 });
    const stacked = render(<Header {...defaultProps} />);
    expect(stacked.lastFrame()).toContain('██╔═══██╗');
    expect(stacked.lastFrame()).toContain('Qwen Code');
    stacked.unmount();

    useTerminalSizeMock.mockReturnValue({ columns: 30, rows: 24 });
    const ultraNarrow = render(<Header {...defaultProps} />);
    expect(ultraNarrow.lastFrame()).not.toContain('██╔═══██╗');
    expect(ultraNarrow.lastFrame()).toContain('Qwen Code');
    ultraNarrow.unmount();
  });

  it('displays the version number', () => {
    const { lastFrame } = render(<Header {...defaultProps} />);
    expect(lastFrame()).toContain('v1.0.0');
  });

  it('shows a non-semver fallback like "unknown" without a bogus "v" prefix', () => {
    const { lastFrame } = render(
      <Header {...defaultProps} version="unknown" />,
    );
    const frame = lastFrame() ?? '';
    expect(frame).toContain('unknown');
    expect(frame).not.toContain('vunknown');
  });

  it('displays auth type and model', () => {
    const { lastFrame } = render(<Header {...defaultProps} />);
    expect(lastFrame()).toContain('Qwen OAuth');
    expect(lastFrame()).toContain('qwen-coder-plus');
  });

  it('displays Coding Plan auth type', () => {
    const { lastFrame } = render(
      <Header
        {...defaultProps}
        authDisplayType={AuthDisplayType.CODING_PLAN}
      />,
    );
    expect(lastFrame()).toContain('Coding Plan');
  });

  it('displays API Key auth type', () => {
    const { lastFrame } = render(
      <Header {...defaultProps} authDisplayType={AuthDisplayType.API_KEY} />,
    );
    expect(lastFrame()).toContain('API Key');
  });

  it.each(['plus', 'pro'] as const)(
    'shows the confirmed %s subscription plan and provider',
    (subscriptionPlan) => {
      const ui = render(
        <Header
          {...defaultProps}
          authDisplayType="Qwen Subscription"
          subscriptionPlan={subscriptionPlan}
          model="qwen3.8-max"
        />,
      );
      expect(ui.lastFrame()).toContain('qwen3.8-max');
      expect(ui.lastFrame()).toContain(
        `Qwen ${subscriptionPlan === 'pro' ? 'Pro' : 'Plus'} · Qwen Subscription`,
      );
      ui.unmount();
    },
  );

  it('does not invent a plan when subscription membership is unconfirmed', () => {
    const ui = render(
      <Header
        {...defaultProps}
        authDisplayType="Qwen Subscription"
        model="qwen3.8-max"
      />,
    );
    expect(ui.lastFrame()).toContain('qwen3.8-max');
    expect(ui.lastFrame()).toContain('Qwen Subscription');
    expect(ui.lastFrame()).not.toContain('Qwen Pro');
    expect(ui.lastFrame()).not.toContain('Qwen Plus');
    ui.unmount();
  });

  it('displays custom provider auth labels as-is', () => {
    const { lastFrame } = render(
      <Header {...defaultProps} authDisplayType="OpenRouter" />,
    );
    expect(lastFrame()).toContain('OpenRouter');
    expect(lastFrame()).not.toContain('Unknown');
  });

  it('displays Unknown when auth type is not set', () => {
    const { lastFrame } = render(
      <Header {...defaultProps} authDisplayType={undefined} />,
    );
    expect(lastFrame()).toContain('Unknown');
  });

  it('displays working directory', () => {
    const { lastFrame } = render(<Header {...defaultProps} />);
    expect(lastFrame()).toContain('/home/user/projects/test');
  });

  it('renders structured metadata grid with context files when provided', () => {
    const { lastFrame } = render(
      <Header
        {...defaultProps}
        contextFiles={['/home/user/projects/test/AGENTS.md']}
      />,
    );
    const frame = lastFrame() ?? '';
    expect(frame).toContain('Qwen Code  v1.0.0');
    expect(frame).toContain('context');
    expect(frame).toContain('AGENTS.md');
  });

  it('renders cleanly when NO_COLOR is set', () => {
    process.env['NO_COLOR'] = '1';

    const { lastFrame } = render(<Header {...defaultProps} />);

    expect(lastFrame()).toContain('Qwen Code');
  });

  it('renders the custom subtitle between title and auth line', () => {
    const { lastFrame } = render(
      <Header
        {...defaultProps}
        customBannerSubtitle="Built-in DataWorks Official Skills"
      />,
    );
    const frame = lastFrame() ?? '';
    expect(frame).toContain('Built-in DataWorks Official Skills');
    const titleIdx = frame.indexOf('Qwen Code');
    const subtitleIdx = frame.indexOf('Built-in DataWorks Official Skills');
    const authIdx = frame.indexOf('Qwen OAuth');
    expect(titleIdx).toBeLessThan(subtitleIdx);
    expect(subtitleIdx).toBeLessThan(authIdx);
  });

  it.each([undefined, 'Custom subtitle'])(
    'renders structured subscription header and preserves subtitle %s',
    (customBannerSubtitle) => {
      useTerminalSizeMock.mockReturnValue({ columns: 60, rows: 24 });
      const ui = render(
        <Header
          {...defaultProps}
          authDisplayType="Qwen Subscription"
          subscriptionPlan="pro"
          model="qwen3.8-max"
          customBannerSubtitle={customBannerSubtitle}
        />,
      );
      const lines = (ui.lastFrame() ?? '').split('\n');
      const title = lines.findIndex((line) => line.includes('Qwen Code'));
      const plan = lines.findIndex((line) =>
        line.includes('Qwen Pro · Qwen Subscription'),
      );
      expect(title).toBeGreaterThanOrEqual(0);
      expect(plan).toBeGreaterThan(title);
      if (customBannerSubtitle)
        expect(lines[title + 1]).toContain(customBannerSubtitle);
      ui.unmount();
    },
  );

  it('keeps title and auth compact when no subtitle is set', () => {
    const { lastFrame } = render(<Header {...defaultProps} />);
    const frame = lastFrame() ?? '';
    expect(frame).toContain('Qwen Code');
    expect(frame).toContain('Qwen OAuth');
  });

  it('renders the custom banner title in place of the default brand', () => {
    const { lastFrame } = render(
      <Header {...defaultProps} customBannerTitle="Acme CLI" />,
    );
    expect(lastFrame()).toContain('Acme CLI');
    expect(lastFrame()).not.toContain('Qwen Code');
    // version suffix is still appended
    expect(lastFrame()).toContain('v1.0.0');
  });

  it('renders the custom large tier when it fits', () => {
    const { lastFrame } = render(
      <Header
        {...defaultProps}
        customAsciiArt={{ small: 'SMALL', large: 'LARGE_LOGO' }}
      />,
    );
    expect(lastFrame()).toContain('LARGE_LOGO');
    expect(lastFrame()).not.toContain('██╔═══██╗');
  });

  it('falls back to the small tier when the large one does not fit', () => {
    useTerminalSizeMock.mockReturnValue({ columns: 70, rows: 24 });
    const { lastFrame } = render(
      <Header
        {...defaultProps}
        customAsciiArt={{
          small: 'sm',
          large: 'X'.repeat(60),
        }}
      />,
    );
    expect(lastFrame()).toContain('sm');
    expect(lastFrame()).not.toContain('X'.repeat(60));
  });

  it('hides the logo column when neither custom tier fits — does NOT fall back to the default Qwen logo (preserves white-label intent)', () => {
    const { lastFrame } = render(
      <Header
        {...defaultProps}
        customAsciiArt={{ small: 'X'.repeat(150), large: 'Y'.repeat(150) }}
      />,
    );
    expect(lastFrame()).not.toContain('██╔═══██╗');
    expect(lastFrame()).not.toContain('X'.repeat(150));
    expect(lastFrame()).not.toContain('Y'.repeat(150));
    // Info panel still renders.
    expect(lastFrame()).toContain('Qwen OAuth');
  });

  it('stacks the default Qwen ASCII logo above the metadata grid on a 60-col terminal', () => {
    useTerminalSizeMock.mockReturnValue({ columns: 60, rows: 24 });
    const { lastFrame } = render(<Header {...defaultProps} />);
    expect(lastFrame()).toContain('Qwen Code');
    expect(lastFrame()).toContain('██╔═══██╗');
  });
});
