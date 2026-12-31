// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { I18nProvider } from '../../i18n';
import {
  DaemonStatusFooterButton,
  type DaemonStatusFooterButtonProps,
} from './DaemonHealthIndicator';
import styles from './DaemonHealthIndicator.module.css';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let container: HTMLDivElement | null = null;
let root: Root | null = null;

function mount(
  props: Partial<DaemonStatusFooterButtonProps> = {},
  language: 'en' | 'zh-CN' = 'en',
) {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  const onClick = props.onClick ?? vi.fn();
  act(() => {
    root!.render(
      <I18nProvider language={language}>
        <DaemonStatusFooterButton
          buttonClassName="collapseButton"
          railLayout={false}
          active={false}
          onClick={onClick}
          {...props}
        />
      </I18nProvider>,
    );
  });
  return {
    button: container.querySelector('button')!,
    onClick,
  };
}

afterEach(() => {
  if (root) {
    act(() => root!.unmount());
    root = null;
  }
  container?.remove();
  container = null;
});

describe('DaemonStatusFooterButton', () => {
  it('stays clean with no badge when status is unset or ok', () => {
    const unset = mount({ healthStatus: undefined, issueCount: 0 });
    expect(unset.button.getAttribute('aria-label')).toBe('Daemon Status');
    expect(unset.button.getAttribute('title')).toBe('Daemon Status');
    expect(unset.button.getAttribute('data-daemon-health')).toBeNull();
    expect(unset.button.querySelector('[data-daemon-health-badge]')).toBeNull();

    act(() => root!.unmount());
    root = null;
    container?.remove();
    container = null;

    const ok = mount({ healthStatus: 'ok', issueCount: 0 });
    expect(ok.button.getAttribute('aria-label')).toBe('Daemon Status');
    expect(ok.button.getAttribute('data-daemon-health')).toBeNull();
    expect(ok.button.querySelector('[data-daemon-health-badge]')).toBeNull();
  });

  it('shows warning count badge and localized summary label in footer layout', () => {
    const { button, onClick } = mount({
      healthStatus: 'warning',
      issueCount: 2,
    });
    expect(button.getAttribute('data-daemon-health')).toBe('warning');
    expect(button.getAttribute('aria-label')).toBe(
      'Daemon Status — Warning (2 issues)',
    );
    expect(button.getAttribute('title')).toBe(
      'Daemon Status — Warning (2 issues)',
    );
    const badge = button.querySelector('[data-daemon-health-badge="warning"]');
    expect(badge).not.toBeNull();
    expect(badge!.tagName.toLowerCase()).toBe('small');
    expect(badge!.getAttribute('aria-hidden')).toBe('true');
    expect(badge!.textContent).toBe('2');

    act(() => button.click());
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it('caps large counts at 9+ and uses error styling in rail menu layout', () => {
    const { button } = mount(
      {
        railLayout: true,
        active: true,
        healthStatus: 'error',
        issueCount: 14,
      },
      'zh-CN',
    );
    expect(button.getAttribute('aria-current')).toBe('page');
    expect(button.getAttribute('data-daemon-health')).toBe('error');
    expect(button.getAttribute('aria-label')).toBe(
      'Daemon 状态 — 错误（14 个问题）',
    );
    const badge = button.querySelector('[data-daemon-health-badge="error"]');
    expect(badge).not.toBeNull();
    expect(badge!.textContent).toBe('9+');
  });

  it('renders a status dot and level-only label when status is degraded without itemized issues', () => {
    const { button } = mount({
      healthStatus: 'error',
      issueCount: 0,
    });
    expect(button.getAttribute('aria-label')).toBe('Daemon Status — Error');
    const badge = button.querySelector('[data-daemon-health-badge="error"]');
    expect(badge).not.toBeNull();
    expect(badge!.textContent).toBe('');
  });

  it('binds the matching tone class to the count badge and the dot in both layouts', () => {
    const reset = () => {
      act(() => root!.unmount());
      root = null;
      container?.remove();
      container = null;
    };
    for (const railLayout of [false, true]) {
      const warning = mount({
        railLayout,
        healthStatus: 'warning',
        issueCount: 3,
      });
      const wBadge = warning.button.querySelector(
        '[data-daemon-health-badge="warning"]',
      )!;
      expect(wBadge.classList.contains(styles.toneWarning)).toBe(true);
      expect(wBadge.classList.contains(styles.toneError)).toBe(false);
      reset();

      const error = mount({ railLayout, healthStatus: 'error', issueCount: 3 });
      const eBadge = error.button.querySelector(
        '[data-daemon-health-badge="error"]',
      )!;
      expect(eBadge.classList.contains(styles.toneError)).toBe(true);
      expect(eBadge.classList.contains(styles.toneWarning)).toBe(false);
      reset();

      const dot = mount({ railLayout, healthStatus: 'error', issueCount: 0 });
      const dBadge = dot.button.querySelector(
        '[data-daemon-health-badge="error"]',
      )!;
      expect(dBadge.classList.contains(styles.dotError)).toBe(true);
      expect(dBadge.classList.contains(styles.dotWarning)).toBe(false);
      reset();
    }
  });

  it('appends live resource summary to hover title without bloating aria-label', () => {
    const { button } = mount({
      healthStatus: 'ok',
      issueCount: 0,
      resourceSummaryText: 'Load 0.8x · MEM 62% · DSK 132G',
    });
    expect(button.getAttribute('aria-label')).toBe('Daemon Status');
    expect(button.getAttribute('title')).toBe(
      'Daemon Status\nLoad 0.8x · MEM 62% · DSK 132G',
    );
  });

  it('keeps the degraded health label in the hover title when a resource summary is present', () => {
    const { button } = mount({
      healthStatus: 'warning',
      issueCount: 2,
      resourceSummaryText: 'Load 0.8x · MEM 62%',
    });
    expect(button.getAttribute('aria-label')).toBe(
      'Daemon Status — Warning (2 issues)',
    );
    expect(button.getAttribute('title')).toBe(
      'Daemon Status — Warning (2 issues)\nLoad 0.8x · MEM 62%',
    );
  });
});
