// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider, type WebShellLanguage } from '../../i18n';
import {
  AutofixPrAuditBadge,
  type AutofixPrAuditBadgeProps,
} from './AutofixPrAuditBadge';
import type { AutofixFleetAuditEntry } from './watch-fleet-audit';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const CSS_PATH = join(
  dirname(fileURLToPath(import.meta.url)),
  'AutofixPrAuditBadge.module.css',
);

let container: HTMLDivElement | null = null;
let root: Root | null = null;

afterEach(() => {
  if (root) {
    act(() => root!.unmount());
    root = null;
  }
  container?.remove();
  container = null;
});

function makeEntry(
  over: Partial<AutofixFleetAuditEntry> = {},
): AutofixFleetAuditEntry {
  return {
    prKey: 'github.com/acme/widgets#42',
    prNumber: 42,
    prUrl: 'https://github.com/acme/widgets/pull/42',
    sessionId: 'sess-42',
    workspaceCwd: '/repo/a',
    phase: 'open_ended',
    targetHeadSha: 'aaaa1111',
    openEndedCleanRounds: 1,
    requiredCleanRounds: 2,
    totalRounds: 2,
    maxAuditRounds: 6,
    adversarialPassed: false,
    auditSessionId: 'audit-sess-42',
    modelServiceId: 'deepseek-v4.1-flash-1217',
    reasoningEffort: 'max',
    updatedAt: '2026-12-15T01:00:00Z',
    ...over,
  };
}

function renderBadge(
  props: AutofixPrAuditBadgeProps & {
    badgeRef?: React.Ref<HTMLDivElement>;
  },
  language: WebShellLanguage = 'en',
) {
  const { badgeRef, ...rest } = props;
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(
      <I18nProvider language={language}>
        <AutofixPrAuditBadge ref={badgeRef} {...rest} />
      </I18nProvider>,
    );
  });
  return container;
}

