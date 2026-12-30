// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { I18nProvider } from '../../../i18n';
import { PersonalWorkerWorkspaceBadge } from './PersonalWorkerWorkspaceBadge';
import { resolvePersonalWorkerWorkspaceMeta } from './personal-worker-workspace-meta';
import {
  makePersonalWorkspace,
  makeWorkerNode,
} from './personal-worker-test-fixtures';
import type { WorkerGatewayNode } from './worker-gateway-client';

describe('PersonalWorkerWorkspaceBadge load', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  function renderBadge(
    overrides: Partial<WorkerGatewayNode>,
    variant: 'inline' | 'header' = 'inline',
    language: 'en' | 'ru' = 'en',
  ): HTMLElement {
    const meta = resolvePersonalWorkerWorkspaceMeta(
      'pw_e3690eef6ced117d',
      [makePersonalWorkspace()],
      [makeWorkerNode(overrides)],
    );
    act(() => {
      root.render(
        <I18nProvider language={language}>
          <PersonalWorkerWorkspaceBadge
            workspaceLabel="fastjson2"
            meta={meta}
            cwdRelative="."
            variant={variant}
            data-testid="badge"
          />
        </I18nProvider>,
      );
    });
    const badge = container.querySelector<HTMLElement>('[data-testid="badge"]');
    if (!badge) throw new Error('badge not rendered');
    return badge;
  }

  it('keeps idle nodes quiet and exposes reported occupancy on the badge', () => {
    const idle = renderBadge({});
    expect(idle.textContent).toBe('MacBook Pro');
    expect(idle.hasAttribute('data-worker-status')).toBe(false);
    expect(idle.getAttribute('title')).not.toContain('sessions');

    const active = renderBadge({ activeSessions: 3, activeTurns: 1 });
    expect(active.textContent).toBe('MacBook Pro');
    expect(active.getAttribute('title')).toContain('3/8 sessions · 1/4 turns');

    const saturated = renderBadge({ activeSessions: 8, activeTurns: 2 });
    expect(saturated.textContent).toBe('MacBook Pro (Busy)');
    expect(saturated.dataset.workerStatus).toBe('BUSY');
    expect(saturated.getAttribute('title')).toContain(
      '8/8 sessions · 2/4 turns',
    );

    const longName = renderBadge({
      displayName: 'MacBook Pro M4 Max 128GB With A Very Long Name',
      activeSessions: 8,
    });
    const statusSuffix = [...longName.querySelectorAll('span')].find(
      (span) => span.textContent === ' (Busy)',
    );
    expect(statusSuffix).toBeDefined();
    expect(statusSuffix?.className).toContain('inlineStatusText');
  });

  it('announces occupancy to assistive technology on the header badge', () => {
    const busy = renderBadge({ activeSessions: 8 }, 'header');
    expect(busy.getAttribute('aria-label')).toContain('8/8 sessions');
    expect(busy.className).not.toMatch(/min-w-\[/);
  });

  it('keeps the full state accessible when the narrow header shows an icon', () => {
    const badge = renderBadge(
      { draining: true, activeSessions: 8 },
      'header',
      'ru',
    );
    expect(badge.getAttribute('aria-label')).toContain(
      'MacBook Pro (Освобождается)',
    );
    expect(badge.querySelector('svg.lucide-hourglass')).not.toBeNull();
    expect(badge.textContent).not.toContain('Занят');
  });

  it('lets inline status host text grow into leftover badge space', () => {
    const cssPath = [
      'client/components/managed/compute-nodes/PersonalWorkerWorkspaceBadge.module.css',
      'components/managed/compute-nodes/PersonalWorkerWorkspaceBadge.module.css',
    ]
      .map((relative) => resolve(process.cwd(), relative))
      .find((candidate) => existsSync(candidate));
    expect(cssPath).toBeTruthy();
    const badgeCss = readFileSync(cssPath!, 'utf8');
    expect(badgeCss).toMatch(/\.inlineStatusHost\s*\{\s*flex:\s*1 1 0px;/);
    expect(badgeCss).not.toMatch(/\.inlineStatusHost\s*\{[^}]*flex-grow:\s*0/);
  });
});