describe('AutofixPrAuditBadge', () => {
  it('renders open-ended pass progress, model/effort tag, audit session jump, collision group, and Re-audit control', () => {
    const onOpenAuditSession = vi.fn();
    const onReaudit = vi.fn();
    const el = renderBadge({
      auditEntry: makeEntry(),
      collisionGroup: {
        groupKey: 'g1',
        prKeys: ['github.com/acme/widgets#42', 'github.com/acme/widgets#43'],
        sharedFiles: ['src/a.ts', 'src/b.ts'],
        activePrKey: 'github.com/acme/widgets#42',
      },
      currentHeadSha: 'aaaa1111',
      canReaudit: true,
      onReaudit,
      onOpenAuditSession,
    });

    expect(
      el.querySelector('[data-testid="autofix-audit-phase-badge"]')
        ?.textContent,
    ).toBe('Auditing (Open-ended 1/2)');
    const modelTag = el.querySelector(
      '[data-testid="autofix-audit-model-tag"]',
    );
    expect(modelTag?.textContent).toBe('deepseek-v4.1-flash-1217 · max');
    expect(modelTag?.getAttribute('dir')).toBe('ltr');
    expect(
      el.querySelector('[data-testid="autofix-audit-collision-badge"]')
        ?.textContent,
    ).toBe('Shared files: 2 (2 PRs)');

    const openBtn = el.querySelector(
      '[data-testid="autofix-audit-open-session"]',
    ) as HTMLButtonElement;
    act(() => openBtn.click());
    expect(onOpenAuditSession).toHaveBeenCalledWith('audit-sess-42', '/repo/a');

    const reauditBtn = el.querySelector(
      '[data-testid="autofix-audit-reaudit-btn"]',
    ) as HTMLButtonElement;
    expect(reauditBtn.textContent).toBe('Re-audit');
    expect(reauditBtn.disabled).toBe(false);
    act(() => reauditBtn.click());
    expect(onReaudit).toHaveBeenCalledTimes(1);
  });

  it('renders Adversarial Audit, Audited ✓, and Audit Findings badges with findings summary', () => {
    const adversarialEl = renderBadge({
      auditEntry: makeEntry({ phase: 'adversarial' }),
      currentHeadSha: 'aaaa1111',
    });
    expect(
      adversarialEl.querySelector('[data-testid="autofix-audit-phase-badge"]')
        ?.textContent,
    ).toBe('Adversarial Audit');

    act(() => root!.unmount());
    root = null;
    container?.remove();

    const cleanEl = renderBadge({
      auditEntry: makeEntry({
        phase: 'clean',
        auditedHeadSha: 'aaaa1111',
        adversarialPassed: true,
      }),
      currentHeadSha: 'aaaa1111',
    });
    expect(
      cleanEl.querySelector('[data-testid="autofix-audit-phase-badge"]')
        ?.textContent,
    ).toBe('Audited ✓');

    act(() => root!.unmount());
    root = null;
    container?.remove();

    const findingsEl = renderBadge({
      auditEntry: makeEntry({
        phase: 'findings_dispatched',
        lastFindingsSummary: 'Missing null guard on retry response',
      }),
      currentHeadSha: 'aaaa1111',
    });
    expect(
      findingsEl.querySelector('[data-testid="autofix-audit-phase-badge"]')
        ?.textContent,
    ).toBe('Audit Findings');
    expect(
      findingsEl.querySelector('[data-testid="autofix-audit-findings-summary"]')
        ?.textContent,
    ).toBe('Missing null guard on retry response');
  });

  it('silently hides Re-audit when unsupported and omits stale head badges', () => {
    const legacyEl = renderBadge({
      auditEntry: null,
      canReaudit: false,
      onReaudit: vi.fn(),
    });
    expect(legacyEl.innerHTML).toBe('');

    act(() => root!.unmount());
    root = null;
    container?.remove();

    const staleEl = renderBadge({
      auditEntry: makeEntry({
        phase: 'clean',
        auditedHeadSha: 'aaaa1111',
      }),
      currentHeadSha: 'bbbb2222',
      canReaudit: false,
    });
    expect(staleEl.innerHTML).toBe('');
  });

  it('disables Re-audit while in flight and enforces >= 44px touch target in stylesheet', () => {
    const el = renderBadge({
      auditEntry: makeEntry({ phase: 'clean', auditedHeadSha: 'aaaa1111' }),
      currentHeadSha: 'aaaa1111',
      canReaudit: true,
      reauditing: true,
      onReaudit: vi.fn(),
    });
    const reauditBtn = el.querySelector(
      '[data-testid="autofix-audit-reaudit-btn"]',
    ) as HTMLButtonElement;
    expect(reauditBtn.disabled).toBe(true);
    expect(reauditBtn.getAttribute('aria-busy')).toBe('true');
    expect(reauditBtn.textContent).toBe('Starting audit…');

    const css = readFileSync(CSS_PATH, 'utf8');
    const rule = /\.reauditButton\s*\{([^}]*)\}/.exec(css)?.[1] ?? '';
    const minHeightPx = /min-height:\s*(\d+)px/.exec(rule)?.[1];
    expect(Number(minHeightPx)).toBeGreaterThanOrEqual(44);
  });

  it('forwards refs cleanly for React 18/19 compatibility', () => {
    const ref = React.createRef<HTMLDivElement>();
    renderBadge({
      badgeRef: ref,
      auditEntry: makeEntry(),
      currentHeadSha: 'aaaa1111',
    });
    expect(ref.current).toBeInstanceOf(HTMLDivElement);
    expect(ref.current?.getAttribute('data-testid')).toBe(
      'autofix-pr-audit-badge',
    );
  });

  it('surfaces audit rounds, verdict, and adversarial metadata in the badge', () => {
    const el = renderBadge({
      auditEntry: makeEntry({
        phase: 'open_ended',
        lastVerdict: 'inconclusive',
        totalRounds: 2,
        maxAuditRounds: 6,
      }),
      currentHeadSha: 'aaaa1111',
    });
    expect(
      el.querySelector('[data-testid="autofix-audit-rounds-tag"]')?.textContent,
    ).toBe('Round 2/6');
    const phaseBadge = el.querySelector(
      '[data-testid="autofix-audit-phase-badge"]',
    );
    expect(phaseBadge?.getAttribute('data-audit-verdict')).toBe('inconclusive');
    expect(phaseBadge?.getAttribute('data-audit-adversarial-passed')).toBe(
      'false',
    );
    expect(phaseBadge?.getAttribute('title')).toContain('Round 2/6');
    expect(phaseBadge?.getAttribute('title')).toContain(
      'Last verdict: Inconclusive',
    );

    act(() => root!.unmount());
    root = null;
    container?.remove();

    const cleanEl = renderBadge({
      auditEntry: makeEntry({
        phase: 'clean',
        auditedHeadSha: 'aaaa1111',
        adversarialPassed: true,
        lastVerdict: 'clean',
      }),
      currentHeadSha: 'aaaa1111',
    });
    expect(
      cleanEl.querySelector('[data-testid="autofix-audit-rounds-tag"]'),
    ).toBeNull();
    const cleanBadge = cleanEl.querySelector(
      '[data-testid="autofix-audit-phase-badge"]',
    );
    expect(cleanBadge?.getAttribute('data-audit-adversarial-passed')).toBe(
      'true',
    );
    expect(cleanBadge?.getAttribute('title')).toContain(
      'Adversarial audit passed',
    );
    expect(cleanBadge?.getAttribute('title')).toContain('Last verdict: Clean');
  });

  it('renders localized zh-CN copy for audit phase badges, audit session jump, and Re-audit', () => {
    const el = renderBadge(
      {
        auditEntry: makeEntry({
          phase: 'open_ended',
          openEndedCleanRounds: 1,
          requiredCleanRounds: 2,
        }),
        currentHeadSha: 'aaaa1111',
        canReaudit: true,
        onReaudit: vi.fn(),
        onOpenAuditSession: vi.fn(),
      },
      'zh-CN',
    );
    expect(
      el.querySelector('[data-testid="autofix-audit-phase-badge"]')
        ?.textContent,
    ).toBe('审计中（无方向 1/2）');
    expect(
      el.querySelector('[data-testid="autofix-audit-open-session"]')
        ?.textContent,
    ).toBe('查看审计会话');
    expect(
      el.querySelector('[data-testid="autofix-audit-reaudit-btn"]')
        ?.textContent,
    ).toBe('重新审计');
  });
});
